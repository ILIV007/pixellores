/**
 * Scheduled (cron) entrypoint — bounded durable-work dispatch (Phase 3,
 * ADR-0036; blueprint §2: cron ONLY dispatches due work to the queue).
 *
 * Per pass (all bounded, indexed, deterministic):
 *  1. [Phase 4, gate-gated ADR-0038 §3] schedule due sources: ONE bounded
 *     indexed due-source scan creating durable poll jobs — NEVER fetching
 *     a feed inline (no connector code runs in cron);
 *  2. reclaim expired job leases (abandoned-claim recovery);
 *  3. dispatch due `pending`/`retry_wait` rows plus stranded `queued` rows
 *     past the grace window — sending durable job REFERENCES only;
 *  4. reconcile dead-letter rows whose safe DLQ reference was never
 *     confirmed delivered.
 *
 * Cron NEVER fetches feeds, calls AI, publishes, or executes handlers
 * inline. With `JOBS_ENABLED` off (or a misconfigured engine) the pass is a
 * structured no-op — the Phase 2 Telegram-only deployment behavior is
 * preserved exactly. With `SOURCE_INGESTION_ENABLED` off (default), the
 * scheduling step is skipped entirely — byte-identical Phase 3 behavior.
 *
 * Slice 9 — the autonomous chain runs HERE, after dispatch, in order:
 *  5. [editorial gate] drain fresh source items into `editorial.prepare_draft`
 *     jobs (Link 2 — the production trigger ingestion never had);
 *  6. [mode-gated] bridge ready drafts into the `publications` outbox
 *     through the ag1 auto-gate (Link 4 — `paused`/`approval` skip with
 *     zero writes, and a missing mode row is treated as `paused`);
 *  7. scan due publications with the REAL Bot API transport and the send
 *     gate resolved from the SAME D1 mode (Link 5 — the scheduler only
 *     sends while the mode is `auto`/`safe-auto`; otherwise the scan is
 *     decision-only observation + ledger reconciliation).
 */
import { createLogger } from '../observability/logger';
import type { WorkerEnv } from '../shared/types/env';
import { resolveJobsEngine } from '../application/jobs/engine-env';
import { scheduleDueSources } from '../application/ingestion/scheduler';
import { enqueueFreshSourceItems } from '../application/editorial/enqueue-fresh-items';
import { FRESH_ITEMS_DRAIN_LIMIT } from '../application/editorial/enqueue-fresh-items';
import {
  computeDailyDraftHeadroom,
  resurrectDeadLetters,
} from '../application/editorial/resurrect-dead-letters';
import type {
  DailyDraftHeadroom,
  ResurrectDeadLettersReport,
} from '../application/editorial/resurrect-dead-letters';
import { bridgeReadyDrafts } from '../application/publishing/auto-publish-bridge';
import {
  createBotApiPublicationTransport,
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
} from '../application/publishing/scheduler';
import {
  createReadyPostService,
  readyPublishedLine,
} from '../application/admin-panel/ready-post-service';
import { mintPanelToken } from '../application/admin-panel/panel-tokens';
import { ADMIN_PANEL_STRINGS } from '../admin/panel-strings';
import { DEFAULT_ADMIN_UI_LANGUAGE } from '../admin/ui-language';
import { createAdminUiLanguageStore } from '../adapters/db/admin-ui-language-store';
import { listPublicationMessages } from '../adapters/db/publication-outbox-store';
import { composeTelegramHtml, escapeTelegramHtml, telegramBold } from '../admin/telegram-html';
import { readExplicitPublishMode } from '../adapters/db/publishing-settings-store';
import { createMediaAssetStore } from '../adapters/db/media-asset-store';
import { parseTelegramPhase2Config } from '../shared/config/phase2';
import { parseAdminReviewConfig } from '../shared/config/phase9';
import { parseAiConfig } from '../shared/config/phase6';
import { createWorkersAiImageAdapter } from '../adapters/ai/image/workers-ai-image-adapter';
import { createImageGenerationService } from '../application/ai/image-generation-service';
import { createBotApiClient } from '../adapters/telegram/bot-api-client';
import { createConnectorRegistry } from '../connectors/registry';
import { createDbExecutor } from '../adapters/db/db-executor';
import { systemClock } from '../shared/time/clock';
import { tehranTimeHHMM } from '../shared/time/tehran-day';
import type { PublishMode } from '../domain/publishing/publishing-settings';

