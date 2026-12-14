/**
 * ADR-0094 — the human-approval sweeper: the convergence half of the
 * Soul gate. The gate (`human-approval-soul-gate`) defers a human
 * approval while the Soul rewrite is still running — the draft is
 * `approved` but no publication exists yet — and the send guard defers
 * a live publication row whose draft is un-rewritten. Neither deferral
 * may strand a draft: this sweep runs on every bridge tick (any
 * non-paused mode) and does two bounded scans:
 *
 *   1. `approved` drafts with NO publication row: a `rewritten` draft
 *      gets its `pub:human:<draftId>` publication enqueued (the same
 *      deterministic id, priority and approval mode the panel's
 *      approve path uses — the enqueue is idempotent, so a racing
 *      Approve tap absorbs as a duplicate); a `failed` rewrite is
 *      never published — Phase 77, a due recoverable failure gets a
 *      new round-seeded recovery job through the shared seam, a
 *      terminal / not-yet-due / cap-spent one waits for a human;
 *      anything else gets its rewrite job ensured and waits.
 *   2. still-waiting publications (`pending` / `retry_wait`) whose
 *      draft is un-rewritten: the rewrite job is ensured, so the send
 *      guard's `rewrite_pending` deferral converges once the rewrite
 *      lands instead of cycling to a dead-letter. This is the path
 *      for a publication enqueued by a direct D1 write (or before
 *      this phase), whose draft never passed the human gate.
 *
 * The caller previews newly-enqueued publications through the READY
 * sender (Link 4.5) and the scan publishes them — the sweeper itself
 * never sends. A missing Soul version skips the enqueues (a
 * publication without a Soul stamp is never created quietly — the
 * slice-8 contract) but still ensures rewrite jobs.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  listApprovedDraftsWithoutPublication,
  listPendingPublicationsWithDrafts,
} from '../../adapters/db/editorial-store';
import { enqueuePublication } from '../../adapters/db/publication-outbox-store';
import { getCurrentSoulVersion } from '../../adapters/db/soul-store';
import { readRewriteStatus } from '../../domain/editorial/mapper';
import type { PublishMode } from '../../domain/publishing/publishing-settings';
import type { Logger } from '../../observability/logger';
import { ensureRewriteJobForDocument } from '../editorial/enqueue-rewrite-draft';

/** The human-approve enqueue priority (the panels' constant, same value). */
export const HUMAN_PUBLISH_PRIORITY_SCORE = 80;

/** One sweep pass bridges at most this many approved drafts. */
export const HUMAN_APPROVAL_SWEEP_LIMIT = 5;

export interface HumanApprovalSweepReport {
  /** Publications newly enqueued this pass (for the READY sender). */
  readonly enqueuedPublications: readonly {
    readonly publicationId: string;
    readonly draftId: string;
  }[];
  readonly enqueued: number;
  /** Rewrite jobs ensured (created or already existing) this pass. */
  readonly rewriteJobsEnsured: number;
  /** Drafts not enqueued — rewrite failed terminally, not yet due a
   * recovery, or cap-spent (Phase 77; part 1 only). */
  readonly failedRewrite: number;
  /** Drafts that failed the enqueue or the rewrite-job enqueue. */
  readonly rejected: number;
}

