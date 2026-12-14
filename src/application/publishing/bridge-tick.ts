/**
 * The shared bridge tick (ADR-0089) — the cron's Link 4/4.5/5 chain as
 * ONE callable function, so the scheduled tick and the site panel's
 * Force tick run the same publish path instead of two copies of the
 * glue:
 *
 *   1. read the publish mode once (missing/corrupt = `paused`);
 *   2. bridge ready drafts into the outbox (`bridgeReadyDrafts`);
 *   3. preview this pass's newly-enqueued publications to the owner's
 *      PV (the READY-post sender, Link 4.5);
 *   4. scan due publications with the scheduler (`scanDuePublications`)
 *      + the `✅ Published` owner reports (Link 5).
 *
 * A force tick is the bridge + scan ONLY — it does NOT run ingestion
 * scheduling, the drain, or DLQ resurrection (those are the cron's
 * own passes, not the bridge tick). Each step is independently
 * fail-closed and independently logged, exactly as the cron did when
 * the chain lived inline: a failure in one step never aborts the
 * others. Log event names take the caller's `source` prefix (`cron`
 * for the scheduled tick — byte-identical names there — `web-panel`
 * for a Force tick).
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import type { Clock } from '../../shared/time/clock';
import type { Logger } from '../../observability/logger';
import type {
  TelegramBotApiClient,
  TelegramRichTextClient,
} from '../../adapters/telegram/bot-api-client';
import type { ImageGenerationServicePort } from '../../domain/ai/image-types';
import type { PublishMode } from '../../domain/publishing/publishing-settings';
import { bridgeReadyDrafts } from './auto-publish-bridge';
import { sweepHumanApprovedDrafts } from './human-approval-sweep';
import {
  createBotApiPublicationTransport,
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
} from './scheduler';
import { createReadyPostService } from '../admin-panel/ready-post-service';
import { mintPanelToken } from '../admin-panel/panel-tokens';
import { ADMIN_PANEL_STRINGS, type AdminPanelUiStrings } from '../../admin/panel-strings';
import { DEFAULT_ADMIN_UI_LANGUAGE } from '../../admin/ui-language';
import { createAdminUiLanguageStore } from '../../adapters/db/admin-ui-language-store';
import {
  readAutoPostEnabled,
  readExplicitPublishMode,
} from '../../adapters/db/publishing-settings-store';
import { createMediaAssetStore } from '../../adapters/db/media-asset-store';

export interface BridgeTickDeps {
  readonly executor: DbExecutor;
  /** The operator-configured target channel; without it the bridge AND
   *  the scan both skip (an enqueued publication to an unknown
   *  destination must never exist). */
  readonly destination?: string;
  /** The Gemini-rewrite flag (the bridge's rewrite seam). */
  readonly rewriteEnabled: boolean;
  /** The panel flag — the READY previews and the `✅ Published`
   *  reports exist only for the panel's owner. */
  readonly panelEnabled: boolean;
  /** The review flag (`ADMIN_REVIEW_ENABLED`) — AUTO-bridged
   *  publications are previewed ONLY while review is ON (owner
   *  order, Phase 65: with review OFF the owner gets no
   *  approval-framed preview for auto posts). Human-approved
   *  publications are previewed ALWAYS — they are the
   *  human-approval path. Absent/undefined = false (fail closed). */
  readonly reviewEnabled?: boolean;
  readonly ownerTelegramId?: number;
  /** The full Bot API client (plain + rich sends) — the same instance
   *  shape the webhook wires. */
  readonly botApi?: TelegramBotApiClient & TelegramRichTextClient;
  readonly imageGeneration?: ImageGenerationServicePort;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Log prefix: 'cron' for the scheduled tick, 'web-panel' for a
   *  Force tick from the site panel, 'bot-panel' for one from the
   *  Telegram bot panel (ADR-0090). */
  readonly source: 'cron' | 'web-panel' | 'bot-panel';
}

export interface BridgeTickReport {
  readonly skippedDestination: boolean;
  readonly bridged: number;
  readonly enqueued: number;
  readonly readySent: number;
  readonly gateEnabled: boolean;
  readonly decisionOnly: boolean;
  readonly misconfigured: false | 'transport_absent' | 'media_transport_absent';
  readonly dueCount: number;
  readonly processed: number;
  readonly published: number;
}

