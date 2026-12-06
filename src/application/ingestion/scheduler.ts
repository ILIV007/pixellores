/**
 * Due-source scheduling (Phase 4 — ADR-0038 §3).
 *
 * Cron calls this when the ingestion gate is on: ONE bounded, indexed
 * due-source scan; per source, in order:
 *   1. pre-flight (connector implemented? config complete? credentials
 *      present?) — blocked sources are skipped with a guarded state
 *      write (stable reason, next_poll_at = now + interval): NO job,
 *      NO network, NO budget spend, no hot loop;
 *   2. durable poll job FIRST with the deterministic window key
 *      `sources.poll:<sha256(sourceId ‖ scheduledForMs)>` — overlapping
 *      crons derive the SAME key and the idempotent create absorbs
 *      duplicates; a later legitimate poll advances next_poll_at and
 *      derives a FRESH key;
 *   3. atomic reservation (guarded advance to hold) — exactly one
 *      scheduler wins; a crash between job creation and reservation
 *      self-heals (the job's claim fencing + a later scan converge).
 *
 * Seeding/reconciliation (R08): every pass runs a BOUNDED completeness
 * probe (two indexed `IN` queries against the ≤32 registry ids) and
 * repairs any missing `sources` row OR missing `source_state` row — a
 * row count alone is not completeness, and a legacy partial catalog (an
 * interrupted old-style seed) must converge on a later pass. The repair
 * itself is ONE atomic D1 batch (seedSourcesFromRegistry): a failed
 * reconciliation rolls back wholly and never leaves partial changes.
 * New rows stay disabled (enabled = 0); owner settings are preserved by
 * the R07 field-ownership merge.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import type { JobsEngine } from '../jobs/engine';
import type { Logger } from '../../observability/logger';
import { parseEmbeddedRegistry } from '../../domain/source/source-registry';
import { effectiveRegistry } from '../../domain/source/dead-sources';
import { withAdditionalSources } from '../../domain/source/additional-sources';
import { seedSourcesFromRegistry } from '../../adapters/db/source-registry-store';
import {
  scanDueSources,
  reserveSourcePoll,
  recordBlockedSourceSkip,
  schedulePollWindowOwned,
  type SchedulePollWindowOutcome,
} from '../../adapters/db/source-ingest-store';
import {
  resolveSchemaCapability,
  type SchemaCapabilityUnresolvedReason,
} from '../../adapters/db/schema-health';
import { formatIdempotencyKey } from '../../shared/ids/idempotency-key';
import { canonicalizeJson } from '../../domain/jobs/payloads';
import { cryptoIdGenerator, type IdGenerator } from '../../shared/ids/id';
import type { ConnectorRegistry } from '../../connectors/registry';
import { isImplementedConnector } from '../../domain/source/types';
import type { SecretReader } from '../../connectors/contract';

export interface ScheduleDueSourcesDeps {
  readonly executor: DbExecutor;
  readonly engine: JobsEngine;
  readonly connectors: ConnectorRegistry;
  readonly secrets: SecretReader;
  readonly nowMs: number;
  readonly logger?: Logger;
  /**
   * R09 (schema 4 only): generator for THIS contender's fresh job UUID in
   * the atomic owned scheduling batch. Defaults to the production
   * `cryptoIdGenerator` — the same generator the engine wiring uses — so
   * the production cron wiring needs no extra argument. The legacy schema-3
   * path never uses it (the engine generates job ids internally there).
   */
  readonly idGenerator?: IdGenerator;
}

export type ScheduleOutcome =
  | {
      readonly kind: 'scheduled';
      readonly jobsCreated: number;
      readonly blockedSkipped: number;
      readonly seeded: boolean;
    }
  | { readonly kind: 'registry_invalid' }
  | { readonly kind: 'failed'; readonly errorCode: 'internal_error' }
  | {
      /**
       * R19-01: the schema capability is unavailable or not a known
       * version (missing/corrupt/unsafe metadata, unsupported version, or
       * a failed metadata read). A stable, RECOVERABLE failure outcome:
       * the pass stopped BEFORE the completeness probe, any seed/repair,
       * the due scan, and every job/source-state effect — zero ingestion
       * side effects. Self-heals on a later cron pass once the metadata is
       * readable and a known version again. Never a fake success.
       */
      readonly kind: 'capability_unresolved';
      readonly reason: SchemaCapabilityUnresolvedReason;
    };

/**
 * One bounded scheduling pass. Never throws for domain conditions — the
 * cron entrypoint wraps storage failures with a stable code.
 */
