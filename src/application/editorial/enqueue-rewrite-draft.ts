/**
 * Rewrite-job enqueue boundary (ADR-0070 §5, ADR-0086 §4): the ONLY way
 * an `editorial.rewrite_draft` durable job is created. The bridge calls
 * this AFTER a draft passes the auto-gate (owner order (i) — Gemini
 * Soul rewrites ONLY gate-approved drafts, as the last step before
 * publish); the prepare-draft handler NEVER enqueues a rewrite at
 * draft creation.
 *
 * The job row is inserted DIRECTLY through the job store (not through
 * the engine's `createDurableJob` — the caller has no engine
 * reference, and the engine is constructed AFTER the handlers): the
 * row lands `pending` with a deterministic id + idempotency key per
 * draft, and the engine's ordinary dispatch scan picks it up. The
 * payload is validated through the same `parseJobPayload` contract
 * before the insert, so a schema drift fails loud here instead of
 * planting an unexecutable row.
 *
 * Idempotency: the idempotency key AND the job id are deterministic per
 * draft id — re-enqueueing the same draft resolves the SAME job row
 * (`jobs.idempotency_key` UNIQUE); an incompatible re-use is the
 * engine's `conflict` outcome, surfaced verbatim, never swallowed.
 * Phase 77: a due recovery of a `failed` draft additionally seeds the
 * spent-invocation count, so it is a NEW job per recovery round (the
 * initial job succeeded when it marked the draft failed) while every
 * seam noticing the same due failure still derives that one row.
 *
 * Best-effort by design: the caller treats an enqueue failure as a
 * WARN, never as a bridge failure — the draft stays `ready` and the
 * next bridge pass re-enqueues. A missed enqueue leaves the draft raw;
 * the bridge defers it while the flag is on (see
 * docs/OPEN_DECISIONS.md — the backfill question for pre-existing raw
 * drafts).
 *
 * `maxAttempts: 10` (engine default is 3): one execution per rewrite
 * invocation (max 2 in the initial job, 1 per recovery job) PLUS
 * quota-deferral and circuit-cooldown retries, so 10 executions cover
 * the service budget with headroom across quota days.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import { createJob } from '../../adapters/db/job-store';
import { canonicalizeJson, parseJobPayload } from '../../domain/jobs/payloads';
import {
  editorialRewriteDraftIdempotencyKey,
  rewriteJobIdForDraft,
} from '../../domain/editorial/identity';
import { isRewriteRecoveryDue } from '../../domain/ai/policy';
import { readRewriteBlock } from '../../domain/editorial/mapper';
import type { Logger } from '../../observability/logger';

/** Engine executions allowed for one draft's rewrite job (see header). */
export const REWRITE_JOB_MAX_ATTEMPTS = 10;

export type EnqueueRewriteDraftResult =
  | { readonly kind: 'created' | 'existing' | 'conflict'; readonly jobId: string }
  | { readonly kind: 'rejected'; readonly reason: 'payload_invalid' | 'store_error' };

export async function enqueueRewriteDraftForDraft(input: {
  readonly executor: DbExecutor;
  readonly draftId: string;
  readonly nowMs: number;
  readonly logger?: Logger;
  /** Phase 77: invocations already spent, for a due recovery round
   * (see identity.ts). Never combined with `manual`. */
  readonly recoveryAttempts?: number;
  readonly manual?: {
    readonly requestId: string;
    readonly closerShape: 'ps' | 'question' | 'reaction' | 'context' | 'none';
    readonly iranAngle: boolean;
  };
}): Promise<EnqueueRewriteDraftResult> {
  const canonical = canonicalizeJson({
    draftId: input.draftId,
    ...(input.manual === undefined ? {} : { manual: input.manual }),
  });
  const check = parseJobPayload('editorial.rewrite_draft', canonical);
  if (!check.ok) {
    input.logger?.warn('editorial.rewrite_enqueue.payload_invalid');
    return { kind: 'rejected', reason: 'payload_invalid' };
  }
  const recoveryAttempts = input.manual === undefined ? input.recoveryAttempts : undefined;
  const idempotencyKey = await editorialRewriteDraftIdempotencyKey(
    input.draftId,
    input.manual?.requestId,
    recoveryAttempts,
  );
  const jobId = await rewriteJobIdForDraft(
    input.draftId,
    input.manual?.requestId,
    recoveryAttempts,
  );
  try {
    const result = await createJob(
      input.executor,
      {
        id: jobId,
        type: 'editorial.rewrite_draft',
        idempotencyKey,
        canonicalPayloadJson: canonical,
        // Phase 93: converting a ready draft beats making more drafts.
        priority: 60,
        runAfterMs: input.nowMs,
        maxAttempts: REWRITE_JOB_MAX_ATTEMPTS,
        aggregateType: 'draft',
        aggregateId: input.draftId,
      },
      input.nowMs,
    );
    input.logger?.info('editorial.rewrite_enqueue.created', {
      draftId: input.draftId,
      jobId: result.jobId,
      kind: result.kind,
    });
    return result;
  } catch {
    input.logger?.warn('editorial.rewrite_enqueue.store_error', { draftId: input.draftId });
    return { kind: 'rejected', reason: 'store_error' };
  }
}

/**
 * Phase 77 — the ONE rewrite seam every caller shares (auto bridge,
 * human-approval sweep, human-approval gate): read the stored block
 * and either report the Soul text landed, report a `failed` draft
 * that must wait (terminal reason, backoff not elapsed, or total cap
 * spent — `isRewriteRecoveryDue` decides, the same function the
 * handler re-checks at execution), or ensure the job exists — the
 * initial job for an un-rewritten draft, a NEW round-seeded job for a
 * due recovery. No scan of its own: callers already hold the document
 * from their bounded scans, so recovery costs zero extra reads.
 */
export async function ensureRewriteJobForDocument(input: {
  readonly executor: DbExecutor;
  readonly draftId: string;
  readonly documentJson: string;
  readonly nowMs: number;
  readonly logger?: Logger;
}): Promise<'rewritten' | 'failed' | 'enqueued' | 'rejected'> {
  const block = readRewriteBlock(input.documentJson);
  if (block?.status === 'rewritten') return 'rewritten';
  const recovery = block?.status === 'failed';
  if (recovery && !isRewriteRecoveryDue(block, input.nowMs)) return 'failed';
  try {
    const outcome = await enqueueRewriteDraftForDraft({
      executor: input.executor,
      draftId: input.draftId,
      nowMs: input.nowMs,
      logger: input.logger,
      // A due recovery always carries a valid attempts count
      // (isRewriteRecoveryDue proved it); it seeds the round's job.
      ...(recovery ? { recoveryAttempts: block.attempts } : {}),
    });
    return outcome.kind === 'rejected' ? 'rejected' : 'enqueued';
  } catch {
    return 'rejected';
  }
}
