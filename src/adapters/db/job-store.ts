/**
 * Durable job store on the `jobs` table (Phase 3 — ADR-0036).
 *
 * ALL job SQL lives in this adapter (ADR-0022 typed boundary). The store
 * implements the lifecycle fixed by ADR-0036 §1:
 *
 * - `createJob` is IDEMPOTENT under races: the UNIQUE `idempotency_key`
 *   admits exactly one row; a lost insert resolves the existing row and
 *   compares type + canonical payload — compatible requests observe the
 *   existing job, INCOMPATIBLE requests are a `conflict` (never silently
 *   overwritten).
 * - `claimJob` is ONE atomic compare-and-set per resolution pass: the claim
 *   precondition (dispatchable status, `run_after <= now`, lease expired or
 *   absent) plus the observed `attempts` guard means EXACTLY ONE concurrent
 *   caller wins; the winner's awarded execution generation is
 *   `attempts + 1` (the guard matched that exact row state atomically).
 *   A CLAIMED row whose lease has EXPIRED is atomically reclaimable by the
 *   next delivery (stale-owner recovery — mirrors ADR-0030), so a Worker
 *   that died after claiming is recovered without waiting for cron; an
 *   UNEXPIRED lease is never stolen (`active_elsewhere`). Losers re-read
 *   and resolve against the winner's state — ADR-0030's bounded-resolution
 *   pattern.
 * - Every owner-dependent mutation (complete / retry / dead-letter) is
 *   FENCED by the owned generation (`status='claimed' AND attempts=?`); a
 *   stale owner always receives `false` and can never mutate a newer
 *   owner's claim. Terminal rows are never executable; an UNEXPIRED lease is
 *   never stolen (`lease_until <= now` is the reclaim boundary — exact
 *   expiry is stale, mirroring ADR-0030).
 * - The ATTEMPT BUDGET is enforced AT the atomic claim/recovery boundary
 *   (ADR-0037): a row whose `attempts` already equal `max_attempts` is never
 *   granted another execution generation. The last granted generation may
 *   have crashed before persisting an outcome (the crash window) — the only
 *   safe transition is the terminal `dead_letter`, persisted by ONE guarded
 *   UPDATE before any acknowledgement, by both the delivery-time claim
 *   (`claimJob`) and the cron recovery pass (`reclaimExpiredClaims`).
 * - `poisonJob` dead-letters an UNCLAIMED dispatchable row (unregistered
 *   type / corrupt payload) guarded by the claimable statuses — fail-safe
 *   poison handling without burning a claim generation.
 * - DLQ reconciliation: `dlq_delivered_at IS NULL` scans (migration 0003)
 *   find dead-letter rows whose safe reference was never confirmed
 *   delivered; the guarded mark admits duplicate sends only within the
 *   crash window between send and mark (at-least-once, safe — ADR-0036 §4).
 *
 * Clock units: epoch milliseconds. Time is injected by callers (no
 * wall-clock reads here). Observability: this module never logs SQL text,
 * parameters, or rows (ADR-0022).
 */
import type { DbExecutor } from './db-executor';
import { isAppError } from '../../shared/errors/app-error';
import type { JobStatus } from '../../domain/jobs/job-types';

/**
 * Full durable row shape (migration 0001 columns + 0003 dlq_delivered_at).
 *
 * Deliberately NOT the 0014 resurrection counters: the generic job paths
 * (create/claim/read) run against pre-14 fixtures too (lab/legacy/round19
 * plans), and nothing on those paths reads the counters — the resurrection
 * feature reads them through its own queries below, which run only on a
 * migrated (v14) database. Keeping them out of the generic shape keeps
 * every pre-14 suite green without weakening the feature.
 */
export interface JobRow {
  readonly id: string;
  readonly type: string;
  readonly aggregate_type: string | null;
  readonly aggregate_id: string | null;
  readonly status: string;
  readonly priority: number;
  readonly run_after: number;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly lease_until: number | null;
  readonly idempotency_key: string;
  readonly payload_json: string;
  readonly last_error: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly dlq_delivered_at: number | null;
}

const JOB_COLUMNS = `id, type, aggregate_type, aggregate_id, status, priority,
  run_after, attempts, max_attempts, lease_until, idempotency_key,
  payload_json, last_error, created_at, updated_at, dlq_delivered_at`;

