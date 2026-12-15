/**
 * The draft→publication bridge (slice 9 — Link 4).
 *
 * Until this slice NOTHING converted a ready / `auto_approved` draft into
 * a `publications` outbox row: `enqueuePublication` was called in
 * production only by the album producer (which has zero production
 * callers), `evaluateAutoPublishGate` and the auto-approval transition
 * had zero callers at all. This bridge is the production route:
 *
 *   ready draft → ag2 AUTO GATE (stored bytes only) → fenced
 *   `auto_approved` transition → idempotent `enqueuePublication`
 *   (the pidek1 key over draft + destination).
 *
 * THE GATES (each independent, each fail-closed):
 *  - MODE: the bridge runs ONLY while the D1 publishing mode is `auto`
 *    or `safe-auto`. `paused` and `approval` skip with ZERO writes — a
 *    paused deployment can never publish through this bridge, and an
 *    approval-mode deployment never auto-approves a draft a human has
 *    not read. The mode is the caller-supplied (cron-read) D1 setting,
 *    never an env var.
 *  - FRESHNESS (ADR-0079 §3.3): before the gate verdict, a draft whose
 *    primary source item is older than 48h — or whose claims carry a
 *    date already past — is RETIRED (a `quality_rejections` row + the
 *    draft leaves `ready` for `rejected`), never bridged, never
 *    deferred. A draft with no reference items skips the check.
 *  - THE GATE VERDICT: only an `eligible_auto` or `eligible_short`
 *    verdict reaches the transition (ADR-0092 §2: short news is a
 *    legitimate compact format, not a thin main post). A
 *    `requires_review` verdict (a claim the fact-guard could not
 *    ground) or a `refused` verdict (no measurable basis) leaves the
 *    draft exactly `ready` — the human review path stays, and nothing
 *    is enqueued.
 *  - ELIGIBILITY IS NOT ACTIVATION: the fenced transition takes the
 *    bridge's own enablement (the mode check above) AND the eligible
 *    verdict — either one missing refuses with ZERO writes (the
 *    auto-approval store's own contract).
 *  - THE SOUL STAMP: the bridge reads the ACTIVE Soul version
 *    (`soul.current_version`, fail-soft) and stamps it on the
 *    publication row (migration 0011). When NO Soul version is
 *    resolvable the WHOLE pass skips with ZERO writes — a publication
 *    without a Soul stamp is never created quietly (the slice-8
 *    contract: every published post carries its `soul_version`).
 *
 * THE PRIORITY (P1, 80 — the documented breaking-news class): an
 * auto-approved draft is ag2-eligible (grounded, official/verified
 * claims), so it rides P1 — publish within 30–90 minutes (ADR-0079
 * §3.6), NOT quiet-gated (a P2/P3 draft would defer to the next
 * active Tehran window, stranding same-night breaking news until
 * morning). It is NEVER P0: no daily-cap bypass, no auto-pin — P0
 * stays reserved for human-flagged very-big news.
 *
 * BOUNDARIES: bounded work only (at most `limit` drafts per pass,
 * default 5); no transport, no send, no AI — the scheduler's scan is
 * the ONLY sender, in a later cron step. A `duplicate` enqueue (the
 * same draft bridged twice) is the honest absorption, never a second
 * row.
 *
 * ADR-0068 — LANE + CAP (the bridge also shapes WHAT reaches the
 * outbox, it never just forwards the gate):
 * - GUIDE LANE: a draft whose source URL carries `/guide/` rides
 *   the guide lane — at most ONE guide per pass, at P2 priority
 *   (60). Guides are never dropped; deferred guides stay `ready`.
 * - CATEGORY CAP: the arp1 40%-of-rolling-six cap runs HERE, over
 *   the published trail PLUS the categories approved in this pass
 *   (eventDriven false — the bridge has no story-layer provider).
 *   An over-cap draft stays `ready` (deferred, never rejected):
 *   the scheduler remains the enforcement backstop at send time,
 *   and an unclassifiable draft skips the cap check.
 *   ADR-0076 — SINGLE-CATEGORY POOL: the cap is a MIX-SHAPING rule,
 *   so it applies only when the ready pool holds another mix
 *   category. A pool of one category cannot be shaped — deferring
 *   its drafts would throttle the channel's only content and stall
 *   forever (the trail can never dilute without a publication).
 *   The pool is read once per pass (the whole ready set, not the
 *   scanned five); an unreadable pool fails the pass with zero
 *   writes, like an unreadable history.
 *
 * ADR-0070 — REWRITE SEAM (ADR-0086 §4, owner order (i)): when the
 * caller threads `rewriteRequired` (the AI_GEMINI_REWRITE_ENABLED
 * flag, resolved once per cron pass), Gemini Soul rewrites ONLY
 * gate-approved drafts — Soul is the LAST step before publish. The
 * seam runs AFTER the gate passes (after the eligible verdict is
 * recorded, before lane/cap): an un-rewritten draft gets its rewrite
 * job enqueued HERE and defers this pass (`deferredRewrite`, left
 * `ready`) — the rewrite lands, the next pass re-gates the rewritten
 * bytes and bridges. A `rewrite.status = 'failed'` draft is never
 * bridged raw: Phase 77, a recoverable failure whose backoff elapsed
 * gets a NEW round-seeded recovery job HERE (this same bounded scan,
 * after freshness and the gate above — an old failed draft is
 * re-checked by both before any recovery, never bypassed), while a
 * terminal / not-yet-due / cap-spent failure waits (`failedRewrite`).
 * When the flag
 * is OFF the bridge behaves exactly as today (raw drafts publish) —
 * the flag is the kill-switch.
 *
 * ADR-0086 §7 — OFF-TOPIC RETIREMENT: a `requires_review` verdict
 * with reason `off_topic_discount` is a POLICY rejection, not a thin
 * draft — it is terminally retired (a `quality_rejections` row +
 * the draft leaves `ready` for `rejected`, mirroring the stale
 * path), never deferred. The gate itself never writes.
 *
 * ADR-0074 — RE-EVALUATION + PROGRESS: the gate reads STORED reports
 * only, and a stored pre-ADR-0066 report keeps its false numbers
 * findings forever. When the gate fails a draft on a numbers finding,
 * the bridge re-runs the fact-guard over the draft's own stored claims
 * + the stored source item (the CURRENT folded lens) and replaces the
 * stored report when the rebuild validates — then the gate decides on
 * the REBUILT bytes. A re-evaluation that cannot validate leaves the
 * stored report untouched. ADR-0082 — the same trigger fires when the
 * gate REFUSES a draft for a missing report (`report_absent`, the
 * flag-off shape): the service BUILDS the report from the stored bytes
 * and the gate re-decides on the rebuilt document. One attempt per
 * draft per pass: after a successful build the report exists, so later
 * passes never re-trigger. And the scan itself is progress-ordered
 * (migration 0013: `draft_gate_evaluations`): each pass records every
 * gate verdict and orders by consecutive failures, so
 * deterministically-failing drafts sink below unevaluated ones instead
 * of head-blocking the queue forever.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  finalizeStaleGateEvaluations,
  findStoryContentType,
  findStoryReferenceItems,
  listReadyDraftContentTypes,
  listReadyDraftsForBridge,
  recordGateEvaluation,
  type EditorialSourceItemRow,
} from '../../adapters/db/editorial-store';
import { recordQualityRejection } from '../../adapters/db/near-dup-store';
import {
  FRESHNESS_MAX_AGE_MS,
  isDraftStale,
  readDraftClaimDatePhrases,
} from '../../domain/publishing/draft-freshness';
import { reevaluateDraftFactGuard } from '../editorial/fact-guard-reevaluation';
import { approveDraftForAutoPublication } from '../../adapters/db/auto-approval-store';
import {
  enqueuePublication,
  listRecentPublishedHistory,
  type EnqueueOutcome,
} from '../../adapters/db/publication-outbox-store';
import { getCurrentSoulVersion } from '../../adapters/db/soul-store';
import { ensureRewriteJobForDocument } from '../editorial/enqueue-rewrite-draft';
import { evaluateAutoPublishGate } from '../../domain/publishing/auto-gate';
import { categoriesFromRawJson } from '../../domain/publishing/topic-filter';
import {
  CATEGORY_ROLLING_WINDOW,
  enforceCategoryShare,
  WEEKLY_MIX_WINDOW_MS,
  type MixCategory,
} from '../../domain/publishing/anti-robot';
import { mapContentTypeToMixCategory } from './scheduler-policy';
import {
  classifyPostLane,
  GUIDE_PUBLISH_PRIORITY_SCORE,
  MAX_GUIDES_PER_BRIDGE_PASS,
} from '../../domain/publishing/guide-lane';
import type { PublishMode } from '../../domain/publishing/publishing-settings';
import type { Logger } from '../../observability/logger';
import { readCategoryEmoji } from '../../domain/editorial/mapper';
import { autoPriorityScoreForCategory } from '../../domain/publishing/auto-priority';

/** The recent published history the cap reads (bounded, newest-first). */
export const AUTO_PUBLISH_HISTORY_LIMIT = 512;

