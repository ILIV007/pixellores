/**
 * Web admin panel service (ADR-0081) — the data layer behind /api/admin/*.
 *
 * One service, the same D1 stores as the bot panel v2, no second path:
 * - Reads go through the EXISTING store boundary (publishing settings,
 *   editorial, outbox, soul, post-management, admin-manage, sources,
 *   audit events). Nothing here runs SQL.
 * - Writes go through the EXISTING fenced store functions
 *   (setPublishMode / setDailyCap / setEventMode,
 *   approveDraftForHumanPublication + enqueuePublication,
 *   rejectDraftForHumanPublication, cancelPublicationById,
 *   setSourceEnabled, applyAdminAdd / applyAdminDeactivate, and the
 *   post-management service for pin/unpin/delete/edit/auto-pin/
 *   retention). Every mutation writes its audit row in the store's own
 *   atomic batch.
 * - Authorization is split: the HANDLER resolves the session to a role
 *   and requires `dashboard.view` for every call (a role without it
 *   never reaches this service). Each mutation checks its OWN permission
 *   here and returns `{kind:'denied'}` — the same permission the bot
 *   panel checks for the same action (`draft.approve`, `draft.reject`,
 *   `publication.cancel`, `settings.editorial`, `source.manage`,
 *   owner-only admin management).
 * - Draft documents parse DEFENSIVELY: a malformed `document_json`
 *   yields nulls, never an exception. Structured `figures` / `quote` /
 *   `verdict` / `gameName` are read when present (the PR-B renderer
 *   fields); on main today they are absent, and the preview says so
 *   honestly instead of deriving them.
 * - The four engine actions (Send Now, Manual trigger, Force tick,
 *   Test AI) call the SAME seams the bot panel calls (ADR-0089):
 *   the scheduler's `publishOne` (Send Now + Manual publish), the
 *   stock-based manual composition (approve + `pub:manual:` enqueue +
 *   `publishOne` / READY preview), the shared `runBridgeTick`
 *   (Force tick), and the `runTestAiProbe` probe (Test AI). The
 *   publisher / ready-post service / image service are built exactly
 *   as the webhook builds them; `sendGate` stays `{enabled:false}`
 *   for the publisher (publishOne only, never the scan).
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import type { Clock } from '../../shared/time/clock';
import type { Logger } from '../../observability/logger';
import { createLogger } from '../../observability/logger';
import { roleHasPermission, type AdminRole } from '../../admin/roles';
import {
  countDraftsByStatus,
  countEditorialTotals,
  countAiRunsByProvider,
  countReadyDraftsByContentType,
  findFreshestReadyDraft,
  findFreshestReadyDraftByContentType,
  findFreshestReadyDraftBySource,
  findStoryReferenceItems,
  findStorySourceForManual,
  getDraftById,
  listReadyDrafts,
  type AiRunsByProviderRow,
  type DraftStatusCounts,
  type EditorialTotals,
  type ReadyDraftRow,
} from '../../adapters/db/editorial-store';
import {
  approveDraftForHumanPublication,
  rejectDraftForHumanPublication,
} from '../../adapters/db/human-approval-store';
import {
  cancelPublicationById,
  countPublicationsByStatus,
  enqueuePublication,
  findPublicationById,
  listCancellablePublications,
  type PublicationStatusCounts,
} from '../../adapters/db/publication-outbox-store';
import {
  readPublishingSettings,
  readTodayCounts,
  setAutoCap,
  setDailyCap,
  setEventMode,
  setAutoPostEnabled,
  setPublishMode,
  type TodayCounts,
} from '../../adapters/db/publishing-settings-store';
import { getCurrentSoulVersion, getSoulText } from '../../adapters/db/soul-store';
import {
  getActivePin,
  listChannelPosts,
  readPostManagementSettings,
  type ChannelPostListRow,
} from '../../adapters/db/post-management-store';
import {
  applyAdminAdd,
  applyAdminDeactivate,
  listAdmins,
  type AdminManageRow,
} from '../../adapters/db/admin-manage-store';
import {
  listProvidersWithHealth,
  setSourceEnabled,
  type ProviderHealthRow,
} from '../../adapters/db/source-registry-store';
import { listRecentAuditEvents, type AuditEventRow } from '../../adapters/db/audit-events-store';
import {
  createPostManagementService,
  type PostManagementTransport,
} from '../publishing/post-management-service';
import {
  createBotApiPublicationTransport,
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
  type PublicationScheduler,
} from '../publishing/scheduler';
import { createMediaAssetStore } from '../../adapters/db/media-asset-store';
import { createWorkersAiImageAdapter } from '../../adapters/ai/image/workers-ai-image-adapter';
import { createImageGenerationService } from '../ai/image-generation-service';
import { createReadyPostService } from '../admin-panel/ready-post-service';
import { ensureSoulRewriteForHumanApproval } from '../editorial/human-approval-soul-gate';
import { mintPanelToken } from '../admin-panel/panel-tokens';
import { ADMIN_PANEL_STRINGS } from '../../admin/panel-strings';
import { DEFAULT_ADMIN_UI_LANGUAGE } from '../../admin/ui-language';
import { createAdminUiLanguageStore } from '../../adapters/db/admin-ui-language-store';
import {
  runBridgeTick,
  type BridgeTickDeps,
  type BridgeTickReport,
} from '../publishing/bridge-tick';
import { runTestAiProbe, type TestAiProbeDeps, type TestAiProbeResult } from '../ai/test-ai-probe';
import type {
  TelegramBotApiClient,
  TelegramRichTextClient,
} from '../../adapters/telegram/bot-api-client';
import {
  AUTO_CAP_FLOOR,
  effectiveDailyCap,
  canChangePublishingSettings,
  dailyPublishSlots,
  isInPublishWindow,
  PUBLISH_WINDOW_MS,
  isPublishMode,
  publishWindowStartMs,
  tehranDateOf,
  type PublishMode,
} from '../../domain/publishing/publishing-settings';
import type { ChannelPostRefType, RetentionRule } from '../../domain/publishing/post-management';
import {
  msUntilNextTehranMidnight,
  parseTehranLocalMinute,
  tehranBudgetDay,
} from '../../shared/time/tehran-day';
import { readRewriteStatus } from '../../domain/editorial/mapper';
import {
  FRESHNESS_MAX_AGE_MS,
  isDraftStale,
  readDraftClaimDatePhrases,
} from '../../domain/publishing/draft-freshness';
import { readPanelProvenance } from '../../adapters/db/panel-provenance-store';
import { intakeVerdictFromRawJson } from '../../domain/editorial/intake-verdict';
import { enqueueRewriteDraftForDraft } from '../editorial/enqueue-rewrite-draft';
import { categoriesFromRawJson, classifyEditorial } from '../../domain/publishing/topic-filter';
import {
  evaluateProviderFilter,
  parseProviderFilterConfig,
} from '../../domain/publishing/provider-filter';
import { WORKERS_AI_TEXT_DAILY_NEURON_CAP } from '../../domain/ai/policy';
import { AI_IMAGE_DAILY_NEURON_CAP } from '../../domain/ai/image-policy';
import { randomToken } from '../../domain/admin-post/fingerprint';

/** The bridge tick cadence (wrangler.jsonc triggers: every 5 minutes). */
export const WEB_PANEL_NEXT_TICK_MINUTES = 5;
/** The human-approve enqueue priority (the bot panel's constant). */
export const HUMAN_PUBLISH_PRIORITY_SCORE = 80;
/** Queue/draft list caps (the stores' own bounds). */
const QUEUE_LIMIT = 25;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface WebPanelAiFlags {
  readonly aiEnabled: boolean;
  readonly geminiEnabled: boolean;
  readonly imageEnabled: boolean;
  readonly failoverEnabled: boolean;
  readonly geminiRewriteEnabled: boolean;
  readonly eventRelationEnabled: boolean;
}

export interface WebPanelBuildInfo {
  readonly version: string;
  readonly commit: string;
  readonly schema: number;
}

export interface WebPanelServiceDeps {
  readonly executor: DbExecutor;
  readonly clock: Clock;
  /** The publish destination (phase-2 target channel). Absent = the
   *  approve path honestly reports `no_destination`, never enqueues. */
  readonly channelChatId?: number | string;
  /** The Bot API transport. Absent (no BOT_TOKEN) = pin/unpin/delete/
   *  edit honestly report `transport_unavailable`. */
  readonly transport?: PostManagementTransport;
  /** The full Bot API client (plain + rich sends) — the publisher's
   *  transport, the READY-post sender, and the manual PM report all
   *  use this one instance, the same shape the webhook wires. Absent
   *  = the publish actions honestly report `transport_unavailable`. */
  readonly botApi?: TelegramBotApiClient & TelegramRichTextClient;
  /** The native Workers AI binding. Absent = the image service stays
   *  unwired and the Test AI probe reports `no_provider`. */
  readonly aiBinding?: Ai;
  /** The BOT panel flag (`ADMIN_PANEL_ENABLED`) — the tick's READY
   *  previews and `✅ Published` reports exist only for the panel's
   *  owner, exactly as the cron gates them. */
  readonly panelEnabled: boolean;
  /** Injectable engine seams (tests only — production passes nothing
   *  and gets the real seams built from `botApi` / the binding). */
  readonly publisher?: PublicationScheduler;
  readonly bridgeTick?: (input: BridgeTickDeps) => Promise<BridgeTickReport>;
  readonly testAi?: (input: TestAiProbeDeps) => Promise<TestAiProbeResult>;
  /** The bootstrap owner id (server config) — the owner-protection
   *  guard for admin deactivation lives here, not in the store. */
  readonly ownerTelegramId: number;
  readonly adminManageEnabled: boolean;
  readonly aiFlags: WebPanelAiFlags;
  readonly buildInfo: WebPanelBuildInfo;
  readonly logger?: Logger;
}