/**
 * Bounded resolution loop for claim races (ADR-0030 pattern): a lost race
 * re-reads the winner's state; a healthy schema stabilizes after one
 * iteration. The bound exists so a pathological livelock fails loud instead
 * of hanging.
 */
const CLAIM_RESOLUTION_MAX_ATTEMPTS = 4;

/** Lease duration for claimed jobs (ADR-0036 §1): 2 minutes. */
export const JOB_CLAIM_LEASE_MS = 2 * 60 * 1000;

/** Outcome of an atomic claim attempt (ADR-0036 §4 decision table inputs). */
export type JobClaimOutcome =
  | { readonly kind: 'claimed'; readonly generation: number; readonly payloadJson: string }
  | { readonly kind: 'job_missing' }
  | { readonly kind: 'duplicate_completed' }
  | { readonly kind: 'dead_lettered' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'reserved_failed' }
  | { readonly kind: 'not_due'; readonly runAfterMs: number }
  | { readonly kind: 'active_elsewhere' }
  /**
   * The attempt budget was spent and the row transitioned to terminal
   * `dead_letter` AT the claim boundary (ADR-0037) — no execution was
   * awarded. The caller may acknowledge AFTER this durable write.
   */
  | { readonly kind: 'budget_exhausted' };

/** Input for idempotent creation (already validated by the engine). */
export interface CreateJobRowInput {
  readonly id: string;
  readonly type: string;
  readonly idempotencyKey: string;
  readonly canonicalPayloadJson: string;
  readonly priority: number;
  readonly runAfterMs: number;
  readonly maxAttempts: number;
  readonly aggregateType?: string;
  readonly aggregateId?: string;
}

export type CreateJobResult =
  | { readonly kind: 'created'; readonly jobId: string }
  | { readonly kind: 'existing'; readonly jobId: string }
  | { readonly kind: 'conflict'; readonly jobId: string };

/**
 * Idempotently insert a durable job. On unique-constraint loss the existing
 * row is resolved: same type AND same canonical payload → `existing`;
 * otherwise `conflict` (the existing job is authoritative — ADR-0036 §2).
 */
export async function createJob(
  executor: DbExecutor,
  input: CreateJobRowInput,
  nowMs: number,
): Promise<CreateJobResult> {
  try {
    // No resurrect_count / resurrected_at_ms here on purpose: on v14 the
    // column DEFAULTs (0 / NULL) insert the same values, and omitting them
    // keeps job creation working on pre-14 fixtures (see JobRow above).
    await executor.run({
      sql: `INSERT INTO jobs
              (id, type, aggregate_type, aggregate_id, status, priority, run_after,
               attempts, max_attempts, lease_until, idempotency_key, payload_json,
               last_error, created_at, updated_at, dlq_delivered_at)
            VALUES (?, ?, ?, ?, 'pending', ?, ?, 0, ?, NULL, ?, ?, NULL, ?, ?, NULL)`,
      params: [
        input.id,
        input.type,
        input.aggregateType ?? null,
        input.aggregateId ?? null,
        input.priority,
        input.runAfterMs,
        input.maxAttempts,
        input.idempotencyKey,
        input.canonicalPayloadJson,
        nowMs,
        nowMs,
      ],
    });
    return { kind: 'created', jobId: input.id };
  } catch (error) {
    if (!(isAppError(error) && error.code === 'db_constraint_violation')) {
      throw error;
    }
    const existing = await executor.first<Pick<JobRow, 'id' | 'type' | 'payload_json'>>({
      sql: `SELECT id, type, payload_json FROM jobs WHERE idempotency_key = ?`,
      params: [input.idempotencyKey],
    });
    if (existing === null) {
      // Unreachable on a healthy schema: the constraint implies the row
      // exists. Fail loud rather than inventing a state.
      throw error;
    }
    const compatible =
      existing.type === input.type && existing.payload_json === input.canonicalPayloadJson;
    return compatible
      ? { kind: 'existing', jobId: existing.id }
      : { kind: 'conflict', jobId: existing.id };
  }
}

/** Fetch one durable job row (or null). */
export async function findJobById(executor: DbExecutor, jobId: string): Promise<JobRow | null> {
  return executor.first<JobRow>({
    sql: `SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`,
    params: [jobId],
  });
}