/** One pass bridges at most this many ready drafts. */
export const AUTO_PUBLISH_BRIDGE_LIMIT = 5;

/**
 * ADR-0087 — a `requires_review` / `refused` verdict on frozen bytes is
 * deterministic: the bridge re-evaluates the same draft every 5-min tick
 * forever (live Dec 5: consecutive_failures up to 571 on orphaned rows).
 * After this many CONSECUTIVE failures the draft retires terminally
 * (rejected + eval `refused`) instead of staying `ready`. The rebuild
 * (ADR-0074/0082) gets its chance in the first passes; review is
 * currently off, so no human edit can change the verdict meanwhile.
 */
export const GATE_REQUIRES_REVIEW_MAX_FAILURES = 3;

export type AutoPublishBridgeReport =
  | {
      readonly kind: 'skipped';
      readonly reason: 'mode_blocks_auto' | 'soul_version_unknown';
    }
  | {
      readonly kind: 'bridged';
      /** Ready drafts observed this pass (≤ limit). */
      readonly scanned: number;
      /** Drafts that became `auto_approved` (incl. already-approved). */
      readonly approved: number;
      /** Publication rows newly created. */
      readonly enqueued: number;
      /**
       * ADR-0085 — the publications created THIS pass (publicationId +
       * draftId), in creation order. The cron's READY-post sender
       * consumes exactly these rows: a post enqueued here is previewed
       * once, immediately, and never again (no retry, no new tables —
       * the publication still publishes on the next tick if the
       * preview send fails).
       */
      readonly enqueuedPublications: readonly {
        readonly publicationId: string;
        readonly draftId: string;
      }[];
      /** Drafts whose publication row already existed. */
      readonly duplicates: number;
      /** Drafts the gate sent to human review (left `ready`). */
      readonly requiresReview: number;
      /** Drafts the gate refused for lack of a measurable basis. */
      readonly refused: number;
      /** ADR-0079 §3.3: stale drafts retired this pass (quality_rejections
       * row + draft left `ready` for `rejected`) — terminal, never a
       * deferral. */
      readonly retiredStale: number;
      /** ADR-0074: stored fact-guard reports rebuilt with the current
       * folded lens this pass (their stored findings cleared or moved). */
      readonly reevaluated: number;
      /** ADR-0074: re-evaluation attempts that could not validate and
       * left the stored report untouched (fail-closed skips, concurrent
       * changes, or evaluation-write failures). */
      readonly reevaluationSkipped: number;
      /** Drafts the guide lane deferred this pass (left `ready`). */
      readonly deferredGuideLane: number;
      /** Drafts the category cap deferred this pass (left `ready`). */
      readonly deferredCategoryCap: number;
      /** ADR-0070: drafts deferred because their Soul rewrite has not
       * landed yet (left `ready` for a later pass). */
      readonly deferredRewrite: number;
      /** ADR-0070/Phase 77: drafts not bridged — their rewrite failed
       * terminally, its recovery backoff has not elapsed, or the total
       * invocation cap is spent (left `ready`; a due recovery counts
       * as `deferredRewrite` instead). */
      readonly failedRewrite: number;
      /** ADR-0086 §7: discount/deal/off-topic drafts terminally
       * retired this pass (quality_rejections row + draft left `ready`
       * for `rejected`) — a policy rejection, never a deferral. */
      readonly rejectedOffTopic: number;
      /** ADR-0087: drafts terminally retired after
       * `GATE_REQUIRES_REVIEW_MAX_FAILURES` consecutive gate failures
       * (quality_rejections row + draft left `ready` for `rejected` +
       * eval recorded `refused`) — a deterministic failure on frozen
       * bytes, never a deferral. */
      readonly retiredGate: number;
      /** Drafts that failed the transition or the enqueue. */
      readonly rejected: number;
    };