export interface DashboardData {
  readonly mode: PublishMode;
  readonly cap: number;
  /** ADR-0097 §5 — null when AUTO is unlimited (no cap); JSON has no Infinity. */
  readonly effectiveCap: number | null;
  readonly eventActive: boolean;
  readonly autoPostEnabled: boolean;
  readonly eventStartedAtMs: number | null;
  readonly today: TodayCounts;
  readonly queue: { readonly readyDrafts: number; readonly pendingPublications: number };
  readonly totals: EditorialTotals;
  readonly soulVersion: number | null;
  readonly providers: { readonly enabled: number; readonly total: number };
  readonly lastChange: AuditEventRow | null;
  readonly nextTickInMinutes: number;
}

export interface DraftSummary {
  readonly id: string;
  readonly storyId: string;
  readonly headline: string | null;
  readonly summary: string | null;
  readonly createdAt: number;
}

export interface PublicationSummary {
  readonly id: string;
  readonly draftId: string;
  readonly status: string;
  readonly priority: number;
  readonly runAfter: number;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly updatedAt: number;
}

export interface QueueData {
  readonly drafts: readonly DraftSummary[];
  readonly publications: readonly PublicationSummary[];
  readonly counts: { readonly ready: number; readonly pending: number };
}

export interface DraftPreview {
  readonly id: string;
  readonly storyId: string;
  readonly status: string;
  readonly createdAt: number;
  readonly headline: string | null;
  readonly summary: string | null;
  readonly sourceName: string | null;
  readonly excerpt: string | null;
  readonly claims: readonly { readonly text: string; readonly status: string }[];
  readonly figures: readonly unknown[] | null;
  readonly quote: { readonly text: string; readonly attribution: string | null } | null;
  readonly verdict: string | null;
  readonly gameName: string | null;
  readonly soulForm: { readonly categoryEmoji: string; readonly trustLabel: string } | null;
  readonly rewriteStatus: string | null;
  readonly rewrite: Record<string, unknown> | null;
  readonly provenance: Record<string, unknown>;
}

export interface PostsData {
  readonly posts: readonly ChannelPostListRow[];
  readonly activePin: { readonly channelMessageId: number } | null;
  readonly autoPinEnabled: boolean;
  readonly retention: RetentionRule;
}

/**
 * ADR-0097 §5 — the JSON-safe effective cap: a finite cap passes
 * through, unlimited AUTO (Infinity) becomes null ("no limit").
 */
export function effectiveCapOrNull(cap: number): number | null {
  return Number.isFinite(cap) ? cap : null;
}

export interface ScheduleData {
  readonly mode: PublishMode;
  readonly cap: number;
  /** ADR-0097 §5 — null when AUTO is unlimited (no cap); JSON has no Infinity. */
  readonly effectiveCap: number | null;
  readonly eventActive: boolean;
  readonly eventStartedAtMs: number | null;
  readonly today: TodayCounts;
  readonly cancellable: number;
  readonly autoPostEnabled: boolean;
  /** Capped-day slots only; [] = unlimited AUTO (backlog gap, no slots). */
  readonly pacingSlotsMs: readonly number[];
  readonly nextPendingRunAfterMs: number | null;
  readonly nextTickInMinutes: number;
}

export interface SoulData {
  readonly soulVersion: number | null;
  readonly soulText: string | null;
  readonly aiToday: readonly AiRunsByProviderRow[];
  readonly aiAllTime: readonly AiRunsByProviderRow[];
  readonly flags: WebPanelAiFlags;
}

export interface SettingsData {
  readonly mode: PublishMode;
  readonly cap: number;
  /** ADR-0097 §5 — null when AUTO is unlimited (no cap); JSON has no Infinity. */
  readonly effectiveCap: number | null;
  /** ADR-0092 §3 — true when the daily cap is AUTO (adapts to fresh news). */
  readonly capAuto: boolean;
  readonly eventActive: boolean;
  readonly today: TodayCounts;
  readonly flags: WebPanelAiFlags;
  readonly adminManageEnabled: boolean;
  readonly totals: EditorialTotals;
}

export interface StatsData {
  readonly totals: EditorialTotals;
  readonly draftsByStatus: DraftStatusCounts;
  readonly publicationsByStatus: PublicationStatusCounts;
  readonly aiAllTime: readonly AiRunsByProviderRow[];
  readonly providers: { readonly enabled: number; readonly total: number };
  readonly provenance: {
    readonly drafts: readonly Record<string, unknown>[];
    readonly intake: readonly Record<string, unknown>[];
    readonly duplicates: readonly Record<string, unknown>[];
    readonly quality: readonly Record<string, unknown>[];
    readonly media: readonly Record<string, unknown>[];
    readonly failures: readonly Record<string, unknown>[];
    readonly budgets: readonly Record<string, unknown>[];
    readonly neuronCaps: { readonly text: number; readonly image: number };
  };
}

export interface AdminsData {
  readonly admins: readonly AdminManageRow[];
  readonly manageEnabled: boolean;
}

export interface ProvidersData {
  readonly providers: readonly ProviderHealthRow[];
  /** Healthy = enabled, has a recorded success, zero consecutive
   *  failures. Counted over the ENABLED set (a disabled source is not
   *  "unhealthy", it is off). */
  readonly healthy: number;
  readonly enabled: number;
  readonly total: number;
}

export interface ManualData {
  readonly providers: readonly {
    readonly id: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly readyCount: number;
  }[];
  readonly categories: readonly { readonly contentType: string; readonly count: number }[];
}

export interface DebugData {
  readonly build: WebPanelBuildInfo;
  readonly flags: WebPanelAiFlags;
  readonly adminManageEnabled: boolean;
  readonly mode: PublishMode;
  readonly totals: EditorialTotals;
  readonly lastChange: AuditEventRow | null;
}

export type ApproveDraftOutcome =
  | { readonly kind: 'approved'; readonly publicationId: string; readonly alreadyApproved: boolean }
  | { readonly kind: 'denied' }
  | { readonly kind: 'no_destination' }
  | { readonly kind: 'paused' }
  | { readonly kind: 'draft_not_found' }
  | { readonly kind: 'not_ready' }
  | { readonly kind: 'enqueue_failed' }
  /** ADR-0094 — the Soul rewrite is still running (the draft is
   *  `approved`, the rewrite job is enqueued, the sweeper enqueues
   *  the publication once the rewrite lands). */
  | { readonly kind: 'rewrite_pending' }
  /** ADR-0094 — the Soul rewrite failed; the draft needs human review. */
  | { readonly kind: 'rewrite_failed' };

export type RejectDraftOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'already_rejected' }
  | { readonly kind: 'draft_not_found' }
  | { readonly kind: 'not_ready' };

/** The `publishOne` outcome mapped to a web-panel kind (the bot's
 *  `publishFailureToast` mapping, as data instead of a toast). */
export type SendNowOutcome =
  | { readonly kind: 'published'; readonly channelMessageId?: number }
  | { readonly kind: 'cap_reached' }
  | { readonly kind: 'send_uncertain' }
  | { readonly kind: 'retry_scheduled' }
  | { readonly kind: 'already_processed' }
  | { readonly kind: 'dead_lettered' }
  | { readonly kind: 'publish_failed' }
  | { readonly kind: 'transport_unavailable' }
  | { readonly kind: 'no_destination' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'denied' };

export type ManualTriggerOutcome =
  | {
      readonly kind: 'published';
      readonly channelMessageId?: number;
      readonly publicationId: string;
      readonly sourceName: string;
    }
  | { readonly kind: 'manual_queued'; readonly publicationId: string }
  | { readonly kind: 'manual_no_items' }
  | { readonly kind: 'manual_no_drafts' }
  | { readonly kind: 'paused' }
  | { readonly kind: 'not_ready' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'enqueue_failed' }
  | { readonly kind: 'cap_reached' }
  | { readonly kind: 'send_uncertain' }
  | { readonly kind: 'retry_scheduled' }
  | { readonly kind: 'already_processed' }
  | { readonly kind: 'dead_lettered' }
  | { readonly kind: 'publish_failed' }
  | { readonly kind: 'transport_unavailable' }
  | { readonly kind: 'no_destination' }
  | { readonly kind: 'denied' }
  /** ADR-0094 — the Soul rewrite is still running (the draft is
   *  `approved`, the rewrite job is enqueued, the sweeper enqueues
   *  the publication once the rewrite lands). */
  | { readonly kind: 'rewrite_pending' }
  /** ADR-0094 — the Soul rewrite failed; the draft needs human review. */
  | { readonly kind: 'rewrite_failed' };

export type ScheduleDraftOutcome =
  | { readonly kind: 'scheduled'; readonly publicationId: string; readonly runAfterMs: number }
  | {
      readonly kind:
        | 'denied'
        | 'stale_at_time'
        | 'invalid_time'
        | 'quiet_hours'
        | 'not_auto'
        | 'not_found'
        | 'not_ready'
        | 'rewrite_pending'
        | 'rewrite_failed'
        | 'already_processed'
        | 'paused'
        | 'no_destination'
        | 'enqueue_failed';
    };

