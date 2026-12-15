/**
 * `editorial.rewrite_draft` handler (ADR-0070 §5): the Gemini-only Soul
 * rewrite job. ONE bounded handler execution:
 *
 *   load draft by id → validate the stored document → run the EXISTING
 *   `createAiRewriteService` (Gemini-only, real budget/breaker/deadline)
 *   → fenced atomic commit (rewritten document + news_rewrite ai_runs
 *   row, same batch — the rowcount is the authority).
 *
 * Typed-outcome contract:
 * - unknown draft id → PERMANENT `editorial_rewrite_draft_missing`:
 *   retries cannot conjure a missing reference.
 * - unparsable / structurally unusable document → PERMANENT
 *   `editorial_rewrite_document_invalid`: the identical input would
 *   deterministically repeat (no storm), zero provider calls.
 * - draft not pre-publish (`ready` / `approved` / `auto_approved`,
 *   ADR-0094 — a human-approved draft awaiting its rewrite, or an
 *   auto-approved draft bridged while the flag was off) / already
 *   rewritten / failed-but-not-due → SUCCESS (nothing to do): the
 *   draft left the rewriteable state, or the work is already done —
 *   never a second rewrite. Phase 77: a `failed` draft whose reason
 *   is recoverable, whose backoff elapsed and whose total cap is not
 *   spent (`isRewriteRecoveryDue`, re-checked HERE so a stale or
 *   hand-planted job can never bypass it) runs ONE recovery
 *   invocation instead; safety/auth/input/unknown reasons, a manual
 *   failure and an exhausted cap stay terminal.
 * - the rewrite flag OFF at execution time → SUCCESS with zero work:
 *   the flag is the kill-switch; a draft that is not rewritten stays
 *   raw and bridgeable while the flag is off. (Recorded decision:
 *   the ADR does not specify this case. The job completes rather than
 *   burning bounded engine retries waiting for a flag flip. Honest
 *   limit: the seams only enqueue while the flag is on, but a flip
 *   between enqueue and execution still spends that deterministic
 *   job — the kill-switch is deliberate, and a panel re-rewrite is
 *   the way back for such a draft.)
 * - provider SAFETY REFUSAL → the document is marked
 *   `rewrite.status = 'failed'` (reason `provider_safety_refusal`)
 *   and the job SUCCEEDS: terminal, no model hopping, and the bridge
 *   never auto-publishes the draft until a human reviews it.
 * - `quota_denied` (app budget OR provider quota) → RECOVERABLE retry
 *   with `retryAfterMs` = ms until the next Tehran midnight, WITHOUT
 *   consuming a rewrite attempt: NO document write, the spent count
 *   does not move. The engine's deferral primitive owns the schedule —
 *   never a retry every 5 minutes against a dead budget.
 * - any other failed invocation (transient / invalid output / guard
 *   refusal / deadline / budget-store) → the spent count IS persisted
 *   (fenced `pending` block, or `failed` once the initial 2-attempt
 *   budget is spent) and a `pending` job RETRIES with the engine's
 *   bounded retry, so the next generation runs rewrite attempt #2.
 *   From the 2nd failure on the document is marked
 *   `rewrite.status = 'failed'` with a fresh `failedAtMs` and the job
 *   SUCCEEDS — Phase 77 recovery, not an in-job loop, owns what
 *   happens next: the seams re-enqueue a new round-seeded job only
 *   after the backoff, up to 5 invocations total, and the draft is
 *   never published raw meanwhile. `provider_auth_failed` marks
 *   `failed` immediately (terminal: a bad key cannot heal by retry).
 *   An open circuit / budget-store hiccup with zero provider
 *   involvement RETRIES the same job after a cooldown without
 *   consuming an invocation — succeeding it would orphan the draft
 *   behind a deterministic job id. The rewrite NEVER falls back to
 *   Workers AI for the final text; if Gemini is unavailable the
 *   draft simply waits.
 * - a lost ownership fence / a document changed underneath → the
 *   fenced commit writes ZERO rows; RECOVERABLE retry (the next
 *   generation re-reads the CURRENT document honestly).
 * - mid-commit storage failure → propagates: the engine classifies it
 *   as transient (`job_internal_error`) and reschedules; the atomic
 *   batch guarantees NO partial editorial state.
 *
 * Phase 82: one ai_runs row per REAL Gemini call (primary keeps the
 * legacy ordinal-0 id). A crash after Gemini answered but before the commit
 * loses the ai_runs row WITH the document — the retry is a NEW
 * generation that legitimately calls Gemini again.
 */