/** ADR-0094 — moved to `src/domain/editorial/mapper.ts` (`readRewriteStatus`):
 * the bridge, the human-approval gate, the sweeper and the scheduler
 * send guard all read the same status from the same function. */

/**
 * ADR-0074 — record one gate verdict in the progress table. The write
 * is best-effort progress, never a gate: a recording failure is logged
 * and the pass continues — the verdicts stand either way, and the next
 * pass simply re-orders from the last durable state.
 */
async function recordGateEvaluationQuietly(
  input: {
    readonly executor: DbExecutor;
    readonly nowMs: number;
    readonly logger?: Logger;
  },
  draftId: string,
  outcome: 'eligible_auto' | 'eligible_short' | 'requires_review' | 'refused' | 'deferred',
  failureReason: string | null,
): Promise<void> {
  try {
    await recordGateEvaluation(input.executor, {
      draftId,
      outcome,
      failureReason,
      nowMs: input.nowMs,
    });
  } catch {
    input.logger?.warn('publishing.bridge.gate_evaluation_unrecorded', {
      draftId,
    });
  }
}

/**
 * ADR-0087 — terminally retire a draft whose gate verdict is
 * deterministic on frozen bytes (`requires_review` / `refused` for the
 * Nth consecutive time): a quality_rejections row namespaced
 * `gate:<content_hash>` + the fenced status update to `rejected` +
 * the eval row recorded `refused`, mirroring the stale/off-topic
 * retirement paths. The quality row needs a primary reference; without
 * one the fenced status update alone retires it. Returns true when the
 * draft left `ready` for `rejected`. A failure between the writes
 * leaves the draft `ready` and the next pass retries (convergent).
 */