/**
 * Atomically claim a job (ADR-0036 §1). Exactly one concurrent caller wins;
 * the awarded generation is the incremented `attempts`. The CAS guard uses
 * the previously observed `attempts` so a lost race can never award a
 * generation it did not observe.
 */
export async function claimJob(
  executor: DbExecutor,
  jobId: string,
  nowMs: number,
  leaseMs: number = JOB_CLAIM_LEASE_MS,
): Promise<JobClaimOutcome> {
  for (let pass = 0; pass < CLAIM_RESOLUTION_MAX_ATTEMPTS; pass++) {
    const row = await executor.first<JobRow>({
      sql: `SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`,
      params: [jobId],
    });
    if (row === null) {
      return { kind: 'job_missing' };
    }
    if (row.status === 'succeeded') {
      return { kind: 'duplicate_completed' };
    }
    if (row.status === 'dead_letter') {
      return { kind: 'dead_lettered' };
    }
    if (row.status === 'cancelled') {
      return { kind: 'cancelled' };
    }
    if (row.status === 'failed') {
      // RESERVED status (ADR-0036 §1): never written by the Phase 3 engine;
      // non-executable, acknowledged without a hot loop.
      return { kind: 'reserved_failed' };
    }
    if (row.run_after > nowMs) {
      return { kind: 'not_due', runAfterMs: row.run_after };
    }
    if (row.status === 'claimed' && row.lease_until !== null && row.lease_until > nowMs) {
      // An UNEXPIRED lease is honored — never stolen (ADR-0036 §1).
      return { kind: 'active_elsewhere' };
    }
    // Attempt-budget enforcement AT the atomic claim boundary (ADR-0037):
    // the row is otherwise claimable here (dispatchable status, or claimed
    // with an expired/absent lease), but its budget is spent — the granted
    // generation died before persisting an outcome (crash window), or the
    // row was left dispatchable with a spent budget. NO further execution
    // may be awarded: the only safe transition is the terminal
    // `dead_letter`, persisted by ONE guarded UPDATE fenced by the exact
    // observed state. Its predicates are mutually exclusive with the claim
    // CAS below (`attempts >= max_attempts` vs `attempts < max_attempts`),
    // so no concurrent winner can flip between them. The caller may
    // acknowledge only AFTER this durable write (persist-before-ack).
    if (row.attempts >= row.max_attempts) {
      const deadLettered =
        row.status === 'claimed'
          ? await executor.run({
              sql: `UPDATE jobs
                    SET status = 'dead_letter', last_error = ?, lease_until = NULL,
                        dlq_delivered_at = NULL, updated_at = ?
                    WHERE id = ? AND status = 'claimed' AND attempts = ?
                      AND attempts >= max_attempts
                      AND (lease_until IS NULL OR lease_until <= ?)`,
              params: ['job_exhausted', nowMs, jobId, row.attempts, nowMs],
            })
          : await executor.run({
              sql: `UPDATE jobs
                    SET status = 'dead_letter', last_error = ?, lease_until = NULL,
                        dlq_delivered_at = NULL, updated_at = ?
                    WHERE id = ? AND status IN ('pending', 'queued', 'retry_wait')
                      AND attempts = ? AND attempts >= max_attempts`,
              params: ['job_exhausted', nowMs, jobId, row.attempts],
            });
      if (deadLettered.changes > 0) {
        return { kind: 'budget_exhausted' };
      }
      // Lost the guarded transition (a concurrent writer moved the row):
      // re-read and resolve against the winner's fresh state.
      continue;
    }
    // CAS claim (ADR-0036 §1; stale-reclaim mirrors ADR-0030): the winner
    // must observe due-ness, the observed generation, a REMAINING attempt
    // budget (redundant with the boundary check — the atomic statement
    // itself can never over-grant), AND either a dispatchable status or an
    // EXPIRED lease on a claimed row (a stale owner's claim is atomically
    // reclaimable by delivery — exactly one caller matches; an unexpired
    // lease can never be stolen).
    const won = await executor.run({
      sql: `UPDATE jobs
            SET status = 'claimed', lease_until = ?, attempts = attempts + 1, updated_at = ?
            WHERE id = ?
              AND run_after <= ?
              AND attempts = ?
              AND attempts < max_attempts
              AND (
                status IN ('pending', 'queued', 'retry_wait')
                OR (status = 'claimed' AND (lease_until IS NULL OR lease_until <= ?))
              )`,
      params: [nowMs + leaseMs, nowMs, jobId, nowMs, row.attempts, nowMs],
    });
    if (won.changes > 0) {
      return {
        kind: 'claimed',
        generation: row.attempts + 1,
        payloadJson: row.payload_json,
      };
    }
    // Lost the race: the winner's fresh state resolves on the next pass.
  }
  throw new Error('jobs claim state did not stabilize');
}