export type ManualDryRunOutcome =
  | { readonly kind: 'preview_sent'; readonly draftId: string }
  | { readonly kind: 'preview_failed' }
  | { readonly kind: 'manual_no_drafts' }
  | { readonly kind: 'transport_unavailable' }
  | { readonly kind: 'denied' };

export type ForceTickOutcome =
  | {
      readonly kind: 'tick_done';
      readonly bridged: number;
      readonly enqueued: number;
      readonly readySent: number;
      readonly published: number;
      readonly gateEnabled: boolean;
    }
  | { readonly kind: 'tick_failed' }
  | { readonly kind: 'no_destination' }
  | { readonly kind: 'denied' };

/** Test AI answers with the probe's own outcome (ADR-0089) — or
 *  `denied` for a role without `publication.publish` (the probe
 *  spends AI budget, so a reviewer must not trigger it). */
export type TestAiOutcome = TestAiProbeResult | { readonly kind: 'denied' };

export type CancelPublicationOutcome =
  | { readonly kind: 'applied'; readonly priorStatus: string }
  | { readonly kind: 'denied' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'not_cancellable'; readonly status: string };

export type SetModeOutcome =
  | { readonly kind: 'applied'; readonly priorMode: PublishMode }
  | { readonly kind: 'denied' }
  | { readonly kind: 'no_change'; readonly mode: PublishMode }
  | { readonly kind: 'invalid' };

export type SetCapOutcome =
  | { readonly kind: 'applied'; readonly effectiveFrom: string }
  | { readonly kind: 'denied' }
  | { readonly kind: 'no_change'; readonly cap: number }
  | { readonly kind: 'invalid' };

export type SetEventOutcome =
  | { readonly kind: 'applied'; readonly active: boolean }
  | { readonly kind: 'denied' }
  | { readonly kind: 'no_change'; readonly active: boolean };

export type SetProviderEnabledOutcome =
  | { readonly kind: 'applied'; readonly enabled: boolean }
  | { readonly kind: 'denied' }
  | { readonly kind: 'no_change'; readonly enabled: boolean }
  | { readonly kind: 'not_found' };

export type AddAdminOutcome =
  | { readonly kind: 'applied'; readonly reactivated: boolean }
  | { readonly kind: 'denied' }
  | { readonly kind: 'manage_disabled' }
  | { readonly kind: 'already_active' }
  | { readonly kind: 'invalid_role' };

export type RemoveAdminOutcome =
  | { readonly kind: 'applied'; readonly priorRole: AdminRole }
  | { readonly kind: 'denied' }
  | { readonly kind: 'manage_disabled' }
  | { readonly kind: 'owner_protected' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'already_disabled' };

export interface WebPanelService {
  getDashboard(): Promise<DashboardData>;
  getQueue(): Promise<QueueData>;
  getDraftPreview(draftId: string): Promise<DraftPreview | null>;
  approveDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly draftId: string;
  }): Promise<ApproveDraftOutcome>;
  rejectDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly draftId: string;
  }): Promise<RejectDraftOutcome>;
  cancelPublication(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly publicationId: string;
  }): Promise<CancelPublicationOutcome>;
  /** ADR-0089 — the four engine actions, same seams as the bot panel. */
  sendNow(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly publicationId: string;
  }): Promise<SendNowOutcome>;
  manualProvider(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly sourceId: string;
  }): Promise<ManualTriggerOutcome>;
  manualCategory(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly category: string;
  }): Promise<ManualTriggerOutcome>;
  scheduleDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly draftId: string;
    /** `YYYY-MM-DDTHH:MM` Tehran wall clock. */
    readonly tehranLocal: string;
  }): Promise<ScheduleDraftOutcome>;
  manualDryRun(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
  }): Promise<ManualDryRunOutcome>;
  forceTick(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
  }): Promise<ForceTickOutcome>;
  testAi(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
  }): Promise<TestAiOutcome>;
  clearQueue(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
  }): Promise<
    { readonly kind: 'applied'; readonly cancelled: number } | { readonly kind: 'denied' }
  >;
  getPosts(input: {
    readonly status?: 'all' | 'published' | 'expired';
    readonly category?: string;
  }): Promise<PostsData>;
  pinPost(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly refType: ChannelPostRefType;
    readonly refId: string;
    readonly channelMessageId: number;
  }): Promise<
    | { readonly kind: 'pinned'; readonly releasedPrevious: boolean }
    | { readonly kind: 'already_pinned' }
    | { readonly kind: 'pin_failed' }
    | { readonly kind: 'transport_unavailable' }
    | { readonly kind: 'no_destination' }
    | { readonly kind: 'denied' }
  >;
  unpinPost(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly channelMessageId: number;
  }): Promise<
    | { readonly kind: 'unpinned' }
    | { readonly kind: 'not_pinned' }
    | { readonly kind: 'unpin_failed' }
    | { readonly kind: 'transport_unavailable' }
    | { readonly kind: 'no_destination' }
    | { readonly kind: 'denied' }
  >;
  deletePost(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly refType: ChannelPostRefType;
    readonly refId: string;
    readonly channelMessageId: number;
  }): Promise<
    | { readonly kind: 'deleted' }
    | { readonly kind: 'delete_failed' }
    | { readonly kind: 'transport_unavailable' }
    | { readonly kind: 'no_destination' }
    | { readonly kind: 'denied' }
  >;
  editPost(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly refType: ChannelPostRefType;
    readonly refId: string;
    readonly channelMessageId: number;
    readonly text: string;
  }): Promise<
    | { readonly kind: 'edited' }
    | { readonly kind: 'no_capture' }
    | { readonly kind: 'invalid_text' }
    | { readonly kind: 'edit_failed' }
    | { readonly kind: 'edit_failed_retryable' }
    | { readonly kind: 'transport_unavailable' }
    | { readonly kind: 'no_destination' }
    | { readonly kind: 'denied' }
  >;
  setAutoPin(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly enabled: boolean;
  }): Promise<
    | { readonly kind: 'applied'; readonly enabled: boolean }
    | { readonly kind: 'no_change'; readonly enabled: boolean }
    | { readonly kind: 'no_destination' }
    | { readonly kind: 'denied' }
  >;
  setRetention(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly rule: RetentionRule;
  }): Promise<
    | { readonly kind: 'applied'; readonly rule: RetentionRule }
    | { readonly kind: 'no_change'; readonly rule: RetentionRule }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'no_destination' }
    | { readonly kind: 'denied' }
  >;
  rewriteDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly draftId: string;
    readonly closerShape: 'ps' | 'question' | 'reaction' | 'context' | 'none';
    readonly iranAngle: boolean;
  }): Promise<
    | { readonly kind: 'rewrite_queued'; readonly jobId: string }
    | {
        readonly kind: 'denied' | 'not_found' | 'not_ready' | 'rewrite_disabled' | 'enqueue_failed';
      }
  >;
  setAutoPost(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly enabled: boolean;
  }): Promise<{ readonly kind: 'applied' | 'no_change' | 'denied'; readonly enabled?: boolean }>;
  getSchedule(): Promise<ScheduleData>;
  setMode(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly mode: unknown;
  }): Promise<SetModeOutcome>;
  setCap(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly cap: unknown;
  }): Promise<SetCapOutcome>;
  setEvent(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly active: boolean;
  }): Promise<SetEventOutcome>;
  getSoul(): Promise<SoulData>;
  getSettings(): Promise<SettingsData>;
  getStats(): Promise<StatsData>;
  getAdmins(): Promise<AdminsData>;
  addAdmin(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly targetUserId: number;
    readonly targetRole: unknown;
  }): Promise<AddAdminOutcome>;
  removeAdmin(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly targetUserId: number;
  }): Promise<RemoveAdminOutcome>;
  getProviders(): Promise<ProvidersData>;
  setProviderEnabled(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly sourceId: string;
    readonly enabled: boolean;
  }): Promise<SetProviderEnabledOutcome>;
  getManual(): Promise<ManualData>;
  getDebug(): Promise<DebugData>;
}

const ADMIN_ROLES: readonly AdminRole[] = ['owner', 'chief_editor', 'source_manager', 'reviewer'];

export function isAdminRole(value: unknown): value is AdminRole {
  return typeof value === 'string' && (ADMIN_ROLES as readonly string[]).includes(value);
}