async function retireGateFailingDraft(
  input: {
    readonly executor: DbExecutor;
    readonly nowMs: number;
    readonly logger?: Logger;
  },
  draft: { readonly id: string },
  primaryReference: EditorialSourceItemRow | undefined,
  failureReason: string,
): Promise<boolean> {
  try {
    if (primaryReference !== undefined) {
      await recordQualityRejection(input.executor, {
        id: `qr:gate:${draft.id}`,
        fingerprint: `gate:${primaryReference.content_hash}`,
        reason: failureReason,
        sourceItemId: primaryReference.id,
        nowMs: input.nowMs,
      });
    }
    const fence = await input.executor.run({
      sql: `UPDATE drafts SET status = 'rejected' WHERE id = ? AND status = 'ready'`,
      params: [draft.id],
    });
    if (fence.changes !== 1) {
      return false;
    }
  } catch {
    return false;
  }
  await recordGateEvaluationQuietly(input, draft.id, 'refused', failureReason);
  return true;
}

export async function bridgeReadyDrafts(input: {
  readonly executor: DbExecutor;
  readonly destination: string;
  readonly mode: PublishMode;
  readonly nowMs: number;
  readonly limit?: number;
  /**
   * ADR-0070 + ADR-0086 §4: true while AI_GEMINI_REWRITE_ENABLED is
   * on — a gate-eligible draft bridges only after its Soul rewrite
   * landed; the bridge enqueues the rewrite job for eligible drafts
   * that have none yet. False/absent ⇒ the bridge behaves exactly as
   * today (raw drafts publish).
   */
  readonly rewriteRequired?: boolean;
  readonly logger?: Logger;
}): Promise<AutoPublishBridgeReport> {
  if (input.mode !== 'auto' && input.mode !== 'safe-auto') {
    return { kind: 'skipped', reason: 'mode_blocks_auto' };
  }
  const soulVersion = await getCurrentSoulVersion(input.executor);
  if (soulVersion === null) {
    input.logger?.warn('publishing.bridge.soul_version_unknown');
    return { kind: 'skipped', reason: 'soul_version_unknown' };
  }
  // ADR-0087 — reconcile orphaned eval rows once per pass: a
  // `requires_review` eval whose draft already left `ready` (retired
  // stale/off-topic, or otherwise terminal) finalizes to `refused`, so
  // the progress table stops claiming a live hold. Best-effort: a
  // failure warns and the pass continues — the scan below is unaffected.
  try {
    const finalized = await finalizeStaleGateEvaluations(input.executor, {
      nowMs: input.nowMs,
    });
    if (finalized > 0) {
      input.logger?.info('publishing.bridge.stale_gate_evaluations_finalized', {
        finalized,
      });
    }
  } catch {
    input.logger?.warn('publishing.bridge.stale_gate_evaluations_finalize_failed');
  }
  // ADR-0074 — the progress-ordered scan (migration 0013): each pass
  // reaches unevaluated drafts first; deterministically-failing drafts
  // sink below fresh ones instead of head-blocking the queue.
  const drafts = await listReadyDraftsForBridge(input.executor, {
    limit: input.limit ?? AUTO_PUBLISH_BRIDGE_LIMIT,
  });
  // ADR-0068 — the category cap's history: the published trail mapped
  // to mix categories (the scheduler's own derivation, reused here so
  // the bridge and the send gate read the same world). An unreadable
  // history fails the WHOLE pass with zero writes — a cap that cannot
  // be evaluated never silently passes.
  const history = await listRecentPublishedHistory(input.executor, {
    nowMs: input.nowMs,
    limit: AUTO_PUBLISH_HISTORY_LIMIT,
  });
  // ADR-0076 — the ready pool's mix categories (ONE read per pass):
  // the category cap can only shape a mix when the pool holds another
  // category. An unreadable pool fails the WHOLE pass with zero writes
  // — a cap that cannot be evaluated never silently passes.
  const poolContentTypes = await listReadyDraftContentTypes(input.executor);
  const poolCategories = new Set<MixCategory>();
  for (const contentType of poolContentTypes) {
    const mapped = mapContentTypeToMixCategory(contentType);
    if (mapped.ok) poolCategories.add(mapped.category);
  }
  const publishedCategories: { readonly category: MixCategory; readonly atMs: number }[] = [];
  for (const entry of history) {
    if (entry.publishedAtMs < input.nowMs - WEEKLY_MIX_WINDOW_MS) continue;
    const mapped = mapContentTypeToMixCategory(entry.contentType);
    if (mapped.ok) {
      publishedCategories.push({ category: mapped.category, atMs: entry.publishedAtMs });
    }
  }
  let approved = 0;
  let enqueued = 0;
  const enqueuedPublications: { publicationId: string; draftId: string }[] = [];
  let duplicates = 0;
  let requiresReview = 0;
  let refused = 0;
  let retiredStale = 0;
  let reevaluated = 0;
  let reevaluationSkipped = 0;
  let deferredGuideLane = 0;
  let deferredCategoryCap = 0;
  let deferredRewrite = 0;
  let failedRewrite = 0;
  let rejectedOffTopic = 0;
  let retiredGate = 0;
  let rejected = 0;
  let guidesApproved = 0;
  // The categories approved in THIS pass ride the rolling window with
  // the pass instant — the cap sees the pass as it grows.
  const approvedCategories: MixCategory[] = [];
  const approvalMode = input.mode === 'safe-auto' ? 'safe_auto' : 'auto';
  for (const draft of drafts) {
    // ADR-0079 §3.3 — the freshness gate runs BEFORE the auto gate: a
    // stale draft is RETIRED, never bridged, never deferred (a deferral
    // would re-evaluate forever — the livelock family). The primary
    // reference item (first by id — the story's anchor source, the same
    // item the lane rule reads below) supplies the source age; the
    // claim date phrases supply the past-date rule. A draft with NO
    // reference items skips the check (no evidence to judge — the gate
    // decides on it instead). A lookup failure skips the draft this
    // pass (rejected): a read failure must never retire news.
    let references: readonly EditorialSourceItemRow[];
    try {
      references = await findStoryReferenceItems(input.executor, draft.story_id, 1);
    } catch {
      rejected += 1;
      input.logger?.warn('publishing.bridge.reference_lookup_failed', {
        draftId: draft.id,
      });
      continue;
    }
    const primaryReference = references[0];
    if (
      primaryReference?.approval_policy === 'signal_only' ||
      primaryReference?.approval_policy === 'never_publish'
    ) {
      await input.executor
        .run({
          sql: `UPDATE drafts SET status='rejected' WHERE id=? AND status='ready'`,
          params: [draft.id],
        })
        .catch(() => undefined);
      rejected += 1;
      input.logger?.warn('publishing.bridge.signal_only_refused', { draftId: draft.id });
      continue;
    }
    if (primaryReference !== undefined) {
      const freshness = isDraftStale({
        sourcePublishedAtMs: primaryReference.published_at_ms,
        claimDatePhrases: readDraftClaimDatePhrases(draft.document_json),
        nowMs: input.nowMs,
        maxAgeMs: FRESHNESS_MAX_AGE_MS,
      });
      if (freshness.stale) {
        // Terminal retirement: a quality_rejections row (the fingerprint
        // is namespaced `stale:<content_hash>` so it never collides with
        // the near-dup namespace) + the draft leaves `ready` for
        // `rejected` — migration 0001 CHECK-constrains drafts.status and
        // `rejected` is the fitting terminal value (the bridge only scans
        // `ready`, so it never re-enqueues). The rejection write runs
        // first; the fenced status update follows — a failure between
        // them leaves the draft `ready` and the next pass refreshes the
        // rejection row and retries the update (convergent, never lost).
        try {
          await recordQualityRejection(input.executor, {
            id: `qr:stale:${draft.id}`,
            fingerprint: `stale:${primaryReference.content_hash}`,
            reason: freshness.reason,
            sourceItemId: primaryReference.id,
            nowMs: input.nowMs,
          });
          const fence = await input.executor.run({
            sql: `UPDATE drafts SET status = 'rejected' WHERE id = ? AND status = 'ready'`,
            params: [draft.id],
          });
          if (fence.changes !== 1) {
            rejected += 1;
            input.logger?.warn('publishing.bridge.stale_retirement_fence_rejected', {
              draftId: draft.id,
            });
            continue;
          }
        } catch {
          rejected += 1;
          input.logger?.warn('publishing.bridge.stale_retirement_failed', {
            draftId: draft.id,
          });
          continue;
        }
        retiredStale += 1;
        continue;
      }
    }
    // ADR-0074 — the gate verdict, on the CURRENT bytes. A
    // requires_review verdict on a numbers finding is the stale-report
    // family: re-run the fact-guard with the current folded lens and
    // decide on the REBUILT bytes when the rebuild validates. ADR-0082
    // — a refused verdict on a MISSING report is the flag-off family:
    // build the report from the stored bytes and decide on the rebuilt
    // document the same way. Every other verdict stands as evaluated.
    let documentJson = draft.document_json;
    // Phase 76: the gate re-classifies the SOURCE item with today's
    // classifier and floors the stored evidence — an old ready thin
    // or minor-interview draft never bridges.
    const gateSource =
      primaryReference === undefined
        ? undefined
        : {
            title: primaryReference.title,
            excerpt: primaryReference.body_excerpt ?? undefined,
            canonicalUrl: primaryReference.canonical_url,
            categories: categoriesFromRawJson(primaryReference.raw_json),
          };
    let verdict = evaluateAutoPublishGate(documentJson, gateSource);
    const needsReevaluation =
      (verdict.kind === 'requires_review' &&
        verdict.reason === 'fact_guard_findings' &&
        verdict.claims.some((claim) =>
          claim.findings.includes('number_not_observed_in_evidence'),
        )) ||
      (verdict.kind === 'refused' && verdict.reason === 'report_absent');
    if (needsReevaluation) {
      try {
        const rebuilt = await reevaluateDraftFactGuard({
          executor: input.executor,
          draftId: draft.id,
          documentJson,
          nowMs: input.nowMs,
          logger: input.logger,
        });
        if (rebuilt.kind === 'updated') {
          reevaluated += 1;
          documentJson = rebuilt.documentJson;
          verdict = evaluateAutoPublishGate(documentJson, gateSource);
        } else if (rebuilt.kind === 'skipped') {
          reevaluationSkipped += 1;
          input.logger?.warn('publishing.bridge.fact_guard_reevaluation_skipped', {
            draftId: draft.id,
            reason: rebuilt.reason,
          });
        } else if (rebuilt.kind === 'concurrent_change') {
          // The document moved underneath us — the verdict we hold is
          // for stale bytes. Skip this draft this pass; the next pass
          // re-reads the new bytes. The recorded verdict is the ORIGINAL
          // one (requires_review for the numbers family, refused for a
          // report built from absent — ADR-0082).
          reevaluationSkipped += 1;
          input.logger?.warn('publishing.bridge.fact_guard_reevaluation_concurrent_change', {
            draftId: draft.id,
          });
          if (verdict.kind === 'requires_review') {
            await recordGateEvaluationQuietly(input, draft.id, 'requires_review', verdict.reason);
            requiresReview += 1;
          } else if (verdict.kind === 'refused') {
            await recordGateEvaluationQuietly(input, draft.id, 'refused', verdict.reason);
            refused += 1;
          }
          continue;
        }
        // 'unchanged' / 'not_applicable': the stored report is current
        // (or has no numbers findings) — the verdict stands.
      } catch {
        // A re-evaluation failure never kills the pass: the draft stays
        // `ready` for human review and the next draft is still scanned.
        reevaluationSkipped += 1;
        input.logger?.warn('publishing.bridge.fact_guard_reevaluation_failed', {
          draftId: draft.id,
        });
      }
    }
    if (verdict.kind === 'requires_review') {
      if (verdict.reason === 'off_topic_discount') {
        // ADR-0086 §7 — terminal retirement, mirroring the stale path:
        // a discount/deal/off-topic draft is a POLICY rejection, not a
        // thin draft — it never re-enters the queue. The quality row
        // needs a primary reference (fingerprint + source item); without
        // one the fenced status update alone retires it. A failure
        // between the row and the fence leaves the draft `ready` and
        // the next pass retries (convergent, never lost).
        let retired = false;
        try {
          if (primaryReference !== undefined) {
            await recordQualityRejection(input.executor, {
              id: `qr:offtopic:${draft.id}`,
              fingerprint: `offtopic:${primaryReference.content_hash}`,
              reason: 'off_topic_discount',
              sourceItemId: primaryReference.id,
              nowMs: input.nowMs,
            });
          }
          const fence = await input.executor.run({
            sql: `UPDATE drafts SET status = 'rejected' WHERE id = ? AND status = 'ready'`,
            params: [draft.id],
          });
          retired = fence.changes === 1;
        } catch {
          retired = false;
        }
        await recordGateEvaluationQuietly(input, draft.id, 'requires_review', verdict.reason);
        if (retired) {
          rejectedOffTopic += 1;
          continue;
        }
        rejected += 1;
        input.logger?.warn('publishing.bridge.off_topic_retirement_failed', {
          draftId: draft.id,
        });
        continue;
      }
      // ADR-0087 — deterministic failure on frozen bytes: this
      // evaluation is the Nth consecutive failure (the row carries the
      // count BEFORE this pass), so the draft retires terminally instead
      // of being re-evaluated on every tick forever. Below the threshold
      // it stays `ready` for human review.
      if (draft.consecutive_failures + 1 >= GATE_REQUIRES_REVIEW_MAX_FAILURES) {
        const retired = await retireGateFailingDraft(
          input,
          draft,
          primaryReference,
          verdict.reason,
        );
        if (retired) {
          retiredGate += 1;
          continue;
        }
        rejected += 1;
        input.logger?.warn('publishing.bridge.gate_retirement_failed', {
          draftId: draft.id,
        });
        continue;
      }
      requiresReview += 1;
      await recordGateEvaluationQuietly(input, draft.id, 'requires_review', verdict.reason);
      continue;
    }
    if (verdict.kind === 'refused') {
      // Phase 76: thin evidence / a source that re-classifies as
      // reject is terminal NOW, not after three ticks.
      // ADR-0087 — otherwise the same deterministic-failure retirement
      // as `requires_review`.
      if (
        verdict.reason === 'thin_evidence' ||
        verdict.reason === 'off_topic_source' ||
        verdict.reason === 'insufficient_evidence_declared' ||
        verdict.reason === 'repetitive_rewrite' ||
        verdict.reason === 'spoiler_not_isolated' ||
        draft.consecutive_failures + 1 >= GATE_REQUIRES_REVIEW_MAX_FAILURES
      ) {
        const retired = await retireGateFailingDraft(
          input,
          draft,
          primaryReference,
          verdict.reason,
        );
        if (retired) {
          retiredGate += 1;
          continue;
        }
        rejected += 1;
        input.logger?.warn('publishing.bridge.gate_retirement_failed', {
          draftId: draft.id,
        });
        continue;
      }
      refused += 1;
      await recordGateEvaluationQuietly(input, draft.id, 'refused', verdict.reason);
      continue;
    }
    // The gate passed — record the eligible verdict (resetting the
    // consecutive-failure count) BEFORE the lane/cap deferrals: the
    // verdict is final whatever the lane and cap decide. ADR-0092 §2:
    // a short-news verdict records distinctly (`eligible_short`) but
    // rides the SAME rewrite + publish path — Gemini Soul still
    // rewrites it, and the photo rule still applies at send.
    await recordGateEvaluationQuietly(
      input,
      draft.id,
      verdict.kind === 'eligible_short' ? 'eligible_short' : 'eligible_auto',
      null,
    );
    // ADR-0086 §4 (owner order (i)) — the rewrite seam runs AFTER the
    // gate passes: Gemini Soul rewrites ONLY gate-approved drafts, and
    // Soul is the LAST step before publish. Phase 77: the shared seam
    // also recovers a `failed` draft whose recoverable failure is due
    // (a new round-seeded job) — freshness and the gate above already
    // re-judged it this pass, so recovery never bypasses either. A
    // terminal / not-yet-due / cap-spent failure is NEVER bridged raw.
    // Anything enqueued defers this pass (left `ready`) — the rewrite
    // lands, the next pass re-gates the rewritten bytes and bridges.
    // An enqueue failure defers the draft with a warning, never a bridge.
    if (input.rewriteRequired === true) {
      const seam = await ensureRewriteJobForDocument({
        executor: input.executor,
        draftId: draft.id,
        documentJson,
        nowMs: input.nowMs,
        logger: input.logger,
      });
      if (seam === 'failed') {
        failedRewrite += 1;
        input.logger?.warn('publishing.bridge.rewrite_failed_skipped', {
          draftId: draft.id,
        });
        continue;
      }
      if (seam === 'rejected') {
        rejected += 1;
        input.logger?.warn('publishing.bridge.rewrite_enqueue_failed', {
          draftId: draft.id,
        });
        continue;
      }
      if (seam === 'enqueued') {
        // ADR-0097 §5 (OD-024): record the deferral distinctly — the
        // draft stays `ready`, and without a row the next pass would
        // re-scan it at the front (consecutive_failures 0) and head-block
        // the alternatives behind it.
        await recordGateEvaluationQuietly(input, draft.id, 'deferred', 'rewrite_deferred');
        deferredRewrite += 1;
        continue;
      }
    }
    // ADR-0068 — lane + cap (both leave the draft `ready` on defer).
    // A lane/cap read failure rejects the draft for this pass —
    // never an approval on an unevaluated cap.
    let lane: 'news' | 'guide' = 'news';
    let category: MixCategory | null = null;
    try {
      const contentType = await findStoryContentType(input.executor, draft.story_id);
      if (contentType !== null) {
        const mapped = mapContentTypeToMixCategory(contentType);
        if (mapped.ok) category = mapped.category;
      }
      // The references were already resolved for the freshness gate above
      // (one read per draft, not two) — the lane reads the same row.
      lane = classifyPostLane(references[0]?.canonical_url ?? null);
    } catch {
      rejected += 1;
      input.logger?.warn('publishing.bridge.lane_cap_lookup_failed');
      continue;
    }
    if (lane === 'guide' && guidesApproved >= MAX_GUIDES_PER_BRIDGE_PASS) {
      // ADR-0097 §5 (OD-024): record the deferral distinctly (see above).
      await recordGateEvaluationQuietly(input, draft.id, 'deferred', 'guide_lane');
      deferredGuideLane += 1;
      continue;
    }
    if (category !== null) {
      // The cap evaluates the six most recent: this pass's
      // approvals (newest, at the pass instant) plus the newest
      // published entries — the 512 bound is never approached.
      const recent = [
        ...approvedCategories.map((approvedCategory) => ({
          category: approvedCategory,
          atMs: input.nowMs,
        })),
        ...publishedCategories.slice(-CATEGORY_ROLLING_WINDOW),
      ];
      // ADR-0076 — the pool holds an alternative for this draft iff
      // it contains a mix category OTHER than the draft's own.
      const alternativeCategoryAvailable = [...poolCategories].some(
        (poolCategory) => poolCategory !== category,
      );
      const cap = enforceCategoryShare({
        nowMs: input.nowMs,
        category,
        recent,
        eventDriven: false,
        alternativeCategoryAvailable,
      });
      if (!cap.ok || !cap.value.allowed) {
        // ADR-0097 §5 (OD-024): record the deferral distinctly (see above).
        await recordGateEvaluationQuietly(input, draft.id, 'deferred', 'category_share_cap');
        deferredCategoryCap += 1;
        continue;
      }
    }
    // Phase 66 order 3e — the score follows the draft's own category
    // emoji: only 🚨 stays P1 (75–89, publish within 30–90 minutes,
    // ADR-0079 §3.6) and publishes through the night; routine news is
    // P2 and the quiet gate holds it until morning. Guides keep their
    // own score. Unknown/missing emoji is P2 (ADR-0098).
    const priorityScore =
      lane === 'guide'
        ? GUIDE_PUBLISH_PRIORITY_SCORE
        : autoPriorityScoreForCategory(readCategoryEmoji(draft.document_json));
    const approval = await approveDraftForAutoPublication(input.executor, {
      draftId: draft.id,
      gateVerdict: verdict,
      // The bridge's own enablement IS the mode check above (auto /
      // safe-auto): the store's independent flag and the eligible
      // verdict are both present here, never one without the other.
      gateEnabled: true,
      nowMs: input.nowMs,
    });
    if (approval.kind !== 'applied' && approval.kind !== 'already_auto_approved') {
      rejected += 1;
      input.logger?.warn('publishing.bridge.approval_refused', {
        reason: approval.kind,
      });
      continue;
    }
    approved += 1;
    if (lane === 'guide') guidesApproved += 1;
    if (category !== null) approvedCategories.push(category);
    const outcome: EnqueueOutcome = await enqueuePublication(input.executor, {
      publicationId: `pub:auto:${draft.id}`,
      draftId: draft.id,
      destination: input.destination,
      priorityScore,
      approvalMode,
      nowMs: input.nowMs,
      soulVersion,
    });
    if (outcome.kind === 'created') {
      enqueued += 1;
      enqueuedPublications.push({ publicationId: `pub:auto:${draft.id}`, draftId: draft.id });
    } else if (outcome.kind === 'duplicate') {
      duplicates += 1;
    } else {
      rejected += 1;
      input.logger?.warn('publishing.bridge.enqueue_rejected', {
        reason: outcome.reason,
      });
    }
  }
  return {
    kind: 'bridged',
    scanned: drafts.length,
    approved,
    enqueued,
    enqueuedPublications,
    duplicates,
    requiresReview,
    refused,
    retiredStale,
    reevaluated,
    reevaluationSkipped,
    deferredGuideLane,
    deferredCategoryCap,
    deferredRewrite,
    failedRewrite,
    rejectedOffTopic,
    retiredGate,
    rejected,
  };
}
