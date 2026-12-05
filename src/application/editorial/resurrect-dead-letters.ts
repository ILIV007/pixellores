/**
 * The DLQ resurrection pass (ADR-0088 §1–§3): dead-lettered
 * `editorial.prepare_draft` jobs get a FRESH attempt budget — but only
 * through the deterministic intake funnel, only while still fresh, only
 * paced, only bounded, only observably.
 *
 * The pass NEVER touches a job's payload or idempotency key (the
 * `enqueue-prepare-draft` contract: a future drain re-enqueue resolves
 * the SAME row). It NEVER resurrects a row more than
 * `DLQ_MAX_RESURRECTIONS` times (the durable per-row cap, migration
 * 0014). It NEVER drafts what the funnel drops, and NEVER drafts beyond
 * the shared daily draft allowance (§3) or the Workers AI headroom.
 *
 * Ordering in the cron tick (ADR-0088 §1): this pass runs BEFORE
 * `reconcileDeadLetters`, so a row about to be resurrected never gets a
 * pointless DLQ notification; the resurrection also sets
 * `dlq_delivered_at`, marking the DLQ reference consumed-by-resurrection.
 * The pass is independently fail-closed: any exception is logged by the
 * caller and never fails the tick.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  countPrepareDraftJobsCreatedToday,
  countResurrectedJobsToday,
  scanResurrectableDeadLetters,
  resurrectJobs,
} from '../../adapters/db/job-store';
import { listTodayPublished } from '../../adapters/db/publication-outbox-store';
import { readAiBudget } from '../../adapters/db/ai-budget-store';
import { applyIntakeFunnel } from './intake-funnel';
import { selectTopCandidates } from '../../domain/editorial/selection';
import { FRESHNESS_MAX_AGE_MS } from '../../domain/publishing/draft-freshness';
import {
  AI_BUDGET_PRESSURE_RESERVE_UNITS,
  AI_DAILY_REQUEST_ATTEMPT_CAPS,
} from '../../domain/ai/policy';
import { AI_CIRCUIT_BREAKER_COOLDOWN_MS } from '../ai/ai-circuit-breaker';
import { tehranDayStartMs } from '../../shared/time/tehran-day';
import type { Logger } from '../../observability/logger';

/**
 * Durable per-row resurrection cap (ADR-0088 §1, migration 0014): a row
 * dead-lettered twice after resurrection is genuinely stuck (or its
 * item is stale by then) and never resurrects again.
 */
export const DLQ_MAX_RESURRECTIONS = 2;

/** Per-pass resurrection cap (ADR-0088 §3): paced, never a burst. */
export const DLQ_RESURRECT_PER_PASS = 3;

/** Candidate overscan per pass: the funnel selects from this many rows. */
export const DLQ_RESCAN_LIMIT = 25;

/**
 * Shared daily draft allowance (ADR-0088 §3): publish cap 6/day
 * (ADR-0084) + gate-loss margin 4. Counts drain-created prepare-draft
 * jobs today (live drafts only — dead-lettered rows excluded, ADR-0088
 * amendment 2026-12-05) + jobs resurrected today. If the panel cap ever changes,
 * this constant follows it (a follow-up could read the live cap; the
 * cap-binding lives in the scheduler's store and this pass deliberately
 * does not couple to it).
 */
export const DAILY_DRAFT_ALLOWANCE = 10;

/**
 * Pipeline-latency margin (ADR-0088 amendment 2026-12-05, PR #61): the
 * draft stage's 48h gate is evaluated 10–40 min AFTER the resurrection
 * tick — the 15-min run_after stagger (0/15/30) plus ~10 min of job
 * execution + bridge tick (measured live Dec 5: the three 18:00
 * resurrections were gate-rejected 10/25/40 min later, at 48.16/47.93/
 * 48.18h old). Resurrecting at the 48h line spends the allowance on
 * items the gate will reject, so the resurrection threshold is the gate
 * minus this margin (60 min covers the 40-min observed max + slack;
 * if a later tick ever shows a longer latency, this is the one constant
 * to retune). The 48h gate itself is UNCHANGED (owner decision, PR-B #46).
 */
export const DLQ_RESURRECT_PIPELINE_MARGIN_MS = 60 * 60 * 1000;

/**
 * The resurrection freshness window: the 48h gate minus pipeline
 * latency. Used in BOTH the candidate scan and the guarded UPDATE fence
 * so the two can never drift apart.
 */
