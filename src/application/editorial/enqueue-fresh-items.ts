/**
 * The ingestion→editorial drain (slice 9 — Link 2, the core break from
 * slice 8b).
 *
 * Until this slice the ONLY way an `editorial.prepare_draft` job was
 * created was programmatic (the integration suite and the demo runner):
 * the poll handler committed items and stopped, so ingested items sat in
 * `source_items` forever. This drain is the production trigger: each
 * bounded cron pass claims the freshest still-`new` items and enqueues one
 * prepare-draft job per item through the EXISTING
 * `enqueueEditorialPrepareDraft` boundary (the deterministic
 * (sourceItemId, snapshotHash) job key — a re-enqueue resolves the SAME
 * job row, never a duplicate).
 *
 * BOUNDARIES (the house pattern, kept):
 *  - BOUNDED work only: at most `limit` items per pass (default 10 — the
 *    queue consumer's own max batch size); the next tick picks up the
 *    rest. A flood of fresh items can never create an unbounded job
 *    burst in one pass.
 *  - FRESHEST FIRST (ADR-0100): `listFreshSourceItems` orders by
 *    published_at DESC per source; oldest-first spent Dec 13's neuron
 *    budget on 48h-edge items the bridge then retired as stale.
 *  - CLAIM AFTER ENQUEUE: an item flips `new` → `queued` only after its
 *    job exists (or already existed — the idempotent `existing`
 *    outcome). A crash between the enqueue and the flip is absorbed by
 *    the next tick's `existing` outcome; a `conflict` or `rejected`
 *    outcome leaves the item `new` for a later honest retry — EXCEPT an
 *    `off_topic_discount` rejection (ADR-0086 §8): the item flips
 *    `new` → `rejected` terminally, never re-entering the drain and
 *    never reaching AI.
 *  - GATE: the caller (cron) runs this ONLY while EDITORIAL_ENABLED is
 *    on — the drain never implies the editorial gate itself, and it
 *    never touches AI, budgets, or publishing.
 *
 * Pure composition over the existing boundary + store: no SQL here, no
 * network, no clock side effects beyond the injected nowMs (unused —
 * kept for symmetry with the other cron steps).
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  listFreshSourceItems,
  markSourceItemQueued,
  markSourceItemRejected,
} from '../../adapters/db/editorial-store';
import type { JobsEngine } from '../jobs/engine';
import { enqueueEditorialPrepareDraft } from './enqueue-prepare-draft';
import { applyIntakeFunnel } from './intake-funnel';
import { stampIntakeVerdicts } from '../../adapters/db/intake-verdict-store';
import { selectTopCandidates } from '../../domain/editorial/selection';
import { DRAFT_MAX_AGE_MS } from '../../domain/publishing/draft-freshness';
import { categoriesFromRawJson } from '../../domain/publishing/topic-filter';
import type { Logger } from '../../observability/logger';

/** One pass claims at most this many fresh items (the queue batch size). */
export const FRESH_ITEMS_DRAIN_LIMIT = 10;

/** Overscan per pass: the funnel selects the pass limit from this many rows. */
export const FRESH_ITEMS_DRAIN_OVERSCAN = 25;

export interface EnqueueFreshSourceItemsReport {
  /** Fresh items observed this pass (≤ limit). */
  readonly scanned: number;
  /** Jobs newly created. */
  readonly enqueued: number;
  /** Items whose job already existed (idempotent re-enqueue). */
  readonly alreadyQueued: number;
  /** Items whose enqueue was rejected (missing item — a race). */
  readonly rejected: number;
  /** ADR-0086 §8: items the intake pre-filter rejected as
   * discount/deal/off-topic — terminally `rejected`, zero AI tokens. */
  readonly filteredOffTopic: number;
  /** ADR-0088 §2: TV/film-only items, terminally rejected like deal items. */
  readonly filteredEntertainment: number;
  /** ADR-0088 §2: near-dup-held/deduped items — left `new`, skipped this pass. */
  readonly heldNearDup: number;
  /** Phase 66 order 6: provider-filtered items — left `new`, skipped this pass. */
  readonly filteredProvider: number;
  /** Items whose deterministic job key conflicted (never expected). */
  readonly conflicts: number;
}