/**
 * Fenced terminal transition to `succeeded`. Returns false when the row is
 * missing, no longer claimed, or owned by a newer generation (the caller
 * must NOT acknowledge success in that case).
 */
export async function completeJob(
  executor: DbExecutor,
  jobId: string,
  expectedGeneration: number,
  nowMs: number,
): Promise<boolean> {
  const result = await executor.run({
    sql: `UPDATE jobs
          SET status = 'succeeded', lease_until = NULL, last_error = NULL, updated_at = ?
          WHERE id = ? AND status = 'claimed' AND attempts = ?`,
    params: [nowMs, jobId, expectedGeneration],
  });
  return result.changes > 0;
}

/**
 * Fenced transition to `retry_wait` with a durable `run_after` schedule
 * (D1 is the single scheduling authority — ADR-0036 §4). Returns false when
 * the fence was lost; the caller must not ack a schedule that was not
 * persisted.
 */
export async function markJobRetryWait(
  executor: DbExecutor,
  jobId: string,
  expectedGeneration: number,
  runAfterMs: number,
  errorCode: string,
  nowMs: number,
): Promise<boolean> {
  const result = await executor.run({
    // Phase 93: a paced deferral ran no provider call (handlers use
    // the code only then, so no ai_runs id is reused) — refund the
    // claim attempt or three paced wakes would dead-letter the job.
    sql: `UPDATE jobs
          SET status = 'retry_wait', run_after = ?, last_error = ?, lease_until = NULL, updated_at = ?,
                attempts = attempts - ?
          WHERE id = ? AND status = 'claimed' AND attempts = ?`,
    params: [
      runAfterMs,
      errorCode,
      nowMs,
      errorCode === 'job_budget_paced' ? 1 : 0,
      jobId,
      expectedGeneration,
    ],
  });
  return result.changes > 0;
}

/**
 * Fenced transition to terminal `dead_letter`, resetting `dlq_delivered_at`
 * so the reconciliation scan delivers the safe reference. When
 * `expectedGeneration` is null the transition targets an UNCLAIMED
 * dispatchable row (poison handling — ADR-0036 §4) and is guarded by the
 * claimable statuses instead of the generation fence.
 */
export async function markJobDeadLetter(
  executor: DbExecutor,
  jobId: string,
  expectedGeneration: number | null,
  errorCode: string,
  nowMs: number,
): Promise<boolean> {
  if (expectedGeneration !== null) {
    const result = await executor.run({
      sql: `UPDATE jobs
            SET status = 'dead_letter', last_error = ?, lease_until = NULL,
                dlq_delivered_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'claimed' AND attempts = ?`,
      params: [errorCode, nowMs, jobId, expectedGeneration],
    });
    return result.changes > 0;
  }
  const poison = await executor.run({
    sql: `UPDATE jobs
          SET status = 'dead_letter', last_error = ?, lease_until = NULL,
              dlq_delivered_at = NULL, updated_at = ?
          WHERE id = ? AND status IN ('pending', 'queued', 'retry_wait')`,
    params: [errorCode, nowMs, jobId],
  });
  return poison.changes > 0;
}

/**
 * Dispatch marker after the queue ACCEPTED a reference. Guarded by the
 * dispatchable statuses: a concurrent claim/terminal transition makes the
 * marker a no-op (the marker is never authoritative — ADR-0036 §3).
 */
export async function markJobQueued(
  executor: DbExecutor,
  jobId: string,
  nowMs: number,
): Promise<boolean> {
  const result = await executor.run({
    sql: `UPDATE jobs SET status = 'queued', updated_at = ?
          WHERE id = ? AND status IN ('pending', 'retry_wait', 'queued')`,
    params: [nowMs, jobId],
  });
  return result.changes > 0;
}