function tehranDayStartMs(nowMs: number): number {
  return nowMs - (MS_PER_DAY - msUntilNextTehranMidnight(nowMs));
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Parse a stored draft document defensively. Every field is validated
 * for type; anything malformed reads as null. The structured
 * `figures` / `quote` / `verdict` / `gameName` fields are the PR-B
 * renderer fields — absent on today's drafts, and the preview says so
 * instead of deriving them (the derivation that produced "برای PS: 5"
 * is deleted by the content track, never re-implemented here).
 */
export function parseDraftDocument(
  documentJson: string,
): Omit<DraftPreview, 'id' | 'storyId' | 'status' | 'createdAt'> {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(documentJson);
  } catch {
    parsed = null;
  }
  const doc = asObject(parsed) ?? {};
  const headline = asNonEmptyString(doc.headlineFa);
  const summary = asNonEmptyString(doc.summaryFa);
  const sourceReport = asObject(doc.sourceReport);
  const sourceName = sourceReport === null ? null : asNonEmptyString(sourceReport.sourceName);
  const excerpt = sourceReport === null ? null : asNonEmptyString(sourceReport.excerptText);
  const claims: { readonly text: string; readonly status: string }[] = [];
  if (Array.isArray(doc.modelClaims)) {
    for (const claim of doc.modelClaims.slice(0, 32)) {
      const claimObject = asObject(claim);
      if (claimObject === null) {
        continue;
      }
      const text = asNonEmptyString(claimObject.text);
      if (text === null) {
        continue;
      }
      claims.push({
        text,
        status: asNonEmptyString(claimObject.status) ?? 'unverified',
      });
    }
  }
  const figures =
    Array.isArray(doc.figures) && doc.figures.length > 0 ? doc.figures.slice(0, 8) : null;
  const quoteObject = asObject(doc.quote);
  const quoteText =
    quoteObject === null ? asNonEmptyString(doc.quote) : asNonEmptyString(quoteObject.text);
  const quote =
    quoteText === null
      ? null
      : {
          text: quoteText,
          attribution: quoteObject === null ? null : asNonEmptyString(quoteObject.attribution),
        };
  const soulFormObject = asObject(doc.soulForm);
  const soulForm =
    soulFormObject === null
      ? null
      : asNonEmptyString(soulFormObject.categoryEmoji) !== null &&
          asNonEmptyString(soulFormObject.trustLabel) !== null
        ? {
            categoryEmoji: asNonEmptyString(soulFormObject.categoryEmoji) as string,
            trustLabel: asNonEmptyString(soulFormObject.trustLabel) as string,
          }
        : null;
  const rewriteObject = asObject(doc.rewrite);
  return {
    headline,
    summary,
    sourceName,
    excerpt,
    claims,
    figures,
    quote,
    verdict: asNonEmptyString(doc.verdict),
    gameName: asNonEmptyString(doc.gameName),
    soulForm,
    rewriteStatus: rewriteObject === null ? null : asNonEmptyString(rewriteObject.status),
    rewrite:
      rewriteObject === null
        ? null
        : Object.fromEntries(
            [
              'status',
              'model',
              'promptVersion',
              'soulVersion',
              'attempts',
              'rewrittenAtMs',
              'failedAtMs',
              'reason',
              'closerShape',
              'iranAngle',
              'manual',
            ]
              .filter((k) => rewriteObject[k] !== undefined)
              .map((k) => [k, rewriteObject[k]]),
          ),
    provenance: {
      exa: asObject(doc.enrichment),
      factCheck:
        asObject(doc.externalCorroboration) === null
          ? null
          : {
              source: asObject(doc.externalCorroboration)?.source ?? null,
              results: Array.isArray(asObject(doc.externalCorroboration)?.results)
                ? (asObject(doc.externalCorroboration)?.results as unknown[]).length
                : 0,
              matchedTokens: asObject(doc.externalCorroboration)?.matchedTokens ?? [],
            },
      quote: quote === null ? null : { attribution: quote.attribution },
      factGuard: doc.factGuard === undefined ? null : 'recorded',
    },
  };
}

