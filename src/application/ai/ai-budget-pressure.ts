/**
 * Budget pressure governance (ai-policy-v2.3) — the EARLY
 * warning/reserve thresholds acting BEFORE the hard daily caps, shared
 * by the three authorizing services so their accounting cannot diverge.
 *
 * Two mechanisms, both per provider (= per account):
 * - WARNING: after a GRANTED authorization, a best-effort readback of
 *   the charged-attempt counter; when it crosses
 *   AI_BUDGET_PRESSURE_WARNING_REQUESTS exactly, the service logs the
 *   sanitized `ai.budget.pressure_warning` event (stable event name,
 *   provider key, counts only). Visibility, not enforcement — the
 *   outcome never changes, a failed readback never fails the run.
 * - RESERVE: the autonomous chain authorizes against the EFFECTIVE cap
 *   (hard cap − AI_BUDGET_PRESSURE_RESERVE_UNITS). When the counter
 *   reaches the effective cap the authorization denies; the denial is
 *   then classified through `classifyAiBudgetDenial` with a best-effort
 *   readback:
 *   - counter inside the reserve window (effective ≤ count < hard) →
 *     `budget_pressure` — a RETRYABLE typed deferral (refunds and the
 *     Tehran-midnight reset can still reopen units; the chain degrades
 *     early instead of riding to the terminal denial);
 *   - counter at/over the hard cap, an inconsistent readback, or a
 *     failed readback → `hard` — the services' existing terminal
 *     `budget_denied` path, unchanged.
 *   The conservative direction is deliberate: ambiguity never softens a
 *   denial, it only ever falls back to today's terminal behavior.
 *
 * The reserved headroom (the last AI_BUDGET_PRESSURE_RESERVE_UNITS
 * units of each account's day) absorbs accounting drift — the ~3-unit
 * remainder observed on 2026-11-21 — and keeps one-shot operator probes
 * available after the autonomous chain has backed off. The hard caps
 * themselves are unchanged: a non-reserving caller can still spend to
 * the cap.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  adjustAiNeuronCharge,
  authorizeAiRequestAttempt,
  readAiBudget,
  readAiNeuronCharge,
  refundAiRequestAttempt,
} from '../../adapters/db/ai-budget-store';
import type { Logger } from '../../observability/logger';
import {
  AI_BUDGET_PRESSURE_RESERVE_UNITS,
  AI_BUDGET_PRESSURE_WARNING_REQUESTS,
  WORKERS_AI_TEXT_DAILY_NEURON_CAP,
  actualWorkersAiNeurons,
  estimateWorkersAiNeurons,
} from '../../domain/ai/policy';
import type { AiProvider, AiReportedUsage } from '../../domain/ai/types';
import { TEHRAN_OFFSET_MINUTES, utcBudgetDay } from '../../shared/time/tehran-day';

/**
 * The effective cap the AUTONOMOUS chain authorizes against: the hard
 * cap minus the reserved tail, floored at 0 (a cap of 0 denies every
 * attempt — the store's own contract).
 */
export function effectiveAutonomousCap(hardCap: number): number {
  return Math.max(0, hardCap - AI_BUDGET_PRESSURE_RESERVE_UNITS);
}

/**
 * Classify ONE denied authorization. Best-effort readback of the
 * charged-attempt counter; on read error the denial is HARD (the
 * conservative direction — never soften a denial on ambiguity).
 */
export async function classifyAiBudgetDenial(
  executor: DbExecutor,
  input: {
    readonly provider: AiProvider;
    /** The provider's HARD daily cap (AI_DAILY_REQUEST_ATTEMPT_CAPS). */
    readonly hardCap: number;
    readonly nowMs: number;
  },
): Promise<'hard' | 'reserve'> {
  let chargedAttempts: number;
  try {
    chargedAttempts = await readAiBudget(executor, {
      provider: input.provider,
      nowMs: input.nowMs,
    });
  } catch {
    return 'hard';
  }
  const effectiveCap = effectiveAutonomousCap(input.hardCap);
  const insideReserveWindow = chargedAttempts >= effectiveCap && chargedAttempts < input.hardCap;
  return insideReserveWindow ? 'reserve' : 'hard';
}

/**
 * Best-effort pressure warning after a GRANTED authorization: one
 * readback; the sanitized warning fires when the counter crosses the
 * threshold EXACTLY (naturally once per provider per Tehran day,
 * modulo refunds re-crossing — bounded and honest). A failed readback
 * never affects the run.
 */
export async function noteBudgetPressureWarning(
  executor: DbExecutor,
  logger: Logger,
  input: { readonly provider: AiProvider; readonly nowMs: number },
): Promise<void> {
  try {
    const chargedAttempts = await readAiBudget(executor, {
      provider: input.provider,
      nowMs: input.nowMs,
    });
    if (chargedAttempts === AI_BUDGET_PRESSURE_WARNING_REQUESTS) {
      logger.warn('ai.budget.pressure_warning', {
        provider: input.provider,
        chargedAttempts,
        warningThreshold: AI_BUDGET_PRESSURE_WARNING_REQUESTS,
      });
    }
  } catch {
    // Visibility only — a failed pressure readback is a silent no-op.
  }
}

/**
 * Phase 93 — paced ceiling for one day bucket. Dec 15 spent 35x 8B +
 * 11x 70B in the first morning hour (neurons 4,237/4,400, Gemini 34/34
 * effective) and daytime news starved; AUTO is unlimited so the draft
 * allowance pacing (ADR-0097) is a no-op and the AI budget was the
 * only, unpaced bound. The ceiling is CUMULATIVE over the 19 active
 * hours (07:00-02:00 Tehran) with a 3h burst lookahead: unused share
 * rolls forward by construction, the full total is reachable 3h
 * before window end, and no hour can spend the day. Resource pacing
 * only — post count stays unlimited, quality gates unchanged.
 * `utc` = the neuron bucket (07:00 Tehran 03:30 UTC to 02:00 Tehran
 * 22:30 UTC, one UTC day); `tehran` = attempt buckets, whose active
 * hours are 00:00-02:00 plus 07:00-24:00.
 */