export const DLQ_RESURRECT_MAX_AGE_MS = FRESHNESS_MAX_AGE_MS - DLQ_RESURRECT_PIPELINE_MARGIN_MS;

export interface ResurrectDeadLettersReport {
  /** Dead-letter rows the scan returned (≤ overscan). */
  readonly scanned: number;
  /** Funnel drops, by stage (ADR-0088 §2). */
  readonly droppedDeal: number;
  readonly droppedEntertainment: number;
  /** Within-set near-dup: loser dropped from selection / newer held. */
  readonly dedupedNearDup: number;
  readonly heldNearDup: number;
  /** The entity lookup hit the phrase cap (dedup ran title-only). */
  readonly entityLookupTruncated: boolean;
  /** Survivors the top-selection picked. */
  readonly selected: number;
  /** Rows the guarded UPDATE actually resurrected. */
  readonly resurrected: number;
  /** Selected rows NOT resurrected: allowance spent / no AI headroom. */
  readonly skippedAllowance: number;
  readonly skippedBudget: number;
  /** Posts already published today (the allowance's context). */
  readonly publishedToday: number;
  /**
   * Allowance left AFTER this pass (the drain's limit input — the cron
   * reads this, never the pre-pass headroom, so the two steps can never
   * double-spend the day).
   */
  readonly allowanceRemainingAfter: number;
}

/**
 * The shared daily headroom, computed ONCE per cron tick and handed to
 * BOTH the resurrection pass and the drain (ADR-0088 §3): one allowance
 * for the whole day, never double-spent.
 */
export interface DailyDraftHeadroom {
  /** Drafts still allowed today (allowance − created − resurrected). */
  readonly allowanceRemaining: number;
  /** Workers AI effective headroom (cap − reserve − used today). */
  readonly workersAiHeadroom: number;
  /** Posts already published today. */
  readonly publishedToday: number;
}

export async function computeDailyDraftHeadroom(input: {
  readonly executor: DbExecutor;
  readonly nowMs: number;
}): Promise<DailyDraftHeadroom> {
  const dayStartMs = tehranDayStartMs(input.nowMs);
  const [createdToday, resurrectedToday, workersAiUsed, published] = await Promise.all([
    countPrepareDraftJobsCreatedToday(input.executor, { sinceMs: dayStartMs }),
    countResurrectedJobsToday(input.executor, { sinceMs: dayStartMs }),
    readAiBudget(input.executor, { provider: 'workers-ai', nowMs: input.nowMs }),
    listTodayPublished(input.executor, {
      fromMs: dayStartMs,
      toMs: input.nowMs,
      limit: 16,
    }),
  ]);
  const allowanceRemaining = Math.max(0, DAILY_DRAFT_ALLOWANCE - createdToday - resurrectedToday);
  const workersAiHeadroom = Math.max(
    0,
    AI_DAILY_REQUEST_ATTEMPT_CAPS['workers-ai'] - AI_BUDGET_PRESSURE_RESERVE_UNITS - workersAiUsed,
  );
  return { allowanceRemaining, workersAiHeadroom, publishedToday: published.length };
}

