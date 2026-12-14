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
import { stampIntakeVerdicts } from '../../adapters/db/intake-verdict-store';
import { selectTopCandidates } from '../../domain/editorial/selection';
import {
  DRAFT_MAX_AGE_MS,
  DRAFT_PIPELINE_MARGIN_MS,
} from '../../domain/publishing/draft-freshness';
import { categoriesFromRawJson } from '../../domain/publishing/topic-filter';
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
 *
 * ADR-0092 §1 (Phase 63): the allowance is SPLIT into two independent
 * shares — see `splitDraftAllowance`. The Dec 6 live stall: the DLQ
 * resurrection resurrected 10 jobs (3 thin drafts refused, 7
 * dead-lettered again) and consumed the WHOLE shared allowance, so
 * the drain was skipped and 9 fresh items (4 gematsu + 2 Fortnite)
 * got no draft job at all. Recovery must never starve fresh news.
 */
export const DAILY_DRAFT_ALLOWANCE = 10;

/**
 * ADR-0092 §3 — the draft-allowance margin over the publish cap: the
 * allowance funds the cap's posts PLUS the drafts the gate rejects
 * (thin/off-topic) before one publishes. The cron derives the live
 * allowance as `effectiveCap + DAILY_DRAFT_ALLOWANCE_MARGIN`, so an
 * AUTO cap of 12 funds 16 draft attempts (the old fixed 6 + 4 = 10
 * is the same rule, unchanged).
 */
export const DAILY_DRAFT_ALLOWANCE_MARGIN = 4;

/**
 * ADR-0092 §1 — the allowance split. Fresh items (the drain) take the
 * larger share (ceil) because they are the channel's news; recovery
 * (the DLQ) takes the smaller share (floor) because it re-tries
 * already-failed items. The two shares are INDEPENDENT: a resurrection
 * can never spend the drain's share, and a drain burst can never spend
 * the resurrection's. With the default allowance 10: drain 5,
 * resurrection 5. The split is pure (testable) — the headroom applies
 * it to today's counts.
 */
export function splitDraftAllowance(allowance: number): {
  readonly drainShare: number;
  readonly resurrectionShare: number;
} {
  const total = Math.max(0, Math.floor(allowance));
  return { drainShare: Math.ceil(total / 2), resurrectionShare: Math.floor(total / 2) };
}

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
export const DLQ_RESURRECT_PIPELINE_MARGIN_MS = DRAFT_PIPELINE_MARGIN_MS;

/**
 * The resurrection freshness window: the 48h gate minus pipeline
 * latency. Used in BOTH the candidate scan and the guarded UPDATE fence
 * so the two can never drift apart.
 */
export const DLQ_RESURRECT_MAX_AGE_MS = DRAFT_MAX_AGE_MS;

export interface ResurrectDeadLettersReport {
  /** Dead-letter rows the scan returned (≤ overscan). */
  readonly scanned: number;
  /** Funnel drops, by stage (ADR-0088 §2). */
  readonly droppedDeal: number;
  readonly droppedEntertainment: number;
  /** Within-set near-dup: loser dropped from selection / newer held. */
  readonly dedupedNearDup: number;
  readonly heldNearDup: number;
  /** Stage 3 — per-provider filter holds (Phase 66, order 6). */
  readonly filteredProvider: number;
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
   * Allowance left AFTER this pass — the DRAIN's remaining share
   * (ADR-0092 §1: the resurrection spends only its own share, so this
   * is the drain share, unchanged by how many rows were resurrected).
   * The cron reads this, never the pre-pass headroom, so the two steps
   * can never double-spend the day.
   */
  readonly allowanceRemainingAfter: number;
}

/**
 * The shared daily headroom, computed ONCE per cron tick and handed to
 * BOTH the resurrection pass and the drain (ADR-0088 §3): one allowance
 * for the whole day, never double-spent.
 *
 * ADR-0092 §1: the allowance is SPLIT (see `splitDraftAllowance`) —
 * the drain and the resurrection each have their OWN remaining share,
 * so recovery can never starve fresh news (the Dec 6 stall). The
 * `allowanceRemaining` total is kept for logging only.
 */