/**
 * Composable SQL fragment excluding policy-paused types from a bounded scan
 * (Round 1.6 ADR-0040 — dispatch/recovery fairness). An empty exclusion
 * list emits NOTHING: the accepted scan SQL stays byte-identical.
 */
function excludedTypeClause(excludedTypes: readonly string[]): {
  readonly clause: string;
  readonly params: readonly string[];
} {
  if (excludedTypes.length === 0) {
    return { clause: '', params: [] };
  }
  const placeholders = excludedTypes.map(() => '?').join(', ');
  return { clause: ` AND type NOT IN (${placeholders})`, params: [...excludedTypes] };
}

/**
 * Due dispatchable rows (`run_after <= now`), deterministic order, bounded.
 * `excludedTypes` (policy-paused types, ADR-0040) is filtered IN SQL so a
 * paused row can NEVER consume a dispatch scan slot — with no exclusions
 * the query is byte-identical to the accepted scan.
 */
export async function scanDueJobs(
  executor: DbExecutor,
  nowMs: number,
  limit: number,
  excludedTypes: readonly string[] = [],
): Promise<readonly JobRow[]> {
  const { clause, params } = excludedTypeClause(excludedTypes);
  const result = await executor.query<JobRow>({
    sql: `SELECT ${JOB_COLUMNS} FROM jobs
          WHERE status IN ('pending', 'retry_wait') AND run_after <= ?${clause}
          ORDER BY priority DESC, run_after ASC, id ASC
          LIMIT ?`,
    params: [nowMs, ...params, limit],
  });
  return result.rows;
}

/**
 * Stranded `queued` rows whose dispatch never settled within the grace
 * window (ADR-0036 §3: a queued marker alone cannot strand work).
 * `excludedTypes` (policy-paused types, ADR-0040) is filtered IN SQL — a
 * paused row never consumes a stranded scan slot nor re-dispatches while
 * its gate is off; with no exclusions the query is byte-identical.
 */
export async function scanStrandedQueuedJobs(
  executor: DbExecutor,
  graceCutoffMs: number,
  limit: number,
  excludedTypes: readonly string[] = [],
): Promise<readonly JobRow[]> {
  const { clause, params } = excludedTypeClause(excludedTypes);
  const result = await executor.query<JobRow>({
    sql: `SELECT ${JOB_COLUMNS} FROM jobs
          WHERE status = 'queued' AND updated_at <= ?${clause}
          ORDER BY priority DESC, run_after ASC, id ASC
          LIMIT ?`,
    params: [graceCutoffMs, ...params, limit],
  });
  return result.rows;
}

/** Result of one bounded expired-lease recovery pass. */
export interface ReclaimExpiredResult {
  /** Rows moved back to `queued` for re-dispatch (attempt budget intact). */
  readonly reclaimed: number;
  /**
   * Rows whose attempt budget was spent and which transitioned to terminal
   * `dead_letter` AT the recovery boundary (ADR-0037) — the crashed
   * generation is never re-executed.
   */
  readonly exhaustedToDeadLetter: number;
}

/**
 * Reclaim expired claimed leases (bounded). `excludedTypes` (policy-paused
 * types, ADR-0040) is resolved BEFORE any candidate is selected: paused
 * expired claims are excluded from the active page IN SQL — they are
 * neither requeued nor dead-lettered while their gate is off (dormant: the
 * row, its attempts and its exhaustion information stay exactly as they
 * are) and they never consume an active recovery scan slot. With no
 * exclusions the selection is byte-identical to the accepted scan.
 *
 * Each selected row takes exactly one of two MUTUALLY EXCLUSIVE guarded
 * transitions (ADR-0037):
 * - budget spent (`attempts >= max_attempts`): the crashed generation can
 *   never be re-executed — the row dead-letters AT the recovery boundary;
 * - budget intact: the row moves back to `queued` for the bounded dispatch
 *   scan. Attempts are NOT incremented (they count execution generations,
 *   not recoveries).
 */