import type { JobHandler, HandlerOutcome, JobExecutionContext } from '../../domain/jobs/handler';
import type { EditorialRewriteDraftPayload } from '../../domain/jobs/payloads';
import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  commitRewriteResult,
  findDraftById,
  recordEditorialAiRun,
  type EditorialCommitInput,
} from '../../adapters/db/editorial-store';
import type { AiRewriteOutcome, AiRewriteService } from '../ai/rewrite-service';
import {
  AI_PROMPT_VERSION,
  AI_REWRITE_MAX_ATTEMPTS_PER_DRAFT,
  isRewriteRecoveryDue,
} from '../../domain/ai/policy';
import { AI_CIRCUIT_BREAKER_COOLDOWN_MS } from '../ai/ai-circuit-breaker';
import { AI_REWRITE_PROMPT_VERSION, AI_REWRITE_SOUL_VERSION } from '../../domain/ai/rewrite-prompt';
import {
  applyRewriteToDocument,
  markRewriteFailedOnDocument,
  markRewritePendingOnDocument,
  parseDraftDocumentForRewrite,
} from '../../domain/editorial/mapper';
import { aiRunIdForRewriteAttempt } from '../../domain/editorial/identity';
import { msUntilNextBudgetResume } from '../../shared/time/tehran-day';
import { pacedRetryDelayMs } from '../ai/ai-budget-pressure';
import { sha256Hex } from '../../shared/ids/idempotency-key';
import type { Logger } from '../../observability/logger';

export interface EditorialRewriteDraftHandlerOptions {
  readonly executor: DbExecutor;
  /** The EXISTING AI rewrite service (ADR-0070) — Gemini-only. */
  readonly rewriteService: AiRewriteService;
  /**
   * The AI_GEMINI_REWRITE_ENABLED flag at execution time. The handler
   * re-checks it (layered defense with the service's own gate): a job
   * enqueued while the flag was on but executed after it flipped off
   * does ZERO work.
   */
  readonly rewriteEnabled: boolean;
  readonly nowMs: () => number;
  readonly logger?: Logger;
}

/** One real rewrite invocation observed by the handler (for ai_runs honesty). */
interface ObservedRewriteRun {
  /** Phase 82: other REAL Gemini calls of this invocation. */
  readonly otherAttempts?: readonly (Omit<ObservedRewriteRun, 'otherAttempts'> & {
    readonly attemptIndex: number;
  })[];
  readonly provider: string;
  readonly model: string;
  readonly promptVersion: string;
  readonly status: 'succeeded' | 'failed' | 'invalid';
  readonly latencyMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly errorCode: string | null;
}

/** Phase 82: a real Gemini call (not a skip / pre-call denial). */
function rewriteAttemptFields(
  attempt: AiRewriteOutcome['attempts'][number],
): Omit<ObservedRewriteRun, 'otherAttempts'> {
  return {
    provider: attempt.provider,
    model: attempt.modelId,
    promptVersion: attempt.promptVersion,
    status:
      attempt.outcome === 'succeeded'
        ? 'succeeded'
        : attempt.outcome === 'invalid_output'
          ? 'invalid'
          : 'failed',
    latencyMs: attempt.durationMs,
    inputTokens: attempt.inputTokens ?? null,
    outputTokens: attempt.outputTokens ?? null,
    errorCode:
      attempt.outcome === 'succeeded'
        ? null
        : attempt.outcome + (attempt.guardCode === undefined ? '' : `:${attempt.guardCode}`),
  };
}