export async function sweepHumanApprovedDrafts(input: {
  readonly executor: DbExecutor;
  readonly destination: string;
  readonly mode: PublishMode;
  readonly nowMs: number;
  /** Phase 77: explicit `false` ensures NO rewrite jobs — the handler
   * succeeds a flag-off job with zero work, which would spend its
   * deterministic (or recovery-round) identity. Absent keeps the
   * historical ensure-always behavior for direct callers. */
  readonly rewriteEnabled?: boolean;
  readonly logger?: Logger;
}): Promise<HumanApprovalSweepReport> {
  const enqueuedPublications: { publicationId: string; draftId: string }[] = [];
  let enqueued = 0;
  let rewriteJobsEnsured = 0;
  let failedRewrite = 0;
  let rejected = 0;

  const soulVersion = await getCurrentSoulVersion(input.executor);
  const approvalMode =
    input.mode === 'approval' ? 'approval' : input.mode === 'safe-auto' ? 'safe_auto' : 'auto';

  // Part 1 — approved drafts with no publication row yet.
  const approved = await listApprovedDraftsWithoutPublication(input.executor, {
    limit: HUMAN_APPROVAL_SWEEP_LIMIT,
  });
  for (const draft of approved) {
    const rewriteStatus = readRewriteStatus(draft.document_json);
    if (rewriteStatus !== 'rewritten') {
      if (input.rewriteEnabled === false) {
        if (rewriteStatus === 'failed') failedRewrite += 1;
        continue;
      }
      const seam = await ensureRewriteJobForDocument({
        executor: input.executor,
        draftId: draft.id,
        documentJson: draft.document_json,
        nowMs: input.nowMs,
        logger: input.logger,
      });
      if (seam === 'failed') {
        failedRewrite += 1;
        input.logger?.warn('publishing.human_approval_sweep.rewrite_failed_skipped', {
          draftId: draft.id,
        });
      } else if (seam === 'enqueued') {
        rewriteJobsEnsured += 1;
      } else if (seam === 'rejected') {
        rejected += 1;
        input.logger?.warn('publishing.human_approval_sweep.rewrite_enqueue_failed', {
          draftId: draft.id,
        });
      }
      continue;
    }
    if (soulVersion === null) {
      rejected += 1;
      input.logger?.warn('publishing.human_approval_sweep.soul_version_unknown', {
        draftId: draft.id,
      });
      continue;
    }
    const outcome = await enqueuePublication(input.executor, {
      publicationId: `pub:human:${draft.id}`,
      draftId: draft.id,
      destination: input.destination,
      priorityScore: HUMAN_PUBLISH_PRIORITY_SCORE,
      approvalMode,
      nowMs: input.nowMs,
      soulVersion,
    });
    if (outcome.kind === 'created') {
      enqueued += 1;
      enqueuedPublications.push({ publicationId: `pub:human:${draft.id}`, draftId: draft.id });
    } else if (outcome.kind === 'duplicate') {
      // A racing Approve tap enqueued first — the row exists, the
      // scan publishes it; nothing more to do here.
    } else {
      rejected += 1;
      input.logger?.warn('publishing.human_approval_sweep.enqueue_rejected', {
        draftId: draft.id,
        reason: outcome.reason,
      });
    }
  }

  // Part 2 — waiting publications whose draft is still un-rewritten:
  // ensure the rewrite job exists so the send guard's deferral
  // converges. Only pre-publish drafts can be rewritten (the handler
  // refuses terminal states); anything else is already decided.
  const pending = await listPendingPublicationsWithDrafts(input.executor, {
    limit: HUMAN_APPROVAL_SWEEP_LIMIT * 2,
  });
  for (const row of pending) {
    if (
      row.draftStatus !== 'ready' &&
      row.draftStatus !== 'approved' &&
      row.draftStatus !== 'auto_approved'
    ) {
      continue;
    }
    if (readRewriteStatus(row.documentJson) === 'rewritten' || input.rewriteEnabled === false) {
      continue;
    }
    // Phase 77: the shared seam — a due recoverable failure gets its
    // round-seeded recovery job (the old ensure resolved the succeeded
    // initial job); a terminal/not-due failure ensures nothing and the
    // send guard keeps holding the publication, never raw.
    const seam = await ensureRewriteJobForDocument({
      executor: input.executor,
      draftId: row.draftId,
      documentJson: row.documentJson,
      nowMs: input.nowMs,
      logger: input.logger,
    });
    if (seam === 'enqueued') {
      rewriteJobsEnsured += 1;
    } else if (seam === 'rejected') {
      rejected += 1;
      input.logger?.warn('publishing.human_approval_sweep.rewrite_enqueue_failed', {
        draftId: row.draftId,
      });
    }
  }

  return { enqueuedPublications, enqueued, rewriteJobsEnsured, failedRewrite, rejected };
}