export async function reclaimExpiredClaims(
  executor: DbExecutor,
  nowMs: number,
  limit: number,
  excludedTypes: readonly string[] = [],
): Promise<ReclaimExpiredResult> {
  const { clause, params } = excludedTypeClause(excludedTypes);
  const expired = await executor.query<Pick<JobRow, 'id' | 'attempts' | 'max_attempts'>>({
    sql: `SELECT id, attempts, max_attempts FROM jobs
          WHERE status = 'claimed' AND lease_until IS NOT NULL AND lease_until <= ?${clause}
          ORDER BY lease_until ASC, id ASC
          LIMIT ?`,
    params: [nowMs, ...params, limit],
  });
  let reclaimed = 0;
  let exhaustedToDeadLetter = 0;
  for (const row of expired.rows) {
    if (row.attempts >= row.max_attempts) {
      const deadLettered = await executor.run({
        sql: `UPDATE jobs
              SET status = 'dead_letter', last_error = ?, lease_until = NULL,
                  dlq_delivered_at = NULL, updated_at = ?
              WHERE id = ? AND status = 'claimed'
                AND lease_until IS NOT NULL AND lease_until <= ?
                AND attempts >= max_attempts`,
        params: ['job_exhausted', nowMs, row.id, nowMs],
      });
      if (deadLettered.changes > 0) {
        exhaustedToDeadLetter += 1;
      }
      continue;
    }
    const result = await executor.run({
      sql: `UPDATE jobs SET status = 'queued', lease_until = NULL, updated_at = ?
            WHERE id = ? AND status = 'claimed'
              AND lease_until IS NOT NULL AND lease_until <= ?
              AND attempts < max_attempts`,
      params: [nowMs, row.id, nowMs],
    });
    reclaimed += result.changes > 0 ? 1 : 0;
  }
  return { reclaimed, exhaustedToDeadLetter };
}

/**
 * Observability COUNT aggregate (ADR-0040; physical rows scanned are NOT
 * bounded by the single result row): how many expired claimed rows
 * of the POLICY-PAUSED types exist right now. Reported by the dispatch pass
 * — deliberately NOT selected, NOT mutated, and NEVER counted against the
 * active recovery page. Returns 0 without exclusions (no query at all).
 */
export async function countPolicyPausedExpiredClaims(
  executor: DbExecutor,
  nowMs: number,
  excludedTypes: readonly string[],
): Promise<number> {
  if (excludedTypes.length === 0) {
    return 0;
  }
  const placeholders = excludedTypes.map(() => '?').join(', ');
  const row = await executor.first<{ n: number }>({
    sql: `SELECT COUNT(*) AS n FROM jobs
          WHERE status = 'claimed' AND lease_until IS NOT NULL AND lease_until <= ?
            AND type IN (${placeholders})`,
    params: [nowMs, ...excludedTypes],
  });
  return row?.n ?? 0;
}

/**
 * Observability COUNT aggregate (ADR-0040; physical rows scanned are NOT
 * bounded by the single result row): how many POLICY-PAUSED rows
 * are currently due (`pending`/`retry_wait`, `run_after <= now`). Reported
 * by the dispatch pass — never dispatched, never modified, never counted
 * against the dispatch scan. Returns 0 without exclusions (no query).
 */
export async function countPolicyPausedDue(
  executor: DbExecutor,
  nowMs: number,
  excludedTypes: readonly string[],
): Promise<number> {
  if (excludedTypes.length === 0) {
    return 0;
  }
  const placeholders = excludedTypes.map(() => '?').join(', ');
  const row = await executor.first<{ n: number }>({
    sql: `SELECT COUNT(*) AS n FROM jobs
          WHERE status IN ('pending', 'retry_wait') AND run_after <= ?
            AND type IN (${placeholders})`,
    params: [nowMs, ...excludedTypes],
  });
  return row?.n ?? 0;
}

/** Dead-letter rows whose safe DLQ reference was never confirmed delivered. */
export async function scanPendingDlqDeliveries(
  executor: DbExecutor,
  limit: number,
): Promise<readonly JobRow[]> {
  const result = await executor.query<JobRow>({
    sql: `SELECT ${JOB_COLUMNS} FROM jobs
          WHERE status = 'dead_letter' AND dlq_delivered_at IS NULL
          ORDER BY updated_at ASC, id ASC
          LIMIT ?`,
    params: [limit],
  });
  return result.rows;
}

/**
 * Mark a dead-letter row's DLQ reference as delivered. Guarded by
 * `status='dead_letter' AND dlq_delivered_at IS NULL`: exactly one
 * reconciliation pass confirms a given delivery; a crash between the DLQ
 * send and this mark produces one duplicate reference later (at-least-once,
 * safe — ADR-0036 §4).
 */