export async function scheduleDueSources(deps: ScheduleDueSourcesDeps): Promise<ScheduleOutcome> {
  const { executor, engine, connectors, secrets, nowMs, logger } = deps;

  // Registry validation (fail safe — an invalid catalog disables the pass).
  const parsedRegistry = parseEmbeddedRegistry();
  if (!parsedRegistry.ok) {
    logger?.warn('ingestion.schedule.registry_invalid');
    return { kind: 'registry_invalid' };
  }
  // Slice 5: the EFFECTIVE registry is the embedded catalog minus the
  // dead sources (r/CrackStatus, Nintendo US RSS) — they are never
  // seeded, probed, or polled, even if a future catalog re-introduced them.
  // Slice 9: the effective registry is then PLUS the code-level
  // additions (VGC / Gematsu / GameSpot — Tier A editorial RSS the frozen
  // blueprint catalog never listed; the blueprint file itself is NEVER
  // edited, so the additions live in `domain/source/additional-sources`
  // exactly like the dead-source removal lives in `dead-sources`).
  const effective = withAdditionalSources(effectiveRegistry(parsedRegistry.registry));
  if (!effective.ok) {
    logger?.warn('ingestion.schedule.registry_invalid');
    return { kind: 'registry_invalid' };
  }
  const registry = effective.registry;

  // R19-01 (R09.1): resolve the schema capability ONCE per pass (ONE
  // bounded, indexed metadata read) into EXACTLY ONE of the typed states.
  // Only a readable exact v3 may choose the legacy path; only a readable
  // exact v4 (the 0004 ownership shape) or v5 (the R1.20-R1 LINEAR final
  // state — 0005 applied ON TOP of 0004, which PROVES the ownership column
  // and index are present) may choose the ownership path; ANYTHING else
  // must stop the pass BEFORE the completeness probe / seed / due scan —
  // i.e. before every source/job/state effect. An unreadable capability
  // must never be interpreted as permission to run unfenced legacy
  // ingestion (CE1).
  // Slice 4: v7 (0007 on top of 0006) is the new LINEAR final state and
  // takes the ownership path exactly like v6.
  // Slice 5: v8 (0008 on top of 0007) likewise — the live-watchlist
  // tables change nothing about the ingestion capability.
  // Slice 9: v11 (0011 on top of 0010) likewise — the autonomous Soul
  // stamp changes nothing about the ingestion capability.
  // ADR-0074: v13 (0013 on top of 0012) likewise — the gate-evaluation
  // progress table changes nothing about the ingestion capability.
  const capability = await resolveSchemaCapability(executor);
  if (capability.kind === 'unresolved') {
    logger?.warn('ingestion.schedule.capability_unresolved', {
      reason: capability.reason,
    });
    return { kind: 'capability_unresolved', reason: capability.reason };
  }
  const ownershipEnabled =
    capability.kind === 'known_v4_ownership' ||
    capability.kind === 'known_v5_admin_post' ||
    capability.kind === 'known_v6_editorial_post' ||
    capability.kind === 'known_v7_inbound' ||
    capability.kind === 'known_v8_live_watchlists' ||
    capability.kind === 'known_v9_post_management' ||
    capability.kind === 'known_v10_soul' ||
    capability.kind === 'known_v11_autonomous_soul' ||
    capability.kind === 'known_v12_ai_image' ||
    capability.kind === 'known_v13_bridge_gate_progress' ||
    capability.kind === 'known_v14_dlq_resurrection' ||
    capability.kind === 'known_v15_gate_outcome_eligible_short';

  // Catalog completeness probe (R08): which registry sources are missing
  // a `sources` row or a `source_state` row — even when the table is NOT
  // empty? Two bounded, indexed probes against the registry ids (the
  // registry schema caps the catalog at 32 ⇒ ≤ 32 bound params per
  // query, within the D1 limit). A row count alone is not completeness.
  let seeded = false;
  const ids = registry.sources.map((source) => source.id);
  const inList = ids.map(() => '?').join(', ');
  const sourceRows = await executor.query<{ id: string }>({
    sql: `SELECT id FROM sources WHERE id IN (${inList})`,
    params: ids,
  });
  const stateRows = await executor.query<{ source_id: string }>({
    sql: `SELECT source_id FROM source_state WHERE source_id IN (${inList})`,
    params: ids,
  });
  const haveSource = new Set(sourceRows.rows.map((row) => row.id));
  const haveState = new Set(stateRows.rows.map((row) => row.source_id));
  const incomplete = ids.some((id) => !haveSource.has(id) || !haveState.has(id));
  if (incomplete) {
    // ONE atomic repair batch (R07 field-ownership merge inside; R08:
    // all-or-nothing — a failure rolls back the whole reconciliation).
    await seedSourcesFromRegistry(executor, registry, nowMs);
    seeded = true;
    logger?.debug('ingestion.schedule.catalog_reconciled', {
      count: ids.length,
    });
  }

  const due = await scanDueSources(executor, nowMs);
  let jobsCreated = 0;
  let blockedSkipped = 0;

  for (const source of due) {
    if (!isImplementedConnector(source.connector)) {
      // Catalog-only connector (bluesky/igdb) somehow enabled: skip with
      // a stable reason, no job (defense in depth — seeding leaves these
      // disabled and the runbook forbids enabling them this phase).
      const skipped = await recordBlockedSourceSkip(executor, {
        sourceId: source.id,
        scheduledForMs: source.next_poll_at,
        reason: 'connector_not_implemented',
        intervalSeconds: source.interval_seconds,
        nowMs,
      });
      if (skipped) {
        blockedSkipped += 1;
      }
      continue;
    }
    const connector = connectors.get(source.connector);
    if (connector === undefined) {
      const skipped = await recordBlockedSourceSkip(executor, {
        sourceId: source.id,
        scheduledForMs: source.next_poll_at,
        reason: 'connector_not_implemented',
        intervalSeconds: source.interval_seconds,
        nowMs,
      });
      if (skipped) {
        blockedSkipped += 1;
      }
      continue;
    }

    // Pre-flight: parse runtime config + connector preconditions.
    let config: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(source.config_json);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      config = {};
    }
    const preflight = connector.preflight(config, secrets);
    if (!preflight.ok) {
      const skipped = await recordBlockedSourceSkip(executor, {
        sourceId: source.id,
        scheduledForMs: source.next_poll_at,
        reason: preflight.reason,
        intervalSeconds: source.interval_seconds,
        nowMs,
      });
      if (skipped) {
        blockedSkipped += 1;
      }
      continue;
    }

    // Deterministic window identity — key and canonical payload derive
    // ONLY from (sourceId, scheduledForMs); the hold value NEVER enters
    // either (no same-key/different-payload conflicts).
    const idempotencyKey = await formatIdempotencyKey('sources.poll', [
      source.id,
      String(source.next_poll_at),
    ]);

    if (ownershipEnabled) {
      // OWNED PATH (readable exact schema 4): creation + reservation +
      // terminal remediation are ONE atomic D1 batch; the CURRENT-TIME
      // hold and the durable owner become visible together.
      const outcome = await schedulePollWindowOwned(
        executor,
        {
          sourceId: source.id,
          scheduledForMs: source.next_poll_at,
          idempotencyKey,
          canonicalPayloadJson: canonicalizeJson({
            sourceId: source.id,
            scheduledForMs: source.next_poll_at,
          }),
          jobId: (deps.idGenerator ?? cryptoIdGenerator).newId(),
          priority: 40,
          maxAttempts: 3,
          nowMs,
        },
        source.interval_seconds,
      );
      logSchedulingOutcome(logger, outcome);
      if (outcome.kind === 'scheduled' || outcome.kind === 'inserted_unreserved') {
        jobsCreated += 1;
      }
      continue;
    }

    // Legacy schema-3 path (ONLY a readable exact v3 reaches this point;
    // accepted; byte-identical): durable job FIRST (deterministic window
    // key), then the guarded marker-CAS reservation.
    const created = await engine.createDurableJob({
      type: 'sources.fetch_poll',
      idempotencyKey,
      payload: { sourceId: source.id, scheduledForMs: source.next_poll_at },
      priority: 40,
      maxAttempts: 3,
      aggregateType: 'source',
      aggregateId: source.id,
    });
    if (created.kind === 'created') {
      jobsCreated += 1;
    }

    // Atomic reservation (guarded advance to the hold window).
    const reservation = await reserveSourcePoll(executor, {
      sourceId: source.id,
      scheduledForMs: source.next_poll_at,
      nowMs,
    });
    void reservation; // not_owner: another scheduler won; job fencing absorbs
  }

  logger?.debug('ingestion.schedule.pass', {
    due: due.length,
    jobsCreated,
    blockedSkipped,
    seeded,
    capability: capability.kind,
  });
  return { kind: 'scheduled', jobsCreated, blockedSkipped, seeded };
}