export async function resurrectDeadLetters(input: {
  readonly executor: DbExecutor;
  readonly nowMs: number;
  readonly headroom: DailyDraftHeadroom;
  readonly limit?: number;
  readonly logger?: Logger;
}): Promise<ResurrectDeadLettersReport> {
  const perPass = Math.max(0, Math.floor(input.limit ?? DLQ_RESURRECT_PER_PASS));
  const report: {
    scanned: number;
    droppedDeal: number;
    droppedEntertainment: number;
    dedupedNearDup: number;
    heldNearDup: number;
    entityLookupTruncated: boolean;
    selected: number;
    resurrected: number;
    skippedAllowance: number;
    skippedBudget: number;
    publishedToday: number;
    allowanceRemainingAfter: number;
  } = {
    scanned: 0,
    droppedDeal: 0,
    droppedEntertainment: 0,
    dedupedNearDup: 0,
    heldNearDup: 0,
    entityLookupTruncated: false,
    selected: 0,
    resurrected: 0,
    skippedAllowance: 0,
    skippedBudget: 0,
    publishedToday: input.headroom.publishedToday,
    allowanceRemainingAfter: input.headroom.allowanceRemaining,
  };
  if (perPass === 0 || input.headroom.allowanceRemaining <= 0) {
    // ADR-0088 amendment: the skip was SILENT on the first live day
    // (2026-12-05 — allowance zeroed by 29 pre-cap dead-lettered jobs,
    // no log line anywhere). Warn so a frozen pass is visible.
    input.logger?.warn('editorial.dlq_skipped_allowance', {
      allowanceRemaining: input.headroom.allowanceRemaining,
      publishedToday: input.headroom.publishedToday,
    });
    return report;
  }
  if (input.headroom.workersAiHeadroom <= 0) {
    input.logger?.warn('editorial.dlq_skipped_budget', {
      workersAiHeadroom: input.headroom.workersAiHeadroom,
    });
    // Nothing to draft with: the jobs would only park on
    // budget_pressure (ADR-0083). Skip honestly, spend nothing.
    report.skippedBudget = perPass;
    return report;
  }

  const rows = await scanResurrectableDeadLetters(input.executor, {
    nowMs: input.nowMs,
    maxAgeMs: DLQ_RESURRECT_MAX_AGE_MS,
    maxResurrections: DLQ_MAX_RESURRECTIONS,
    limit: DLQ_RESCAN_LIMIT,
  });
  report.scanned = rows.length;
  if (rows.length === 0) {
    return report;
  }

  // ---- Stages 1–2 — the shared deterministic intake funnel (topic
  // filter, then within-set near-dup). Drops stay `queued` and age out;
  // held/deduped rows are skipped this pass only, never rejected.
  const funnel = await applyIntakeFunnel({
    executor: input.executor,
    candidates: rows.map((row) => ({
      key: row.job_id,
      sourceId: row.source_id,
      trustTier: row.trust_tier,
      title: row.title,
      excerpt: row.body_excerpt,
      publishedAtMs: row.published_at_ms,
    })),
  });
  report.droppedDeal = funnel.droppedDeal;
  report.droppedEntertainment = funnel.droppedEntertainment;
  report.dedupedNearDup = funnel.dedupedNearDup;
  report.heldNearDup = funnel.heldNearDup;
  report.entityLookupTruncated = funnel.entityLookupTruncated;
  if (funnel.kept.length === 0) {
    return report;
  }

  // ---- Stage 3 — top-selection (tier desc, oldest first, cap 2/source).
  const take = Math.min(perPass, input.headroom.allowanceRemaining);
  const rowByKey = new Map(rows.map((row) => [row.job_id, row]));
  const selected = selectTopCandidates({
    candidates: funnel.kept.map((c) => ({
      id: c.key,
      sourceId: c.sourceId,
      trustTier: c.trustTier,
      publishedAtMs: c.publishedAtMs,
    })),
    limit: take,
  });
  report.selected = selected.length;
  if (selected.length === 0) {
    return report;
  }

  // ---- Guarded resurrection: ONE D1 batch of fenced UPDATEs, run_after
  // staggered by the breaker cooldown (never a burst). Each statement
  // re-checks freshness at write time (a row that aged out between the
  // scan and the write is a no-op, never resurrected stale).
  const resurrected = await resurrectJobs(input.executor, {
    jobs: selected.map((s, index) => {
      const row = rowByKey.get(s.id)!;
      return {
        jobId: row.job_id,
        itemId: row.item_id,
        resurrectCount: row.resurrect_count,
        runAfterMs: input.nowMs + index * AI_CIRCUIT_BREAKER_COOLDOWN_MS,
        freshAfterMs: input.nowMs - DLQ_RESURRECT_MAX_AGE_MS,
      };
    }),
    nowMs: input.nowMs,
  });
  report.resurrected = resurrected;
  report.skippedAllowance = Math.max(0, selected.length - resurrected);
  report.allowanceRemainingAfter = Math.max(0, input.headroom.allowanceRemaining - resurrected);
  input.logger?.info('editorial.dlq_resurrected', {
    scanned: report.scanned,
    droppedDeal: report.droppedDeal,
    droppedEntertainment: report.droppedEntertainment,
    dedupedNearDup: report.dedupedNearDup,
    heldNearDup: report.heldNearDup,
    selected: report.selected,
    resurrected: report.resurrected,
    allowanceRemainingAfter: report.allowanceRemainingAfter,
  });
  return report;
}