const EMPTY_REPORT: BridgeTickReport = {
  skippedDestination: true,
  bridged: 0,
  enqueued: 0,
  readySent: 0,
  gateEnabled: false,
  decisionOnly: false,
  misconfigured: false,
  dueCount: 0,
  processed: 0,
  published: 0,
};

export async function runBridgeTick(deps: BridgeTickDeps): Promise<BridgeTickReport> {
  const { executor, destination, clock, logger, source } = deps;
  const nowMs = clock.now();

  // The mode is read ONCE for the bridge + the send gate, and a
  // missing or corrupt mode row is `paused` (never the panel default
  // `auto` — see readExplicitPublishMode).
  let mode: PublishMode = 'paused';
  try {
    mode = (await readExplicitPublishMode(executor)) ?? 'paused';
  } catch {
    logger.warn(`${source}.publish_mode_unreadable`, { errorCode: 'internal_error' });
    mode = 'paused';
  }

  // ADR-0092 §7 — the auto-post switch: when the owner turns auto-post
  // OFF, the SCHEDULED (cron) tick publishes nothing — but the bot
  // stays on (AI-admin, manual posts, the panel). A manual Force tick
  // (web-panel / bot-panel source) is an explicit owner action, so it
  // still publishes. The effective mode below is what the bridge +
  // send gate see; the stored mode is untouched.
  let effectiveMode = mode;
  if (source === 'cron') {
    try {
      const autoPostEnabled = await readAutoPostEnabled(executor);
      if (!autoPostEnabled) {
        effectiveMode = 'paused';
        logger.info(`${source}.auto_publish_skipped`, { reason: 'auto_post_off' });
      }
    } catch {
      logger.warn(`${source}.auto_post_unreadable`, { errorCode: 'internal_error' });
    }
  }

  if (destination === undefined) {
    logger.warn(`${source}.auto_publish_skipped`, { reason: 'target_channel_missing' });
    logger.warn(`${source}.publication_scan_skipped`, { reason: 'target_channel_missing' });
    return EMPTY_REPORT;
  }

  // Link 4 — bridge ready drafts into the outbox (mode-gated inside).
  // ADR-0085 — the publications created THIS pass, for the READY-post
  // sender below (Link 4.5): only this pass's rows are previewed, once.
  let bridgedPublications: readonly { readonly publicationId: string; readonly draftId: string }[] =
    [];
  let bridged = 0;
  let enqueued = 0;
  try {
    const bridgedOutcome = await bridgeReadyDrafts({
      executor,
      destination,
      mode: effectiveMode,
      nowMs,
      rewriteRequired: deps.rewriteEnabled,
      logger,
    });
    if (bridgedOutcome.kind === 'bridged') {
      bridgedPublications = bridgedOutcome.enqueuedPublications;
      bridged = bridgedOutcome.scanned;
      enqueued = bridgedOutcome.enqueued;
      logger.info(`${source}.auto_publish_bridged`, {
        scanned: bridgedOutcome.scanned,
        approved: bridgedOutcome.approved,
        enqueued: bridgedOutcome.enqueued,
        duplicates: bridgedOutcome.duplicates,
        requiresReview: bridgedOutcome.requiresReview,
        refused: bridgedOutcome.refused,
        reevaluated: bridgedOutcome.reevaluated,
        reevaluationSkipped: bridgedOutcome.reevaluationSkipped,
        deferredGuideLane: bridgedOutcome.deferredGuideLane,
        deferredCategoryCap: bridgedOutcome.deferredCategoryCap,
        deferredRewrite: bridgedOutcome.deferredRewrite,
        failedRewrite: bridgedOutcome.failedRewrite,
        rejectedOffTopic: bridgedOutcome.rejectedOffTopic,
        retiredGate: bridgedOutcome.retiredGate,
        rejected: bridgedOutcome.rejected,
      });
    } else {
      logger.debug(`${source}.auto_publish_skipped`, { reason: bridgedOutcome.reason });
    }
  } catch {
    logger.warn(`${source}.auto_publish_bridge_failed`, { errorCode: 'internal_error' });
  }

  // ADR-0094 — the human-approval sweep (Link 4b): approved drafts
  // whose Soul rewrite has landed get their publication enqueued HERE
  // (the gate deferred them at Approve time), and waiting publications
  // with un-rewritten drafts get their rewrite job ensured. The
  // newly-enqueued publications join the READY-preview list below, so
  // the owner sees the Soul text with Send Now / Cancel (auto) or
  // Publish / Reject (approval) before the scan publishes them. Runs
  // in every mode except paused — a paused tick enqueues nothing.
  // Phase 65 — the sweep's rows are tracked SEPARATELY from the
  // auto-bridged rows: swept publications are the human-approval
  // path and are previewed ALWAYS, while auto-bridged ones are
  // previewed only while review is ON (see Link 4.5 below).
  let sweptPublications: readonly { readonly publicationId: string; readonly draftId: string }[] =
    [];
  if (effectiveMode !== 'paused') {
    try {
      const swept = await sweepHumanApprovedDrafts({
        executor,
        destination,
        mode: effectiveMode,
        nowMs,
        rewriteEnabled: deps.rewriteEnabled,
        logger,
      });
      if (swept.enqueuedPublications.length > 0) {
        sweptPublications = swept.enqueuedPublications;
      }
      logger.info(`${source}.human_approval_swept`, {
        enqueued: swept.enqueued,
        rewriteJobsEnsured: swept.rewriteJobsEnsured,
        failedRewrite: swept.failedRewrite,
        rejected: swept.rejected,
      });
    } catch {
      logger.warn(`${source}.human_approval_sweep_failed`, { errorCode: 'internal_error' });
    }
  }

  // The READY-post service + the owner's panel strings, shared by the
  // Link 4.5 previews and the Link 5 rich publish reports (ADR-0094).
  // Undefined while the panel flag is off or the owner/client is absent.
  async function buildReadyPost(): Promise<
    | {
        readonly readyPost: ReturnType<typeof createReadyPostService>;
        readonly strings: AdminPanelUiStrings;
      }
    | undefined
  > {
    const ownerTelegramId = deps.ownerTelegramId;
    const botApi = deps.botApi;
    if (!deps.panelEnabled || ownerTelegramId === undefined || botApi === undefined) {
      return undefined;
    }
    const preference = await createAdminUiLanguageStore(executor).findPreference(ownerTelegramId);
    const strings = ADMIN_PANEL_STRINGS[preference?.language ?? DEFAULT_ADMIN_UI_LANGUAGE];
    return {
      readyPost: createReadyPostService({
        executor,
        ownerChatId: ownerTelegramId,
        ownerTelegramId,
        botApi,
        logger,
        mintToken: (input) => mintPanelToken(executor, ownerTelegramId, input),
      }),
      strings,
    };
  }

  // Link 4.5 (ADR-0085) — the READY-post sender: the publications
  // created THIS pass are previewed to the owner's PV (rendered draft
  // + Send Now / Cancel) BEFORE the scan below publishes them.
  // At-most-once, no retry, no new tables; a failed preview is a
  // logged warn — the publication still publishes on the scan. Gated
  // on the panel flag (the preview exists only for the panel's owner).
  // Phase 65 — the list is SPLIT by origin: swept (human-approved)
  // publications are previewed ALWAYS — they are the human-approval
  // path — while auto-bridged publications are previewed ONLY while
  // review is ON (`reviewEnabled`, absent = false = no auto preview):
  // with review OFF the owner gets no approval-framed preview for
  // auto posts; the post publishes on schedule and the Link 5 rich
  // report follows. In approval mode the bridge enqueues nothing, so
  // the auto list is a no-op there by construction.
  const previewPublications =
    deps.reviewEnabled === true
      ? [...bridgedPublications, ...sweptPublications]
      : [...sweptPublications];
  let readySent = 0;
  if (previewPublications.length > 0) {
    try {
      const built = await buildReadyPost();
      if (built !== undefined) {
        const { readyPost, strings } = built;
        let sent = 0;
        for (const row of previewPublications) {
          const outcome = await readyPost.sendReadyPost({
            publicationId: row.publicationId,
            mode: effectiveMode === 'approval' ? 'approval' : 'auto',
            strings,
            nowMs,
          });
          if (outcome.kind === 'sent') sent += 1;
        }
        readySent = sent;
        logger.info(`${source}.ready_posts_sent`, {
          attempted: previewPublications.length,
          sent,
        });
      }
    } catch {
      logger.warn(`${source}.ready_posts_failed`, { errorCode: 'internal_error' });
    }
  }

  // Link 5 — scan due publications (the scheduler's own send gate is
  // resolved from the SAME mode; the transport is the REAL Bot API
  // client — the same instance shape the webhook wires — and NO send
  // happens while the mode is not auto/safe-auto).
  try {
    const botApi = deps.botApi;
    // ADR-0072: the image service is constructed ONLY while the
    // AI_IMAGE_ENABLED flag is on AND the Workers AI binding is
    // present; otherwise the scheduler dep stays undefined and
    // no-photo posts go out as text exactly as before. The service
    // itself re-checks the flag (defense in depth: a wired service
    // never implies a live generation).
    const scheduler = createPublicationScheduler({
      executor,
      destination,
      transport: botApi === undefined ? undefined : createBotApiPublicationTransport(botApi),
      // ADR-0068 + ADR-0071: the ledger for the photo paths (the
      // DURABLE-album media seam stays unwired here — the ledger may
      // exist alone; the editorial album rides the channel transport
      // above, not the media seam).
      mediaAssets: createMediaAssetStore(executor),
      // ADR-0072: the image-generation service (undefined while the
      // flag is off or the binding is absent — the scheduler then
      // has no generated fallback). ADR-0086 §5: with the media seam
      // wired (above), a photo-less post is NEVER sent as text — it
      // retries in 10 minutes (`photo_missing`) until its attempt
      // budget is spent.
      imageGeneration: deps.imageGeneration,
      // ADR-0094 — the Soul-rewrite requirement at the send terminal:
      // the same flag the bridge reads, so a raw draft can never slip
      // out through the scan OR a direct publishOne.
      rewriteRequired: deps.rewriteEnabled,
      sendGate: { enabled: effectiveMode === 'auto' || effectiveMode === 'safe-auto' },
      contextProvider: createStoriesPolicyContextProvider(executor),
      clock,
      logger,
    });
    const report = await scheduler.scanDuePublications();
    logger.info(`${source}.publications_scanned`, {
      gateEnabled: report.gateEnabled,
      decisionOnly: report.decisionOnly,
      misconfigured: report.misconfigured,
      dueCount: report.dueCount,
      processed: report.processed,
      reclaimed: report.reclaimed,
      uncertainParked: report.uncertainParked,
      uncertaintyHealed: report.uncertaintyHealed,
    });
    // ADR-0085 §7 + ADR-0094 — the tick publish report: one RICH
    // `✅ Published` report to the owner's PV per row THIS scan
    // actually sent (heals excluded — they were already published
    // earlier). Best-effort: a failed report never fails the scan.
    // Gated on the panel flag (the report exists only for the panel's
    // owner).
    try {
      const sentDetails = report.details.filter((detail) => detail.outcome === 'sent');
      if (sentDetails.length > 0) {
        const built = await buildReadyPost();
        if (built !== undefined) {
          for (const detail of sentDetails) {
            await built.readyPost.sendPublishedReport({
              publicationId: detail.publicationId,
              destination,
              strings: built.strings,
              nowMs: report.scannedAtMs,
            });
          }
        }
      }
    } catch {
      logger.warn(`${source}.publish_reports_failed`, { errorCode: 'internal_error' });
    }
    return {
      skippedDestination: false,
      bridged,
      enqueued,
      readySent,
      gateEnabled: report.gateEnabled,
      decisionOnly: report.decisionOnly,
      misconfigured: report.misconfigured,
      dueCount: report.dueCount,
      processed: report.processed,
      published: report.details.filter((detail) => detail.outcome === 'sent').length,
    };
  } catch {
    logger.warn(`${source}.publication_scan_failed`, { errorCode: 'internal_error' });
    return {
      skippedDestination: false,
      bridged,
      enqueued,
      readySent,
      gateEnabled: effectiveMode === 'auto' || effectiveMode === 'safe-auto',
      decisionOnly: false,
      misconfigured: false,
      dueCount: 0,
      processed: 0,
      published: 0,
    };
  }
}