/**
 * R09: honest, stable observability for every owned-scheduling outcome
 * class. Codes and counts only — never payloads, URLs or error text.
 */
function logSchedulingOutcome(
  logger: Logger | undefined,
  outcome: SchedulePollWindowOutcome,
): void {
  switch (outcome.kind) {
    case 'scheduled':
      logger?.debug('ingestion.schedule.owned_window', {
        jobId: outcome.jobId,
      });
      break;
    case 'inserted_unreserved':
      // Disclosed per the accepted design: the marker moved between the
      // scan and the batch; the pending job is harmless (claim-time
      // acquisition refuses a superseded window) and self-heals.
      logger?.debug('ingestion.schedule.inserted_unreserved', {
        jobId: outcome.jobId,
      });
      break;
    case 'window_terminal_skipped':
      logger?.debug('ingestion.schedule.window_terminal_skipped', {
        terminalJobId: outcome.terminalJobId,
      });
      break;
    case 'outstanding_job_owns_window':
      logger?.debug('ingestion.schedule.outstanding_owns_window', {
        jobId: outcome.jobId,
      });
      break;
    case 'outstanding_elsewhere':
      logger?.debug('ingestion.schedule.outstanding_elsewhere', {
        jobId: outcome.jobId,
      });
      break;
    case 'marker_moved':
      logger?.debug('ingestion.schedule.marker_moved');
      break;
    case 'foreign_window_job':
      logger?.warn('ingestion.schedule.foreign_window_job', {
        foreignJobId: outcome.foreignJobId,
      });
      break;
  }
}