export function pacedBudgetCeiling(total: number, nowMs: number, day: 'utc' | 'tehran'): number {
  const m = Math.floor(
    ((((nowMs + TEHRAN_OFFSET_MINUTES * 60_000) % 86_400_000) + 86_400_000) % 86_400_000) / 60_000,
  );
  const elapsed =
    day === 'utc'
      ? m >= 420
        ? m - 420
        : m < 120
          ? m + 1020
          : 0
      : m < 120
        ? m
        : m < 420
          ? 120
          : 120 + m - 420;
  return Math.min(total, Math.ceil((total * Math.min(1140, elapsed + 180)) / 1140));
}

/** Phase 93: paced retry 30-59 min, staggered deterministically by job
 * id so a woken backlog does not re-deny in one thundering tick. */
export function pacedRetryDelayMs(jobId: string): number {
  let h = 0;
  for (const c of jobId) h = (h * 31 + c.charCodeAt(0)) % 30;
  return (30 + h) * 60_000;
}

/**
 * ADR-0098: authorize one autonomous attempt AND, for Workers AI, its
 * estimated neurons (separate `<provider>-neurons` row so
 * token-usage recording cannot pollute it). A neuron denial refunds the
 * attempt and reports denied; callers classify it as budget pressure.
 * Gemini has no neuron row.
 */
export async function authorizeAutonomousAiAttempt(
  executor: DbExecutor,
  input: {
    readonly provider: AiProvider;
    readonly modelId: string;
    readonly cap: number;
    readonly nowMs: number;
    readonly inputChars: number;
    readonly maxOutputTokens: number;
  },
): Promise<{
  kind: 'authorized' | 'denied';
  bucketDate: string;
  neuronDenied?: boolean;
  /** Phase 93: denied only by the paced ceiling; the day still has room. */
  pacedDenied?: boolean;
  neuronEstimate: number;
  /** Phase 92: the UTC neuron bucket (settlement target). */
  neuronBucketDate: string;
}> {
  const attempt = await authorizeAiRequestAttempt(executor, input);
  const neuronBucketDate = utcBudgetDay(input.nowMs);
  if (attempt.kind === 'denied' || input.provider === 'gemini')
    return { ...attempt, neuronEstimate: 0, neuronBucketDate };
  const neuronEstimate = estimateWorkersAiNeurons(input);
  const neurons = await authorizeAiRequestAttempt(executor, {
    provider: input.provider,
    budgetKey: `${input.provider}-neurons`,
    cap: Number.MAX_SAFE_INTEGER,
    nowMs: input.nowMs,
    neuronCost: neuronEstimate,
    neuronCap: pacedBudgetCeiling(WORKERS_AI_TEXT_DAILY_NEURON_CAP, input.nowMs, 'utc'),
    bucketDate: neuronBucketDate,
  });
  if (neurons.kind === 'denied') {
    await refundAiRequestAttempt(executor, { provider: input.provider, nowMs: input.nowMs }).catch(
      () => false,
    );
    // Spent day vs spent hour: a failed read stays the conservative
    // day-park, never a same-window retry loop.
    const charged = await readAiNeuronCharge(executor, {
      provider: input.provider,
      bucketDate: neuronBucketDate,
    }).catch(() => WORKERS_AI_TEXT_DAILY_NEURON_CAP);
    return {
      kind: 'denied',
      bucketDate: attempt.bucketDate,
      neuronDenied: true,
      pacedDenied: charged + neuronEstimate <= WORKERS_AI_TEXT_DAILY_NEURON_CAP,
      neuronEstimate: 0,
      neuronBucketDate,
    };
  }
  return { ...attempt, neuronEstimate, neuronBucketDate };
}

/** ADR-0100: best-effort settlement of the conservative pre-charge to
 * the provider's actual use. No reported usage = estimate stands; a
 * store failure never fails the run. The 4,400 cap still gates every
 * pre-charge, so settled text+images stay <50% of free. */
export async function settleAutonomousAiNeurons(
  executor: DbExecutor,
  input: {
    readonly provider: AiProvider;
    readonly modelId: string;
    readonly bucketDate: string;
    readonly neuronEstimate: number;
    readonly usage?: AiReportedUsage;
    readonly nowMs: number;
  },
): Promise<void> {
  if (input.neuronEstimate <= 0) return;
  const actual = actualWorkersAiNeurons(input);
  if (actual === null) return;
  await adjustAiNeuronCharge(executor, {
    provider: input.provider,
    bucketDate: input.bucketDate,
    delta: actual - input.neuronEstimate,
    nowMs: input.nowMs,
  }).catch(() => false);
}

/** ADR-0106: release a pre-charge ONLY when no inference can have run
 * (call never started, model unavailable/retired, auth or provider
 * quota rejection). Timeouts and unclassified transients keep the
 * conservative charge — the call may still have computed. Each attempt
 * reaches exactly one terminal settlement; the delta write is atomic
 * and floored at 0, so concurrent attempts cannot double-refund. */
export async function releaseUnspentAiNeurons(
  executor: DbExecutor,
  input: Parameters<typeof settleAutonomousAiNeurons>[1],
): Promise<void> {
  await settleAutonomousAiNeurons(executor, { ...input, usage: { neurons: 0 } });
}