export async function handleScheduled(
  controller: ScheduledController,
  env: WorkerEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  const logger = createLogger({ base: { evt: 'cron' } });
  logger.info('cron.triggered', {
    cron: controller.cron,
    scheduledTime: new Date(controller.scheduledTime).toISOString(),
  });

  const resolution = resolveJobsEngine(env, logger);
  if (resolution.kind === 'disabled') {
    logger.debug('cron.jobs_disabled');
    return;
  }
  if (resolution.kind === 'config_invalid') {
    logger.warn('cron.jobs_config_invalid');
    return;
  }

  // Phase 4 (gate-gated): bounded due-source scheduling — durable job
  // creation ONLY, never an inline fetch (ADR-0038 §3).
  if (resolution.ingestionEnabled) {
    try {
      const outcome = await scheduleDueSources({
        executor: createDbExecutor(env.DB!, { logger }),
        engine: resolution.engine,
        connectors: createConnectorRegistry(),
        secrets: (name: string) => (env as Record<string, unknown>)[name] as string | undefined,
        nowMs: Date.now(),
        logger,
      });
      if (outcome.kind === 'registry_invalid') {
        logger.warn('cron.ingestion_registry_invalid');
      } else if (outcome.kind === 'capability_unresolved') {
        // R19-01: the pass stopped before every seed/job/state effect — a
        // stable, recoverable condition that self-heals on a later pass
        // once the schema metadata is readable and a known version again.
        logger.warn('cron.ingestion_capability_unresolved', {
          reason: outcome.reason,
        });
      } else if (outcome.kind === 'scheduled') {
        logger.info('cron.ingestion_scheduled', {
          jobsCreated: outcome.jobsCreated,
          blockedSkipped: outcome.blockedSkipped,
          seeded: outcome.seeded,
        });
      }
    } catch {
      logger.warn('cron.ingestion_schedule_failed', { errorCode: 'internal_error' });
    }
  }

  try {
    const summary = await resolution.engine.dispatchDueJobs();
    logger.info('cron.jobs_dispatched', {
      dueScanned: summary.dueScanned,
      strandedScanned: summary.strandedScanned,
      dispatched: summary.dispatched,
      sendFailures: summary.sendFailures,
      poisonedUnregistered: summary.poisonedUnregistered,
      misconfiguredPoisoned: summary.misconfiguredPoisoned,
      policyPaused: summary.policyPaused,
      pausedExpiredObserved: summary.pausedExpiredObserved,
      reclaimedLeases: summary.reclaimedLeases,
      reclaimedExhausted: summary.reclaimedExhausted,
    });
    if (summary.sendFailures > 0) {
      logger.warn('cron.jobs_dispatch_degraded', { sendFailures: summary.sendFailures });
    }
  } catch {
    logger.warn('cron.jobs_dispatch_failed', { errorCode: 'internal_error' });
  }

  // ADR-0088 — the shared daily headroom, computed ONCE per tick:
  // one draft allowance for the whole day, never double-spent.
  // A failed computation fails closed (the drain keeps its historic
  // 10/pass behavior and the resurrection is skipped).
  // NOTE: the executor is created here (moved up from the Slice 9
  // block below) because the headroom + resurrection run before the
  // DLQ reconciliation.
  const executor = createDbExecutor(env.DB!, { logger });

  let dailyHeadroom: DailyDraftHeadroom | undefined;
  try {
    dailyHeadroom = await computeDailyDraftHeadroom({ executor, nowMs: Date.now() });
  } catch {
    logger.warn('cron.dlq_headroom_failed', { errorCode: 'internal_error' });
  }

  // ADR-0088 — DLQ resurrection runs BEFORE the DLQ reconciliation
  // below: a row about to be resurrected never gets a pointless DLQ
  // notification (its dlq_delivered_at is set by the resurrection
  // itself).
  let dlqResurrected: ResurrectDeadLettersReport | undefined;
  if (resolution.editorialEnabled && dailyHeadroom !== undefined) {
    try {
      dlqResurrected = await resurrectDeadLetters({
        executor,
        headroom: dailyHeadroom,
        nowMs: Date.now(),
        logger,
      });
      if (dlqResurrected.scanned > 0 || dlqResurrected.resurrected > 0) {
        logger.info('cron.dlq_resurrected', {
          scanned: dlqResurrected.scanned,
          droppedDeal: dlqResurrected.droppedDeal,
          droppedEntertainment: dlqResurrected.droppedEntertainment,
          dedupedNearDup: dlqResurrected.dedupedNearDup,
          heldNearDup: dlqResurrected.heldNearDup,
          selected: dlqResurrected.selected,
          resurrected: dlqResurrected.resurrected,
          skippedAllowance: dlqResurrected.skippedAllowance,
          skippedBudget: dlqResurrected.skippedBudget,
          publishedToday: dlqResurrected.publishedToday,
          allowanceRemainingAfter: dlqResurrected.allowanceRemainingAfter,
        });
      }
    } catch {
      logger.warn('cron.dlq_resurrect_failed', { errorCode: 'internal_error' });
    }
  }

  try {
    const dlq = await resolution.engine.reconcileDeadLetters();
    if (dlq.scanned > 0 || dlq.sendFailures > 0) {
      logger.info('cron.jobs_dlq_reconciled', {
        scanned: dlq.scanned,
        delivered: dlq.delivered,
        sendFailures: dlq.sendFailures,
      });
    }
  } catch {
    logger.warn('cron.jobs_dlq_reconcile_failed', { errorCode: 'internal_error' });
  }

  // Slice 9 — the autonomous chain (Links 2/4/5). Each step is
  // independently fail-closed and independently logged: a failure in one
  // step never aborts the others, and no step ever runs inline work the
  // queue/scheduler owns (no feed fetch, no AI call, no handler
  // execution here — only durable enqueue/bridge/scan composition).
  // (The executor is created above, before the ADR-0088 headroom.)

  // Link 2 — drain fresh items into editorial (EDITORIAL_ENABLED only).
  if (resolution.editorialEnabled) {
    try {
      // ADR-0088 §3: the drain shares the daily draft allowance with
      // the resurrection above. Skip entirely at 0 remaining.
      const drainLimit =
        dlqResurrected === undefined
          ? undefined
          : Math.min(FRESH_ITEMS_DRAIN_LIMIT, dlqResurrected.allowanceRemainingAfter);
      if (drainLimit !== 0) {
        const drained = await enqueueFreshSourceItems({
          executor,
          engine: resolution.engine,
          limit: drainLimit,
          logger,
        });
        logger.info('cron.editorial_drained', {
          scanned: drained.scanned,
          enqueued: drained.enqueued,
          alreadyQueued: drained.alreadyQueued,
          rejected: drained.rejected,
          filteredOffTopic: drained.filteredOffTopic,
          filteredEntertainment: drained.filteredEntertainment,
          heldNearDup: drained.heldNearDup,
          conflicts: drained.conflicts,
        });
      }
    } catch {
      logger.warn('cron.editorial_drain_failed', { errorCode: 'internal_error' });
    }
  }

  // The mode is read ONCE for the bridge + the send gate, and a missing
  // or corrupt mode row is `paused` (never the panel default `auto` —
  // see readExplicitPublishMode).
  let mode: PublishMode = 'paused';
  try {
    mode = (await readExplicitPublishMode(executor)) ?? 'paused';
  } catch {
    logger.warn('cron.publish_mode_unreadable', { errorCode: 'internal_error' });
    mode = 'paused';
  }

  // Link 4 — bridge ready drafts into the outbox (mode-gated inside).
  // The destination is the operator-configured TARGET_CHANNEL, never a
  // hardcoded fallback: without it the bridge AND the scan below both
  // skip (an enqueued publication to an unknown destination must never
  // exist).
  const destination = phase2TargetChannel(env);
  if (destination === undefined) {
    logger.warn('cron.auto_publish_skipped', { reason: 'target_channel_missing' });
  } else {
    // ADR-0085 — the publications created THIS pass, for the READY-post
    // sender below (Link 4.5): only this pass's rows are previewed, once.
    let bridgedPublications: readonly {
      readonly publicationId: string;
      readonly draftId: string;
    }[] = [];
    try {
      const bridged = await bridgeReadyDrafts({
        executor,
        destination,
        mode,
        nowMs: Date.now(),
        // ADR-0070: the rewrite seam — threaded from the resolved
        // engine flag (Link 4 runs after resolveJobsEngine, so the
        // per-invocation flag is already parsed and fail-closed).
        rewriteRequired: resolution.rewriteEnabled,
        logger,
      });
      if (bridged.kind === 'bridged') {
        bridgedPublications = bridged.enqueuedPublications;
        logger.info('cron.auto_publish_bridged', {
          scanned: bridged.scanned,
          approved: bridged.approved,
          enqueued: bridged.enqueued,
          duplicates: bridged.duplicates,
          requiresReview: bridged.requiresReview,
          refused: bridged.refused,
          reevaluated: bridged.reevaluated,
          reevaluationSkipped: bridged.reevaluationSkipped,
          deferredGuideLane: bridged.deferredGuideLane,
          deferredCategoryCap: bridged.deferredCategoryCap,
          deferredRewrite: bridged.deferredRewrite,
          failedRewrite: bridged.failedRewrite,
          rejectedOffTopic: bridged.rejectedOffTopic,
          retiredGate: bridged.retiredGate,
          rejected: bridged.rejected,
        });
      } else {
        logger.debug('cron.auto_publish_skipped', { reason: bridged.reason });
      }
    } catch {
      logger.warn('cron.auto_publish_bridge_failed', { errorCode: 'internal_error' });
    }

    // Link 4.5 (ADR-0085) — the READY-post sender: every publication the
    // bridge created THIS pass is previewed to the owner's PV (rendered
    // draft + Send Now / Cancel) BEFORE the scan below publishes it.
    // At-most-once, no retry, no new tables; a failed preview is a
    // logged warn — the publication still publishes on the scan. Gated
    // on the panel flag (the preview exists only for the panel's owner);
    // in approval mode the bridge enqueues nothing, so this is a no-op
    // there by construction.
    if (bridgedPublications.length > 0) {
      try {
        const panelEnabled = parseAdminReviewConfig(env as Readonly<Record<string, unknown>>).config
          .panelEnabled;
        const phase2 = parseTelegramPhase2Config(env as Readonly<Record<string, unknown>>);
        const ownerTelegramId = phase2.config?.ownerTelegramId;
        const botToken = phase2BotToken(env);
        if (panelEnabled && ownerTelegramId !== undefined && botToken !== undefined) {
          const botApi = createBotApiClient({ botToken, logger });
          const preference =
            await createAdminUiLanguageStore(executor).findPreference(ownerTelegramId);
          const strings = ADMIN_PANEL_STRINGS[preference?.language ?? DEFAULT_ADMIN_UI_LANGUAGE];
          const readyPost = createReadyPostService({
            executor,
            ownerChatId: ownerTelegramId,
            ownerTelegramId,
            botApi,
            logger,
            mintToken: (input) => mintPanelToken(executor, ownerTelegramId, input),
          });
          let sent = 0;
          for (const row of bridgedPublications) {
            const outcome = await readyPost.sendReadyPost({
              publicationId: row.publicationId,
              mode: mode === 'approval' ? 'approval' : 'auto',
              strings,
              nowMs: Date.now(),
            });
            if (outcome.kind === 'sent') sent += 1;
          }
          logger.info('cron.ready_posts_sent', {
            attempted: bridgedPublications.length,
            sent,
          });
        }
      } catch {
        logger.warn('cron.ready_posts_failed', { errorCode: 'internal_error' });
      }
    }
  }

  // Link 5 — scan due publications (the scheduler's own send gate is
  // resolved from the SAME mode; the transport is the REAL Bot API
  // client — the same instance shape the webhook wires — and NO send
  // happens while the mode is not auto/safe-auto).
  try {
    const botToken = phase2BotToken(env);
    if (destination === undefined) {
      logger.warn('cron.publication_scan_skipped', { reason: 'target_channel_missing' });
    } else {
      const botApi = botToken !== undefined ? createBotApiClient({ botToken, logger }) : undefined;
      // ADR-0072: the image service is constructed ONLY while the
      // AI_IMAGE_ENABLED flag is on AND the Workers AI binding is
      // present; otherwise the scheduler dep stays undefined and
      // no-photo posts go out as text exactly as before. The service
      // itself re-checks the flag (defense in depth: a wired service
      // never implies a live generation).
      const aiImageFlags = parseAiConfig(env as Readonly<Record<string, unknown>>);
      const imageGeneration =
        aiImageFlags.config.AI_IMAGE_ENABLED && env.AI !== undefined
          ? createImageGenerationService({
              executor,
              clock: systemClock,
              logger,
              port: createWorkersAiImageAdapter(env.AI),
              config: { imageEnabled: true, bindingPresent: true },
            })
          : undefined;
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
        imageGeneration,
        sendGate: { enabled: mode === 'auto' || mode === 'safe-auto' },
        contextProvider: createStoriesPolicyContextProvider(executor),
        clock: systemClock,
        logger,
      });
      const report = await scheduler.scanDuePublications();
      logger.info('cron.publications_scanned', {
        gateEnabled: report.gateEnabled,
        decisionOnly: report.decisionOnly,
        misconfigured: report.misconfigured,
        dueCount: report.dueCount,
        processed: report.processed,
        reclaimed: report.reclaimed,
        uncertainParked: report.uncertainParked,
        uncertaintyHealed: report.uncertaintyHealed,
      });
      // ADR-0085 §7 — the tick publish report: one compact `✅ Published`
      // message to the owner's PV per row THIS scan actually sent (heals
      // excluded — they were already published earlier). Best-effort:
      // a failed report never fails the scan. Gated on the panel flag.
      try {
        const panelEnabled = parseAdminReviewConfig(env as Readonly<Record<string, unknown>>).config
          .panelEnabled;
        const phase2 = parseTelegramPhase2Config(env as Readonly<Record<string, unknown>>);
        const ownerTelegramId = phase2.config?.ownerTelegramId;
        const sentDetails = report.details.filter((detail) => detail.outcome === 'sent');
        if (panelEnabled && ownerTelegramId !== undefined && sentDetails.length > 0) {
          const preference =
            await createAdminUiLanguageStore(executor).findPreference(ownerTelegramId);
          const strings = ADMIN_PANEL_STRINGS[preference?.language ?? DEFAULT_ADMIN_UI_LANGUAGE];
          for (const detail of sentDetails) {
            const messages = await listPublicationMessages(executor, detail.publicationId);
            const messageId = messages[0]?.message_id;
            const line =
              messageId === undefined
                ? `${tehranTimeHHMM(report.scannedAtMs)} · ${detail.publicationId}`
                : readyPublishedLine(strings, {
                    nowMs: report.scannedAtMs,
                    messageId,
                    publicationId: detail.publicationId,
                  });
            if (botApi !== undefined) {
              await botApi.sendMessage({
                chatId: ownerTelegramId,
                text: composeTelegramHtml([
                  telegramBold(strings.readyPublishedTitle),
                  escapeTelegramHtml(line),
                ]),
              });
            }
          }
        }
      } catch {
        logger.warn('cron.publish_reports_failed', { errorCode: 'internal_error' });
      }
    }
  } catch {
    logger.warn('cron.publication_scan_failed', { errorCode: 'internal_error' });
  }
}

/**
 * Slice 9 — the phase-2 channel/token reads for the publication scan.
 * BOT_TOKEN stays OPTIONAL (validated whenever present, never required
 * here): without it the scheduler is built transport-less and its
 * gate-ON path reports the LOUD `transport_absent` misconfiguration
 * with zero writes instead of sending anywhere.
 */
function phase2TargetChannel(env: WorkerEnv): string | undefined {
  const phase2 = parseTelegramPhase2Config(env as Readonly<Record<string, unknown>>);
  return phase2.config?.targetChannel;
}

function phase2BotToken(env: WorkerEnv): string | undefined {
  const phase2 = parseTelegramPhase2Config(env as Readonly<Record<string, unknown>>);
  return phase2.config?.botToken;
}