export function createWebPanelService(deps: WebPanelServiceDeps): WebPanelService {
  const {
    executor,
    clock,
    channelChatId,
    transport,
    botApi,
    aiBinding,
    panelEnabled,
    ownerTelegramId,
    adminManageEnabled,
    aiFlags,
    buildInfo,
    publisher: injectedPublisher,
    bridgeTick: injectedBridgeTick,
    testAi: injectedTestAi,
  } = deps;

  // The scheduler / ready-post service / bridge tick take a
  // non-optional Logger; the handler always passes one, and direct
  // test constructions fall back to the module logger.
  const logger = deps.logger ?? createLogger({ base: { evt: 'webpanel' } });

  // The post-management service is built exactly as the webhook builds
  // it (same transport, same channel) — pin/unpin/delete/edit/auto-pin/
  // retention are the SAME operations, not web-only copies. Without a
  // channel there is no destination to act on; without a transport the
  // service reports honestly unavailable.
  const postManagement =
    channelChatId === undefined
      ? undefined
      : createPostManagementService({
          executor,
          clock,
          channelChatId,
          transport,
          logger: deps.logger,
        });

  async function lastChange(): Promise<AuditEventRow | null> {
    const events = await listRecentAuditEvents(executor, { limit: 1 });
    return events[0] ?? null;
  }

  async function providerSummary(): Promise<{ readonly enabled: number; readonly total: number }> {
    const providers = await listProvidersWithHealth(executor);
    return {
      enabled: providers.filter((provider) => provider.enabled).length,
      total: providers.length,
    };
  }

  // --- ADR-0089 engine seams (the bot panel's publish path) -----------

  /** The image service, built exactly as the webhook builds it (only
   *  while the flag is on AND the binding is present). */
  function buildImageGeneration() {
    return aiFlags.imageEnabled && aiBinding !== undefined
      ? createImageGenerationService({
          executor,
          clock,
          logger,
          port: createWorkersAiImageAdapter(aiBinding),
          config: { imageEnabled: true, bindingPresent: true },
        })
      : undefined;
  }

  /** The scheduler's `publishOne` handle (ADR-0085): the SAME factory
   *  the cron tick and the webhook use, the SAME transport adapter,
   *  the SAME media ledger. `sendGate` stays `{enabled:false}` —
   *  publishOne only; the scan never runs from the panel. Undefined
   *  while the panel gate is off in the webhook sense: no bot client
   *  or no channel means publishing is honestly unavailable. */
  function buildPublisher(): PublicationScheduler | undefined {
    if (injectedPublisher !== undefined) {
      return injectedPublisher;
    }
    if (botApi === undefined || channelChatId === undefined) {
      return undefined;
    }
    return createPublicationScheduler({
      executor,
      destination: String(channelChatId),
      transport: createBotApiPublicationTransport(botApi),
      mediaAssets: createMediaAssetStore(executor),
      imageGeneration: buildImageGeneration(),
      // ADR-0094 — the Soul-rewrite requirement at the send terminal
      // (publishOne): a raw draft never sends, whatever route
      // enqueued it.
      rewriteRequired: aiFlags.geminiRewriteEnabled,
      sendGate: { enabled: false },
      contextProvider: createStoriesPolicyContextProvider(executor),
      clock,
      logger,
    });
  }

  /** The READY-post sender (ADR-0085), built exactly as the webhook
   *  builds it — the token minter is the panel's own. Undefined
   *  without a Bot API client. */
  function buildReadyPost() {
    if (botApi === undefined) {
      return undefined;
    }
    return createReadyPostService({
      executor,
      ownerChatId: ownerTelegramId,
      ownerTelegramId,
      botApi,
      logger,
      mintToken: (input) => mintPanelToken(executor, ownerTelegramId, input),
    });
  }

  /** The owner's stored panel language (the cron reads it the same
   *  way) — the READY post and the manual report speak it. */
  async function panelStrings() {
    const preference = await createAdminUiLanguageStore(executor).findPreference(ownerTelegramId);
    return ADMIN_PANEL_STRINGS[preference?.language ?? DEFAULT_ADMIN_UI_LANGUAGE];
  }

  /** The bot's `publishFailureToast` mapping, as a web-panel kind. */
  function mapPublishOneOutcome(detail: {
    readonly outcome: string;
  }): Extract<
    SendNowOutcome,
    | { kind: 'published' }
    | { kind: 'cap_reached' }
    | { kind: 'send_uncertain' }
    | { kind: 'retry_scheduled' }
    | { kind: 'already_processed' }
    | { kind: 'dead_lettered' }
    | { kind: 'publish_failed' }
  > {
    switch (detail.outcome) {
      case 'sent':
      case 'healed_from_evidence':
        return { kind: 'published' };
      case 'deferred_policy':
        return { kind: 'cap_reached' };
      case 'failed_unconfirmed':
        return { kind: 'send_uncertain' };
      case 'retry_scheduled':
        return { kind: 'retry_scheduled' };
      case 'not_claimable':
      case 'fence_rejected':
        return { kind: 'already_processed' };
      case 'dead_lettered':
        return { kind: 'dead_lettered' };
      default:
        return { kind: 'publish_failed' };
    }
  }

  /** `snake_case` content type → Title Case display label (the bot
   *  panel's helper, same four lines — the report's category line). */
  function displayContentType(contentType: string): string {
    return contentType
      .split('_')
      .map((word) => (word.length === 0 ? word : word[0]!.toUpperCase() + word.slice(1)))
      .join(' ');
  }

  /**
   * The shared approve + enqueue (the bot panel's `approveAndEnqueue`,
   * step for step): the fenced human transition, then the outbox
   * enqueue through the existing engine path. The `prefix` is the
   * only difference between the draft Approve flow (`pub:human`) and
   * the Manual trigger (`pub:manual`). Idempotent: a draft that is
   * already `approved` retries the enqueue alone.
   */
  async function approveAndEnqueue(input: {
    readonly draftId: string;
    readonly actorId: number;
    readonly prefix: 'pub:human' | 'pub:manual' | 'pub:scheduled';
    readonly nowMs: number;
    readonly runAfterMs?: number;
  }): Promise<
    | {
        readonly kind: 'ok';
        readonly publicationId: string;
        readonly approvalMode: 'approval' | 'safe_auto' | 'auto';
        readonly alreadyApproved: boolean;
        readonly created: boolean;
      }
    | {
        /** ADR-0094 — the Soul rewrite is still running: the draft is
         *  `approved`, the rewrite job is enqueued, and the sweeper
         *  enqueues the publication once the rewrite lands. */
        readonly kind: 'rewrite_pending';
      }
    | {
        readonly kind: 'error';
        readonly reason:
          | 'paused'
          | 'no_destination'
          | 'not_found'
          | 'not_ready'
          | 'enqueue_failed'
          | 'rewrite_failed';
      }
  > {
    const settings = await readPublishingSettings(executor);
    if (settings.mode === 'paused') {
      return { kind: 'error', reason: 'paused' };
    }
    if (channelChatId === undefined) {
      return { kind: 'error', reason: 'no_destination' };
    }
    const approval = await approveDraftForHumanPublication(executor, {
      draftId: input.draftId,
      actorId: input.actorId,
      nowMs: input.nowMs,
    });
    if (approval.kind === 'draft_not_found') {
      return { kind: 'error', reason: 'not_found' };
    }
    if (approval.kind === 'not_ready') {
      return { kind: 'error', reason: 'not_ready' };
    }
    // ADR-0094 — the Soul gate runs BEFORE the enqueue (the bot
    // panel's `approveAndEnqueue`, step for step): while the rewrite
    // flag is on, a draft whose Soul rewrite has not landed enqueues
    // NOTHING — the rewrite job is enqueued instead and the
    // publication follows from the sweeper once the rewrite lands.
    const soulGate = await ensureSoulRewriteForHumanApproval({
      executor,
      draftId: input.draftId,
      rewriteEnabled: aiFlags.geminiRewriteEnabled,
      nowMs: input.nowMs,
      logger,
    });
    if (soulGate.kind === 'rewrite_failed') {
      return { kind: 'error', reason: 'rewrite_failed' };
    }
    if (soulGate.kind === 'rewrite_pending') {
      return { kind: 'rewrite_pending' };
    }
    if (soulGate.kind === 'enqueue_failed') {
      return { kind: 'error', reason: 'enqueue_failed' };
    }
    const soulVersion = await getCurrentSoulVersion(executor);
    const approvalMode =
      settings.mode === 'approval'
        ? 'approval'
        : settings.mode === 'safe-auto'
          ? 'safe_auto'
          : 'auto';
    const outcome = await enqueuePublication(executor, {
      publicationId: `${input.prefix}:${input.draftId}`,
      draftId: input.draftId,
      destination: String(channelChatId),
      priorityScore: HUMAN_PUBLISH_PRIORITY_SCORE,
      approvalMode,
      nowMs: input.nowMs,
      soulVersion,
      ...(input.runAfterMs !== undefined ? { runAfterMs: input.runAfterMs } : {}),
    });
    if (outcome.kind === 'created' || outcome.kind === 'duplicate') {
      return {
        kind: 'ok',
        // The ACTUAL row: a duplicate keeps its first id/prefix.
        publicationId: outcome.publicationId,
        approvalMode,
        alreadyApproved: approval.kind === 'already_approved',
        created: outcome.kind === 'created',
      };
    }
    // The draft stays `approved` — the next Approve tap retries the
    // enqueue alone (the transition absorbs as already_approved).
    return { kind: 'error', reason: 'enqueue_failed' };
  }

  /**
   * The Manual trigger's publish step (the bot's `manualTrigger`
   * tail): in approval mode the READY preview goes to the owner's PV
   * and the publication waits; otherwise `publishOne` sends it now
   * (or queues it for the tick when no publisher exists). On a send,
   * the `MANUAL PUBLISH` report goes to the owner's PV, best-effort —
   * a failed report never fails the publish.
   */
  async function publishManualDraft(input: {
    readonly telegramUserId: number;
    readonly draft: ReadyDraftRow;
    readonly sourceId?: string;
    readonly sourceNameHint?: string;
    readonly nowMs: number;
  }): Promise<ManualTriggerOutcome> {
    const strings = await panelStrings();
    const approved = await approveAndEnqueue({
      draftId: input.draft.id,
      actorId: input.telegramUserId,
      prefix: 'pub:manual',
      nowMs: input.nowMs,
    });
    if (approved.kind === 'error') {
      switch (approved.reason) {
        case 'paused':
          return { kind: 'paused' };
        case 'no_destination':
          return { kind: 'no_destination' };
        case 'not_found':
          return { kind: 'not_found' };
        case 'not_ready':
          return { kind: 'not_ready' };
        case 'enqueue_failed':
          return { kind: 'enqueue_failed' };
        case 'rewrite_failed':
          return { kind: 'rewrite_failed' };
      }
    }
    // ADR-0094 — the Soul rewrite is still running: the draft is
    // `approved`, the rewrite job is enqueued, and the sweeper
    // enqueues the publication once the rewrite lands. The manual
    // flow ends here — nothing is queued yet, so there is no
    // publication id to report.
    if (approved.kind === 'rewrite_pending') {
      return { kind: 'rewrite_pending' };
    }
    if (approved.approvalMode === 'approval') {
      // The READY post IS the approval preview; the queue screen is
      // the fallback when no Bot API client exists to send it.
      const readyPost = buildReadyPost();
      if (readyPost !== undefined) {
        await readyPost.sendReadyPost({
          publicationId: approved.publicationId,
          mode: 'approval',
          strings,
          nowMs: input.nowMs,
        });
      }
      return { kind: 'manual_queued', publicationId: approved.publicationId };
    }
    const publisher = buildPublisher();
    if (publisher === undefined) {
      return { kind: 'manual_queued', publicationId: approved.publicationId };
    }
    const published = await publisher.publishOne({ publicationId: approved.publicationId });
    const mapped = mapPublishOneOutcome(published.detail);
    if (mapped.kind !== 'published') {
      if (mapped.kind === 'retry_scheduled') {
        return { kind: 'manual_queued', publicationId: approved.publicationId };
      }
      return mapped;
    }
    const info = await findStorySourceForManual(executor, {
      storyId: input.draft.story_id,
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
    });
    // The report names the source; a sourceless story falls back to
    // its content-type label so the title never reads '—'.
    const sourceName =
      input.sourceNameHint ??
      info?.sourceName ??
      (info === null ? '—' : displayContentType(info.contentType));
    // ADR-0094 — the SAME rich `✅ Published` report the tick sends
    // (headline + post link + practical details), best-effort: a
    // failed report never fails the publish.
    const readyPost = buildReadyPost();
    if (readyPost !== undefined && channelChatId !== undefined) {
      try {
        await readyPost.sendPublishedReport({
          publicationId: approved.publicationId,
          destination: String(channelChatId),
          strings,
          nowMs: input.nowMs,
        });
      } catch {
        deps.logger?.warn('webpanel.manual_report_failed', { errorCode: 'internal_error' });
      }
    }
    return {
      kind: 'published',
      channelMessageId: published.channelMessageId,
      publicationId: approved.publicationId,
      sourceName,
    };
  }

  return {
    async getDashboard(): Promise<DashboardData> {
      const nowMs = clock.now();
      const [
        settings,
        today,
        draftCounts,
        publicationCounts,
        totals,
        soulVersion,
        providers,
        change,
      ] = await Promise.all([
        readPublishingSettings(executor),
        readTodayCounts(executor, { nowMs }),
        countDraftsByStatus(executor),
        countPublicationsByStatus(executor),
        countEditorialTotals(executor),
        getCurrentSoulVersion(executor),
        providerSummary(),
        lastChange(),
      ]);
      return {
        mode: settings.mode,
        cap: settings.cap.cap,
        effectiveCap: effectiveCapOrNull(effectiveDailyCap(settings.cap, today.tehranDate)),
        eventActive: settings.event?.active ?? false,
        autoPostEnabled: settings.autoPost,
        eventStartedAtMs: settings.event?.active === true ? settings.event.startedAtMs : null,
        today,
        queue: { readyDrafts: draftCounts.ready, pendingPublications: publicationCounts.pending },
        totals,
        soulVersion,
        providers,
        lastChange: change,
        nextTickInMinutes: WEB_PANEL_NEXT_TICK_MINUTES,
      };
    },

    async getQueue(): Promise<QueueData> {
      const [drafts, publications, draftCounts, publicationCounts] = await Promise.all([
        listReadyDrafts(executor, { limit: QUEUE_LIMIT }),
        listCancellablePublications(executor, { limit: QUEUE_LIMIT }),
        countDraftsByStatus(executor),
        countPublicationsByStatus(executor),
      ]);
      return {
        drafts: drafts.map((draft) => {
          const parsed = parseDraftDocument(draft.document_json);
          return {
            id: draft.id,
            storyId: draft.story_id,
            headline: parsed.headline,
            summary: parsed.summary,
            createdAt: draft.created_at,
          };
        }),
        publications: publications.map((publication) => ({
          id: publication.id,
          draftId: publication.draft_id,
          status: publication.status,
          priority: publication.priority,
          runAfter: publication.run_after,
          attempts: publication.attempts,
          maxAttempts: publication.max_attempts,
          updatedAt: publication.updated_at,
        })),
        counts: { ready: draftCounts.ready, pending: publicationCounts.pending },
      };
    },

    async getDraftPreview(draftId: string): Promise<DraftPreview | null> {
      const draft = await getDraftById(executor, draftId);
      if (draft === null) {
        return null;
      }
      return {
        id: draft.id,
        storyId: draft.story_id,
        status: draft.status,
        createdAt: draft.created_at,
        ...parseDraftDocument(draft.document_json),
      };
    },

    async approveDraft(input): Promise<ApproveDraftOutcome> {
      if (!roleHasPermission(input.role, 'draft.approve')) {
        return { kind: 'denied' };
      }
      if (channelChatId === undefined) {
        return { kind: 'no_destination' };
      }
      const nowMs = clock.now();
      // ADR-0090 — the bot panel's approve reads settings FIRST and
      // refuses in paused mode; the web did the transition first and
      // enqueued a publication that could never send. Read settings
      // before the transition now — paused refuses and writes nothing.
      const settings = await readPublishingSettings(executor);
      if (settings.mode === 'paused') {
        return { kind: 'paused' };
      }
      // The bot panel's approve path, step for step (admin-panel-service):
      // fenced transition first, then the enqueue — applied OR
      // already_approved both enqueue (a retry after a failed enqueue
      // must not re-decide the draft).
      const approval = await approveDraftForHumanPublication(executor, {
        draftId: input.draftId,
        actorId: input.telegramUserId,
        nowMs,
      });
      if (approval.kind === 'draft_not_found') {
        return { kind: 'draft_not_found' };
      }
      if (approval.kind === 'not_ready') {
        return { kind: 'not_ready' };
      }
      // ADR-0094 — the Soul gate runs BEFORE the enqueue (the shared
      // `ensureSoulRewriteForHumanApproval` the bot panel uses): while
      // the rewrite flag is on, a draft whose Soul rewrite has not
      // landed enqueues NOTHING — the rewrite job is enqueued instead
      // and the publication follows from the sweeper once it lands.
      const soulGate = await ensureSoulRewriteForHumanApproval({
        executor,
        draftId: input.draftId,
        rewriteEnabled: aiFlags.geminiRewriteEnabled,
        nowMs,
        logger,
      });
      if (soulGate.kind === 'rewrite_failed') {
        return { kind: 'rewrite_failed' };
      }
      if (soulGate.kind === 'rewrite_pending') {
        return { kind: 'rewrite_pending' };
      }
      if (soulGate.kind === 'enqueue_failed') {
        return { kind: 'enqueue_failed' };
      }
      const soulVersion = await getCurrentSoulVersion(executor);
      const approvalMode =
        settings.mode === 'approval'
          ? 'approval'
          : settings.mode === 'safe-auto'
            ? 'safe_auto'
            : 'auto';
      const outcome = await enqueuePublication(executor, {
        publicationId: `pub:human:${input.draftId}`,
        draftId: input.draftId,
        destination: String(channelChatId),
        priorityScore: HUMAN_PUBLISH_PRIORITY_SCORE,
        approvalMode,
        nowMs,
        soulVersion,
      });
      if (outcome.kind === 'created' || outcome.kind === 'duplicate') {
        return {
          kind: 'approved',
          publicationId: outcome.publicationId,
          alreadyApproved: approval.kind === 'already_approved',
        };
      }
      // The draft stays `approved` — the next Approve tap retries the
      // enqueue alone (the transition absorbs as already_approved).
      return { kind: 'enqueue_failed' };
    },

    async rejectDraft(input): Promise<RejectDraftOutcome> {
      if (!roleHasPermission(input.role, 'draft.reject')) {
        return { kind: 'denied' };
      }
      const outcome = await rejectDraftForHumanPublication(executor, {
        draftId: input.draftId,
        actorId: input.telegramUserId,
        nowMs: clock.now(),
      });
      return outcome;
    },

    async cancelPublication(input): Promise<CancelPublicationOutcome> {
      if (!roleHasPermission(input.role, 'publication.cancel')) {
        return { kind: 'denied' };
      }
      return await cancelPublicationById(executor, {
        publicationId: input.publicationId,
        actorId: String(input.telegramUserId),
        nowMs: clock.now(),
      });
    },

    /**
     * ADR-0089 — Send Now: the scheduler's `publishOne` (the same
     * claim-protected path the bridge tick and the bot's READY Send
     * Now use). A double-tap or a racing tick cannot double-send —
     * the claim fence is the guard either way.
     */
    async sendNow(input): Promise<SendNowOutcome> {
      if (!roleHasPermission(input.role, 'publication.publish')) {
        return { kind: 'denied' };
      }
      if (channelChatId === undefined) {
        return { kind: 'no_destination' };
      }
      const publisher = buildPublisher();
      if (publisher === undefined) {
        return { kind: 'transport_unavailable' };
      }
      const publication = await findPublicationById(executor, input.publicationId);
      if (publication === null) {
        return { kind: 'not_found' };
      }
      if (
        publication.status === 'published' ||
        publication.status === 'claimed' ||
        publication.status === 'publishing' ||
        publication.status === 'cancelled' ||
        publication.status === 'dead_letter' ||
        publication.status === 'superseded'
      ) {
        return { kind: 'already_processed' };
      }
      const published = await publisher.publishOne({ publicationId: input.publicationId });
      const mapped = mapPublishOneOutcome(published.detail);
      if (mapped.kind === 'published') {
        return { kind: 'published', channelMessageId: published.channelMessageId };
      }
      return mapped;
    },

    /**
     * ADR-0089 — Manual trigger, By Provider: the bot's stock-based
     * path (freshest ready draft attributed to the source → approve +
     * `pub:manual:` enqueue → publish now / READY preview).
     */
    async manualProvider(input): Promise<ManualTriggerOutcome> {
      if (!roleHasPermission(input.role, 'publication.publish')) {
        return { kind: 'denied' };
      }
      const providers = await listProvidersWithHealth(executor);
      const provider = providers.find((row) => row.id === input.sourceId);
      if (provider?.enabled === false) return { kind: 'manual_no_items' };
      const draft = await findFreshestReadyDraftBySource(executor, { sourceId: input.sourceId });
      if (draft === null) {
        return { kind: 'manual_no_items' };
      }
      return publishManualDraft({
        telegramUserId: input.telegramUserId,
        draft,
        sourceId: input.sourceId,
        sourceNameHint: provider?.name,
        nowMs: clock.now(),
      });
    },

    /** ADR-0089 — Manual trigger, By Category: freshest ready draft of
     *  the type, then the same publish step as By Provider. */
    async manualCategory(input): Promise<ManualTriggerOutcome> {
      if (!roleHasPermission(input.role, 'publication.publish')) {
        return { kind: 'denied' };
      }
      const draft = await findFreshestReadyDraftByContentType(executor, {
        contentType: input.category,
      });
      if (draft === null) {
        return { kind: 'manual_no_drafts' };
      }
      return publishManualDraft({
        telegramUserId: input.telegramUserId,
        draft,
        nowMs: clock.now(),
      });
    },

    /**
     * Phase 80 (#33) — schedule ONE ready draft at a Tehran time via
     * the outbox `run_after`/`scheduled_at` (`pub:scheduled:`). All
     * refusals run BEFORE the approval, so a refused schedule leaves
     * the draft ready: bad/past/>48h time (48h = the send freshness
     * limit), quiet hours 02:00-07:00 Tehran (no cron exists then;
     * rejected, never silently clamped), approval/paused/auto-post
     * OFF (the cron scan gate would never fire it), and a Soul
     * rewrite not yet landed (the sweeper would enqueue it unscheduled).
     * Fires on the first 5-minute cron tick at/after the time while
     * auto-post stays on; cap/freshness/photo guards can still delay
     * or refuse it at send time.
     */
    async scheduleDraft(input): Promise<ScheduleDraftOutcome> {
      if (!roleHasPermission(input.role, 'publication.publish')) return { kind: 'denied' };
      const nowMs = clock.now();
      const runAfterMs = parseTehranLocalMinute(input.tehranLocal);
      if (runAfterMs === null || runAfterMs <= nowMs || runAfterMs > nowMs + 48 * 60 * 60 * 1000) {
        return { kind: 'invalid_time' };
      }
      // Last cron tick is 01:55 Tehran: 01:56-01:59 would silently
      // wait until 07:00, so it is refused like quiet hours.
      if (
        !isInPublishWindow(runAfterMs) ||
        runAfterMs > publishWindowStartMs(runAfterMs) + PUBLISH_WINDOW_MS - 5 * 60 * 1000
      ) {
        return { kind: 'quiet_hours' };
      }
      const settings = await readPublishingSettings(executor);
      if ((settings.mode !== 'auto' && settings.mode !== 'safe-auto') || !settings.autoPost) {
        return { kind: 'not_auto' };
      }
      const draft = await getDraftById(executor, input.draftId);
      if (draft === null) return { kind: 'not_found' };
      if (draft.status !== 'ready') return { kind: 'not_ready' };
      if (aiFlags.geminiRewriteEnabled && readRewriteStatus(draft.document_json) !== 'rewritten') {
        return { kind: 'rewrite_pending' };
      }
      // Refuse a slot the send freshness gate would dead-letter (same
      // primary reference item + claim dates, at slot + one tick).
      const reference = (await findStoryReferenceItems(executor, draft.story_id, 1))[0];
      if (
        reference !== undefined &&
        isDraftStale({
          sourcePublishedAtMs: reference.published_at_ms,
          claimDatePhrases: readDraftClaimDatePhrases(draft.document_json),
          nowMs: runAfterMs + 5 * 60 * 1000,
          maxAgeMs: FRESHNESS_MAX_AGE_MS,
        }).stale
      ) {
        return { kind: 'stale_at_time' };
      }
      const approved = await approveAndEnqueue({
        draftId: input.draftId,
        actorId: input.telegramUserId,
        prefix: 'pub:scheduled',
        nowMs,
        runAfterMs,
      });
      if (approved.kind === 'rewrite_pending') return { kind: 'rewrite_pending' };
      if (approved.kind === 'error') return { kind: approved.reason };
      if (!approved.created) return { kind: 'already_processed' };
      return { kind: 'scheduled', publicationId: approved.publicationId, runAfterMs };
    },

    /** ADR-0089 — Manual dry run: the queue head's preview to the
     *  owner's PV — no publish, no queue (the bot's `manualDryRun`,
     *  via the same ready-post service). */
    async manualDryRun(input): Promise<ManualDryRunOutcome> {
      if (!roleHasPermission(input.role, 'publication.publish')) {
        return { kind: 'denied' };
      }
      const head = await findFreshestReadyDraft(executor);
      if (head === null) {
        return { kind: 'manual_no_drafts' };
      }
      const readyPost = buildReadyPost();
      if (readyPost === undefined) {
        return { kind: 'transport_unavailable' };
      }
      const outcome = await readyPost.sendDryRunPreview({
        draftId: head.id,
        strings: await panelStrings(),
        nowMs: clock.now(),
      });
      if (outcome.kind === 'sent') {
        return { kind: 'preview_sent', draftId: head.id };
      }
      return { kind: 'preview_failed' };
    },

    /**
     * ADR-0089 — Force tick: the SHARED bridge tick (bridge → READY
     * previews → publish scan). It does NOT run ingestion, the drain,
     * or DLQ resurrection — those are the cron's own passes.
     */
    async forceTick(input): Promise<ForceTickOutcome> {
      if (!roleHasPermission(input.role, 'publication.publish')) {
        return { kind: 'denied' };
      }
      if (channelChatId === undefined) {
        return { kind: 'no_destination' };
      }
      const tick = injectedBridgeTick ?? runBridgeTick;
      try {
        const report = await tick({
          executor,
          destination: String(channelChatId),
          rewriteEnabled: aiFlags.geminiRewriteEnabled,
          panelEnabled,
          // Phase 65 — the web panel carries no review flag: fail
          // closed to NO auto preview (human-approved publications
          // are still previewed — they are the human-approval path).
          reviewEnabled: false,
          ownerTelegramId,
          botApi,
          imageGeneration: buildImageGeneration(),
          clock,
          logger,
          source: 'web-panel',
        });
        return {
          kind: 'tick_done',
          bridged: report.bridged,
          enqueued: report.enqueued,
          readySent: report.readySent,
          published: report.published,
          gateEnabled: report.gateEnabled,
        };
      } catch {
        return { kind: 'tick_failed' };
      }
    },

    /** ADR-0089 — Test AI: the probe's own outcome, unmapped. A
     *  reviewer may read the Soul screen but must not spend AI
     *  budget on a probe (same permission as the other three
     *  engine actions). */
    async testAi(input): Promise<TestAiOutcome> {
      if (!roleHasPermission(input.role, 'publication.publish')) {
        return { kind: 'denied' };
      }
      const probe = injectedTestAi ?? runTestAiProbe;
      return probe({ executor, aiBinding, clock, logger: deps.logger });
    },

    async clearQueue(
      input,
    ): Promise<
      { readonly kind: 'applied'; readonly cancelled: number } | { readonly kind: 'denied' }
    > {
      if (!roleHasPermission(input.role, 'publication.cancel')) {
        return { kind: 'denied' };
      }
      const nowMs = clock.now();
      const cancellable = await listCancellablePublications(executor, { limit: QUEUE_LIMIT });
      let cancelled = 0;
      for (const publication of cancellable) {
        const outcome = await cancelPublicationById(executor, {
          publicationId: publication.id,
          actorId: String(input.telegramUserId),
          nowMs,
        });
        if (outcome.kind === 'applied') {
          cancelled += 1;
        }
      }
      return { kind: 'applied', cancelled };
    },

    async getPosts(input): Promise<PostsData> {
      const nowMs = clock.now();
      const [posts, activePin, settings] = await Promise.all([
        listChannelPosts(executor, {
          limit: QUEUE_LIMIT,
          nowMs,
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
        }),
        getActivePin(executor),
        readPostManagementSettings(executor),
      ]);
      return {
        posts,
        activePin: activePin === null ? null : { channelMessageId: activePin.channelMessageId },
        autoPinEnabled: settings.autoPinP0Enabled,
        retention: settings.retention,
      };
    },

    async pinPost(input) {
      if (postManagement === undefined) {
        return { kind: 'no_destination' as const };
      }
      return await postManagement.pinPost({
        telegramUserId: input.telegramUserId,
        role: input.role,
        refType: input.refType,
        refId: input.refId,
        channelMessageId: input.channelMessageId,
      });
    },

    async unpinPost(input) {
      if (postManagement === undefined) {
        return { kind: 'no_destination' as const };
      }
      return await postManagement.unpinPost({
        telegramUserId: input.telegramUserId,
        role: input.role,
        channelMessageId: input.channelMessageId,
      });
    },

    async deletePost(input) {
      if (postManagement === undefined) {
        return { kind: 'no_destination' as const };
      }
      return await postManagement.deletePost({
        telegramUserId: input.telegramUserId,
        role: input.role,
        refType: input.refType,
        refId: input.refId,
        channelMessageId: input.channelMessageId,
      });
    },

    async editPost(input) {
      if (postManagement === undefined) {
        return { kind: 'no_destination' as const };
      }
      // The bot's edit is a two-step conversation (startEdit opens a
      // capture, the admin sends the new text, completeEdit applies it).
      // The web collects the text up front, so both steps run in one
      // call — same engine, same fence, no second path.
      const started = await postManagement.startEdit({
        telegramUserId: input.telegramUserId,
        role: input.role,
        refType: input.refType,
        refId: input.refId,
        channelMessageId: input.channelMessageId,
      });
      if (started.kind === 'denied') {
        return { kind: 'denied' as const };
      }
      return await postManagement.completeEdit({
        telegramUserId: input.telegramUserId,
        role: input.role,
        text: input.text,
      });
    },

    async setAutoPin(input) {
      if (postManagement === undefined) {
        return { kind: 'no_destination' as const };
      }
      return await postManagement.setAutoPin({
        telegramUserId: input.telegramUserId,
        role: input.role,
        enabled: input.enabled,
      });
    },

    async setRetention(input) {
      if (postManagement === undefined) {
        return { kind: 'no_destination' as const };
      }
      return await postManagement.setRetention({
        telegramUserId: input.telegramUserId,
        role: input.role,
        rule: input.rule,
      });
    },

    async rewriteDraft(input) {
      if (!canChangePublishingSettings(input.role)) return { kind: 'denied' as const };
      if (!aiFlags.geminiRewriteEnabled) return { kind: 'rewrite_disabled' as const };
      const draft = await getDraftById(executor, input.draftId);
      if (draft === null) return { kind: 'not_found' as const };
      if (draft.status !== 'ready') return { kind: 'not_ready' as const };
      const outcome = await enqueueRewriteDraftForDraft({
        executor,
        draftId: input.draftId,
        nowMs: clock.now(),
        logger,
        manual: {
          requestId: randomToken().replaceAll('-', '').slice(0, 16),
          closerShape: input.closerShape,
          iranAngle: input.iranAngle,
        },
      });
      return outcome.kind === 'rejected' || outcome.kind === 'conflict'
        ? { kind: 'enqueue_failed' as const }
        : { kind: 'rewrite_queued' as const, jobId: outcome.jobId };
    },

    async setAutoPost(input) {
      if (!canChangePublishingSettings(input.role)) return { kind: 'denied' as const };
      const outcome = await setAutoPostEnabled(executor, {
        enabled: input.enabled,
        actorId: input.telegramUserId,
        nowMs: clock.now(),
      });
      return { kind: outcome.kind, enabled: outcome.enabled };
    },

    async getSchedule(): Promise<ScheduleData> {
      const nowMs = clock.now();
      const [settings, today, cancellable] = await Promise.all([
        readPublishingSettings(executor),
        readTodayCounts(executor, { nowMs }),
        listCancellablePublications(executor, { limit: 1 }),
      ]);
      return {
        mode: settings.mode,
        cap: settings.cap.cap,
        effectiveCap: effectiveCapOrNull(effectiveDailyCap(settings.cap, today.tehranDate)),
        eventActive: settings.event?.active ?? false,
        eventStartedAtMs: settings.event?.active === true ? settings.event.startedAtMs : null,
        today,
        cancellable: cancellable.length,
        autoPostEnabled: settings.autoPost,
        pacingSlotsMs: Number.isFinite(effectiveDailyCap(settings.cap, today.tehranDate))
          ? dailyPublishSlots(
              effectiveDailyCap(settings.cap, today.tehranDate),
              publishWindowStartMs(nowMs),
            )
          : [],
        nextPendingRunAfterMs: cancellable[0]?.run_after ?? null,
        nextTickInMinutes: WEB_PANEL_NEXT_TICK_MINUTES,
      };
    },

    async setMode(input): Promise<SetModeOutcome> {
      if (!roleHasPermission(input.role, 'settings.editorial')) {
        return { kind: 'denied' };
      }
      if (typeof input.mode !== 'string' || !isPublishMode(input.mode)) {
        return { kind: 'invalid' };
      }
      return await setPublishMode(executor, {
        mode: input.mode,
        actorId: input.telegramUserId,
        nowMs: clock.now(),
      });
    },

    async setCap(input): Promise<SetCapOutcome> {
      // ADR-0097 §5 — the cap number is an ADMIN action: any bot admin
      // except the read-only viewer may set/clear it (mode/event stay
      // under 'settings.editorial').
      if (input.role === 'viewer') {
        return { kind: 'denied' };
      }
      const nowMs = clock.now();
      // ADR-0092 §3 — the web panel accepts 'auto' (the default): the
      // cap adapts to the day's fresh news (6–12). The autoCap for
      // today starts at the floor; the cron refreshes it on the next tick.
      if (input.cap === 'auto') {
        const outcome = await setAutoCap(executor, {
          autoCap: AUTO_CAP_FLOOR,
          actorId: input.telegramUserId,
          nowMs,
        });
        if (outcome.kind === 'applied') {
          return { kind: 'applied', effectiveFrom: tehranDateOf(nowMs) };
        }
        return { kind: 'no_change', cap: AUTO_CAP_FLOOR };
      }
      if (typeof input.cap !== 'number' || !Number.isInteger(input.cap)) {
        return { kind: 'invalid' };
      }
      const outcome = await setDailyCap(executor, {
        cap: input.cap,
        actorId: input.telegramUserId,
        nowMs,
      });
      if (outcome.kind === 'applied') {
        return { kind: 'applied', effectiveFrom: outcome.effectiveFrom };
      }
      return outcome;
    },

    async setEvent(input): Promise<SetEventOutcome> {
      if (!roleHasPermission(input.role, 'settings.editorial')) {
        return { kind: 'denied' };
      }
      return await setEventMode(executor, {
        active: input.active,
        trigger: 'manual',
        actorId: input.telegramUserId,
        nowMs: clock.now(),
      });
    },

    async getSoul(): Promise<SoulData> {
      const nowMs = clock.now();
      const [soulVersion, aiToday, aiAllTime] = await Promise.all([
        getCurrentSoulVersion(executor),
        countAiRunsByProvider(executor, { sinceMs: tehranDayStartMs(nowMs) }),
        countAiRunsByProvider(executor, {}),
      ]);
      const soulText = soulVersion === null ? null : await getSoulText(executor, soulVersion);
      return { soulVersion, soulText, aiToday, aiAllTime, flags: aiFlags };
    },

    async getSettings(): Promise<SettingsData> {
      const nowMs = clock.now();
      const [settings, today, totals] = await Promise.all([
        readPublishingSettings(executor),
        readTodayCounts(executor, { nowMs }),
        countEditorialTotals(executor),
      ]);
      return {
        mode: settings.mode,
        cap: settings.cap.cap,
        effectiveCap: effectiveCapOrNull(effectiveDailyCap(settings.cap, today.tehranDate)),
        capAuto: settings.cap.auto,
        eventActive: settings.event?.active ?? false,
        today,
        flags: aiFlags,
        adminManageEnabled,
        totals,
      };
    },

    async getStats(): Promise<StatsData> {
      const nowMs = clock.now();
      const [totals, draftsByStatus, publicationsByStatus, aiAllTime, providers, rows] =
        await Promise.all([
          countEditorialTotals(executor),
          countDraftsByStatus(executor),
          countPublicationsByStatus(executor),
          countAiRunsByProvider(executor, {}),
          providerSummary(),
          readPanelProvenance(executor, { nowMs, bucketDate: tehranBudgetDay(nowMs) }),
        ]);
      const str = (v: unknown) => (typeof v === 'string' ? v : '');
      return {
        totals,
        draftsByStatus,
        publicationsByStatus,
        aiAllTime,
        providers,
        provenance: {
          drafts: rows.drafts.map((d) => {
            const doc = parseDraftDocument(str(d.document_json));
            return {
              id: d.id,
              status: d.status,
              title: d.title,
              contentType: d.content_type,
              gate: d.last_outcome,
              gateReason: d.last_failure_reason,
              rewrite: doc.rewrite,
              ...doc.provenance,
            };
          }),
          intake: rows.items.map((i) => {
            // Phase 79 (#58): the persisted intake verdict wins; only a
            // pre-stamp row falls through to the labelled re-derivation
            // (whose coverage is assumed, hence coverageSources: null).
            const stamp = intakeVerdictFromRawJson(str(i.raw_json));
            if (stamp !== null) {
              return {
                title: i.title,
                source: i.source_name,
                status: i.processing_status,
                lane: stamp.lane,
                reason: stamp.reason,
                score: stamp.score,
                requiresVideo: stamp.requiresVideo,
                coverageSources: stamp.coverageSources,
                providerFilter: stamp.providerFilter,
                disposition: stamp.disposition,
                verdictAtMs: stamp.atMs,
                derived: false,
              };
            }
            const c = classifyEditorial({
              title: str(i.title),
              excerpt: str(i.body_excerpt),
              canonicalUrl: str(i.canonical_url) || null,
              categories: categoriesFromRawJson(str(i.raw_json)),
              trustTier: Number(i.trust_tier),
              hasPhoto: i.has_photo === 1,
              nowMs,
              publishedAtMs: typeof i.published_at === 'number' ? i.published_at : undefined,
            });
            const pf = evaluateProviderFilter({
              trustTier: Number(i.trust_tier),
              hasPhoto: i.has_photo === 1,
              coverageSources: 1,
              evidenceChars: str(i.body_excerpt).length,
              config: parseProviderFilterConfig(str(i.config_json)),
            });
            return {
              title: i.title,
              source: i.source_name,
              status: i.processing_status,
              lane: c.lane,
              reason: c.reason,
              requiresVideo: c.requiresVideo,
              coverageSources: null,
              providerFilter: pf.pass ? 'pass' : pf.reason,
              derived: true,
            };
          }),
          duplicates: rows.merges,
          quality: rows.quality,
          media: rows.media,
          failures: rows.failures,
          budgets: rows.budgets,
          neuronCaps: { text: WORKERS_AI_TEXT_DAILY_NEURON_CAP, image: AI_IMAGE_DAILY_NEURON_CAP },
        },
      };
    },

    async getAdmins(): Promise<AdminsData> {
      const admins = await listAdmins(executor);
      return { admins, manageEnabled: adminManageEnabled };
    },

    async addAdmin(input): Promise<AddAdminOutcome> {
      if (input.role !== 'owner') {
        return { kind: 'denied' };
      }
      if (!adminManageEnabled) {
        return { kind: 'manage_disabled' };
      }
      if (!isAdminRole(input.targetRole)) {
        return { kind: 'invalid_role' };
      }
      // The store's audit id is `admin-manage:<token>` — one
      // confirmation audits at most once. The web mints a fresh token
      // per confirmed action (the bot flow mints one per confirm
      // screen); the token is a nonce, never a secret.
      const outcome = await applyAdminAdd(executor, {
        targetUserId: input.targetUserId,
        role: input.targetRole,
        actorId: String(input.telegramUserId),
        token: randomToken(),
        nowMs: clock.now(),
      });
      return outcome;
    },

    async removeAdmin(input): Promise<RemoveAdminOutcome> {
      if (input.role !== 'owner') {
        return { kind: 'denied' };
      }
      if (!adminManageEnabled) {
        return { kind: 'manage_disabled' };
      }
      // Owner protection is enforced by the SERVICE (the store's
      // contract): the bootstrap owner can never deactivate themselves.
      if (input.targetUserId === ownerTelegramId) {
        return { kind: 'owner_protected' };
      }
      return await applyAdminDeactivate(executor, {
        targetUserId: input.targetUserId,
        actorId: String(input.telegramUserId),
        token: randomToken(),
        nowMs: clock.now(),
      });
    },

    async getProviders(): Promise<ProvidersData> {
      const providers = await listProvidersWithHealth(executor);
      const enabled = providers.filter((provider) => provider.enabled);
      return {
        providers,
        healthy: enabled.filter(
          (provider) => provider.lastSuccessAt !== null && provider.consecutiveFailures === 0,
        ).length,
        enabled: enabled.length,
        total: providers.length,
      };
    },

    async setProviderEnabled(input): Promise<SetProviderEnabledOutcome> {
      if (!roleHasPermission(input.role, 'source.manage')) {
        return { kind: 'denied' };
      }
      return await setSourceEnabled(executor, {
        sourceId: input.sourceId,
        enabled: input.enabled,
        actorId: input.telegramUserId,
        nowMs: clock.now(),
      });
    },

    async getManual(): Promise<ManualData> {
      const [providers, categories] = await Promise.all([
        listProvidersWithHealth(executor),
        countReadyDraftsByContentType(executor),
      ]);
      return {
        providers: providers
          .filter((provider) => provider.enabled)
          .map((provider) => ({
            id: provider.id,
            name: provider.name,
            enabled: provider.enabled,
            readyCount: provider.readyCount,
          })),
        categories: categories.map((category) => ({
          contentType: category.contentType,
          count: category.count,
        })),
      };
    },

    async getDebug(): Promise<DebugData> {
      const [settings, totals, change] = await Promise.all([
        readPublishingSettings(executor),
        countEditorialTotals(executor),
        lastChange(),
      ]);
      return {
        build: buildInfo,
        flags: aiFlags,
        adminManageEnabled,
        mode: settings.mode,
        totals,
        lastChange: change,
      };
    },
  };
}
