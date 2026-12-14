/**
 * ADR-0094 — the human-approval Soul gate: the ONE check every
 * human-approval enqueue runs (bot panel `approveAndEnqueue`, web
 * panel `approveAndEnqueue`, web panel `approveDraft`) AFTER the
 * fenced human transition and BEFORE the outbox enqueue. The human
 * approval is durable by then (the draft is `approved`); this gate
 * decides only whether the publication may be enqueued yet:
 *
 *   - flag OFF ⇒ 'rewritten' (the gate is inert — today's behavior,
 *     the flag is the kill-switch);
 *   - draft rewrite.status = 'rewritten' ⇒ 'rewritten' (enqueue);
 *   - 'failed' terminally / not yet due a recovery / cap-spent ⇒
 *     'rewrite_failed' (never publish a failed draft);
 *   - anything else (absent / 'pending' / unparsable, or a Phase 77
 *     due recoverable failure) ⇒ the rewrite job is ensured through
 *     the shared seam (idempotent per draft, or per recovery round —
 *     a second Approve tap resolves the SAME job row) and the outcome is
 *     'rewrite_pending': NO publication is enqueued this tap. The
 *     human-approval sweeper (`human-approval-sweep`, run by the
 *     bridge tick) enqueues the publication once the rewrite lands.
 *
 * The rewrite handler accepts `approved` drafts (ADR-0094), so the
 * job enqueued here actually runs on the approved draft — the draft
 * does not go back to `ready` while it waits.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import { findDraftById } from '../../adapters/db/editorial-store';
import type { Logger } from '../../observability/logger';
import { ensureRewriteJobForDocument } from './enqueue-rewrite-draft';

export type HumanApprovalSoulGateResult =
  | { readonly kind: 'rewritten' }
  | { readonly kind: 'rewrite_pending' }
  | { readonly kind: 'rewrite_failed' }
  | { readonly kind: 'enqueue_failed' };

export async function ensureSoulRewriteForHumanApproval(input: {
  readonly executor: DbExecutor;
  readonly draftId: string;
  readonly rewriteEnabled: boolean;
  readonly nowMs: number;
  readonly logger?: Logger;
}): Promise<HumanApprovalSoulGateResult> {
  if (input.rewriteEnabled !== true) {
    return { kind: 'rewritten' };
  }
  const draft = await findDraftById(input.executor, input.draftId);
  if (draft === null) {
    // Unreachable after the fenced transition (the draft exists), but
    // a missing draft must never enqueue — the caller's not_found path
    // owns this; fail closed here.
    return { kind: 'enqueue_failed' };
  }
  const seam = await ensureRewriteJobForDocument({
    executor: input.executor,
    draftId: input.draftId,
    documentJson: draft.document_json,
    nowMs: input.nowMs,
    logger: input.logger,
  });
  if (seam === 'rewritten') {
    return { kind: 'rewritten' };
  }
  if (seam === 'failed') {
    input.logger?.warn('publishing.human_approval.rewrite_failed', { draftId: input.draftId });
    return { kind: 'rewrite_failed' };
  }
  if (seam === 'rejected') {
    input.logger?.warn('publishing.human_approval.rewrite_enqueue_failed', {
      draftId: input.draftId,
    });
    return { kind: 'enqueue_failed' };
  }
  return { kind: 'rewrite_pending' };
}