export interface DailyDraftHeadroom {
  /** Drafts still allowed today in total (allowance − created − resurrected). */
  readonly allowanceRemaining: number;
  /** Fresh-item drafts still allowed today (paced drain share − created
   * today; ADR-0097 §1 — the share is released proportionally to the
   * elapsed Tehran day, so the overnight burst cannot spend it all
   * before the morning news arrives). */
  readonly drainAllowanceRemaining: number;
  /** Recovery drafts still allowed today (resurrection share − resurrected today). */
  readonly resurrectionAllowanceRemaining: number;
  /** Workers AI effective headroom (cap − reserve − used today). */
  readonly workersAiHeadroom: number;
  /** Posts already published today. */
  readonly publishedToday: number;
}

export async function computeDailyDraftHeadroom(input: {
  readonly executor: DbExecutor;
  readonly nowMs: number;
  /**
   * The daily draft allowance (ADR-0092 §3: the AUTO cap's effective
   * cap + 4). Defaults to DAILY_DRAFT_ALLOWANCE (10) — the fixed-cap-6
   * value. The cron passes the live value; tests omit it.
   * ADR-0097 §5 (owner order 2026-12-07): AUTO is now UNLIMITED, so
   * the cron passes Infinity — both shares are unbounded and drafting
   * follows the volume of QUALITY fresh news (the AI budget headroom
   * below is the remaining bound). The pacing below is a no-op at
   * Infinity (the whole share is released from the first tick).
   */
  readonly allowance?: number;
}): Promise<DailyDraftHeadroom> {
  const dayStartMs = tehranDayStartMs(input.nowMs);
  const allowance = input.allowance ?? DAILY_DRAFT_ALLOWANCE;
  // ADR-0098: unlimited AUTO never needs the allowance counts — they were
  // two full jobs scans every */5 tick. Finite caps still count (indexed).
  const unlimited = !Number.isFinite(allowance);
  const [createdToday, resurrectedToday, workersAiUsed, published] = await Promise.all([
    unlimited
      ? Promise.resolve(0)
      : countPrepareDraftJobsCreatedToday(input.executor, { sinceMs: dayStartMs }),
    unlimited
      ? Promise.resolve(0)
      : countResurrectedJobsToday(input.executor, { sinceMs: dayStartMs }),
    readAiBudget(input.executor, { provider: 'workers-ai', nowMs: input.nowMs }),
    listTodayPublished(input.executor, {
      fromMs: dayStartMs,
      toMs: input.nowMs,
      limit: 16,
    }),
  ]);
  const shares = splitDraftAllowance(allowance);
  const allowanceRemaining = Math.max(0, allowance - createdToday - resurrectedToday);
  // ADR-0097 §1 — the drain share is PACED across the Tehran day: the
  // overnight burst used to spend the whole share in the first tick(s)
  // (Dec 7: 8/8 by ~04:35), so news arriving later waited until
  // midnight. The share is released proportionally to the elapsed day
  // (ceil, so the first job is available ~30 min in); the resurrection
  // share is NOT paced (recovery of <47h items must not wait).
  const dayMs = 24 * 60 * 60 * 1000;
  const dayFraction = Math.min(1, Math.max(0, (input.nowMs - dayStartMs) / dayMs));
  // Infinity * 0 (midnight tick) is NaN — unlimited is never paced.
  const pacedDrainCap = unlimited ? Infinity : Math.ceil(shares.drainShare * dayFraction);
  const drainAllowanceRemaining = Math.max(0, pacedDrainCap - createdToday);
  const resurrectionAllowanceRemaining = Math.max(0, shares.resurrectionShare - resurrectedToday);
  const workersAiHeadroom = Math.max(
    0,
    AI_DAILY_REQUEST_ATTEMPT_CAPS['workers-ai'] - AI_BUDGET_PRESSURE_RESERVE_UNITS - workersAiUsed,
  );
  return {
    allowanceRemaining,
    drainAllowanceRemaining,
    resurrectionAllowanceRemaining,
    workersAiHeadroom,
    publishedToday: published.length,
  };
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
    filteredProvider: number;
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
    filteredProvider: 0,
    entityLookupTruncated: false,
    selected: 0,
    resurrected: 0,
    skippedAllowance: 0,
    skippedBudget: 0,
    publishedToday: input.headroom.publishedToday,
    // ADR-0092 §1: the drain's share — the resurrection never spends it.
    allowanceRemainingAfter: input.headroom.drainAllowanceRemaining,
  };
  if (perPass === 0 || input.headroom.resurrectionAllowanceRemaining <= 0) {
    // ADR-0088 amendment: the skip was SILENT on the first live day
    // (2026-12-05 — allowance zeroed by 29 pre-cap dead-lettered jobs,
    // no log line anywhere). Warn so a frozen pass is visible.
    // ADR-0092 §1: this now reports the RESURRECTION share — the drain
    // keeps its own share even when recovery is exhausted.
    input.logger?.warn('editorial.dlq_skipped_allowance', {
      resurrectionAllowanceRemaining: input.headroom.resurrectionAllowanceRemaining,
      drainAllowanceRemaining: input.headroom.drainAllowanceRemaining,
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

  // ---- Stages 1–3 — the shared deterministic intake funnel (topic
  // filter, then within-set near-dup, then the per-provider filter).
  // Drops stay `queued` and age out; held/deduped/filtered rows are
  // skipped this pass only, never rejected.
  const funnel = await applyIntakeFunnel({
    executor: input.executor,
    candidates: rows.map((row) => ({
      key: row.job_id,
      sourceId: row.source_id,
      trustTier: row.trust_tier,
      title: row.title,
      excerpt: row.body_excerpt,
      publishedAtMs: row.published_at_ms,
      hasPhoto: row.has_photo === 1,
      configJson: row.config_json,
      canonicalUrl: row.canonical_url,
      categories: categoriesFromRawJson(row.raw_json),
    })),
    nowMs: input.nowMs,
  });
  report.droppedDeal = funnel.droppedDeal;
  report.droppedEntertainment = funnel.droppedEntertainment;
  report.dedupedNearDup = funnel.dedupedNearDup;
  report.heldNearDup = funnel.heldNearDup;
  report.filteredProvider = funnel.filteredProvider;
  report.entityLookupTruncated = funnel.entityLookupTruncated;
  // Phase 79 (#58): same change-only verdict stamp as the drain (keys are
  // job ids here); observability only, never blocks resurrection.
  try {
    const byJob = new Map(rows.map((row) => [row.job_id, row]));
    await stampIntakeVerdicts(input.executor, {
      atMs: input.nowMs,
      rows: funnel.verdicts.flatMap(({ key, verdict }) => {
        const row = byJob.get(key);
        return row === undefined
          ? []
          : [{ sourceItemId: row.item_id, rawJson: row.raw_json, verdict }];
      }),
    });
  } catch {
    input.logger?.warn('editorial.dlq.intake_verdict_stamp_failed');
  }
  if (funnel.kept.length === 0) {
    return report;
  }

  // ---- Stage 3 — top-selection (tier desc, oldest first, cap 2/source).
  // ADR-0092 §1: the take is bounded by the RESURRECTION share only.
  const take = Math.min(perPass, input.headroom.resurrectionAllowanceRemaining);
  const rowByKey = new Map(rows.map((row) => [row.job_id, row]));
  const selected = selectTopCandidates({
    candidates: funnel.kept.map((c) => ({
      id: c.key,
      sourceId: c.sourceId,
      trustTier: c.trustTier,
      publishedAtMs: c.publishedAtMs,
      lane: c.editorial?.lane,
      score: c.editorial?.score,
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
  // ADR-0092 §1: the drain's share is untouched by the resurrection —
  // the cron's drain limit reads this, so fresh items always keep
  // their reserved share even when recovery spent its own.
  report.allowanceRemainingAfter = input.headroom.drainAllowanceRemaining;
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