/** Derive the real ai_runs fields from the outcome (never invent usage). */
export function observeRewriteRun(
  outcome: AiRewriteOutcome,
  startedAtMs: number,
  finishedAtMs: number,
): ObservedRewriteRun | null {
  const real = outcome.attempts
    .map((attempt, attemptIndex) => ({ attempt, attemptIndex }))
    .filter(
      ({ attempt }) => attempt.providerCalled !== false && !attempt.outcome.startsWith('skipped_'),
    );
  const others = (primaryIndex: number | undefined) =>
    real
      .filter(({ attemptIndex }) => attemptIndex !== primaryIndex)
      .map(({ attempt, attemptIndex }) => ({ ...rewriteAttemptFields(attempt), attemptIndex }));
  if (outcome.kind === 'rewritten') {
    const usage = outcome.usage[0];
    const succeeded = [...real].reverse().find(({ attempt }) => attempt.outcome === 'succeeded');
    const succeededAttempt = succeeded?.attempt;
    return {
      provider: usage?.provider ?? succeededAttempt?.provider ?? 'gemini',
      model: usage?.modelId ?? succeededAttempt?.modelId ?? outcome.modelId,
      promptVersion:
        usage?.promptVersion ?? succeededAttempt?.promptVersion ?? AI_REWRITE_PROMPT_VERSION,
      status: 'succeeded',
      latencyMs: succeededAttempt?.durationMs ?? finishedAtMs - startedAtMs,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      errorCode: null,
      otherAttempts: others(succeeded?.attemptIndex),
    };
  }
  // Last REAL call; legacy last attempt only when nothing ran (a budget
  // denial row / deadline skip keeps its existing deferral semantics).
  const last = real.at(-1);
  const lastAttempt = last?.attempt ?? outcome.attempts.at(-1);
  if (lastAttempt === undefined) {
    // Zero real provider involvement (e.g. a flag gate / pre-service
    // rejection): NO ai_runs row — a provider that never ran is never
    // fabricated.
    return null;
  }
  if (outcome.kind === 'refusal') {
    return {
      provider: outcome.provider,
      model: outcome.modelId,
      promptVersion: lastAttempt.promptVersion,
      status: 'failed',
      latencyMs: lastAttempt.durationMs,
      inputTokens: null,
      outputTokens: null,
      errorCode: 'provider_safety_refusal',
      otherAttempts: others(last?.attemptIndex),
    };
  }
  // An invalid-output / guard-refusal ending is 'invalid' (the provider
  // answered but its output could not be used); every other deferred
  // ending is 'failed' with the deferred reason as the error code.
  const invalidEnding = lastAttempt.outcome === 'invalid_output';
  return {
    provider: lastAttempt.provider,
    model: lastAttempt.modelId,
    promptVersion: lastAttempt.promptVersion,
    status: invalidEnding ? 'invalid' : 'failed',
    latencyMs: lastAttempt.durationMs,
    inputTokens: null,
    outputTokens: null,
    errorCode: invalidEnding
      ? 'invalid_output' + (lastAttempt.guardCode === undefined ? '' : `:${lastAttempt.guardCode}`)
      : outcome.reason,
    otherAttempts: others(last?.attemptIndex),
  };
}