export async function enqueueFreshSourceItems(input: {
  readonly executor: DbExecutor;
  readonly engine: JobsEngine;
  readonly limit?: number;
  readonly logger?: Logger;
  readonly nowMs?: number;
}): Promise<EnqueueFreshSourceItemsReport> {
  const passLimit = input.limit ?? FRESH_ITEMS_DRAIN_LIMIT;
  const nowMs = input.nowMs ?? Date.now();
  const fresh = await listFreshSourceItems(input.executor, {
    limit: FRESH_ITEMS_DRAIN_OVERSCAN,
    freshAfterMs: nowMs - DRAFT_MAX_AGE_MS,
  });
  // Stages 1–3 — the shared deterministic intake funnel. Stage-1 drops
  // (deal + entertainment) are terminally rejected below (zero AI);
  // held/deduped/provider-filtered rows stay `new` for a later pass (or age out).
  // Undated items rank LAST (publishedAtMs = MAX_SAFE_INTEGER): an
  // undated item cannot prove freshness, so it never takes an
  // oldest-first slot (the bridge freshness gate refuses it later anyway).
  const funnel = await applyIntakeFunnel({
    executor: input.executor,
    candidates: fresh.map((item) => ({
      key: item.id,
      sourceId: item.source_id,
      trustTier: item.trust_tier,
      title: item.title,
      excerpt: item.body_excerpt,
      publishedAtMs: item.published_at_ms ?? Number.MAX_SAFE_INTEGER,
      hasPhoto: item.has_photo === 1,
      configJson: item.config_json,
      canonicalUrl: item.canonical_url,
      categories: categoriesFromRawJson(item.raw_json),
    })),
    nowMs: input.nowMs,
  });
  // Phase 79 (#58): persist the verdicts this pass reached (change-only,
  // CAS on raw_json). Observability only — a stamp failure never blocks
  // intake, and the next pass re-stamps.
  try {
    const byId = new Map(fresh.map((item) => [item.id, item]));
    await stampIntakeVerdicts(input.executor, {
      atMs: nowMs,
      rows: funnel.verdicts.flatMap(({ key, verdict }) => {
        const item = byId.get(key);
        return item === undefined ? [] : [{ sourceItemId: key, rawJson: item.raw_json, verdict }];
      }),
    });
  } catch {
    input.logger?.warn('editorial.drain.intake_verdict_stamp_failed');
  }
  let enqueued = 0;
  let alreadyQueued = 0;
  let rejected = 0;
  let filteredOffTopic = funnel.droppedDeal;
  let filteredEntertainment = funnel.droppedEntertainment;
  let conflicts = 0;
  for (const itemId of funnel.droppedDealKeys) {
    await markSourceItemRejected(input.executor, { sourceItemId: itemId });
  }
  for (const itemId of funnel.droppedEntertainmentKeys) {
    await markSourceItemRejected(input.executor, { sourceItemId: itemId });
  }
  // Stage 3 — top-selection over the survivors, then the existing
  // enqueue boundary per selected item (unchanged switch below).
  const selected = selectTopCandidates({
    candidates: funnel.kept.map((c) => ({
      id: c.key,
      sourceId: c.sourceId,
      trustTier: c.trustTier,
      publishedAtMs: c.publishedAtMs,
      lane: c.editorial?.lane,
      score: c.editorial?.score,
    })),
    limit: passLimit,
  });
  const selectedKeys = new Set(selected.map((s) => s.id));
  for (const item of fresh) {
    if (!selectedKeys.has(item.id)) {
      continue;
    }
    const outcome = await enqueueEditorialPrepareDraft({
      engine: input.engine,
      executor: input.executor,
      sourceItemId: item.id,
    });
    switch (outcome.kind) {
      case 'created':
        enqueued += 1;
        await markSourceItemQueued(input.executor, { sourceItemId: item.id });
        break;
      case 'existing':
        alreadyQueued += 1;
        await markSourceItemQueued(input.executor, { sourceItemId: item.id });
        break;
      case 'conflict':
        conflicts += 1;
        input.logger?.warn('editorial.drain.enqueue_conflict');
        break;
      case 'rejected':
        // A race (the item changed under us) or a second pre-filter
        // verdict at the boundary: the item stays `new` for a later
        // honest retry — EXCEPT the boundary's own off-topic verdict,
        // which is terminal (same rule as before this change).
        if (
          outcome.reason === 'off_topic_discount' ||
          outcome.reason === 'off_topic_entertainment' ||
          outcome.reason === 'trailer_video_missing'
        ) {
          await markSourceItemRejected(input.executor, { sourceItemId: item.id });
          if (outcome.reason === 'off_topic_discount') filteredOffTopic += 1;
          else if (outcome.reason === 'trailer_video_missing') rejected += 1;
          else filteredEntertainment += 1;
          break;
        }
        rejected += 1;
        input.logger?.warn('editorial.drain.enqueue_rejected', {
          reason: outcome.reason,
        });
        break;
    }
  }
  return {
    scanned: fresh.length,
    enqueued,
    alreadyQueued,
    rejected,
    filteredOffTopic,
    filteredEntertainment,
    heldNearDup: funnel.heldNearDup + funnel.dedupedNearDup,
    filteredProvider: funnel.filteredProvider,
    conflicts,
  };
}
