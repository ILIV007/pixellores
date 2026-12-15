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
  DAILY_DRAFT_ALLOWANCE_MARGIN,
  computeDailyDraftHeadroom,
  resurrectDeadLetters,
} from '../application/editorial/resurrect-dead-letters';
import { refreshAutoCap } from '../adapters/db/publishing-settings-store';
import type {
  DailyDraftHeadroom,
  ResurrectDeadLettersReport,
} from '../application/editorial/resurrect-dead-letters';
import { runBridgeTick } from '../application/publishing/bridge-tick';
import { parseTelegramPhase2Config } from '../shared/config/phase2';
import { parseAdminReviewConfig } from '../shared/config/phase9';
import { parseAiConfig } from '../shared/config/phase6';
import { createWorkersAiImageAdapter } from '../adapters/ai/image/workers-ai-image-adapter';
import { createImageGenerationService } from '../application/ai/image-generation-service';
import { createBotApiClient } from '../adapters/telegram/bot-api-client';
import { createConnectorRegistry } from '../connectors/registry';
import { createDbExecutor } from '../adapters/db/db-executor';
import { systemClock } from '../shared/time/clock';
import { isInPublishWindow } from '../domain/publishing/publishing-settings';
import { sweepExpiredInboundApprovals } from '../application/inbound/expiry-sweep';

export async function handleScheduled(
  controller: ScheduledController,
  env: WorkerEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  const logger = createLogger({ base: { evt: 'cron' } });
  // ADR-0098 quiet hours: wrangler declares no cron 02:00–07:00 Tehran;
  // if the schedule ever drifts, a quiet tick still does ZERO downstream
  // work (no D1/KV/fetch/AI/queue). Manual HTTP paths are not gated here.
  if (!isInPublishWindow(controller.scheduledTime) || !isInPublishWindow(Date.now())) return;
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

  // ADR-0092 §3 — the AUTO cap refresh runs FIRST (idempotent, once
  // per Tehran day): the effective cap is current before the headroom
  // derives the draft allowance from it (allowance = cap + 4).
  // ADR-0097 §5 (owner order 2026-12-07): AUTO is now UNLIMITED —
  // `refreshAutoCap` returns Infinity, so the allowance is unbounded
  // in auto mode and drafting follows the volume of QUALITY fresh
  // news (bounded by the AI budget + the quality gates, not a count).
  // A failed refresh fails closed (the stored cap stands; the headroom
  // uses the last good value) and never blocks the tick.
  let effectiveCapForAllowance: number | undefined;
  try {
    effectiveCapForAllowance = await refreshAutoCap(executor, { nowMs: Date.now() });
  } catch {
    logger.warn('cron.auto_cap_refresh_failed', { errorCode: 'internal_error' });
  }

  let dailyHeadroom: DailyDraftHeadroom | undefined;
  try {
    dailyHeadroom = await computeDailyDraftHeadroom({
      executor,
      nowMs: Date.now(),
      // ADR-0092 §3: the allowance scales with the AUTO cap.
      ...(effectiveCapForAllowance !== undefined
        ? { allowance: effectiveCapForAllowance + DAILY_DRAFT_ALLOWANCE_MARGIN }
        : {}),
    });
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
          nowMs: Date.now(),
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

  // Slice 9 — the autonomous chain, publish half (Links 4/4.5/5):
  // the SHARED bridge tick (ADR-0089). The site panel's Force tick
  // calls the same function; the drain above (Link 2) and the DLQ
  // passes are the cron's own passes, not the bridge tick.
  try {
    const destination = phase2TargetChannel(env);
    const botToken = phase2BotToken(env);
    const botApi = botToken !== undefined ? createBotApiClient({ botToken, logger }) : undefined;
    // Phase 65 — the panel + review flags ride the same parsed
    // config: the tick previews AUTO-bridged publications ONLY while
    // review is ON.
    const adminReviewConfig = parseAdminReviewConfig(
      env as Readonly<Record<string, unknown>>,
    ).config;
    const panelEnabled = adminReviewConfig.panelEnabled;
    const reviewEnabled = adminReviewConfig.reviewEnabled;
    const ownerTelegramId = parseTelegramPhase2Config(env as Readonly<Record<string, unknown>>)
      .config?.ownerTelegramId;
    // ADR-0072: the image service is constructed ONLY while the
    // AI_IMAGE_ENABLED flag is on AND the Workers AI binding is
    // present; otherwise the scheduler dep stays undefined.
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
    // ADR-0125: bounded inbound expiry sweep, same daytime tick,
    // only when a transport exists so a notice is never silently lost.
    if (botApi !== undefined) {
      try {
        const swept = await sweepExpiredInboundApprovals({
          executor,
          nowMs: Date.now(),
          logger,
          sendNotice: async (chatId, html) => {
            await botApi.sendMessage({ chatId, text: html });
          },
        });
        if (swept.expired > 0) logger.info('cron.inbound_expired', { expired: swept.expired });
      } catch {
        logger.warn('cron.inbound_expiry_failed', { errorCode: 'internal_error' });
      }
    }
    await runBridgeTick({
      executor,
      destination,
      rewriteEnabled: resolution.rewriteEnabled,
      panelEnabled,
      reviewEnabled,
      ownerTelegramId,
      botApi,
      imageGeneration,
      clock: systemClock,
      logger,
      source: 'cron',
    });
  } catch {
    // The tick is independently fail-closed per step and never throws
    // by contract; this is the last-resort guard so a tick failure
    // can never abort the pass.
    logger.warn('cron.bridge_tick_failed', { errorCode: 'internal_error' });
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