export function createEditorialRewriteDraftHandler(
  options: EditorialRewriteDraftHandlerOptions,
): JobHandler<EditorialRewriteDraftPayload> {
  const { executor, rewriteService, nowMs, logger } = options;

  async function recordRealRewriteRun(
    jobId: string,
    generation: number,
    observed: ObservedRewriteRun,
    inputHash: string,
    fenceNowMs: number,
  ): Promise<void> {
    const rows = [
      { id: await aiRunIdForRewriteAttempt(jobId, generation, 0), fields: observed },
      ...(await Promise.all(
        (observed.otherAttempts ?? []).map(async (a) => ({
          id: await aiRunIdForRewriteAttempt(jobId, generation, a.attemptIndex + 1),
          fields: a,
        })),
      )),
    ];
    for (const { id, fields: observed } of rows)
      try {
        await recordEditorialAiRun(executor, {
          jobId,
          generation,
          fenceNowMs,
          aiRun: {
            id,
            task: 'news_rewrite',
            provider: observed.provider,
            model: observed.model,
            promptVersion: observed.promptVersion,
            inputHash,
            status: observed.status,
            latencyMs: observed.latencyMs,
            inputTokens: observed.inputTokens,
            outputTokens: observed.outputTokens,
            errorCode: observed.errorCode,
            errorMessage: null,
            createdAt: fenceNowMs,
            completedAt: fenceNowMs,
          },
        });
      } catch {
        // The ai_runs row for a NON-commit path is observability, not the
        // durable outcome: its failure never changes the handler's typed
        // result (the engine's own bookkeeping carries the reason code).
        logger?.warn('editorial.rewrite_draft.ai_run_record_failed');
      }
  }

  function buildAiRun(
    observed: ObservedRewriteRun,
    inputHash: string,
    fenceNowMs: number,
  ): Omit<EditorialCommitInput['aiRun'], 'id'> {
    return {
      task: 'news_rewrite',
      provider: observed.provider,
      model: observed.model,
      promptVersion: observed.promptVersion,
      inputHash,
      status: observed.status,
      latencyMs: observed.latencyMs,
      inputTokens: observed.inputTokens,
      outputTokens: observed.outputTokens,
      errorCode: observed.errorCode,
      errorMessage: null,
      createdAt: fenceNowMs,
      completedAt: fenceNowMs,
    };
  }

  async function execute(
    context: JobExecutionContext<EditorialRewriteDraftPayload>,
  ): Promise<HandlerOutcome> {
    const { jobId, generation, payload } = context;

    // ---- 1. The referenced draft must exist (typed, terminal).
    const draft = await findDraftById(executor, payload.draftId);
    if (draft === null) {
      logger?.warn('editorial.rewrite_draft.draft_missing');
      return { kind: 'permanent', reasonCode: 'editorial_rewrite_draft_missing' };
    }

    // ---- 2. Only a pre-publish draft is rewriteable — a draft that
    // already moved on (rejected / superseded) is none of this job's
    // business; success, zero writes, zero provider calls. ADR-0094:
    // `approved` (a human-approved draft awaiting its Soul rewrite
    // before the publication is enqueued) and `auto_approved` (bridged
    // while the flag was off, its publication still pending) are
    // pre-publish states — rewriting them is exactly the job, and the
    // fenced commit below still refuses a document that moved
    // underneath. A `ready` draft is the auto path's case, unchanged.
    if (
      draft.status !== 'ready' &&
      draft.status !== 'approved' &&
      draft.status !== 'auto_approved'
    ) {
      logger?.info('editorial.rewrite_draft.draft_not_ready', { status: draft.status });
      return { kind: 'success' };
    }

    // ---- 3. The stored document must parse into a rewriteable input.
    const parsed = parseDraftDocumentForRewrite(draft.document_json);
    if (parsed === null) {
      logger?.warn('editorial.rewrite_draft.document_invalid');
      return { kind: 'permanent', reasonCode: 'editorial_rewrite_document_invalid' };
    }

    // ---- 4. Idempotency / terminal states: already rewritten (a retry
    // after a successful commit) or failed-but-not-due (Phase 77:
    // terminal reason, backoff still running, or total cap spent)
    // complete with zero work. A DUE recoverable failure falls
    // through and runs exactly one recovery invocation below.
    // ADR-0104: an explicit panel re-rewrite is READY-only (an approved
    // draft may race its send) and may replace a rewritten/failed result,
    // always from the preserved raw text; a manual failure never recovers automatically.
    const manual = payload.manual;
    if (manual !== undefined && draft.status !== 'ready') return { kind: 'success' };
    const attemptsSpent =
      manual !== undefined && (parsed.alreadyRewritten || parsed.alreadyFailed)
        ? 0
        : parsed.attemptsSpent;
    const headlineFa =
      manual === undefined
        ? parsed.headlineFa
        : (parsed.document.rawHeadlineFa ?? parsed.headlineFa);
    const summaryFa =
      manual === undefined ? parsed.summaryFa : (parsed.document.rawSummaryFa ?? parsed.summaryFa);
    const report =
      manual === undefined
        ? {}
        : { closerShape: manual.closerShape, iranAngle: manual.iranAngle, manual: true };
    if (manual === undefined && parsed.alreadyRewritten) {
      logger?.info('editorial.rewrite_draft.already_rewritten');
      return { kind: 'success' };
    }
    const recovery =
      manual === undefined &&
      parsed.alreadyFailed &&
      isRewriteRecoveryDue(parsed.document.rewrite, nowMs());
    if (manual === undefined && parsed.alreadyFailed && !recovery) {
      logger?.info('editorial.rewrite_draft.already_failed');
      return { kind: 'success' };
    }

    // ---- 5. The flag is the kill-switch, re-checked at execution time:
    // a job enqueued while ON but executed after it flipped OFF does
    // zero work — the draft stays raw and bridgeable while the flag is
    // off. Success, not retry: the job must not burn bounded engine
    // attempts waiting for a flag flip.
    if (!options.rewriteEnabled) {
      logger?.info('editorial.rewrite_draft.skipped_flag_off');
      return { kind: 'success' };
    }

    // ---- 5b. Phase 82 (msg 106): a RECOVERY draft whose claims were
    // extracted by an older draft prompt is retired, never rewritten —
    // its unverified claims may invert the source (semifinal win became
    // champion) and digit guards cannot see it. Terminal reason (not in
    // the recoverable set); zero provider calls; manual/fresh untouched.
    if (
      recovery &&
      draft.draft_prompt_version != null &&
      draft.draft_prompt_version !== AI_PROMPT_VERSION
    ) {
      const retired = markRewriteFailedOnDocument(parsed.document, {
        reason: 'stale_draft_prompt',
        promptVersion: AI_REWRITE_PROMPT_VERSION,
        soulVersion: AI_REWRITE_SOUL_VERSION,
        attempts: attemptsSpent,
        failedAtMs: nowMs(),
      });
      const commit = await commitRewriteResult(executor, {
        jobId,
        generation,
        fenceNowMs: nowMs(),
        draftId: draft.id,
        documentJson: JSON.stringify(retired),
        title: null,
        aiRun: null,
        expectedDocumentJson: draft.document_json,
      });
      if (!commit.documentUpdated) {
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      logger?.info('editorial.rewrite_draft.stale_draft_prompt', { draftId: draft.id });
      return { kind: 'success' };
    }

    // ---- 6. Defensive correction: the spent count already hit the
    // initial budget without a failed marking (a crash between
    // invocations, or a hand-written block). Mark it failed — no
    // provider call, no fabricated run — and complete. A due recovery
    // is exempt: its spent count is past the initial budget by design
    // and already bounded by the total cap in `isRewriteRecoveryDue`.
    if (!recovery && attemptsSpent >= AI_REWRITE_MAX_ATTEMPTS_PER_DRAFT) {
      const corrected = markRewriteFailedOnDocument(parsed.document, {
        reason: 'rewrite_attempts_exhausted',
        promptVersion: AI_REWRITE_PROMPT_VERSION,
        soulVersion: AI_REWRITE_SOUL_VERSION,
        attempts: attemptsSpent,
        failedAtMs: nowMs(),
        ...report,
      });
      const commit = await commitRewriteResult(executor, {
        jobId,
        generation,
        fenceNowMs: nowMs(),
        draftId: draft.id,
        documentJson: JSON.stringify(corrected),
        title: null,
        aiRun: null,
        expectedDocumentJson: draft.document_json,
      });
      if (!commit.documentUpdated) {
        logger?.warn('editorial.rewrite_draft.ownership_fence_lost');
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      logger?.info('editorial.rewrite_draft.attempts_exhausted');
      return { kind: 'success' };
    }

    // ---- 7. The rewrite invocation (Gemini-only service).
    const inputHash = await sha256Hex(
      JSON.stringify({
        draftId: draft.id,
        headlineFa,
        summaryFa,
        claimTexts: parsed.claimTexts,
        sourceName: parsed.sourceName,
      }),
    );
    const rewriteStartedAtMs = nowMs();
    const outcome = await rewriteService.rewriteNewsDraft({
      draftId: draft.id,
      headlineFa,
      summaryFa,
      claimTexts: parsed.claimTexts,
      sourceName: parsed.sourceName,
      excerptText: parsed.excerptText.slice(0, 4000),
      ...(manual === undefined
        ? {}
        : { closerShape: manual.closerShape, iranAngle: manual.iranAngle }),
    });
    const rewriteFinishedAtMs = nowMs();
    const observed = observeRewriteRun(outcome, rewriteStartedAtMs, rewriteFinishedAtMs);

    // Zero real provider involvement (flag gates / pre-service
    // rejections inside the service): no ai_runs row, no document
    // write. Flag-gate deferrals complete quietly (the flag flipped
    // mid-flight); an oversized input is terminal (the identical
    // input would deterministically repeat). Phase 77: an open
    // circuit or a budget-store hiccup RETRIES this same job after a
    // cooldown, consuming no invocation — the old quiet success
    // orphaned the draft, because its deterministic job id (initial
    // or recovery round) then resolved a succeeded row forever.
    if (observed === null) {
      if (outcome.kind === 'deferred' && outcome.reason === 'input_invalid') {
        logger?.warn('editorial.rewrite_draft.input_invalid');
        return { kind: 'permanent', reasonCode: 'editorial_rewrite_document_invalid' };
      }
      if (
        outcome.kind === 'deferred' &&
        (outcome.reason === 'circuit_open' || outcome.reason === 'budget_store_error')
      ) {
        logger?.info('editorial.rewrite_draft.provider_deferred', {
          draftId: draft.id,
          reason: outcome.reason,
        });
        return {
          kind: 'retry',
          reasonCode: 'job_handler_retryable_error',
          retryAfterMs: outcome.reason === 'circuit_open' ? AI_CIRCUIT_BREAKER_COOLDOWN_MS : 60_000,
        };
      }
      logger?.info('editorial.rewrite_draft.skipped_flag_off');
      return { kind: 'success' };
    }

    const aiRunId = await aiRunIdForRewriteAttempt(jobId, generation, 0);
    const aiRun: EditorialCommitInput['aiRun'] = {
      ...buildAiRun(observed, inputHash, rewriteFinishedAtMs),
      id: aiRunId,
    };
    const otherAiRuns = await Promise.all(
      (observed.otherAttempts ?? []).map(async (a) => ({
        ...buildAiRun(a, inputHash, rewriteFinishedAtMs),
        id: await aiRunIdForRewriteAttempt(jobId, generation, a.attemptIndex + 1),
      })),
    );

    // ---- 8a. SUCCESS: the rewritten text replaces the raw text in
    // place (raw preserved for audit); the fenced batch is the
    // authority — a lost fence / changed document writes zero rows.
    if (outcome.kind === 'rewritten') {
      const rewritten = applyRewriteToDocument(parsed.document, {
        headlineFa: outcome.rewrite.headlineFa,
        summaryFa: outcome.rewrite.summaryFa,
        verdict: outcome.rewrite.verdict,
        categoryEmoji: outcome.rewrite.categoryEmoji,
        trustLabel: outcome.rewrite.trustLabel,
        spoilerSentence: outcome.rewrite.spoilerSentence,
        model: outcome.modelId,
        promptVersion: AI_REWRITE_PROMPT_VERSION,
        soulVersion: AI_REWRITE_SOUL_VERSION,
        attempts: attemptsSpent + 1,
        rewrittenAtMs: rewriteFinishedAtMs,
        ...report,
      });
      const commit = await commitRewriteResult(executor, {
        jobId,
        generation,
        fenceNowMs: rewriteFinishedAtMs,
        draftId: draft.id,
        documentJson: JSON.stringify(rewritten),
        title: outcome.rewrite.headlineFa,
        aiRun,
        otherAiRuns,
        expectedDocumentJson: draft.document_json,
      });
      if (!commit.documentUpdated) {
        logger?.warn('editorial.rewrite_draft.ownership_fence_lost');
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      logger?.info('editorial.rewrite_draft.rewritten', {
        draftId: draft.id,
        model: outcome.modelId,
        attempts: attemptsSpent + 1,
      });
      return { kind: 'success' };
    }

    // ---- 8b. SAFETY REFUSAL: terminal — mark failed, job completes.
    // The bridge never auto-publishes the draft until a human reviews it.
    if (outcome.kind === 'refusal') {
      const failed = markRewriteFailedOnDocument(parsed.document, {
        reason: 'provider_safety_refusal',
        promptVersion: AI_REWRITE_PROMPT_VERSION,
        soulVersion: AI_REWRITE_SOUL_VERSION,
        attempts: attemptsSpent + 1,
        failedAtMs: rewriteFinishedAtMs,
        ...report,
      });
      const commit = await commitRewriteResult(executor, {
        jobId,
        generation,
        fenceNowMs: rewriteFinishedAtMs,
        draftId: draft.id,
        documentJson: JSON.stringify(failed),
        title: null,
        aiRun,
        otherAiRuns,
        expectedDocumentJson: draft.document_json,
      });
      if (!commit.documentUpdated) {
        logger?.warn('editorial.rewrite_draft.ownership_fence_lost');
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      logger?.info('editorial.rewrite_draft.refused', { draftId: draft.id });
      return { kind: 'success' };
    }

    // ---- 8c. QUOTA DENIED / BUDGET PRESSURE: defer to the next
    // Tehran-day reset WITHOUT consuming a rewrite attempt — NO document
    // write, the spent count does not move. The ai_runs row IS recorded
    // (the denial happened); its failure never changes the retry.
    // `budget_pressure` (ai-policy-v2.3: the reserve-window denial) takes
    // the SAME midnight deferral — refunds could reopen units sooner,
    // but the engine's only deferral primitive is the retry delay, and
    // midnight is the safe boundary for both.
    //
    // ADR-0097 §4 — the reason code MUST be `job_budget_parked`, not the
    // generic `job_handler_retryable_error`: the engine honors a
    // retryAfter floor past its 1h backoff cap ONLY for that code
    // (ADR-0083, `decideRetry`). With the generic code the midnight
    // deferral was clamped to 1h, so a denied rewrite re-ran hourly and
    // burned its 10 attempts before the reset.
    if (outcome.reason === 'budget_paced') {
      // Phase 93: same-window retry, no invocation spent. No real call
      // = no ai_runs row and the claim attempt is refunded; a real call
      // is recorded and keeps its attempt.
      const realCall = outcome.attempts.some((a) => a.providerCalled === true);
      if (realCall)
        await recordRealRewriteRun(jobId, generation, observed, inputHash, rewriteFinishedAtMs);
      return {
        kind: 'retry',
        reasonCode: realCall ? 'job_budget_parked' : 'job_budget_paced',
        retryAfterMs: pacedRetryDelayMs(jobId),
      };
    }
    if (outcome.reason === 'budget_denied' || outcome.reason === 'budget_pressure') {
      await recordRealRewriteRun(jobId, generation, observed, inputHash, rewriteFinishedAtMs);
      logger?.info('editorial.rewrite_draft.quota_deferred', { draftId: draft.id });
      return {
        kind: 'retry',
        reasonCode: 'job_budget_parked',
        retryAfterMs: msUntilNextBudgetResume(rewriteFinishedAtMs),
      };
    }

    // ---- 8d. Any other failed invocation: persist the spent count.
    // Below the initial 2-attempt budget that is `pending` plus the
    // engine's bounded retry (the next generation runs attempt #2);
    // at or past it — the initial round AND every Phase 77 recovery,
    // which is one invocation per job — the block is `failed` with a
    // fresh `failedAtMs` and the job completes, so the next call can
    // only come from a seam after the recovery backoff, never from a
    // 5-minute in-job loop. Auth failure is `failed` at once:
    // terminal, no recovery, a human fixes the key.
    const spent = attemptsSpent + 1;
    const markFailed =
      spent >= AI_REWRITE_MAX_ATTEMPTS_PER_DRAFT || outcome.reason === 'provider_auth_failed';
    const nextDocument = markFailed
      ? markRewriteFailedOnDocument(parsed.document, {
          reason: outcome.reason,
          promptVersion: AI_REWRITE_PROMPT_VERSION,
          soulVersion: AI_REWRITE_SOUL_VERSION,
          attempts: spent,
          failedAtMs: rewriteFinishedAtMs,
          ...report,
        })
      : markRewritePendingOnDocument(parsed.document, {
          promptVersion: AI_REWRITE_PROMPT_VERSION,
          soulVersion: AI_REWRITE_SOUL_VERSION,
          attempts: spent,
          ...report,
        });
    const commit = await commitRewriteResult(executor, {
      jobId,
      generation,
      fenceNowMs: rewriteFinishedAtMs,
      draftId: draft.id,
      documentJson: JSON.stringify(nextDocument),
      title: null,
      aiRun,
      otherAiRuns,
      expectedDocumentJson: draft.document_json,
    });
    if (!commit.documentUpdated) {
      logger?.warn('editorial.rewrite_draft.ownership_fence_lost');
      return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
    }
    if (markFailed) {
      logger?.info('editorial.rewrite_draft.failed', {
        draftId: draft.id,
        reason: outcome.reason,
      });
      return { kind: 'success' };
    }
    logger?.info('editorial.rewrite_draft.pending_retry', {
      draftId: draft.id,
      reason: outcome.reason,
      attempts: spent,
    });
    return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
  }

  return { type: 'editorial.rewrite_draft', execute };
}