export async function markDlqDelivered(
  executor: DbExecutor,
  jobId: string,
  deliveredAtMs: number,
): Promise<boolean> {
  const result = await executor.run({
    sql: `UPDATE jobs SET dlq_delivered_at = ?
          WHERE id = ? AND status = 'dead_letter' AND dlq_delivered_at IS NULL`,
    params: [deliveredAtMs, jobId],
  });
  return result.changes > 0;
}

/** One dead-lettered prepare-draft job + its stranded source item (ADR-0088 §1). */
export interface ResurrectableDeadLetterRow {
  readonly job_id: string;
  readonly item_id: string;
  readonly source_id: string;
  readonly trust_tier: number;
  readonly title: string;
  readonly body_excerpt: string | null;
  readonly published_at_ms: number;
  readonly resurrect_count: number;
  /** Phase 66 order 6 — the provider filter's photo signal (see FreshSourceItemRow). */
  readonly has_photo: number;
  /** Phase 66 order 6 — the source's raw config_json. */
  readonly config_json: string | null;
  readonly canonical_url: string | null;
  readonly raw_json: string | null;
}

/**
 * ADR-0088 §1 — the resurrection candidate scan: dead-lettered
 * `editorial.prepare_draft` jobs (`job_exhausted`) whose item is still
 * stranded (`queued`) and still fresh (published within `maxAgeMs`),
 * under the per-row resurrection cap. ONE indexed query (the join rides
 * `idx_jobs_aggregate`); oldest first = closest to expiry first.
 * Undated items (`published_at IS NULL`) never qualify — undated news
 * cannot prove freshness (same fail-closed rule as `draft-freshness`).
 */
export async function scanResurrectableDeadLetters(
  executor: DbExecutor,
  input: {
    readonly nowMs: number;
    readonly maxAgeMs: number;
    readonly maxResurrections: number;
    readonly limit: number;
  },
): Promise<readonly ResurrectableDeadLetterRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(input.limit)));
  // ADR-0088 amendment 2026-12-05 (PR #61): NEWEST first. The old
  // oldest-first order filled the 25-row pool with 44–48h items that
  // passed this scan and then died at the draft stage's 48h gate
  // (measured Dec 5: three 18:00 resurrections rejected 10/25/40 min
  // later) — the allowance burned on doomed rows while the freshest
  // stranded items sat at the back of the queue. The pool is now the
  // freshest items (most life left for the draft → gate → send chain);
  // the top-selection's oldest-first-within-tier still applies inside
  // the pool, so the closest-to-expiry of the SAFE items goes first.
  const result = await executor.query<ResurrectableDeadLetterRow>({
    sql: `SELECT j.id AS job_id, si.id AS item_id, si.source_id AS source_id,
                 s.trust_tier AS trust_tier, si.title AS title,
                 si.body_excerpt AS body_excerpt,
                 si.published_at AS published_at_ms,
                 j.resurrect_count AS resurrect_count,
                 CASE WHEN EXISTS (
                   SELECT 1 FROM media_assets ma
                    WHERE ma.source_item_id = si.id
                      AND ma.status IN ('validated', 'selected', 'uploaded')
                      AND ma.rights_status <> 'blocked'
                 ) THEN 1 ELSE 0 END AS has_photo,
                 s.config_json AS config_json, si.canonical_url, si.raw_json
            FROM jobs j
            JOIN source_items si ON si.id = j.aggregate_id
            JOIN sources s ON s.id = si.source_id
           WHERE j.type = 'editorial.prepare_draft'
             AND j.status = 'dead_letter'
             AND j.last_error = 'job_exhausted'
             AND j.resurrect_count < ?
             AND si.processing_status = 'queued'
             AND si.published_at IS NOT NULL
             AND si.published_at > ?
             AND s.approval_policy NOT IN ('signal_only','never_publish')
           ORDER BY si.published_at DESC, si.id ASC
           LIMIT ?`,
    params: [input.maxResurrections, input.nowMs - input.maxAgeMs, limit],
  });
  return result.rows;
}

