/**
 * Test AI probe (ADR-0089) — the engine probe the bot panel's Test AI
 * button never got (design §19.6 / open decision 1): one tiny
 * completion against the Workers AI ladder the pipeline actually
 * uses, so the button answers whether AI works instead of saying
 * "not available".
 *
 * Honesty rules:
 * - The breaker is CHECKED first (`checkAiCircuitBreaker`, fail-open
 *   on a D1 error, exactly as the draft service treats a failed
 *   check). An open breaker reports `breaker_open` WITHOUT calling —
 *   a probe must not bypass the guard the pipeline obeys.
 * - Candidates walk in policy order (primary llama-3.1-8b, alternate
 *   llama-3.3-70b, from `AI_MODEL_ALLOWLIST_V2` filtered to the
 *   `workers-ai` provider — the backup candidates need the REST port,
 *   which the panel does not wire). The first success wins; a failure
 *   reports the last adapter outcome kind, never a raw error.
 * - No draft is created, no draft budget is spent, and the probe
 *   writes NO breaker state (it observes; the pipeline's own calls
 *   move the breaker — a successful probe while half-open leaves the
 *   breaker half-open until the next pipeline call closes it).
 * - Gemini is NOT probed: its flag/key/eligibility are unverified and
 *   the pipeline's Gemini path is unproven. With no Workers AI
 *   binding the probe reports `no_provider`.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import type { Clock } from '../../shared/time/clock';
import type { Logger } from '../../observability/logger';
import { AI_MODEL_ALLOWLIST_V2 } from '../../domain/ai/policy';
import { checkAiCircuitBreaker } from './ai-circuit-breaker';
import { createWorkersAiAdapter } from '../../adapters/ai/workers-ai-adapter';

/** One candidate, one short completion — the probe must answer fast. */
const TEST_AI_DEADLINE_MS = 10_000;
const TEST_AI_MAX_OUTPUT_TOKENS = 16;

export type TestAiFailureReason =
  | 'no_provider'
  | 'breaker_open'
  | 'refused'
  | 'model_unavailable'
  | 'quota_denied'
  | 'transient'
  | 'auth_failed'
  | 'deadline_exceeded';

export type TestAiProbeResult =
  | {
      readonly kind: 'test_ok';
      readonly provider: 'workers-ai';
      readonly modelId: string;
      readonly latencyMs: number;
    }
  | { readonly kind: 'test_failed'; readonly reason: TestAiFailureReason };

export interface TestAiProbeDeps {
  readonly executor: DbExecutor;
  /** The native Workers AI binding. Absent = no provider to test. */
  readonly aiBinding?: Ai;
  readonly clock: Clock;
  readonly logger?: Logger;
}

export async function runTestAiProbe(deps: TestAiProbeDeps): Promise<TestAiProbeResult> {
  const { executor, aiBinding, clock } = deps;
  const nowMs = clock.now();
  if (aiBinding === undefined) {
    return { kind: 'test_failed', reason: 'no_provider' };
  }
  // The breaker gates the probe exactly as it gates the pipeline.
  // A failed CHECK is fail-open (allow) — a settings outage never
  // blocks the provider path by itself (breaker module contract).
  let allowed = true;
  try {
    allowed = (await checkAiCircuitBreaker(executor, nowMs, 'workers-ai')).allow;
  } catch {
    deps.logger?.warn('ai.test_probe.breaker_check_failed', { errorCode: 'internal_error' });
    allowed = true;
  }
  if (!allowed) {
    return { kind: 'test_failed', reason: 'breaker_open' };
  }
  const port = createWorkersAiAdapter(aiBinding);
  const candidates = AI_MODEL_ALLOWLIST_V2.filter((model) => model.provider === 'workers-ai');
  let lastReason: TestAiFailureReason = 'transient';
  for (const candidate of candidates) {
    const startedMs = clock.now();
    const outcome = await port.complete({
      modelId: candidate.modelId,
      messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      maxOutputTokens: TEST_AI_MAX_OUTPUT_TOKENS,
      deadlineAtMs: startedMs + TEST_AI_DEADLINE_MS,
    });
    if (outcome.kind === 'ok') {
      return {
        kind: 'test_ok',
        provider: 'workers-ai',
        modelId: candidate.modelId,
        latencyMs: clock.now() - startedMs,
      };
    }
    lastReason = outcome.kind;
  }
  return { kind: 'test_failed', reason: lastReason };
}