/** One guarded resurrection (ADR-0088 §1): the row + its write-time fence. */
export interface ResurrectJobInput {
  readonly jobId: string;
  readonly itemId: string;
  /** The observed resurrect_count (the fence: a concurrent writer wins). */
  readonly resurrectCount: number;
  /** Staggered run_after (never a burst). */
  readonly runAfterMs: number;
  /** Freshness floor re-checked INSIDE the UPDATE (no stale resurrection). */
  readonly freshAfterMs: number;
}

/**
 * ADR-0088 §1 — resurrect a batch of dead-lettered rows in ONE atomic
 * D1 batch. Each statement is individually fenced (`status='dead_letter'
 * AND resurrect_count = <observed>` + the freshness EXISTS): a lost
 * fence or an item that aged out between scan and write is a no-op
 * (changes = 0), never a resurrected-stale or double-resurrected row.
 * Payload and idempotency key are NEVER touched. Returns how many rows
 * actually resurrected. A batch failure rolls everything back (the next
 * pass retries honestly).
 */
export async function resurrectJobs(
  executor: DbExecutor,
  input: {
    readonly jobs: readonly ResurrectJobInput[];
    readonly nowMs: number;
  },
): Promise<number> {
  if (input.jobs.length === 0) {
    return 0;
  }
  const metas = await executor.batch(
    input.jobs.map((job) => ({
      sql: `UPDATE jobs
              SET status = 'pending', attempts = 0, run_after = ?,
                  last_error = 'dlq_resurrected', lease_until = NULL,
                  dlq_delivered_at = ?, resurrect_count = resurrect_count + 1,
                  resurrected_at_ms = ?, updated_at = ?
            WHERE id = ? AND status = 'dead_letter' AND resurrect_count = ?
              AND EXISTS (SELECT 1 FROM source_items
                           WHERE id = ? AND published_at > ?)`,
      params: [
        job.runAfterMs,
        input.nowMs,
        input.nowMs,
        input.nowMs,
        job.jobId,
        job.resurrectCount,
        job.itemId,
        job.freshAfterMs,
      ],
    })),
  );
  return metas.reduce((total, meta) => total + (meta.changes ?? 0), 0);
}

/**
 * ADR-0088 §3 — prepare-draft jobs the drain created today (Tehran day,
 * `sinceMs` = `tehranDayStartMs(nowMs)`): one half of the shared daily
 * draft allowance. COUNT aggregate — one result row, never a content read.
 *
 * ADR-0088 amendment (live 2026-12-05, PR #58): dead-lettered rows do
 * NOT count. A dead-lettered job produced no draft and charged 0 AI
 * budget (verified live: 29 dead-lettered jobs created 2026-12-05
 * 00:10–04:40 Tehran, workers-ai requests 0) — yet counting them zeroed
 * the allowance on the DLQ's first live day and froze both the
 * resurrection and the drain. The allowance bounds DRAFTS, and a failure
 * is not a draft; the resurrection's own counters (resurrected-today)
 * still bound the recovery, and the AI headroom gate still bounds real
 * spend.
 */
export async function countPrepareDraftJobsCreatedToday(
  executor: DbExecutor,
  input: { readonly sinceMs: number },
): Promise<number> {
  const row = await executor.first<{ n: number }>({
    sql: `SELECT COUNT(*) AS n FROM jobs
           WHERE type = 'editorial.prepare_draft' AND created_at >= ?
             AND status != 'dead_letter'`,
    params: [input.sinceMs],
  });
  return row?.n ?? 0;
}

/**
 * ADR-0088 §3 — jobs resurrected today (the allowance's other half):
 * rows whose `resurrected_at_ms` falls in the current Tehran day.
 */
export async function countResurrectedJobsToday(
  executor: DbExecutor,
  input: { readonly sinceMs: number },
): Promise<number> {
  const row = await executor.first<{ n: number }>({
    sql: `SELECT COUNT(*) AS n FROM jobs
           WHERE type = 'editorial.prepare_draft'
             AND resurrected_at_ms IS NOT NULL
             AND resurrected_at_ms >= ?`,
    params: [input.sinceMs],
  });
  return row?.n ?? 0;
}

/** Statuses the dispatch scan may observe (diagnostics/tests only). */
export function isDispatchableStatus(
  status: string,
): status is 'pending' | 'queued' | 'retry_wait' {
  return status === 'pending' || status === 'queued' || status === 'retry_wait';
}

export type { JobStatus };
