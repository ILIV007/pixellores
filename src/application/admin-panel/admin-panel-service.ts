/**
 * Admin panel v2 (ADR-0085) — the Telegram admin panel service
 * (`/menu`): the composition the ingress executes for the `panel_main` /
 * `panel_screen` / `panel_start` router actions and for the `panel.*`
 * token callbacks (the Phase 9C shape: the router NEVER queries D1;
 * the injected service does).
 *
 * SCREENS (design `pixel-panel-v2-design.md` §§2–17 — exact terse copy,
 * no screen text longer than 6 lines, no `Send /menu…` anywhere: the
 * `← Back` button IS the navigation):
 * - start: Fredy single-message welcome + Language + Open Dashboard.
 * - main: 4-line status block (mode/today, Soul+AI, worker, channel
 *   edit) + Bot toggle row 1 + nav grid + Approval toggle row 6 +
 *   Admins (owner only). NO Web Admin button (no public worker URL
 *   exists in env) and NO Channel Edit toggle (no such setting exists
 *   — the status line is the honest string, §20.4).
 * - mode / cap / event: labels only, current marked ● / ✅.
 * - schedule: posting toggle, cap picker, window, next tick, today's
 *   published (latest 5), Force tick (honestly disabled), Clear queue.
 * - drafts: counts + top 5 ready drafts; detail IS the preview (the
 *   review render); Approve / Publish (approval mode) / Reject /
 *   Re-evaluate (REAL — the ADR-0074 path).
 * - posts: slice 6 housekeeping (pin/unpin/edit/delete/auto-pin/
 *   retention) + the 48h delete honesty on the confirm screen.
 * - manual: By Provider (enabled only, lane-label rows) + By Category
 *   (the closed 24-label vocabulary, live ready counts) + Dry run.
 *   STOCK-BASED by design (§19.4 deviation, ADR-0085): the trigger
 *   takes the FRESHEST ready draft of the provider/category — the
 *   editorial pipeline is async queue work and cannot complete inside
 *   a webhook callback; a fresh fetch is follow-up work.
 * - providers: joined health (source_state + source_items counts) +
 *   live toggles (panel may write `sources.enabled`, §20.5) +
 *   display-only AI section + Health Check All.
 * - ai / settings / stats / admins (read-only while
 *   ADMIN_MANAGE_ENABLED is off) / debug / help.
 *
 * VIEWING is open to every authorized admin (all roles hold
 * `dashboard.view`); CHANGING mode/cap/event/queue/providers is owner
 * + chief_editor ONLY (enforced here at callback time, defense in
 * depth behind the router); draft approve/reject check their own
 * permissions (`draft.approve` / `draft.reject`); manual posting
 * checks `publication.publish`. Other roles get the clear denial
 * toast and NOTHING is written.
 *
 * NAVIGATION is IN-PLACE (ADR-0085): mutation callbacks return the
 * re-rendered screen (a `reply` result the ingress delivers with
 * `editMessageText`, toast attached); show callbacks re-render too.
 * The ingress swallows edit errors (the common failure is the no-op
 * "not modified" on a Refresh with no changes) and still answers the
 * callback. `asNewMessage` results (start, language picker, edit
 * prompt, soul full text, manual report, add-admin pointer) go out as
 * fresh messages instead.
 *
 * CALLBACKS: every button carries a single-use, user-bound, expiring
 * token (10 min) through the Phase 2A machinery; the intent lives in
 * the token's server-side payload (never trusted from the callback).
 * Token minting lives in `./panel-tokens` so the READY-post sender
 * (cron + webhook) can mint the same owner-bound buttons without
 * constructing this service.
 *
 * The service NEVER sends anything itself: it only returns typed
 * reply/answer/edit/ready_post results for the ingress to deliver.
 * The one exception to "the panel never publishes" is the owner's
 * EXPLICIT tap: draft Publish (approval mode), Manual trigger (auto
 * mode) and READY Send Now call the scheduler's `publishOne` — the
 * tick's own claim-protected path (claim + cap + evidence heal), so a
 * tap can never double-publish against the tick. Without the
 * `publisher` dep those ops answer honestly that publishing is
 * unavailable.
 *
 * EVENT LAZY EXPIRY: there is no cron that owns event auto-off. Every
 * panel read (and every callback) settles the event first: a stored-
 * active event past either deadline is persisted as off WITH its
 * `settings.event_auto_off` audit event, and renders as off.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import type { Clock } from '../../shared/time/clock';
import {
  checkPublishGate,
  expireEventMode,
  readAutoPostEnabled,
  readPublishingSettings,
  readTodayCounts,
  setAutoCap,
  setAutoPostEnabled,
  setDailyCap,
  setEventMode,
  setInboundApprovalEnabled,
  setPublishMode,
  triggerEventOnP0,
  type PublishGateCheck,
  type TodayCounts,
} from '../../adapters/db/publishing-settings-store';
import { consumeActionToken } from '../../adapters/telegram/action-tokens';
import { listAdmins } from '../../adapters/db/admin-manage-store';
import { formatCallbackData } from '../../admin/callback-tokens';
import {
  composeTelegramHtml,
  escapeTelegramHtml,
  telegramBold,
  type TelegramSafeHtml,
} from '../../admin/telegram-html';
import {
  ADMIN_PANEL_STRINGS,
  formatDailyCap,
  type DraftQueueCounts,
  type PanelScreen,
} from '../../admin/panel-strings';
import { toBoldUnicode } from '../../admin/unicode-fonts';
import type { TelegramRichBlock } from '../../adapters/telegram/bot-api-client';
import {
  AUTO_CAP_FLOOR,
  PUBLISH_MODES,
  canChangePublishingSettings,
  canSetDailyCap,
  effectiveDailyCap,
  isPublishMode,
  isValidDailyCap,
  nextTehranDate,
  resolveEventState,
  tehranDateOf,
  type PublishMode,
} from '../../domain/publishing/publishing-settings';
import { roleHasPermission, type AdminRole } from '../../admin/roles';
import type { AdminUiLanguage, AdminUiLanguageSaveOutcome } from '../../admin/ui-language';
import { tehranDayStartMs, tehranTimeHHMM, utcBudgetDay } from '../../shared/time/tehran-day';
import {
  countDraftsByStatus,
  countEditorialTotals,
  countReadyDraftsByContentType,
  findDraftById,
  findFreshestReadyDraft,
  findFreshestReadyDraftByContentType,
  findFreshestReadyDraftBySource,
  findStorySourceForManual,
  listReadyDrafts,
  type ReadyDraftRow,
} from '../../adapters/db/editorial-store';
import {
  approveDraftForHumanPublication,
  rejectDraftForHumanPublication,
} from '../../adapters/db/human-approval-store';
import { getCurrentSoulVersion, getSoulText } from '../../adapters/db/soul-store';
import {
  cancelPublicationById,
  countDuePublications,
  countPublicationsByStatus,
  enqueuePublication,
  findPublicationById,
  listCancellablePublications,
  listTodayPublished,
} from '../../adapters/db/publication-outbox-store';
import {
  listProvidersWithHealth,
  setSourceEnabled,
  type ProviderHealthRow,
} from '../../adapters/db/source-registry-store';
import { AI_IMAGE_BUDGET_KEY, readAiBudget } from '../../adapters/db/ai-budget-store';
import { readFactGuardReport } from '../../domain/editorial/fact-guard';
import { reevaluateDraftFactGuard } from '../editorial/fact-guard-reevaluation';
import { ensureSoulRewriteForHumanApproval } from '../editorial/human-approval-soul-gate';
import type { EditorialReviewService } from '../editorial/draft-review-view';
import type { PostManagementService } from '../publishing/post-management-service';
import type { ChannelPinRow, ChannelPostListRow } from '../../adapters/db/post-management-store';
import type { ChannelPostRefType } from '../../domain/publishing/post-management';
import { STORY_CONTENT_TYPES } from '../publishing/scheduler-policy';
import type { PublicationScheduler } from '../publishing/scheduler';
import { ADMIN_PANEL_TOKEN_ACTIONS, mintPanelToken } from './panel-tokens';
import { isAdminUiLanguage } from '../../admin/ui-language';
import {
  runBridgeTick,
  type BridgeTickDeps,
  type BridgeTickReport,
} from '../publishing/bridge-tick';
import {
  runTestAiProbe,
  type TestAiFailureReason,
  type TestAiProbeDeps,
  type TestAiProbeResult,
} from '../ai/test-ai-probe';
import type {
  TelegramBotApiClient,
  TelegramRichTextClient,
} from '../../adapters/telegram/bot-api-client';
import type { ImageGenerationServicePort } from '../../domain/ai/image-types';
import { createLogger, type Logger } from '../../observability/logger';

/**
 * Human-approved drafts queue at the auto lane's priority — the same
 * constant the bridge passes for its auto lane (AUTO_PUBLISH_PRIORITY_
 * SCORE, 80). A local copy on purpose: the panel must not import the
 * bridge's job machinery for one number.
 */
export const HUMAN_PUBLISH_PRIORITY_SCORE = 80;

/** The most ready drafts the Drafts screen lists (oldest first). */
export const ADMIN_PANEL_DRAFTS_LIST_LIMIT = 5;

/** The most cancellable rows the Clear-queue confirm counts (bounded). */
export const ADMIN_PANEL_CLEAR_QUEUE_LIMIT = 64;

export type AdminPanelButtons = readonly (readonly (
  | { readonly text: string; readonly callbackData: string }
  | { readonly text: string; readonly webAppUrl: string }
)[])[];

/**
 * A screen (re-)render. `asNewMessage` = send as a FRESH message
 * instead of editing the panel message in place (start, language
 * picker, edit prompt, soul full text, manual report, add-admin
 * pointer). `toast` = the 1–3-word callback answer delivered with
 * the edit (mutation re-renders still carry their toast).
 */
export interface AdminPanelReplyResult {
  readonly kind: 'reply';
  readonly text: TelegramSafeHtml;
  readonly buttons?: AdminPanelButtons;
  readonly asNewMessage?: boolean;
  readonly toast?: string;
  /**
   * Phase 62 (ADR-0091): the Bot API 10.1 rich-blocks rendering of this
   * screen. When present the ingress sends/edits via `sendRichMessage`
   * (or its edit variant); when absent it uses the HTML `text` fallback.
   * The `text` is always the plain-HTML rendering of the same screen.
   */
  readonly richBlocks?: readonly TelegramRichBlock[];
}

export interface AdminPanelCallbackResult {
  readonly kind: 'answer';
  readonly callbackText: string;
}

/**
 * An in-place edit of a NON-panel message (the READY post): the
 * ingress edits `messageId` in the callback's chat. `toast` is the
 * callback answer delivered with the edit.
 */
export interface AdminPanelEditMessageResult {
  readonly kind: 'edit_message';
  readonly messageId: number;
  readonly text: TelegramSafeHtml;
  readonly buttons?: AdminPanelButtons;
  readonly toast?: string;
}

/**
 * Hand the publication to the ingress's READY-post sender: the
 * rendered draft goes to the owner's PV with the Send Now / Cancel
 * (auto) or Publish / Reject (approval) keyboard. `dryRun` = the
 * Manual dry-run preview (no publication, no keyboard, no publish).
 */
export interface AdminPanelReadyPostResult {
  readonly kind: 'ready_post';
  readonly publicationId: string;
  readonly draftId: string;
  readonly mode: 'auto' | 'approval';
  readonly dryRun?: boolean;
}

export type AdminPanelHandleResult =
  | AdminPanelCallbackResult
  | AdminPanelReplyResult
  | AdminPanelEditMessageResult
  | AdminPanelReadyPostResult;

/**
 * The callback's own message metadata (ADR-0035 fence for
 * `set_language`; the READY message id for `edit_message` results).
 * Threaded by the ingress from the Telegram update; absent = the
 * ingress could not read it (defensive fallback paths apply).
 */
export interface AdminPanelCallbackMeta {
  readonly updateId?: number;
  readonly messageDateMs?: number;
  readonly messageId?: number;
}

export interface AdminPanelService {
  /** The /start welcome (Fredy single-message shape). */
  start(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
  }): Promise<AdminPanelReplyResult>;

  main(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
  }): Promise<AdminPanelReplyResult>;

  screen(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly screen: Exclude<PanelScreen, 'main'>;
  }): Promise<AdminPanelReplyResult>;

  /**
   * ADR-0097 §5 — `/menu cap <number|auto>`: set a free-form cap or
   * clear it back to no-limit AUTO. Any bot admin except `viewer`
   * may call it (the cap number is an admin action, not owner-only).
   */
  setCap(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly cap: number | 'auto';
  }): Promise<AdminPanelReplyResult>;

  handleCallback(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly token: string;
    readonly callbackMeta?: AdminPanelCallbackMeta;
  }): Promise<AdminPanelHandleResult>;

  /**
   * The auto-trigger seam for a REAL P0 (a game reveal, a surprise
   * release): the future P0 detector calls this, never the panel. It
   * activates an inactive event (trigger `auto`) or refreshes the idle
   * clock of an active one. No post is sent here.
   */
  noteP0(input: { readonly nowMs: number }): Promise<{ readonly kind: 'activated' | 'refreshed' }>;

  /**
   * The read-only gate check for a publish path (no write): settings +
   * today's counts + the RESOLVED event state. The future publish path
   * asks this before sending; the panel itself never publishes.
   */
  gate(input: {
    readonly priority: 'normal' | 'p1' | 'p0';
    readonly nowMs: number;
  }): Promise<PublishGateCheck>;
}

/** One post reference, as carried by the panel's post tokens. */
export interface PanelPostRef {
  readonly refType: ChannelPostRefType;
  readonly refId: string;
  readonly channelMessageId: number;
}

/** The posts-screen filter (all vs expired-only). */
export type PanelPostsFilter = 'all' | 'expired';

/**
 * The worker's own build metadata, computed at the wiring site from the
 * SAME config the /version handler reads (APP_VERSION / APP_COMMIT /
 * schemaVersion). OPTIONAL: absent = the Stats/Debug screens say the
 * worker metadata is unavailable instead of inventing it.
 */
export interface AdminPanelWorkerInfo {
  readonly applicationVersion: string;
  readonly commit: string;
  readonly schemaVersion: number;
}

/**
 * The feature flags the Debug/AI screens display, computed at the wiring
 * site from the SAME parsed configs the worker already uses — booleans
 * and presence only, never secret values. OPTIONAL: absent = the screens
 * say the flags are unavailable instead of inventing them.
 */
export interface AdminPanelFeatureFlags {
  readonly adminPanelEnabled: boolean;
  readonly aiFailoverEnabled: boolean;
  readonly aiImageEnabled: boolean;
  readonly aiGeminiRewriteEnabled: boolean;
  readonly eventRelationEnabled: boolean;
  readonly backupTokenConfigured: boolean;
  readonly adminManageEnabled: boolean;
  readonly inboundEnabled: boolean;
}

type AdminPanelPayload =
  | { readonly op: 'show'; readonly screen: PanelScreen; readonly filter?: PanelPostsFilter }
  | { readonly op: 'show_draft'; readonly draftId: string }
  | ({ readonly op: 'show_post' } & PanelPostRef)
  | ({ readonly op: 'pin_post' } & PanelPostRef)
  | { readonly op: 'unpin_post'; readonly channelMessageId: number }
  | ({ readonly op: 'delete_request' } & PanelPostRef)
  | ({ readonly op: 'delete_confirm' } & PanelPostRef)
  | { readonly op: 'set_auto_pin'; readonly enabled: boolean }
  | { readonly op: 'set_retention'; readonly enabled: boolean }
  | ({ readonly op: 'start_edit' } & PanelPostRef)
  | { readonly op: 'set_mode'; readonly mode: PublishMode }
  | { readonly op: 'set_cap'; readonly cap: number }
  | { readonly op: 'set_cap_auto' }
  | { readonly op: 'set_event'; readonly active: boolean }
  | { readonly op: 'toggle_approval' }
  | { readonly op: 'toggle_auto_post' }
  | { readonly op: 'toggle_inbound_approval' }
  | { readonly op: 'toggle_provider'; readonly sourceId: string; readonly enabled: boolean }
  | { readonly op: 'clear_queue_request' }
  | { readonly op: 'clear_queue_confirm' }
  | { readonly op: 'draft_approve'; readonly draftId: string }
  | { readonly op: 'draft_reject'; readonly draftId: string }
  | { readonly op: 'draft_reevaluate'; readonly draftId: string }
  | { readonly op: 'draft_publish'; readonly draftId: string }
  | { readonly op: 'manual_provider'; readonly sourceId: string }
  | { readonly op: 'manual_category'; readonly category: string }
  | { readonly op: 'manual_dry_run' }
  | { readonly op: 'ready_send_now'; readonly publicationId: string }
  | { readonly op: 'ready_cancel'; readonly publicationId: string }
  | { readonly op: 'ready_noop'; readonly publicationId: string }
  | { readonly op: 'force_tick' }
  | { readonly op: 'test_ai' }
  | { readonly op: 'test_all_sources' }
  | { readonly op: 'health_check_all' }
  | { readonly op: 'set_language'; readonly language: AdminUiLanguage }
  | { readonly op: 'show_language' }
  | { readonly op: 'reload_ai' }
  | { readonly op: 'view_soul_full' }
  | { readonly op: 'add_admin_pointer' };

interface PanelState {
  readonly mode: PublishMode;
  readonly capInForce: number;
  /** ADR-0092 §3 — whether the cap is AUTO (the panel shows it). */
  readonly capAuto: boolean;
  /** ADR-0092 §7 — the auto-post switch (the menu toggle reads it). */
  readonly autoPost: boolean;
  readonly inboundApproval: boolean;
  readonly pendingCap: number | null;
  readonly pendingEffectiveFrom: string | null;
  readonly eventActive: boolean;
  readonly counts: TodayCounts;
  readonly tehranDate: string;
  readonly activePin: ChannelPinRow | null;
  readonly soulVersion: number | null;
  readonly soulPersonaLine: string | null;
}

function parsePostRef(record: Record<string, unknown>): PanelPostRef | null {
  const refType = record['refType'];
  const refId = record['refId'];
  const channelMessageId = record['channelMessageId'];
  if (
    (refType !== 'publication' && refType !== 'inbound') ||
    typeof refId !== 'string' ||
    refId.length === 0 ||
    typeof channelMessageId !== 'number' ||
    !Number.isSafeInteger(channelMessageId) ||
    channelMessageId <= 0
  ) {
    return null;
  }
  return { refType, refId, channelMessageId };
}

function parseDraftId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    return null;
  }
  return value;
}

function parseSourceId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    return null;
  }
  return value;
}

function parsePublicationId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    return null;
  }
  return value;
}

const PANEL_SCREENS: readonly PanelScreen[] = [
  'main',
  'mode',
  'cap',
  'event',
  'schedule',
  'drafts',
  'posts',
  'manual',
  'providers',
  'ai',
  'settings',
  'stats',
  'admins',
  'debug',
  'help',
];

function parsePayload(payloadJson: string): AdminPanelPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.op === 'show' && typeof record.screen === 'string') {
    const screen = record.screen;
    if ((PANEL_SCREENS as readonly string[]).includes(screen)) {
      const filter = record['filter'];
      if (filter !== undefined && filter !== 'all' && filter !== 'expired') {
        return null;
      }
      return {
        op: 'show',
        screen: screen as PanelScreen,
        ...(filter !== undefined ? { filter: filter as PanelPostsFilter } : {}),
      };
    }
    return null;
  }
  if (
    record.op === 'show_draft' ||
    record.op === 'draft_approve' ||
    record.op === 'draft_reject' ||
    record.op === 'draft_reevaluate' ||
    record.op === 'draft_publish'
  ) {
    const draftId = parseDraftId(record['draftId']);
    return draftId === null ? null : { op: record.op, draftId };
  }
  if (
    record.op === 'show_post' ||
    record.op === 'pin_post' ||
    record.op === 'delete_request' ||
    record.op === 'delete_confirm' ||
    record.op === 'start_edit'
  ) {
    const ref = parsePostRef(record);
    return ref === null ? null : { op: record.op, ...ref };
  }
  if (record.op === 'unpin_post' && typeof record['channelMessageId'] === 'number') {
    const channelMessageId = record['channelMessageId'];
    if (!Number.isSafeInteger(channelMessageId) || channelMessageId <= 0) {
      return null;
    }
    return { op: 'unpin_post', channelMessageId };
  }
  if (record.op === 'set_auto_pin' && typeof record['enabled'] === 'boolean') {
    return { op: 'set_auto_pin', enabled: record['enabled'] };
  }
  if (record.op === 'set_retention' && typeof record['enabled'] === 'boolean') {
    return { op: 'set_retention', enabled: record['enabled'] };
  }
  if (record.op === 'set_mode' && typeof record.mode === 'string' && isPublishMode(record.mode)) {
    return { op: 'set_mode', mode: record.mode };
  }
  if (record.op === 'set_cap' && typeof record.cap === 'number' && isValidDailyCap(record.cap)) {
    return { op: 'set_cap', cap: record.cap };
  }
  if (record.op === 'set_cap_auto') {
    return { op: 'set_cap_auto' };
  }
  if (record.op === 'set_event' && typeof record.active === 'boolean') {
    return { op: 'set_event', active: record.active };
  }
  if (record.op === 'toggle_provider' && typeof record['enabled'] === 'boolean') {
    const sourceId = parseSourceId(record['sourceId']);
    return sourceId === null
      ? null
      : { op: 'toggle_provider', sourceId, enabled: record['enabled'] };
  }
  if (record.op === 'manual_provider') {
    const sourceId = parseSourceId(record['sourceId']);
    return sourceId === null ? null : { op: 'manual_provider', sourceId };
  }
  if (record.op === 'manual_category' && typeof record['category'] === 'string') {
    const category = record['category'];
    return (STORY_CONTENT_TYPES as readonly string[]).includes(category)
      ? { op: 'manual_category', category }
      : null;
  }
  if (
    record.op === 'ready_send_now' ||
    record.op === 'ready_cancel' ||
    record.op === 'ready_noop'
  ) {
    const publicationId = parsePublicationId(record['publicationId']);
    return publicationId === null ? null : { op: record.op, publicationId };
  }
  if (record.op === 'set_language' && typeof record['language'] === 'string') {
    return isAdminUiLanguage(record['language'])
      ? { op: 'set_language', language: record['language'] }
      : null;
  }
  if (
    record.op === 'toggle_approval' ||
    record.op === 'toggle_auto_post' ||
    record.op === 'toggle_inbound_approval' ||
    record.op === 'clear_queue_request' ||
    record.op === 'clear_queue_confirm' ||
    record.op === 'manual_dry_run' ||
    record.op === 'force_tick' ||
    record.op === 'test_ai' ||
    record.op === 'test_all_sources' ||
    record.op === 'health_check_all' ||
    record.op === 'show_language' ||
    record.op === 'reload_ai' ||
    record.op === 'view_soul_full' ||
    record.op === 'add_admin_pointer'
  ) {
    return { op: record.op };
  }
  return null;
}

/**
 * The presence slice (ai-policy-v2.3-era): per-provider AI presence
 * BOOLEANS surfaced in the admin panel ONLY. These are computed at the
 * wiring site with the SAME expressions the AI services already use
 * (`env.AI !== undefined`, `env.GEMINI_API_KEY !== undefined`, and the
 * validated `AI_GEMINI_ENABLED` flag) — NO new detection, NO secret
 * values, NO key material anywhere. Optional: without it the `ai` screen
 * answers honestly that presence is unavailable in this deployment.
 */
export interface AdminPanelAiPresence {
  /** The native Workers AI binding is present in the runtime. */
  readonly workersAiBindingPresent: boolean;
  /** A Gemini API key is configured (presence only — never the value). */
  readonly geminiApiKeyPresent: boolean;
  /** The validated AI_GEMINI_ENABLED operator flag. */
  readonly geminiEnabled: boolean;
}

/** Truncate by code points (never split a surrogate pair / emoji). */
function truncateText(text: string, maxChars: number): string {
  const points = [...text];
  return points.length <= maxChars ? text : `${points.slice(0, maxChars).join('')}…`;
}

/** The draft document's headline, or null when absent/malformed. */
function readDraftHeadline(documentJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentJson) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const headline = (parsed as Record<string, unknown>)['headlineFa'];
  return typeof headline === 'string' && headline.length > 0 ? headline : null;
}

/** The stored fact-guard number-findings count, or null when absent. */
function readDraftFindings(documentJson: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentJson) as unknown;
  } catch {
    return null;
  }
  const read = readFactGuardReport(parsed);
  return read.kind === 'fact_guard_v1' ? read.report.counts.numberFindings : null;
}

/** The first non-empty line of the Soul text, truncated — the persona line. */
function readSoulPersonaLine(text: string): string | null {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return truncateText(trimmed, 100);
    }
  }
  return null;
}

/** `snake_case` content type → Title Case display label. */
function displayContentType(contentType: string): string {
  return contentType
    .split('_')
    .map((word) => (word.length === 0 ? word : word[0]!.toUpperCase() + word.slice(1)))
    .join(' ');
}

/** Relative age for the "Last poll / Last published" lines (`2h ago`). */
function relativeTimeAgo(nowMs: number, atMs: number | null): string {
  if (atMs === null || atMs > nowMs) return 'never';
  const seconds = Math.floor((nowMs - atMs) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** A provider is healthy when it has items or a past success, and no open failures. */
function isProviderHealthy(row: ProviderHealthRow): boolean {
  if (!row.enabled) return false;
  if (row.consecutiveFailures > 0) return false;
  return row.itemsTotal > 0 || row.lastSuccessAt !== null;
}

export function createAdminPanelService(deps: {
  readonly executor: DbExecutor;
  readonly clock: Clock;
  /** The bootstrap owner id (server config) — the protected identity. */
  readonly ownerTelegramId?: number;
  /**
   * Slice 6 — the post-management service behind the posts screens.
   * OPTIONAL: without it the posts screens answer "unavailable"
   * honestly and the mode/cap/event screens keep working untouched.
   */
  readonly postManagement?: PostManagementService;
  /**
   * The presence slice — the per-provider AI presence booleans, computed
   * at the wiring site. OPTIONAL: absent = the `ai` screen says so.
   */
  readonly aiPresence?: AdminPanelAiPresence;
  /**
   * Combined panel — the read-only editorial review service behind the
   * draft Preview. OPTIONAL: without it the draft detail shows its
   * compact line and says the preview is unavailable; Approve/Reject
   * keep working (they never needed the review service).
   */
  readonly editorialReview?: EditorialReviewService;
  /**
   * Combined panel — the worker's build metadata for Stats/Debug.
   * OPTIONAL: absent = the screens say it is unavailable.
   */
  readonly workerInfo?: AdminPanelWorkerInfo;
  /**
   * Combined panel — the feature flags for the AI/Debug screens.
   * OPTIONAL: absent = the screens say the flags are unavailable.
   */
  readonly featureFlags?: AdminPanelFeatureFlags;
  /**
   * Combined panel — the publish destination (TARGET_CHANNEL) for the
   * draft Approve enqueue. OPTIONAL: absent = Approve answers honestly
   * that no destination is configured and writes nothing.
   */
  readonly publishDestination?: string;
  /**
   * ADR-0085 — the scheduler handle for the owner's explicit taps
   * (draft Publish, Manual trigger, READY Send Now). OPTIONAL: absent
   * = those ops answer honestly that publishing is unavailable and
   * write nothing (the tick path is unaffected).
   */
  readonly publisher?: PublicationScheduler;
  /**
   * ADR-0085 — the fenced UI-language save (the ADR-0035 closure the
   * wiring site builds over the language store). OPTIONAL: absent =
   * `set_language` answers honestly that saving is unavailable.
   */
  readonly setUiLanguage?: (input: {
    readonly telegramUserId: number;
    readonly language: AdminUiLanguage;
    readonly updateId: number;
    readonly changedAtMs: number;
    readonly messageId?: number;
  }) => Promise<AdminUiLanguageSaveOutcome>;
  /**
   * ADR-0090 — the engine seams behind the bot panel's Force tick /
   * Test AI (the same seams PR #59 wired for the site panel).
   * OPTIONAL: absent = the op answers honestly unavailable and runs
   * nothing (never a fake run).
   */
  readonly botApi?: TelegramBotApiClient & TelegramRichTextClient;
  /** The native Workers AI binding behind Test AI. OPTIONAL: absent =
   *  the probe answers honestly unavailable and calls nothing. */
  readonly aiBinding?: Ai;
  /** OPTIONAL: absent = the module logger (same fallback as the web
   *  panel service — the tick/probe always have a logger). */
  readonly logger?: Logger;
  /** The Gemini-rewrite flag for the bridge tick. OPTIONAL: absent =
   *  false (no rewrite — fail-closed). */
  readonly rewriteEnabled?: boolean;
  /** The image service for the bridge tick. OPTIONAL: absent = the
   *  tick runs without a generated fallback (as the cron does). */
  readonly imageGeneration?: ImageGenerationServicePort;
  /**
   * Phase 62 — the site panel URL for the main menu's Web App button
   * (`/admin` on this worker). OPTIONAL: absent = the Site button is
   * omitted (never a dead link).
   */
  readonly webPanelUrl?: string;
  /** Test seam for the bridge tick. OPTIONAL: absent = runBridgeTick. */
  readonly bridgeTick?: (input: BridgeTickDeps) => Promise<BridgeTickReport>;
  /** Test seam for the AI probe. OPTIONAL: absent = runTestAiProbe. */
  readonly testAi?: (input: TestAiProbeDeps) => Promise<TestAiProbeResult>;
}): AdminPanelService {
  const {
    executor,
    clock,
    ownerTelegramId,
    postManagement,
    aiPresence,
    editorialReview,
    workerInfo,
    featureFlags,
    publishDestination,
    publisher,
    setUiLanguage,
    botApi,
    aiBinding,
    rewriteEnabled,
    imageGeneration,
    webPanelUrl,
    bridgeTick: injectedBridgeTick,
    testAi: injectedTestAi,
  } = deps;

  // The tick/probe take a non-optional Logger; the webhook always
  // passes one, and direct test constructions fall back to the module
  // logger (same fallback as the web panel service).
  const logger = deps.logger ?? createLogger({ base: { evt: 'adminpanel' } });

  /**
   * Settle the event's lazy expiry BEFORE any read or callback: a
   * stored-active event past either deadline is persisted as off (with
   * its audit event) so the stored record, the render, and the gate all
   * agree the event ended.
   */
  async function settleEvent(nowMs: number): Promise<void> {
    const settings = await readPublishingSettings(executor);
    const resolved = resolveEventState(settings.event, nowMs);
    if (!resolved.active && resolved.ended !== 'off') {
      await expireEventMode(executor, { reason: resolved.ended, nowMs });
    }
  }

  async function loadState(nowMs: number): Promise<PanelState> {
    await settleEvent(nowMs);
    const settings = await readPublishingSettings(executor);
    const counts = await readTodayCounts(executor, { nowMs });
    const tehranDate = tehranDateOf(nowMs);
    const eventActive = resolveEventState(settings.event, nowMs).active;
    const capInForce = effectiveDailyCap(settings.cap, tehranDate);
    const pending =
      settings.cap.changedTehranDate === tehranDate && settings.cap.cap !== capInForce;
    const activePin = postManagement === undefined ? null : await postManagement.activePin();
    const soulVersion = await getCurrentSoulVersion(executor);
    const soulText = soulVersion === null ? null : await getSoulText(executor, soulVersion);
    return {
      mode: settings.mode,
      capInForce,
      capAuto: settings.cap.auto === true,
      autoPost: settings.autoPost,
      inboundApproval: settings.inboundApproval,
      pendingCap: pending ? settings.cap.cap : null,
      pendingEffectiveFrom: pending ? nextTehranDate(tehranDate) : null,
      eventActive,
      counts,
      tehranDate,
      activePin,
      soulVersion,
      soulPersonaLine: soulText === null ? null : readSoulPersonaLine(soulText),
    };
  }

  async function mintToken(input: {
    readonly telegramUserId: number;
    readonly action: string;
    readonly payload: AdminPanelPayload;
    readonly nowMs: number;
  }): Promise<string> {
    return mintPanelToken(executor, ownerTelegramId, {
      telegramUserId: input.telegramUserId,
      action: input.action,
      payload: input.payload as unknown as Record<string, unknown>,
      targetId: input.payload.op === 'show' ? input.payload.screen : input.payload.op,
      nowMs: input.nowMs,
    });
  }

  const SHOW_ACTIONS: Readonly<Record<PanelScreen, string>> = {
    main: ADMIN_PANEL_TOKEN_ACTIONS.showMain,
    mode: ADMIN_PANEL_TOKEN_ACTIONS.showMode,
    cap: ADMIN_PANEL_TOKEN_ACTIONS.showCap,
    event: ADMIN_PANEL_TOKEN_ACTIONS.showEvent,
    schedule: ADMIN_PANEL_TOKEN_ACTIONS.showSchedule,
    drafts: ADMIN_PANEL_TOKEN_ACTIONS.showDrafts,
    posts: ADMIN_PANEL_TOKEN_ACTIONS.showPosts,
    manual: ADMIN_PANEL_TOKEN_ACTIONS.showManual,
    providers: ADMIN_PANEL_TOKEN_ACTIONS.showProviders,
    ai: ADMIN_PANEL_TOKEN_ACTIONS.showAi,
    settings: ADMIN_PANEL_TOKEN_ACTIONS.showSettings,
    stats: ADMIN_PANEL_TOKEN_ACTIONS.showStats,
    admins: ADMIN_PANEL_TOKEN_ACTIONS.showAdmins,
    debug: ADMIN_PANEL_TOKEN_ACTIONS.showDebug,
    help: ADMIN_PANEL_TOKEN_ACTIONS.showHelp,
  };

  async function showButtons(input: {
    readonly telegramUserId: number;
    readonly screen: PanelScreen;
    readonly nowMs: number;
  }): Promise<string> {
    return mintToken({
      telegramUserId: input.telegramUserId,
      action: SHOW_ACTIONS[input.screen],
      payload: { op: 'show', screen: input.screen },
      nowMs: input.nowMs,
    });
  }

  function button(
    token: string,
    text: string,
  ): { readonly text: string; readonly callbackData: string } {
    return { text, callbackData: formatCallbackData(token) };
  }

  /** Phase 62 — a Telegram Web App launch button (no callback_data). */
  function webAppButton(
    text: string,
    url: string,
  ): { readonly text: string; readonly webAppUrl: string } {
    return { text, webAppUrl: url };
  }

  function modeEmoji(mode: PublishMode): string {
    switch (mode) {
      case 'auto':
        return '🟢';
      case 'safe-auto':
        return '🛡️';
      case 'approval':
        return '✋';
      case 'paused':
        return '⏸️';
    }
  }

  /** /start (design §2, ADR-0094): Fredy single-message welcome,
   *  everyone. Three lines only — title, tagline, how to open the
   *  dashboard — plus the language + dashboard buttons. The state
   *  and provider reads the old crowded page needed are gone with
   *  it; the details live on /health, /stats and the dashboard. */
  async function renderStart(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const languageName = input.uiLanguage === 'fa' ? '🇮🇷 فارسی' : '🇬🇧 English';
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.startTitle)),
      escapeTelegramHtml(s.startTagline),
      escapeTelegramHtml(s.startMenuLine),
    ];
    const [languageToken, dashboardToken] = await Promise.all([
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.showLanguage,
        payload: { op: 'show_language' },
        nowMs: input.nowMs,
      }),
      showButtons({
        telegramUserId: input.telegramUserId,
        screen: 'main',
        nowMs: input.nowMs,
      }),
    ]);
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [button(languageToken, s.languageButton(languageName))],
        [button(dashboardToken, s.openDashboardButton)],
      ],
      asNewMessage: true,
    };
  }

  /** Language picker (design §2): a NEW message, current marked ✅. */
  async function renderLanguage(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const languageName = input.uiLanguage === 'fa' ? '🇮🇷 فارسی' : '🇬🇧 English';
    const [englishToken, persianToken, backToken] = await Promise.all([
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.setLanguage,
        payload: { op: 'set_language', language: 'en' },
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.setLanguage,
        payload: { op: 'set_language', language: 'fa' },
        nowMs: input.nowMs,
      }),
      showButtons({
        telegramUserId: input.telegramUserId,
        screen: 'main',
        nowMs: input.nowMs,
      }),
    ]);
    return {
      kind: 'reply',
      text: composeTelegramHtml([
        escapeTelegramHtml(toBoldUnicode(s.languageTitle)),
        escapeTelegramHtml(s.languageCurrentLine(languageName)),
      ]),
      buttons: [
        [
          button(
            englishToken,
            input.uiLanguage === 'en' ? `${s.languageEnglishButton} ✅` : s.languageEnglishButton,
          ),
          button(
            persianToken,
            input.uiLanguage === 'fa' ? `${s.languagePersianButton} ✅` : s.languagePersianButton,
          ),
        ],
        [button(backToken, s.backButton)],
      ],
      asNewMessage: true,
    };
  }

  /** Main dashboard (design §3): 4-line status block + the grouped hub. */
  async function renderMain(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.mainTitle)),
      escapeTelegramHtml(s.mainModeTodayLine(state.mode, state.counts.counted, state.capInForce)),
      escapeTelegramHtml(
        s.mainSoulAiLine(
          state.soulVersion,
          featureFlags === undefined ? null : featureFlags.aiGeminiRewriteEnabled,
          aiPresence === undefined ? null : aiPresence.workersAiBindingPresent,
        ),
      ),
      escapeTelegramHtml(
        s.mainWorkerLine(
          workerInfo === undefined ? null : workerInfo.applicationVersion,
          workerInfo === undefined ? null : workerInfo.schemaVersion,
        ),
      ),
      escapeTelegramHtml(s.mainChannelEditLine),
    ];
    if (state.eventActive) {
      parts.push(escapeTelegramHtml(s.mainEventLine));
    }
    if (state.pendingCap !== null && state.pendingEffectiveFrom !== null) {
      parts.push(
        escapeTelegramHtml(s.mainCapPendingLine(state.pendingCap, state.pendingEffectiveFrom)),
      );
    }
    const autoPostOn = state.autoPost;
    // ADR-0092 §6 — the main menu is DAILY OPERATIONS, not core
    // settings (Phase 62 got it to 8 buttons / 5 rows — that
    // discipline stays). Top level: Approve, Manual post, posts-per-day
    // (cap), Force tick, Test AI, Site, Auto-post toggle. The
    // rarely-changed core settings (mode, providers, admins, event)
    // live in the Settings submenu. ADR-0092 §7: the top button is
    // Auto-post On/Off — it toggles ONLY automatic posting; the bot
    // itself stays ON (it also does the AI-admin work).
    const [
      autoPostToken,
      draftsToken,
      manualToken,
      capToken,
      forceTickToken,
      testAiToken,
      settingsToken,
      refreshToken,
      approvalToken,
    ] = await Promise.all([
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.toggleAutoPost,
        payload: { op: 'toggle_auto_post' },
        nowMs: input.nowMs,
      }),
      showButtons({ telegramUserId: input.telegramUserId, screen: 'drafts', nowMs: input.nowMs }),
      showButtons({ telegramUserId: input.telegramUserId, screen: 'manual', nowMs: input.nowMs }),
      showButtons({ telegramUserId: input.telegramUserId, screen: 'cap', nowMs: input.nowMs }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.forceTick,
        payload: { op: 'force_tick' },
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.testAi,
        payload: { op: 'test_ai' },
        nowMs: input.nowMs,
      }),
      showButtons({
        telegramUserId: input.telegramUserId,
        screen: 'settings',
        nowMs: input.nowMs,
      }),
      showButtons({ telegramUserId: input.telegramUserId, screen: 'main', nowMs: input.nowMs }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.toggleApproval,
        payload: { op: 'toggle_approval' },
        nowMs: input.nowMs,
      }),
    ]);
    const buttons: AdminPanelButtons = [
      [button(autoPostToken, autoPostOn ? s.autoPostOnButton : s.autoPostOffButton)],
      // Phase 90 (owner live test): the Approval switch lives HERE. It
      // only existed on the Schedule screen, which no menu button
      // reaches — live D1 showed no toggle token minted at all, and
      // the ✅ Approve drafts button does not switch anything.
      [button(approvalToken, state.mode === 'approval' ? s.approvalOnButton : s.approvalOffButton)],
      [button(draftsToken, s.approveButton), button(manualToken, s.manualButton)],
      [
        button(capToken, `${s.capButton}: ${state.capAuto ? s.capAutoLabel : state.capInForce}`),
        button(forceTickToken, s.forceTickButton),
      ],
      [
        button(testAiToken, s.testAiButton),
        ...(webPanelUrl !== undefined ? [webAppButton(s.siteButton, webPanelUrl)] : []),
      ],
      [button(settingsToken, s.settingsButton), button(refreshToken, s.refreshButton)],
    ];
    // Phase 62 (ADR-0091): the rich-blocks rendering of the same screen —
    // heading + a status blockquote + the channel-edit line. The inline
    // keyboard rides in `reply_markup`, not in a `buttons` block.
    const richBlocks: readonly TelegramRichBlock[] = [
      { type: 'heading', text: s.mainTitle, size: 1 },
      {
        type: 'blockquote',
        blocks: [
          {
            type: 'paragraph',
            text: s.mainModeTodayLine(state.mode, state.counts.counted, state.capInForce),
          },
          {
            type: 'paragraph',
            text: s.mainSoulAiLine(
              state.soulVersion,
              featureFlags === undefined ? null : featureFlags.aiGeminiRewriteEnabled,
              aiPresence === undefined ? null : aiPresence.workersAiBindingPresent,
            ),
          },
          {
            type: 'paragraph',
            text: s.mainWorkerLine(
              workerInfo === undefined ? null : workerInfo.applicationVersion,
              workerInfo === undefined ? null : workerInfo.schemaVersion,
            ),
          },
        ],
      },
      { type: 'paragraph', text: s.mainChannelEditLine },
      ...(state.eventActive ? [{ type: 'paragraph', text: s.mainEventLine } as const] : []),
      ...(state.pendingCap !== null && state.pendingEffectiveFrom !== null
        ? [
            {
              type: 'paragraph',
              text: s.mainCapPendingLine(state.pendingCap, state.pendingEffectiveFrom),
            } as const,
          ]
        : []),
    ];
    return { kind: 'reply', text: composeTelegramHtml(parts), buttons, richBlocks };
  }

  /** Mode screen (design §4): labels only, current marked ●. */
  async function renderMode(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const parts: TelegramSafeHtml[] = [escapeTelegramHtml(toBoldUnicode(s.modeTitle))];
    for (const mode of PUBLISH_MODES) {
      const marker = mode === state.mode ? ` ${s.modeCurrentMarker}` : '';
      parts.push(escapeTelegramHtml(`${modeEmoji(mode)} ${mode}${marker}`));
    }
    const tokens = await Promise.all(
      PUBLISH_MODES.map((mode) =>
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.setMode,
          payload: { op: 'set_mode', mode },
          nowMs: input.nowMs,
        }),
      ),
    );
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [button(tokens[0]!, 'auto'), button(tokens[1]!, 'safe-auto')],
        [button(tokens[2]!, 'approval'), button(tokens[3]!, 'paused')],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /** Cap screen: live cap, today, pending, presets (current ✅). */
  async function renderCap(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.capTitle)),
      escapeTelegramHtml(
        `${s.capCurrentLabel} ${state.capAuto ? s.capAutoLabel : state.capInForce}`,
      ),
      escapeTelegramHtml(
        `${s.capTodayLabel} ${state.counts.counted} of ${formatDailyCap(state.capInForce)}`,
      ),
      escapeTelegramHtml(s.capSetHint),
    ];
    if (state.pendingCap !== null && state.pendingEffectiveFrom !== null) {
      parts.push(
        escapeTelegramHtml(
          `${s.capPendingLabel} ${state.pendingCap} (${state.pendingEffectiveFrom})`,
        ),
      );
    }
    // ADR-0097 §5 — the AUTO option (the default): NO LIMIT. It is the
    // first button, marked when active. There are NO preset buttons
    // (owner order 2026-12-07 ~11:51: the cap is free-form — the admin
    // types any number with `/menu cap <n>`).
    const autoToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.setCapAuto,
      payload: { op: 'set_cap_auto' },
      nowMs: input.nowMs,
    });
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [button(autoToken, state.capAuto ? `${s.capAutoButton} ✅` : s.capAutoButton)],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /** Event screen: kept from v1, copy trimmed (no hint line). */
  async function renderEvent(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.eventTitle)),
      escapeTelegramHtml(state.eventActive ? s.eventActiveLine : s.eventInactiveLine),
      escapeTelegramHtml(s.eventEndsLine),
    ];
    const toggleToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.setEvent,
      payload: { op: 'set_event', active: !state.eventActive },
      nowMs: input.nowMs,
    });
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [button(toggleToken, state.eventActive ? s.eventOffButton : s.eventOnButton)],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /** Schedule screen (design §5): toggle, cap, window, tick, today, counts, latest 5. */
  async function renderSchedule(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const postingOn = state.mode !== 'paused';
    const postingValue =
      state.mode === 'paused'
        ? s.schedulePostingOff
        : state.mode === 'auto'
          ? s.schedulePostingOn
          : `on (${state.mode})`;
    const [statusCounts, due, today] = await Promise.all([
      countPublicationsByStatus(executor),
      countDuePublications(executor, { nowMs: input.nowMs }),
      listTodayPublished(executor, {
        fromMs: tehranDayStartMs(input.nowMs),
        toMs: input.nowMs,
        limit: 5,
      }),
    ]);
    const queued = statusCounts.pending + statusCounts.retry_wait;
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.scheduleTitle)),
      escapeTelegramHtml(`${s.schedulePostingLabel} ${postingValue}`),
      escapeTelegramHtml(`${s.scheduleCapLabel} ${formatDailyCap(state.capInForce)}`),
      escapeTelegramHtml(`${s.scheduleWindowLabel} ${s.scheduleWindowValue}`),
      escapeTelegramHtml(`${s.scheduleNextTickLabel} ${s.scheduleNextTickValue}`),
      escapeTelegramHtml(s.scheduleTodayLine(state.counts.counted, state.capInForce)),
      escapeTelegramHtml(
        s.scheduleCountsLine(state.counts.counted, queued, due, statusCounts.failed),
      ),
    ];
    for (const row of today) {
      const headline = readDraftHeadline(row.documentJson);
      parts.push(
        escapeTelegramHtml(
          s.schedulePublishedLine(
            tehranTimeHHMM(row.publishedAtMs),
            headline === null ? row.draftId : truncateText(headline, 40),
          ),
        ),
      );
    }
    const [postingToken, capToken, forceToken, clearToken, approvalToken, backToken] =
      await Promise.all([
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.setMode,
          payload: { op: 'set_mode', mode: postingOn ? 'paused' : 'auto' },
          nowMs: input.nowMs,
        }),
        showButtons({ telegramUserId: input.telegramUserId, screen: 'cap', nowMs: input.nowMs }),
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.forceTick,
          payload: { op: 'force_tick' },
          nowMs: input.nowMs,
        }),
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.clearQueueRequest,
          payload: { op: 'clear_queue_request' },
          nowMs: input.nowMs,
        }),
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.toggleApproval,
          payload: { op: 'toggle_approval' },
          nowMs: input.nowMs,
        }),
        showButtons({ telegramUserId: input.telegramUserId, screen: 'main', nowMs: input.nowMs }),
      ]);
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [button(postingToken, postingOn ? s.schedulePauseButton : s.scheduleResumeButton)],
        [button(capToken, s.scheduleCapButton(state.capInForce))],
        [button(forceToken, s.scheduleForceTickButton)],
        [button(clearToken, s.scheduleClearQueueButton)],
        [
          button(
            approvalToken,
            state.mode === 'approval' ? s.approvalOnButton : s.approvalOffButton,
          ),
        ],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /** Clear-queue confirm (design §5.1): the count is read live. */
  async function renderClearQueueConfirm(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const rows = await listCancellablePublications(executor, {
      limit: ADMIN_PANEL_CLEAR_QUEUE_LIMIT,
    });
    if (rows.length === 0) {
      return {
        kind: 'reply',
        text: composeTelegramHtml([
          telegramBold(s.clearQueueConfirmTitle),
          escapeTelegramHtml(s.callbackClearQueueEmpty),
        ]),
      };
    }
    const confirmToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.clearQueueConfirm,
      payload: { op: 'clear_queue_confirm' },
      nowMs: input.nowMs,
    });
    const cancelToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'schedule',
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml([
        telegramBold(s.clearQueueConfirmTitle),
        escapeTelegramHtml(s.clearQueueCountLine(rows.length)),
      ]),
      buttons: [
        [button(confirmToken, s.clearQueueConfirmButton)],
        [button(cancelToken, s.clearQueueCancelButton)],
      ],
    };
  }

  /**
   * Drafts & Queue screen (design §6): the counts line + the top 5
   * ready drafts, oldest first. One open-button per draft (the headline,
   * truncated to 24 chars for Telegram's 64-byte button-text limit).
   */
  async function renderDrafts(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const [counts, due] = await Promise.all([
      countDraftsByStatus(executor),
      countDuePublications(executor, { nowMs: input.nowMs }),
    ]);
    const queueCounts: DraftQueueCounts = {
      ready: counts.ready,
      approved: counts.approved,
      approvalRequired: counts.approvalRequired,
      rejected: counts.rejected,
      queued: due,
    };
    const drafts = await listReadyDrafts(executor, { limit: ADMIN_PANEL_DRAFTS_LIST_LIMIT });
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.draftsTitle)),
      escapeTelegramHtml(s.draftsCountsLine(queueCounts)),
    ];
    if (drafts.length === 0) {
      parts.push(escapeTelegramHtml(s.draftsEmpty));
    }
    for (const draft of drafts) {
      const headline = readDraftHeadline(draft.document_json);
      const findings = readDraftFindings(draft.document_json);
      const date = new Date(draft.created_at).toISOString().slice(0, 10);
      const gate =
        findings === null
          ? `${s.draftDetailGateLabel} —`
          : `${s.draftDetailGateLabel} ${findings} ${s.draftDetailFindingsLabel}`;
      parts.push(
        escapeTelegramHtml(
          `${headline === null ? draft.id : truncateText(headline, 60)} · ${date} · ${gate}`,
        ),
      );
    }
    const draftTokens = await Promise.all(
      drafts.map((draft) =>
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.showDraft,
          payload: { op: 'show_draft', draftId: draft.id },
          nowMs: input.nowMs,
        }),
      ),
    );
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    const [postsToken, manualToken] = await Promise.all([
      showButtons({ telegramUserId: input.telegramUserId, screen: 'posts', nowMs: input.nowMs }),
      showButtons({ telegramUserId: input.telegramUserId, screen: 'manual', nowMs: input.nowMs }),
    ]);
    const buttons: AdminPanelButtons = [
      ...draftTokens.map((token, index) => {
        const draft = drafts[index]!;
        const headline = readDraftHeadline(draft.document_json);
        return [button(token, headline === null ? draft.id.slice(-8) : truncateText(headline, 24))];
      }),
      [button(postsToken, s.postsButton), button(manualToken, s.manualButton)],
      [button(backToken, s.backButton)],
    ];
    return { kind: 'reply', text: composeTelegramHtml(parts), buttons };
  }

  /**
   * Draft detail (design §6): the read-only review render IS the
   * preview (when the review service is wired); otherwise the compact
   * line + the honest note. In approval mode the first button is
   * Publish (enqueue + publish immediately — the scheduler send gate
   * is off there, so an approved row would otherwise sit); elsewhere
   * it is Approve (enqueue, the tick publishes). Buttons are offered
   * only while the draft is `ready` — any other state gets Back only.
   */
  async function renderDraftDetail(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly draftId: string;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const draft = await findDraftById(executor, input.draftId);
    if (draft === null) {
      return {
        kind: 'reply',
        text: escapeTelegramHtml(s.callbackDraftNotFound),
      };
    }
    const previewText =
      editorialReview === undefined
        ? null
        : await editorialReview.draftsDetail(input.draftId, input.uiLanguage);
    let text: TelegramSafeHtml;
    if (previewText !== null) {
      text = previewText;
    } else {
      const headline = readDraftHeadline(draft.document_json);
      const findings = readDraftFindings(draft.document_json);
      const parts: TelegramSafeHtml[] = [telegramBold(`${s.draftDetailTitle} · ${draft.status}`)];
      if (headline !== null) {
        parts.push(escapeTelegramHtml(headline));
      }
      parts.push(
        escapeTelegramHtml(
          `${s.draftDetailGateLabel} ${
            findings === null ? '—' : `${findings} ${s.draftDetailFindingsLabel}`
          }`,
        ),
      );
      parts.push(escapeTelegramHtml(s.callbackReviewUnavailable));
      text = composeTelegramHtml(parts);
    }
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'drafts',
      nowMs: input.nowMs,
    });
    if (draft.status !== 'ready') {
      return { kind: 'reply', text, buttons: [[button(backToken, s.backButton)]] };
    }
    const state = await loadState(input.nowMs);
    const firstAction =
      state.mode === 'approval'
        ? ADMIN_PANEL_TOKEN_ACTIONS.draftPublish
        : ADMIN_PANEL_TOKEN_ACTIONS.draftApprove;
    const firstOp = state.mode === 'approval' ? 'draft_publish' : 'draft_approve';
    const [firstToken, rejectToken, reevaluateToken] = await Promise.all([
      mintToken({
        telegramUserId: input.telegramUserId,
        action: firstAction,
        payload: { op: firstOp, draftId: input.draftId },
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.draftReject,
        payload: { op: 'draft_reject', draftId: input.draftId },
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.draftReevaluate,
        payload: { op: 'draft_reevaluate', draftId: input.draftId },
        nowMs: input.nowMs,
      }),
    ]);
    return {
      kind: 'reply',
      text,
      buttons: [
        [
          button(
            firstToken,
            state.mode === 'approval' ? s.draftDetailPublishButton : s.draftDetailApproveButton,
          ),
          button(rejectToken, s.draftDetailRejectButton),
        ],
        [button(reevaluateToken, s.draftDetailReevaluateButton)],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /**
   * Slice 6 — the housekeeping list screen (design §11): one
   * open-button per listed post (capped at 5), one filter toggle, the
   * auto-pin toggle, the retention toggle, and Back. The auto-pin
   * state line is in the TEXT (so a toggle re-render changes it).
   */
  async function renderPosts(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly filter: PanelPostsFilter;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (postManagement === undefined) {
      return {
        kind: 'reply',
        text: escapeTelegramHtml(s.callbackPostMgmtUnavailable),
      };
    }
    const [posts, autoPinEnabled, retention] = await Promise.all([
      postManagement.listPosts({
        telegramUserId: input.telegramUserId,
        role: input.role,
        filters: { status: input.filter, limit: 5 },
      }),
      postManagement.autoPinEnabled(),
      postManagement.retentionRule(),
    ]);
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.postsTitle)),
      escapeTelegramHtml(s.postsAutoPinLine(autoPinEnabled)),
      escapeTelegramHtml(s.postsRetentionLine(retention)),
    ];
    if (posts.length === 0) {
      parts.push(escapeTelegramHtml(s.postsEmpty));
    }
    for (const post of posts) {
      parts.push(escapeTelegramHtml(formatPostLine(post)));
    }
    const postTokens = await Promise.all(
      posts.map((post) =>
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.showPost,
          payload: {
            op: 'show_post',
            refType: post.refType,
            refId: post.refId,
            channelMessageId: post.channelMessageId,
          },
          nowMs: input.nowMs,
        }),
      ),
    );
    const filterToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.showPosts,
      payload: {
        op: 'show',
        screen: 'posts',
        filter: input.filter === 'all' ? 'expired' : 'all',
      },
      nowMs: input.nowMs,
    });
    const autoPinToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.setAutoPin,
      payload: { op: 'set_auto_pin', enabled: !autoPinEnabled },
      nowMs: input.nowMs,
    });
    const retentionToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.setRetention,
      payload: { op: 'set_retention', enabled: !retention.enabled },
      nowMs: input.nowMs,
    });
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    const buttons: AdminPanelButtons = [
      ...postTokens.map((token, index) => [button(token, `#${posts[index]!.channelMessageId}`)]),
      [
        button(filterToken, input.filter === 'all' ? s.postsFilterExpired : s.postsFilterAll),
        button(autoPinToken, autoPinEnabled ? s.postsAutoPinOnButton : s.postsAutoPinOffButton),
      ],
      [
        button(
          retentionToken,
          retention.enabled ? s.postsRetentionOnButton : s.postsRetentionOffButton,
        ),
        button(backToken, s.backButton),
      ],
    ];
    return { kind: 'reply', text: composeTelegramHtml(parts), buttons };
  }

  /** One housekeeping list line: pin mark, message id, category, date, expiry. */
  function formatPostLine(post: ChannelPostListRow): string {
    const date = new Date(post.publishedAtMs).toISOString().slice(0, 10);
    const pin = post.pinned ? '📌 ' : '';
    const expired = post.expired ? ' · expired' : '';
    const title =
      post.title === null
        ? ''
        : ` · ${post.title.length > 40 ? `${post.title.slice(0, 40)}…` : post.title}`;
    return `${pin}#${post.channelMessageId} · ${post.category} · ${date}${expired}${title}`;
  }

  async function renderPostDetail(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly ref: PanelPostRef;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (postManagement === undefined) {
      return {
        kind: 'reply',
        text: escapeTelegramHtml(s.callbackPostMgmtUnavailable),
      };
    }
    const posts = await postManagement.listPosts({
      telegramUserId: input.telegramUserId,
      role: input.role,
      filters: { status: 'all', limit: 50 },
    });
    const post = posts.find((row) => row.channelMessageId === input.ref.channelMessageId);
    if (post === undefined) {
      return {
        kind: 'reply',
        text: escapeTelegramHtml(s.postsEmpty),
      };
    }
    const parts: TelegramSafeHtml[] = [
      telegramBold(`${s.postDetailTitle} #${post.channelMessageId}`),
      escapeTelegramHtml(`${s.postDetailCategoryLabel} ${post.category}`),
      escapeTelegramHtml(
        `${s.postDetailPublishedLabel} ${new Date(post.publishedAtMs).toISOString()}`,
      ),
      escapeTelegramHtml(`${s.postDetailPinnedLabel} ${post.pinned ? '📌' : '—'}`),
      escapeTelegramHtml(`${s.postDetailExpiredLabel} ${post.expired ? 'yes' : 'no'}`),
    ];
    if (post.title !== null) {
      parts.push(escapeTelegramHtml(post.title));
    }
    const pinToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: post.pinned ? ADMIN_PANEL_TOKEN_ACTIONS.postUnpin : ADMIN_PANEL_TOKEN_ACTIONS.postPin,
      payload: post.pinned
        ? { op: 'unpin_post', channelMessageId: post.channelMessageId }
        : {
            op: 'pin_post',
            refType: post.refType,
            refId: post.refId,
            channelMessageId: post.channelMessageId,
          },
      nowMs: input.nowMs,
    });
    const editToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.postEdit,
      payload: {
        op: 'start_edit',
        refType: post.refType,
        refId: post.refId,
        channelMessageId: post.channelMessageId,
      },
      nowMs: input.nowMs,
    });
    const deleteToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.postDeleteRequest,
      payload: {
        op: 'delete_request',
        refType: post.refType,
        refId: post.refId,
        channelMessageId: post.channelMessageId,
      },
      nowMs: input.nowMs,
    });
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'posts',
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [
          button(pinToken, post.pinned ? s.postDetailUnpinButton : s.postDetailPinButton),
          button(editToken, s.postDetailEditButton),
          button(deleteToken, s.postDetailDeleteButton),
        ],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /**
   * Delete confirm (design §11): the 48-hour Bot API delete window
   * is shown honestly — a post older than 48h gets the too-old line
   * and Cancel only, never a confirm button that cannot work.
   */
  async function renderDeleteConfirm(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly ref: PanelPostRef;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    let tooOld = false;
    if (postManagement !== undefined) {
      const posts = await postManagement.listPosts({
        telegramUserId: input.telegramUserId,
        role: input.role,
        filters: { status: 'all', limit: 50 },
      });
      const post = posts.find((row) => row.channelMessageId === input.ref.channelMessageId);
      if (post !== undefined && input.nowMs - post.publishedAtMs > 48 * 60 * 60 * 1000) {
        tooOld = true;
      }
    }
    const cancelToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.showPost,
      payload: {
        op: 'show_post',
        refType: input.ref.refType,
        refId: input.ref.refId,
        channelMessageId: input.ref.channelMessageId,
      },
      nowMs: input.nowMs,
    });
    if (tooOld) {
      return {
        kind: 'reply',
        text: composeTelegramHtml([
          telegramBold(s.deleteConfirmTitle),
          escapeTelegramHtml(`#${input.ref.channelMessageId}`),
          escapeTelegramHtml(s.deleteTooOldLine),
        ]),
        buttons: [[button(cancelToken, s.deleteCancelButton)]],
      };
    }
    const confirmToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.postDeleteConfirm,
      payload: {
        op: 'delete_confirm',
        refType: input.ref.refType,
        refId: input.ref.refId,
        channelMessageId: input.ref.channelMessageId,
      },
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml([
        telegramBold(s.deleteConfirmTitle),
        escapeTelegramHtml(`#${input.ref.channelMessageId}`),
      ]),
      buttons: [
        [button(confirmToken, s.deleteConfirmButton)],
        [button(cancelToken, s.deleteCancelButton)],
      ],
    };
  }

  /**
   * Manual Post screen (design §8, stock-based per ADR-0085): By
   * Provider (enabled only, grouped under lane-label rows — the label
   * rows are show-screen buttons, never dead buttons) + By Category
   * (the closed vocabulary, live ready counts, 0-count types listed
   * too) + Dry run + the or-send line. No pending-inbound list, no
   * recent owner posts — the design replaces that screen wholesale.
   */
  async function renderManual(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const [providers, categoryCounts] = await Promise.all([
      listProvidersWithHealth(executor),
      countReadyDraftsByContentType(executor),
    ]);
    const enabled = providers.filter((row) => row.enabled);
    const readyByType = new Map(categoryCounts.map((row) => [row.contentType, row.count]));
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.manualTitle)),
      escapeTelegramHtml(s.manualSubtitle),
      escapeTelegramHtml(s.manualByProviderLabel),
      escapeTelegramHtml(s.manualByCategoryLabel),
      escapeTelegramHtml(s.manualOrSendLine),
    ];
    // Mutable while building (AdminPanelButtons is readonly — the rows
    // are assembled here, then returned as the readonly type).
    const rows: (readonly {
      readonly text: string;
      readonly callbackData: string;
    }[])[] = [];
    const lanes = [...new Set(enabled.map((row) => row.lane))].sort();
    for (const lane of lanes) {
      const laneToken = await showButtons({
        telegramUserId: input.telegramUserId,
        screen: 'manual',
        nowMs: input.nowMs,
      });
      rows.push([button(laneToken, `─── ${displayContentType(lane)} ───`)]);
      for (const row of enabled.filter((candidate) => candidate.lane === lane)) {
        const token = await mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.manualProvider,
          payload: { op: 'manual_provider', sourceId: row.id },
          nowMs: input.nowMs,
        });
        rows.push([
          button(token, s.manualProviderButton(row.name, row.itemsTotal, row.readyCount)),
        ]);
      }
    }
    for (const contentType of STORY_CONTENT_TYPES) {
      const token = await mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.manualCategory,
        payload: { op: 'manual_category', category: contentType },
        nowMs: input.nowMs,
      });
      rows.push([
        button(
          token,
          s.manualCategoryButton(
            displayContentType(contentType),
            readyByType.get(contentType) ?? 0,
          ),
        ),
      ]);
    }
    const dryRunToken = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.manualDryRun,
      payload: { op: 'manual_dry_run' },
      nowMs: input.nowMs,
    });
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    rows.push([button(dryRunToken, s.manualDryRunButton)]);
    rows.push([button(backToken, s.backButton)]);
    return { kind: 'reply', text: composeTelegramHtml(parts), buttons: rows };
  }

  /** Providers screen (design §10): joined health + live toggles + tests. */
  async function renderProviders(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const providers = await listProvidersWithHealth(executor);
    const parts: TelegramSafeHtml[] = [escapeTelegramHtml(toBoldUnicode(s.providersTitle))];
    if (providers.length === 0) {
      parts.push(escapeTelegramHtml(s.providersEmpty));
    }
    for (const row of providers) {
      if (!row.enabled) {
        parts.push(escapeTelegramHtml(s.providersDisabledLine(row.name)));
        continue;
      }
      const healthy = isProviderHealthy(row);
      parts.push(escapeTelegramHtml(`${row.name} (${row.id}) ${healthy ? '✅' : '❌'}`));
      parts.push(escapeTelegramHtml(s.providersLaneLine(row.lane, row.enabled, row.priority)));
      if (row.itemsTotal === 0) {
        parts.push(
          escapeTelegramHtml(
            s.providersNoItemsLine(
              row.lastError === null
                ? null
                : row.lastError.length > 80
                  ? `${row.lastError.slice(0, 80)}…`
                  : row.lastError,
            ),
          ),
        );
      } else {
        parts.push(
          escapeTelegramHtml(
            s.providersItemsLine(row.itemsTotal, row.readyCount, row.publishedCount),
          ),
        );
      }
      parts.push(
        escapeTelegramHtml(
          row.lastPolledAt === null
            ? s.providersLastPollNever
            : s.providersLastPollLine(relativeTimeAgo(input.nowMs, row.lastPolledAt)),
        ),
      );
      if (row.lastError !== null) {
        parts.push(
          escapeTelegramHtml(
            s.providersLastErrorLine(
              row.lastError.length > 80 ? `${row.lastError.slice(0, 80)}…` : row.lastError,
            ),
          ),
        );
      }
    }
    parts.push(escapeTelegramHtml(s.providersAiLabel));
    parts.push(
      escapeTelegramHtml(
        `${s.aiGeminiRewriteLabel} ${
          featureFlags === undefined
            ? s.debugUnavailable
            : featureFlags.aiGeminiRewriteEnabled
              ? s.aiFlagOn
              : s.aiFlagOff
        }`,
      ),
    );
    parts.push(
      escapeTelegramHtml(
        `${s.aiWorkersAiLabel} ${
          aiPresence === undefined
            ? s.debugUnavailable
            : aiPresence.workersAiBindingPresent
              ? s.aiPresent
              : s.aiAbsent
        }`,
      ),
    );
    parts.push(
      escapeTelegramHtml(
        `${s.aiImageLabel} ${
          featureFlags === undefined
            ? s.debugUnavailable
            : featureFlags.aiImageEnabled
              ? s.aiFlagOn
              : s.aiFlagOff
        }`,
      ),
    );
    parts.push(
      escapeTelegramHtml(
        `${s.aiFailoverLabel} ${
          featureFlags === undefined
            ? s.debugUnavailable
            : featureFlags.aiFailoverEnabled
              ? s.aiFlagOn
              : s.aiFlagOff
        }`,
      ),
    );
    const rows: (readonly {
      readonly text: string;
      readonly callbackData: string;
    }[])[] = [];
    const labelToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'providers',
      nowMs: input.nowMs,
    });
    rows.push([button(labelToken, s.providersSourceLabel)]);
    for (const row of providers) {
      const token = await mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.toggleProvider,
        payload: { op: 'toggle_provider', sourceId: row.id, enabled: !row.enabled },
        nowMs: input.nowMs,
      });
      rows.push([
        button(
          token,
          row.enabled ? s.providersToggleOnButton(row.name) : s.providersToggleOffButton(row.name),
        ),
      ]);
    }
    const [testAllToken, healthToken, backToken] = await Promise.all([
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.testAllSources,
        payload: { op: 'test_all_sources' },
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.healthCheckAll,
        payload: { op: 'health_check_all' },
        nowMs: input.nowMs,
      }),
      showButtons({
        telegramUserId: input.telegramUserId,
        screen: 'main',
        nowMs: input.nowMs,
      }),
    ]);
    rows.push([button(testAllToken, s.providersTestAllButton)]);
    rows.push([button(healthToken, s.providersHealthCheckButton)]);
    rows.push([button(backToken, s.backButton)]);
    return { kind: 'reply', text: composeTelegramHtml(parts), buttons: rows };
  }

  /** AI & Soul screen (design §12): Soul + providers + Reload/View Full/Test AI. */
  async function renderAi(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const parts: TelegramSafeHtml[] = [escapeTelegramHtml(toBoldUnicode(s.aiSoulTitle))];
    if (state.soulVersion === null) {
      parts.push(escapeTelegramHtml(`${s.soulVersionLabel} ${s.soulUnavailable}`));
    } else {
      parts.push(
        escapeTelegramHtml(`${s.soulVersionLabel} v${state.soulVersion} · ${s.soulCurrent}`),
      );
      if (state.soulPersonaLine !== null) {
        parts.push(escapeTelegramHtml(`${s.soulPersonaLabel} ${state.soulPersonaLine}`));
      }
    }
    parts.push(
      escapeTelegramHtml(
        `${s.aiGeminiRewriteLabel} ${
          featureFlags === undefined
            ? s.debugUnavailable
            : featureFlags.aiGeminiRewriteEnabled
              ? s.aiFlagOn
              : s.aiFlagOff
        }`,
      ),
    );
    parts.push(
      escapeTelegramHtml(
        `${s.aiWorkersAiLabel} ${
          aiPresence === undefined
            ? s.debugUnavailable
            : aiPresence.workersAiBindingPresent
              ? s.aiPresent
              : s.aiAbsent
        }`,
      ),
    );
    parts.push(
      escapeTelegramHtml(
        `${s.aiImageLabel} ${
          featureFlags === undefined
            ? s.debugUnavailable
            : featureFlags.aiImageEnabled
              ? s.aiFlagOn
              : s.aiFlagOff
        }`,
      ),
    );
    parts.push(
      escapeTelegramHtml(
        `${s.aiFailoverLabel} ${
          featureFlags === undefined
            ? s.debugUnavailable
            : featureFlags.aiFailoverEnabled
              ? s.aiFlagOn
              : s.aiFlagOff
        } · ${s.aiBackupTokenLabel} ${
          featureFlags === undefined
            ? s.debugUnavailable
            : featureFlags.backupTokenConfigured
              ? s.aiBackupConfigured
              : s.aiBackupNotConfigured
        }`,
      ),
    );
    const [reloadToken, viewFullToken, testToken, backToken] = await Promise.all([
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.reloadAi,
        payload: { op: 'reload_ai' },
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.viewSoulFull,
        payload: { op: 'view_soul_full' },
        nowMs: input.nowMs,
      }),
      mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.testAi,
        payload: { op: 'test_ai' },
        nowMs: input.nowMs,
      }),
      showButtons({
        telegramUserId: input.telegramUserId,
        screen: 'main',
        nowMs: input.nowMs,
      }),
    ]);
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [button(reloadToken, s.aiReloadButton), button(viewFullToken, s.aiViewFullButton)],
        [button(testToken, s.testAiButton)],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /** Settings screen (design §13): grouped, every line backed by a store. */
  async function renderSettings(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const languageName = input.uiLanguage === 'fa' ? 'فارسی' : 'English';
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.settingsTitle)),
      escapeTelegramHtml(s.settingsGeneralHeader),
      escapeTelegramHtml(
        s.settingsModeCapEventLine(state.mode, state.capInForce, state.eventActive),
      ),
      escapeTelegramHtml(s.settingsLanguageLine(languageName)),
      escapeTelegramHtml(s.settingsContentHeader),
      escapeTelegramHtml(s.settingsFormLine),
      escapeTelegramHtml(s.settingsAiHeader),
      escapeTelegramHtml(
        s.settingsAiLine(
          featureFlags === undefined ? null : featureFlags.aiGeminiRewriteEnabled,
          featureFlags === undefined ? null : featureFlags.aiImageEnabled,
        ),
      ),
      escapeTelegramHtml(s.settingsQualityHeader),
      escapeTelegramHtml(s.settingsQualityLine),
    ];
    const [modeToken, capToken, eventToken, providersToken, adminsToken, backToken, inboundToken] =
      await Promise.all([
        showButtons({ telegramUserId: input.telegramUserId, screen: 'mode', nowMs: input.nowMs }),
        showButtons({ telegramUserId: input.telegramUserId, screen: 'cap', nowMs: input.nowMs }),
        showButtons({ telegramUserId: input.telegramUserId, screen: 'event', nowMs: input.nowMs }),
        showButtons({
          telegramUserId: input.telegramUserId,
          screen: 'providers',
          nowMs: input.nowMs,
        }),
        input.role === 'owner'
          ? showButtons({
              telegramUserId: input.telegramUserId,
              screen: 'admins',
              nowMs: input.nowMs,
            })
          : Promise.resolve(null),
        showButtons({ telegramUserId: input.telegramUserId, screen: 'main', nowMs: input.nowMs }),
        mintToken({
          telegramUserId: input.telegramUserId,
          action: ADMIN_PANEL_TOKEN_ACTIONS.toggleInboundApproval,
          payload: { op: 'toggle_inbound_approval' },
          nowMs: input.nowMs,
        }),
      ]);
    const buttons: AdminPanelButtons = [
      [
        button(modeToken, s.modeButton),
        button(capToken, s.capButton),
        button(eventToken, s.eventButton),
      ],
      [button(providersToken, s.providersButton)],
      // ADR-0125: owner-sent posts preview (ON, default) or direct.
      [
        button(
          inboundToken,
          state.inboundApproval ? s.inboundApprovalOnButton : s.inboundApprovalOffButton,
        ),
      ],
      ...(adminsToken !== null ? [[button(adminsToken, s.adminsButton)]] : []),
      [button(backToken, s.backButton)],
    ];
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons,
    };
  }

  /** Stats screen (design §14): today, totals, AI calls, worker. */
  async function renderStats(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const state = input.state;
    const [counts, due, totals, geminiCalls, workersCalls, backupCalls, imageCalls] =
      await Promise.all([
        countDraftsByStatus(executor),
        countDuePublications(executor, { nowMs: input.nowMs }),
        countEditorialTotals(executor),
        readAiBudget(executor, { provider: 'gemini', nowMs: input.nowMs }),
        readAiBudget(executor, { provider: 'workers-ai', nowMs: input.nowMs }),
        readAiBudget(executor, { provider: 'workers-ai-backup', nowMs: input.nowMs }),
        readAiBudget(executor, {
          provider: 'workers-ai',
          nowMs: input.nowMs,
          budgetKey: AI_IMAGE_BUDGET_KEY,
          bucketDate: utcBudgetDay(input.nowMs),
        }),
      ]);
    let lastPublished = s.statsLastPublishedNone;
    if (postManagement !== undefined) {
      const latest = await postManagement.listPosts({
        telegramUserId: input.telegramUserId,
        role: input.role,
        filters: { status: 'all', limit: 1 },
      });
      if (latest.length > 0) {
        lastPublished = s.statsLastPublishedLine(
          relativeTimeAgo(input.nowMs, latest[0]!.publishedAtMs),
        );
      }
    }
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.statsTitle)),
      escapeTelegramHtml(s.statsTodayHeader),
      escapeTelegramHtml(
        s.statsTodayLine(
          state.counts.counted,
          state.capInForce,
          state.counts.owner,
          due,
          counts.rejected,
        ),
      ),
      escapeTelegramHtml(lastPublished),
      escapeTelegramHtml(s.statsTotalsHeader),
      escapeTelegramHtml(
        s.statsTotalsLine(totals.stories, totals.drafts, totals.claims, totals.sourceItems),
      ),
      escapeTelegramHtml(s.statsAiHeader),
      escapeTelegramHtml(s.statsAiLine(geminiCalls, workersCalls + backupCalls, imageCalls)),
      escapeTelegramHtml(s.statsWorkerHeader),
      escapeTelegramHtml(
        s.statsWorkerLine(
          workerInfo === undefined ? null : workerInfo.applicationVersion,
          workerInfo === undefined ? null : workerInfo.commit,
          workerInfo === undefined ? null : workerInfo.schemaVersion,
        ),
      ),
    ];
    const [debugToken, helpToken, backToken] = await Promise.all([
      showButtons({ telegramUserId: input.telegramUserId, screen: 'debug', nowMs: input.nowMs }),
      showButtons({ telegramUserId: input.telegramUserId, screen: 'help', nowMs: input.nowMs }),
      showButtons({ telegramUserId: input.telegramUserId, screen: 'main', nowMs: input.nowMs }),
    ]);
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [
        [button(debugToken, s.debugButton), button(helpToken, s.helpButton)],
        [button(backToken, s.backButton)],
      ],
    };
  }

  /**
   * Admins screen (design §15): the owner-only list. While
   * ADMIN_MANAGE_ENABLED is off the screen is READ-ONLY (list + the
   * note); the Add button appears only when the slice-2 flag is on,
   * and it answers with the `/admins add` pointer — the full inline
   * add flow is a slice-2 follow-up, never smuggled in here.
   */
  async function renderAdmins(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const admins = await listAdmins(executor);
    const roleIcon: Readonly<Record<string, string>> = {
      owner: '👑',
      chief_editor: '✏️',
      editor: '📝',
      reviewer: '👀',
      source_manager: '📡',
      viewer: '👁️',
    };
    const parts: TelegramSafeHtml[] = [escapeTelegramHtml(toBoldUnicode(s.adminsTitle))];
    if (admins.length === 0) {
      parts.push(escapeTelegramHtml(s.adminsEmpty));
    }
    for (const admin of admins) {
      const name =
        admin.role === 'owner' && admin.telegramUserId === ownerTelegramId
          ? 'Iliya'
          : String(admin.telegramUserId);
      const you = admin.telegramUserId === input.telegramUserId ? s.adminsYouSuffix : '';
      const inactive = admin.status === 'active' ? '' : s.adminsInactiveSuffix;
      parts.push(
        escapeTelegramHtml(
          `${roleIcon[admin.role] ?? '👤'} ${name} — ${admin.role}${you}${inactive}`,
        ),
      );
    }
    if (featureFlags === undefined || !featureFlags.adminManageEnabled) {
      parts.push(escapeTelegramHtml(s.adminsManageOffNote));
    }
    const rows: (readonly {
      readonly text: string;
      readonly callbackData: string;
    }[])[] = [];
    if (featureFlags !== undefined && featureFlags.adminManageEnabled) {
      const addToken = await mintToken({
        telegramUserId: input.telegramUserId,
        action: ADMIN_PANEL_TOKEN_ACTIONS.addAdminPointer,
        payload: { op: 'add_admin_pointer' },
        nowMs: input.nowMs,
      });
      rows.push([button(addToken, s.adminsAddButton)]);
    }
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    rows.push([button(backToken, s.backButton)]);
    return { kind: 'reply', text: composeTelegramHtml(parts), buttons: rows };
  }

  /** Debug / Status screen (design §16): read-only, everything it knows. */
  async function renderDebug(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const totals = await countEditorialTotals(executor);
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.debugTitle)),
      escapeTelegramHtml(
        s.debugWorkerLine(
          workerInfo === undefined ? null : workerInfo.applicationVersion,
          workerInfo === undefined ? null : workerInfo.commit,
          workerInfo === undefined ? null : workerInfo.schemaVersion,
        ),
      ),
      escapeTelegramHtml(s.debugWebhookLine),
      escapeTelegramHtml(s.debugD1Line(totals.stories, totals.drafts, totals.sourceItems)),
      escapeTelegramHtml(
        s.debugFlagsLine(
          featureFlags === undefined ? false : featureFlags.adminPanelEnabled,
          featureFlags === undefined ? false : featureFlags.aiFailoverEnabled,
          featureFlags === undefined ? false : featureFlags.aiImageEnabled,
        ),
      ),
    ];
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [[button(backToken, s.backButton)]],
    };
  }

  /** Help screen (design §17): five short lines. */
  async function renderHelp(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly state: PanelState;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const parts: TelegramSafeHtml[] = [
      escapeTelegramHtml(toBoldUnicode(s.helpTitle)),
      escapeTelegramHtml(s.helpSendPost),
      escapeTelegramHtml(s.helpApproveDrafts),
      escapeTelegramHtml(s.helpChangeMode),
      escapeTelegramHtml(s.helpWindowLine(input.state.capInForce)),
      escapeTelegramHtml(s.helpWebPanel),
    ];
    const backToken = await showButtons({
      telegramUserId: input.telegramUserId,
      screen: 'main',
      nowMs: input.nowMs,
    });
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      buttons: [[button(backToken, s.backButton)]],
    };
  }

  async function renderScreen(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly screen: PanelScreen;
    readonly nowMs: number;
    readonly postsFilter?: PanelPostsFilter;
  }): Promise<AdminPanelReplyResult> {
    // The Admins screen is owner-only: anyone else gets the denial text,
    // never the list (defense in depth — the button only renders for the
    // owner, but a forged token must never leak the list either).
    if (input.screen === 'admins' && input.role !== 'owner') {
      return {
        kind: 'reply',
        text: escapeTelegramHtml(ADMIN_PANEL_STRINGS[input.uiLanguage].permissionDenied),
      };
    }
    const state = await loadState(input.nowMs);
    switch (input.screen) {
      case 'main':
        return renderMain({ ...input, state });
      case 'mode':
        return renderMode({ ...input, state });
      case 'cap':
        return renderCap({ ...input, state });
      case 'event':
        return renderEvent({ ...input, state });
      case 'schedule':
        return renderSchedule({ ...input, state });
      case 'drafts':
        return renderDrafts({
          telegramUserId: input.telegramUserId,
          uiLanguage: input.uiLanguage,
          nowMs: input.nowMs,
        });
      case 'posts':
        return renderPosts({
          telegramUserId: input.telegramUserId,
          role: input.role,
          uiLanguage: input.uiLanguage,
          filter: input.postsFilter ?? 'all',
          nowMs: input.nowMs,
        });
      case 'manual':
        return renderManual({
          telegramUserId: input.telegramUserId,
          uiLanguage: input.uiLanguage,
          nowMs: input.nowMs,
        });
      case 'providers':
        return renderProviders({
          telegramUserId: input.telegramUserId,
          uiLanguage: input.uiLanguage,
          nowMs: input.nowMs,
        });
      case 'ai':
        return renderAi({
          telegramUserId: input.telegramUserId,
          uiLanguage: input.uiLanguage,
          state,
          nowMs: input.nowMs,
        });
      case 'settings':
        return renderSettings({
          telegramUserId: input.telegramUserId,
          role: input.role,
          uiLanguage: input.uiLanguage,
          state,
          nowMs: input.nowMs,
        });
      case 'stats':
        return renderStats({
          telegramUserId: input.telegramUserId,
          role: input.role,
          uiLanguage: input.uiLanguage,
          state,
          nowMs: input.nowMs,
        });
      case 'admins':
        return renderAdmins({
          telegramUserId: input.telegramUserId,
          uiLanguage: input.uiLanguage,
          nowMs: input.nowMs,
        });
      case 'debug':
        return renderDebug({
          telegramUserId: input.telegramUserId,
          uiLanguage: input.uiLanguage,
          nowMs: input.nowMs,
        });
      case 'help':
        return renderHelp({
          telegramUserId: input.telegramUserId,
          uiLanguage: input.uiLanguage,
          state,
          nowMs: input.nowMs,
        });
    }
  }

  function answer(callbackText: string): AdminPanelCallbackResult {
    return { kind: 'answer', callbackText };
  }

  type ApproveEnqueueOutcome =
    | {
        readonly kind: 'ok';
        readonly publicationId: string;
        readonly approvalMode: 'auto' | 'safe_auto' | 'approval';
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
      };

  /**
   * The shared approve + enqueue (draft Approve, draft Publish, Manual
   * trigger): the fenced human transition, then the outbox enqueue
   * through the existing engine path. Idempotent: a draft that is
   * already `approved` retries the enqueue alone, so a refused enqueue
   * never strands a draft.
   */
  async function approveAndEnqueue(input: {
    readonly telegramUserId: number;
    readonly draftId: string;
    readonly publicationIdPrefix: 'pub:human' | 'pub:manual';
    readonly nowMs: number;
  }): Promise<ApproveEnqueueOutcome> {
    const settings = await readPublishingSettings(executor);
    if (settings.mode === 'paused') {
      return { kind: 'error', reason: 'paused' };
    }
    if (publishDestination === undefined) {
      return { kind: 'error', reason: 'no_destination' };
    }
    const approval = await approveDraftForHumanPublication(executor, {
      draftId: input.draftId,
      actorId: input.telegramUserId,
      nowMs: input.nowMs,
    });
    if (approval.kind === 'draft_not_found') {
      return { kind: 'error', reason: 'not_found' };
    }
    if (approval.kind === 'not_ready') {
      return { kind: 'error', reason: 'not_ready' };
    }
    // applied or already_approved: the Soul gate runs BEFORE the
    // enqueue (ADR-0094) — while the rewrite flag is on, a draft whose
    // Soul rewrite has not landed enqueues NOTHING: the rewrite job
    // is enqueued instead and the publication follows from the
    // sweeper once the rewrite lands. A failed rewrite never
    // enqueues — the draft stays `approved` for human review.
    const soulGate = await ensureSoulRewriteForHumanApproval({
      executor,
      draftId: input.draftId,
      rewriteEnabled: rewriteEnabled ?? false,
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
    // applied or already_approved: enqueue. The draft is `approved` now,
    // which every non-paused mode's outbox matrix accepts.
    const soulVersion = await getCurrentSoulVersion(executor);
    const approvalMode =
      settings.mode === 'approval'
        ? 'approval'
        : settings.mode === 'safe-auto'
          ? 'safe_auto'
          : 'auto';
    const outcome = await enqueuePublication(executor, {
      publicationId: `${input.publicationIdPrefix}:${input.draftId}`,
      draftId: input.draftId,
      destination: publishDestination,
      priorityScore: HUMAN_PUBLISH_PRIORITY_SCORE,
      approvalMode,
      nowMs: input.nowMs,
      soulVersion,
    });
    if (outcome.kind === 'created' || outcome.kind === 'duplicate') {
      return {
        kind: 'ok',
        publicationId: `${input.publicationIdPrefix}:${input.draftId}`,
        approvalMode,
      };
    }
    // The draft stays `approved` — the next Approve tap retries the
    // enqueue alone (the transition absorbs as already_approved).
    return { kind: 'error', reason: 'enqueue_failed' };
  }

  function approveErrorToast(
    s: (typeof ADMIN_PANEL_STRINGS)[AdminUiLanguage],
    reason: Extract<ApproveEnqueueOutcome, { kind: 'error' }>['reason'],
  ): string {
    switch (reason) {
      case 'paused':
        return s.callbackPausedCannotApprove;
      case 'no_destination':
        return s.callbackNoDestination;
      case 'not_found':
        return s.callbackDraftNotFound;
      case 'not_ready':
        return s.callbackDraftNotReady;
      case 'enqueue_failed':
        return s.callbackEnqueueFailed;
      case 'rewrite_failed':
        return s.callbackRewriteFailed;
    }
  }

  /**
   * Map a `publishOne` outcome to the owner's toast. Success has no
   * toast here — the caller renders the report (manual) or the
   * `✅ Published` toast (draft Publish) itself.
   */
  function publishFailureToast(
    s: (typeof ADMIN_PANEL_STRINGS)[AdminUiLanguage],
    detail: { readonly outcome: string },
  ): string | null {
    switch (detail.outcome) {
      case 'sent':
      case 'healed_from_evidence':
        return null;
      case 'deferred_policy':
        return s.callbackReadyCapReached;
      case 'failed_unconfirmed':
        return s.callbackReadySendUncertain;
      case 'retry_scheduled':
        return s.callbackManualQueued;
      case 'not_claimable':
      case 'fence_rejected':
        return s.callbackReadyAlreadyProcessed;
      default:
        return s.callbackReadySendFailed;
    }
  }

  /** Draft Approve (design §6): enqueue; the tick publishes (auto modes). */
  async function approveDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly draftId: string;
    readonly nowMs: number;
  }): Promise<AdminPanelCallbackResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'draft.approve')) {
      return answer(s.callbackPermissionDenied);
    }
    const approved = await approveAndEnqueue({
      telegramUserId: input.telegramUserId,
      draftId: input.draftId,
      publicationIdPrefix: 'pub:human',
      nowMs: input.nowMs,
    });
    if (approved.kind === 'error') {
      return answer(approveErrorToast(s, approved.reason));
    }
    if (approved.kind === 'rewrite_pending') {
      return answer(s.callbackRewritePending);
    }
    // A stale Approve button in approval mode: the scheduler send gate
    // is off there, so an approved row would sit — publish it now
    // (the same immediate path as draft Publish).
    if (approved.approvalMode === 'approval') {
      if (publisher === undefined) {
        return answer(s.callbackReadyUnavailable);
      }
      const published = await publisher.publishOne({
        publicationId: approved.publicationId,
      });
      const failure = publishFailureToast(s, published.detail);
      return answer(failure === null ? s.readyPublishedTitle : failure);
    }
    return answer(s.callbackDraftApproved);
  }

  /**
   * Draft Publish (approval mode, design §6): enqueue + publish
   * immediately — the scheduler send gate is off in approval mode, so
   * an approved row would otherwise sit. The claim protects against a
   * double-tap or a racing tick either way.
   */
  async function publishDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly draftId: string;
    readonly nowMs: number;
  }): Promise<AdminPanelCallbackResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'draft.approve')) {
      return answer(s.callbackPermissionDenied);
    }
    const approved = await approveAndEnqueue({
      telegramUserId: input.telegramUserId,
      draftId: input.draftId,
      publicationIdPrefix: 'pub:human',
      nowMs: input.nowMs,
    });
    if (approved.kind === 'error') {
      return answer(approveErrorToast(s, approved.reason));
    }
    if (approved.kind === 'rewrite_pending') {
      return answer(s.callbackRewritePending);
    }
    if (publisher === undefined) {
      return answer(s.callbackReadyUnavailable);
    }
    const published = await publisher.publishOne({ publicationId: approved.publicationId });
    const failure = publishFailureToast(s, published.detail);
    return answer(failure === null ? s.readyPublishedTitle : failure);
  }

  /**
   * ADR-0090 — the Test AI failure reason, in words (the web panel's
   * `testFailureText` mapping, as data instead of a toast).
   */
  const TEST_AI_REASON_EN: Readonly<Record<TestAiFailureReason, string>> = {
    no_provider: 'no AI provider',
    breaker_open: 'AI breaker open',
    refused: 'AI refused',
    model_unavailable: 'model unavailable',
    quota_denied: 'AI quota used',
    transient: 'AI error',
    auth_failed: 'AI auth failed',
    deadline_exceeded: 'AI timed out',
  };
  const TEST_AI_REASON_FA: Readonly<Record<TestAiFailureReason, string>> = {
    no_provider: 'بدون پروایدر',
    breaker_open: 'بریکر باز است',
    refused: 'رد شد',
    model_unavailable: 'مدل در دسترس نیست',
    quota_denied: 'سهمیه تمام شد',
    transient: 'خطای هوش مصنوعی',
    auth_failed: 'خطای احراز هویت',
    deadline_exceeded: 'تایم‌اوت شد',
  };

  function testAiReasonWord(language: AdminUiLanguage, reason: TestAiFailureReason): string {
    return (language === 'fa' ? TEST_AI_REASON_FA : TEST_AI_REASON_EN)[reason];
  }

  /**
   * ADR-0090 — Force tick (design §12): the shared bridge tick
   * (PR #59 seam), then the Schedule screen re-rendered with the tick
   * counts as the toast. Same permission as the other engine actions.
   */
  async function forceTick(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelHandleResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'publication.publish')) {
      return answer(s.callbackPermissionDenied);
    }
    if (publishDestination === undefined) {
      return answer(s.callbackNoDestination);
    }
    if (botApi === undefined) {
      return answer(s.callbackForceTickUnavailable);
    }
    const tick = injectedBridgeTick ?? runBridgeTick;
    try {
      const report = await tick({
        executor,
        destination: publishDestination,
        rewriteEnabled: rewriteEnabled ?? false,
        // The service is only constructed when the panel gate is on.
        panelEnabled: true,
        // Phase 65 — the bot panel carries no review flag: fail closed
        // to NO auto preview (human-approved publications are still
        // previewed — they are the human-approval path).
        reviewEnabled: false,
        ownerTelegramId,
        botApi,
        imageGeneration,
        clock,
        logger,
        source: 'bot-panel',
      });
      const rendered = await renderSchedule({
        telegramUserId: input.telegramUserId,
        uiLanguage: input.uiLanguage,
        state: await loadState(input.nowMs),
        nowMs: input.nowMs,
      });
      return {
        ...rendered,
        toast: s.callbackForceTickDone(report.bridged, report.enqueued, report.published),
      };
    } catch {
      return answer(s.callbackTickFailed);
    }
  }

  /**
   * ADR-0090 — Test AI (design §19.6): the 16-token Workers AI probe
   * (PR #59 seam), then the AI screen re-rendered with the result as
   * the toast. Same permission as the other engine actions — the probe
   * spends AI budget, so a reviewer must not trigger it.
   */
  async function testAi(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelHandleResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'publication.publish')) {
      return answer(s.callbackPermissionDenied);
    }
    if (aiBinding === undefined) {
      return answer(s.callbackTestAiUnavailable);
    }
    const probe = injectedTestAi ?? runTestAiProbe;
    const outcome = await probe({ executor, aiBinding, clock, logger });
    const rendered = await renderAi({
      telegramUserId: input.telegramUserId,
      uiLanguage: input.uiLanguage,
      state: await loadState(input.nowMs),
      nowMs: input.nowMs,
    });
    if (outcome.kind === 'test_ok') {
      return { ...rendered, toast: s.callbackTestAiOk(outcome.modelId, outcome.latencyMs) };
    }
    return {
      ...rendered,
      toast: s.callbackTestAiFailed(testAiReasonWord(input.uiLanguage, outcome.reason)),
    };
  }

  /** Draft Reject (design §6): the fenced terminal transition, audited. */
  async function rejectDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly draftId: string;
    readonly nowMs: number;
  }): Promise<AdminPanelCallbackResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'draft.reject')) {
      return answer(s.callbackPermissionDenied);
    }
    const outcome = await rejectDraftForHumanPublication(executor, {
      draftId: input.draftId,
      actorId: input.telegramUserId,
      nowMs: input.nowMs,
    });
    switch (outcome.kind) {
      case 'applied':
      case 'already_rejected':
        return answer(s.callbackDraftRejected);
      case 'draft_not_found':
        return answer(s.callbackDraftNotFound);
      case 'not_ready':
        return answer(s.callbackDraftNotReady);
    }
  }

  /** Draft Re-evaluate (design §6): REAL — the ADR-0074 folded lens. */
  async function reevaluateDraft(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly draftId: string;
    readonly nowMs: number;
  }): Promise<AdminPanelCallbackResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'draft.approve')) {
      return answer(s.callbackPermissionDenied);
    }
    const draft = await findDraftById(executor, input.draftId);
    if (draft === null) {
      return answer(s.callbackDraftNotFound);
    }
    const outcome = await reevaluateDraftFactGuard({
      executor,
      draftId: input.draftId,
      documentJson: draft.document_json,
      nowMs: input.nowMs,
    });
    return answer(
      outcome.kind === 'updated' ? s.callbackReevaluateSaved : s.callbackReevaluateUnchanged,
    );
  }

  /**
   * The Approval toggle (design §3 row 6): approval mode is the
   * `approval` publish mode — the toggle flips mode approval ↔ auto
   * through the same audited store path as the Mode screen. The main
   * screen re-renders in place with the ✅ Saved toast.
   */
  async function toggleApproval(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const settings = await readPublishingSettings(executor);
    const target: PublishMode = settings.mode === 'approval' ? 'auto' : 'approval';
    const outcome = await setPublishMode(executor, {
      mode: target,
      actorId: input.telegramUserId,
      nowMs: input.nowMs,
    });
    if (outcome.kind === 'no_change') {
      return { kind: 'reply', text: escapeTelegramHtml(s.callbackNoChange) };
    }
    const rendered = await renderMain({
      telegramUserId: input.telegramUserId,
      role: input.role,
      uiLanguage: input.uiLanguage,
      state: await loadState(input.nowMs),
      nowMs: input.nowMs,
    });
    return {
      ...rendered,
      toast: target === 'approval' ? s.approvalOnButton : s.approvalOffButton,
    };
  }

  /**
   * The Bot toggle (design §3 row 1): paused ↔ auto through the same
   * audited store path. "Resume" always targets `auto` — the previous
   * mode is not stored anywhere, and auto is the documented default.
   */
  /**
   * ADR-0092 §7 — the auto-post switch (replaces the old Bot On/Off).
   * It toggles ONLY automatic posting: turning it OFF stops the
   * scheduler's auto-publish, but the bot stays ON (AI-admin work,
   * manual posts, the panel all keep working). The MODE is untouched
   * — it lives in the Settings submenu (a core setting, rarely
   * changed). A manual Force tick still publishes (explicit owner
   * action).
   */
  async function toggleAutoPost(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const current = await readAutoPostEnabled(executor);
    const target = !current;
    const outcome = await setAutoPostEnabled(executor, {
      enabled: target,
      actorId: input.telegramUserId,
      nowMs: input.nowMs,
    });
    if (outcome.kind === 'no_change') {
      return { kind: 'reply', text: escapeTelegramHtml(s.callbackNoChange) };
    }
    const rendered = await renderMain({
      telegramUserId: input.telegramUserId,
      role: input.role,
      uiLanguage: input.uiLanguage,
      state: await loadState(input.nowMs),
      nowMs: input.nowMs,
    });
    return { ...rendered, toast: target ? s.callbackAutoPostOn : s.callbackAutoPostOff };
  }

  /** ADR-0125 — inbound approval switch; Settings re-renders in place. */
  async function toggleInboundApproval(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const target = !(await readPublishingSettings(executor)).inboundApproval;
    const outcome = await setInboundApprovalEnabled(executor, {
      enabled: target,
      actorId: input.telegramUserId,
      nowMs: input.nowMs,
    });
    if (outcome.kind === 'no_change') {
      return { kind: 'reply', text: escapeTelegramHtml(s.callbackNoChange) };
    }
    const rendered = await renderSettings({
      telegramUserId: input.telegramUserId,
      role: input.role,
      uiLanguage: input.uiLanguage,
      state: await loadState(input.nowMs),
      nowMs: input.nowMs,
    });
    return {
      ...rendered,
      toast: target ? s.inboundApprovalOnButton : s.inboundApprovalOffButton,
    };
  }

  /**
   * Clear queue (design §5.1): cancel every cancellable outbox row
   * through the fenced Phase 9C disposition (one audit event per row).
   * A row claimed by a worker between view and click answers
   * not_cancellable and is counted as skipped, never forced.
   */
  async function clearQueue(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const rows = await listCancellablePublications(executor, {
      limit: ADMIN_PANEL_CLEAR_QUEUE_LIMIT,
    });
    if (rows.length === 0) {
      const rendered = await renderSchedule({
        telegramUserId: input.telegramUserId,
        uiLanguage: input.uiLanguage,
        state: await loadState(input.nowMs),
        nowMs: input.nowMs,
      });
      return { ...rendered, toast: s.callbackClearQueueEmpty };
    }
    for (const row of rows) {
      await cancelPublicationById(executor, {
        publicationId: row.id,
        actorId: String(input.telegramUserId),
        nowMs: input.nowMs,
      });
    }
    const rendered = await renderSchedule({
      telegramUserId: input.telegramUserId,
      uiLanguage: input.uiLanguage,
      state: await loadState(input.nowMs),
      nowMs: input.nowMs,
    });
    return { ...rendered, toast: s.callbackClearQueueDone };
  }

  /** Provider toggle (design §10, §20.5): panel may write `sources.enabled`. */
  async function toggleProvider(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly sourceId: string;
    readonly enabled: boolean;
    readonly nowMs: number;
  }): Promise<AdminPanelHandleResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const outcome = await setSourceEnabled(executor, {
      sourceId: input.sourceId,
      enabled: input.enabled,
      actorId: input.telegramUserId,
      nowMs: input.nowMs,
    });
    if (outcome.kind === 'not_found') {
      return answer(s.callbackDraftNotFound);
    }
    if (outcome.kind === 'no_change') {
      return answer(s.callbackNoChange);
    }
    const rendered = await renderProviders({
      telegramUserId: input.telegramUserId,
      uiLanguage: input.uiLanguage,
      nowMs: input.nowMs,
    });
    return { ...rendered, toast: s.callbackProviderToggled };
  }

  /**
   * The Manual trigger (design §8, stock-based per ADR-0085): the
   * FRESHEST ready draft of the provider/category → approve → enqueue
   * `pub:manual:<draftId>` → auto: publish immediately + the PM
   * report; approval: the READY preview (the ingress sends it).
   * A duplicate is unreachable on this path (ready drafts have no
   * publication; the approve transition is fenced); a racing tick
   * loses to the claim and answers `⚠️ Already processed`.
   */
  async function manualTrigger(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly draft: ReadyDraftRow;
    readonly sourceId?: string;
    readonly sourceNameHint?: string;
    readonly nowMs: number;
  }): Promise<AdminPanelHandleResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'publication.publish')) {
      return answer(s.callbackPermissionDenied);
    }
    const approved = await approveAndEnqueue({
      telegramUserId: input.telegramUserId,
      draftId: input.draft.id,
      publicationIdPrefix: 'pub:manual',
      nowMs: input.nowMs,
    });
    if (approved.kind === 'error') {
      return answer(approveErrorToast(s, approved.reason));
    }
    if (approved.kind === 'rewrite_pending') {
      // Phase 90: a toast alone read as a dead button live.
      return {
        kind: 'reply',
        text: escapeTelegramHtml(s.callbackRewritePending),
        asNewMessage: true,
        toast: s.callbackRewritePending,
      };
    }
    if (approved.approvalMode === 'approval') {
      return {
        kind: 'ready_post',
        publicationId: approved.publicationId,
        draftId: input.draft.id,
        mode: 'approval',
      };
    }
    if (publisher === undefined) {
      return answer(s.callbackManualQueued);
    }
    const published = await publisher.publishOne({ publicationId: approved.publicationId });
    const failure = publishFailureToast(s, published.detail);
    if (failure !== null) {
      return answer(failure);
    }
    const info = await findStorySourceForManual(executor, {
      storyId: input.draft.story_id,
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
    });
    const headline = readDraftHeadline(input.draft.document_json);
    // The report names the source; a sourceless story falls back to
    // its content-type label so the title/toast never read '—'.
    const sourceName =
      input.sourceNameHint ??
      info?.sourceName ??
      (info === null ? '—' : displayContentType(info.contentType));
    const parts: TelegramSafeHtml[] = [
      telegramBold(s.manualReportTitle(sourceName)),
      escapeTelegramHtml(
        `${s.manualReportCategoryLabel} ${info === null ? '—' : displayContentType(info.contentType)}`,
      ),
      escapeTelegramHtml(`${s.manualReportSourceLabel} ${sourceName}`),
      escapeTelegramHtml(
        `${s.manualReportMessageLabel} ${published.channelMessageId === undefined ? '—' : `#${published.channelMessageId}`}`,
      ),
      escapeTelegramHtml(`${s.manualReportContentLabel} ${info?.sourceItemId ?? '—'}`),
      escapeTelegramHtml(`${s.manualReportUrlLabel} ${info?.canonicalUrl ?? '—'}`),
      escapeTelegramHtml(
        `${s.manualReportHeadlineLabel} ${headline === null ? input.draft.id : headline}`,
      ),
      escapeTelegramHtml(`${s.manualReportPublishedLabel} ${tehranTimeHHMM(input.nowMs)}`),
    ];
    return {
      kind: 'reply',
      text: composeTelegramHtml(parts),
      asNewMessage: true,
      toast: s.callbackManualPublished(sourceName),
    };
  }

  /** Dry run (design §8): the queue head's preview to the PV — no publish, no queue. */
  async function manualDryRun(input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelHandleResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (!roleHasPermission(input.role, 'publication.publish')) {
      return answer(s.callbackPermissionDenied);
    }
    const head = await findFreshestReadyDraft(executor);
    if (head === null) {
      return answer(s.callbackManualNoDrafts);
    }
    return { kind: 'ready_post', publicationId: '', draftId: head.id, mode: 'auto', dryRun: true };
  }

  /** Mint the disabled READY button (a fresh no-op token). */
  async function readyNoopButton(input: {
    readonly telegramUserId: number;
    readonly publicationId: string;
    readonly label: string;
    readonly nowMs: number;
  }): Promise<{ readonly text: string; readonly callbackData: string }> {
    const token = await mintToken({
      telegramUserId: input.telegramUserId,
      action: ADMIN_PANEL_TOKEN_ACTIONS.readyNoop,
      payload: { op: 'ready_noop', publicationId: input.publicationId },
      nowMs: input.nowMs,
    });
    return button(token, input.label);
  }

  /**
   * READY Send Now (design §7): the same claim-protected publish path
   * the tick uses. Success edits the READY message into the compact
   * report + a disabled `🚀 Sent` button; failure leaves the message
   * live and answers the honest toast. The token is owner-bound, so
   * the ownership check is the token itself.
   */
  async function readySendNow(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly publicationId: string;
    readonly callbackMessageId?: number;
    readonly nowMs: number;
  }): Promise<AdminPanelHandleResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (publisher === undefined) {
      return answer(s.callbackReadyUnavailable);
    }
    const publication = await findPublicationById(executor, input.publicationId);
    if (publication === null) {
      return answer(s.callbackReadyNotFound);
    }
    if (
      publication.status === 'published' ||
      publication.status === 'claimed' ||
      publication.status === 'publishing' ||
      publication.status === 'cancelled' ||
      publication.status === 'dead_letter' ||
      publication.status === 'superseded'
    ) {
      return answer(s.callbackReadyAlreadyProcessed);
    }
    const published = await publisher.publishOne({ publicationId: input.publicationId });
    const failure = publishFailureToast(s, published.detail);
    if (failure !== null) {
      return answer(failure);
    }
    const isApproval = publication.approval_mode === 'approval';
    const disabledLabel = isApproval ? s.readyPublishedTitle : s.readySentButton;
    const disabled = await readyNoopButton({
      telegramUserId: input.telegramUserId,
      publicationId: input.publicationId,
      label: disabledLabel,
      nowMs: input.nowMs,
    });
    const line =
      published.channelMessageId === undefined
        ? `${tehranTimeHHMM(input.nowMs)} · ${input.publicationId}`
        : s.readyPublishedLine(
            tehranTimeHHMM(input.nowMs),
            published.channelMessageId,
            input.publicationId,
          );
    if (input.callbackMessageId === undefined) {
      return answer(s.callbackReadySent);
    }
    return {
      kind: 'edit_message',
      messageId: input.callbackMessageId,
      text: composeTelegramHtml([telegramBold(s.readyPublishedTitle), escapeTelegramHtml(line)]),
      buttons: [[disabled]],
      toast: s.callbackReadySent,
    };
  }

  /**
   * READY Cancel (design §7): the fenced cancel. Success edits the
   * READY message to the cancelled/rejected title + a disabled
   * button; a row the tick already claimed answers already-processed.
   */
  async function readyCancel(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly publicationId: string;
    readonly callbackMessageId?: number;
    readonly nowMs: number;
  }): Promise<AdminPanelHandleResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const publication = await findPublicationById(executor, input.publicationId);
    if (publication === null) {
      return answer(s.callbackReadyNotFound);
    }
    const outcome = await cancelPublicationById(executor, {
      publicationId: input.publicationId,
      actorId: String(input.telegramUserId),
      nowMs: input.nowMs,
    });
    if (outcome.kind === 'not_cancellable') {
      return answer(s.callbackReadyAlreadyProcessed);
    }
    const isApproval = publication.approval_mode === 'approval';
    const title = isApproval ? s.readyRejectedTitle : s.readyCancelledTitle;
    const toast = isApproval ? s.callbackDraftRejected : s.callbackReadyCancelled;
    if (input.callbackMessageId === undefined) {
      return answer(toast);
    }
    const disabled = await readyNoopButton({
      telegramUserId: input.telegramUserId,
      publicationId: input.publicationId,
      label: title,
      nowMs: input.nowMs,
    });
    return {
      kind: 'edit_message',
      messageId: input.callbackMessageId,
      text: escapeTelegramHtml(title),
      buttons: [[disabled]],
      toast,
    };
  }

  /** Health Check All (design §10): recompute + re-render + the 🩺 toast. */
  async function healthCheckAll(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const providers = await listProvidersWithHealth(executor);
    const enabled = providers.filter((row) => row.enabled);
    const healthy = enabled.filter((row) => isProviderHealthy(row)).length;
    const rendered = await renderProviders({
      telegramUserId: input.telegramUserId,
      uiLanguage: input.uiLanguage,
      nowMs: input.nowMs,
    });
    return { ...rendered, toast: s.providersHealthLine(healthy, enabled.length) };
  }

  /**
   * Set the UI language (design §2): the ADR-0035 order fence — the
   * callback message's own (date, message_id) is the ordering key, so
   * a retried older tap can never overwrite a newer choice. Without
   * the callback metadata there is no ordering key, so the picker
   * re-renders and the owner taps again (the honest fallback).
   */
  async function setLanguage(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly language: AdminUiLanguage;
    readonly callbackMeta?: AdminPanelCallbackMeta;
    readonly nowMs: number;
  }): Promise<AdminPanelReplyResult> {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    const meta = input.callbackMeta;
    if (
      setUiLanguage === undefined ||
      meta?.updateId === undefined ||
      meta?.messageDateMs === undefined
    ) {
      return renderLanguage({
        telegramUserId: input.telegramUserId,
        uiLanguage: input.uiLanguage,
        nowMs: input.nowMs,
      });
    }
    const outcome = await setUiLanguage({
      telegramUserId: input.telegramUserId,
      language: input.language,
      updateId: meta.updateId,
      changedAtMs: meta.messageDateMs,
      ...(meta.messageId !== undefined ? { messageId: meta.messageId } : {}),
    });
    const rendered = await renderLanguage({
      telegramUserId: input.telegramUserId,
      uiLanguage: input.language,
      nowMs: input.nowMs,
    });
    return {
      ...rendered,
      toast: outcome.kind === 'saved' ? s.callbackSaved : s.callbackNoChange,
    };
  }

  /**
   * ADR-0097 §5 — apply a cap change (callback token OR `/menu cap`
   * command) and render the cap screen. `cap` is a free-form number
   * or 'auto' (clear back to no-limit AUTO). Returns the toast key
   * alongside the render, so both callers answer the same way.
   */
  async function applyCapChange(input: {
    readonly telegramUserId: number;
    readonly uiLanguage: AdminUiLanguage;
    readonly cap: number | 'auto';
    readonly nowMs: number;
  }): Promise<
    | {
        readonly kind: 'rendered';
        readonly rendered: AdminPanelReplyResult;
        readonly toast: string;
      }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'no_change' }
  > {
    const s = ADMIN_PANEL_STRINGS[input.uiLanguage];
    if (input.cap === 'auto') {
      // ADR-0092 §3 — switch to AUTO (now NO LIMIT, ADR-0097 §5).
      // The autoCap argument is vestigial (the panel passes the floor).
      const outcome = await setAutoCap(executor, {
        autoCap: AUTO_CAP_FLOOR,
        actorId: input.telegramUserId,
        nowMs: input.nowMs,
      });
      if (outcome.kind === 'no_change') {
        return { kind: 'no_change' };
      }
      const rendered = await renderCap({
        telegramUserId: input.telegramUserId,
        uiLanguage: input.uiLanguage,
        state: await loadState(input.nowMs),
        nowMs: input.nowMs,
      });
      return { kind: 'rendered', rendered, toast: s.callbackCapAuto };
    }
    const outcome = await setDailyCap(executor, {
      cap: input.cap,
      actorId: input.telegramUserId,
      nowMs: input.nowMs,
    });
    if (outcome.kind === 'invalid') {
      return { kind: 'invalid' };
    }
    if (outcome.kind === 'no_change') {
      return { kind: 'no_change' };
    }
    const rendered = await renderCap({
      telegramUserId: input.telegramUserId,
      uiLanguage: input.uiLanguage,
      state: await loadState(input.nowMs),
      nowMs: input.nowMs,
    });
    return { kind: 'rendered', rendered, toast: s.callbackSaved };
  }

  return {
    async start({ telegramUserId, uiLanguage }) {
      return renderStart({ telegramUserId, uiLanguage, nowMs: clock.now() });
    },

    async main({ telegramUserId, role, uiLanguage }) {
      // Viewing is open to every authorized admin (dashboard.view is held
      // by all six roles); the role is re-checked only for mutations.
      if (!roleHasPermission(role, 'dashboard.view')) {
        return {
          kind: 'reply',
          text: escapeTelegramHtml(ADMIN_PANEL_STRINGS[uiLanguage].permissionDenied),
        };
      }
      return renderScreen({
        telegramUserId,
        role,
        uiLanguage,
        screen: 'main',
        nowMs: clock.now(),
      });
    },

    async screen({ telegramUserId, role, uiLanguage, screen }) {
      if (!roleHasPermission(role, 'dashboard.view')) {
        return {
          kind: 'reply',
          text: escapeTelegramHtml(ADMIN_PANEL_STRINGS[uiLanguage].permissionDenied),
        };
      }
      return renderScreen({ telegramUserId, role, uiLanguage, screen, nowMs: clock.now() });
    },

    async setCap({ telegramUserId, role, uiLanguage, cap }) {
      const s = ADMIN_PANEL_STRINGS[uiLanguage];
      if (!canSetDailyCap(role)) {
        return {
          kind: 'reply',
          text: escapeTelegramHtml(s.capPermissionDenied),
        };
      }
      const applied = await applyCapChange({
        telegramUserId,
        uiLanguage,
        cap,
        nowMs: clock.now(),
      });
      if (applied.kind === 'invalid') {
        return {
          kind: 'reply',
          text: escapeTelegramHtml(s.callbackInvalidToken),
        };
      }
      if (applied.kind === 'no_change') {
        return {
          kind: 'reply',
          text: escapeTelegramHtml(s.callbackNoChange),
        };
      }
      return { ...applied.rendered, toast: applied.toast };
    },

    async handleCallback({ telegramUserId, role, uiLanguage, token, callbackMeta }) {
      const s = ADMIN_PANEL_STRINGS[uiLanguage];
      const nowMs = clock.now();
      const consumed = await consumeActionToken(executor, { token, telegramUserId, nowMs });
      if (consumed.kind === 'invalid') {
        return answer(s.callbackInvalidToken);
      }
      const record = consumed.record;
      // Defense in depth: the dispatcher routed by this exact action
      // family; a foreign record can never ride the panel.
      if (!record.action.startsWith('panel.')) {
        return answer(s.callbackInvalidToken);
      }
      const payload = parsePayload(record.payloadJson);
      if (payload === null) {
        return answer(s.callbackInvalidToken);
      }
      // A panel read settles the lazy event expiry first, so a stale
      // stored-active event can never be toggled or rendered as active.
      await settleEvent(nowMs);
      // Reads (no mutation gate): show screens, detail screens, the
      // clear-queue confirm, the language picker.
      if (payload.op === 'show') {
        return renderScreen({
          telegramUserId,
          role,
          uiLanguage,
          screen: payload.screen,
          nowMs,
          postsFilter: payload.filter,
        });
      }
      if (payload.op === 'show_draft') {
        return renderDraftDetail({
          telegramUserId,
          role,
          uiLanguage,
          draftId: payload.draftId,
          nowMs,
        });
      }
      if (payload.op === 'show_post') {
        return renderPostDetail({
          telegramUserId,
          role,
          uiLanguage,
          ref: payload,
          nowMs,
        });
      }
      if (payload.op === 'delete_request') {
        return renderDeleteConfirm({
          telegramUserId,
          role,
          uiLanguage,
          ref: payload,
          nowMs,
        });
      }
      if (payload.op === 'show_language') {
        return renderLanguage({ telegramUserId, uiLanguage, nowMs });
      }
      if (payload.op === 'clear_queue_request') {
        return renderClearQueueConfirm({ telegramUserId, uiLanguage, nowMs });
      }
      // ADR-0090 — Force tick / Test AI run the PR #59 engine seams;
      // test_all_sources still has no engine behind it (out of scope).
      if (payload.op === 'force_tick') {
        return forceTick({ telegramUserId, role, uiLanguage, nowMs });
      }
      if (payload.op === 'test_ai') {
        return testAi({ telegramUserId, role, uiLanguage, nowMs });
      }
      if (payload.op === 'test_all_sources') {
        return answer(s.callbackForceTickUnavailable);
      }
      // The disabled READY button: a fresh no-op token.
      if (payload.op === 'ready_noop') {
        return answer(s.callbackReadyAlreadyProcessed);
      }
      // Draft actions check their own permissions (the reviewer holds
      // draft.approve/draft.reject too).
      if (payload.op === 'draft_approve') {
        return approveDraft({
          telegramUserId,
          role,
          uiLanguage,
          draftId: payload.draftId,
          nowMs,
        });
      }
      if (payload.op === 'draft_reject') {
        return rejectDraft({
          telegramUserId,
          role,
          uiLanguage,
          draftId: payload.draftId,
          nowMs,
        });
      }
      if (payload.op === 'draft_reevaluate') {
        return reevaluateDraft({
          telegramUserId,
          role,
          uiLanguage,
          draftId: payload.draftId,
          nowMs,
        });
      }
      if (payload.op === 'draft_publish') {
        return publishDraft({
          telegramUserId,
          role,
          uiLanguage,
          draftId: payload.draftId,
          nowMs,
        });
      }
      // READY-post actions: the token is owner-bound (minted for the
      // owner only), so the ownership check IS the token.
      if (payload.op === 'ready_send_now') {
        return readySendNow({
          telegramUserId,
          uiLanguage,
          publicationId: payload.publicationId,
          callbackMessageId: callbackMeta?.messageId,
          nowMs,
        });
      }
      if (payload.op === 'ready_cancel') {
        return readyCancel({
          telegramUserId,
          uiLanguage,
          publicationId: payload.publicationId,
          callbackMessageId: callbackMeta?.messageId,
          nowMs,
        });
      }
      // Manual trigger: the stock-based path (approve → enqueue →
      // publish now / READY preview). `publication.publish` gates it.
      if (payload.op === 'manual_provider') {
        if (!roleHasPermission(role, 'publication.publish')) {
          return answer(s.callbackPermissionDenied);
        }
        const providers = await listProvidersWithHealth(executor);
        const provider = providers.find((row) => row.id === payload.sourceId);
        const draft = await findFreshestReadyDraftBySource(executor, {
          sourceId: payload.sourceId,
        });
        if (draft === null) {
          return answer(s.callbackManualNoItems(provider?.name ?? payload.sourceId));
        }
        return manualTrigger({
          telegramUserId,
          role,
          uiLanguage,
          draft,
          sourceId: payload.sourceId,
          sourceNameHint: provider?.name,
          nowMs,
        });
      }
      if (payload.op === 'manual_category') {
        if (!roleHasPermission(role, 'publication.publish')) {
          return answer(s.callbackPermissionDenied);
        }
        const draft = await findFreshestReadyDraftByContentType(executor, {
          contentType: payload.category,
        });
        if (draft === null) {
          return answer(s.callbackManualNoDrafts);
        }
        return manualTrigger({ telegramUserId, role, uiLanguage, draft, nowMs });
      }
      if (payload.op === 'manual_dry_run') {
        return manualDryRun({ telegramUserId, role, uiLanguage, nowMs });
      }
      if (payload.op === 'health_check_all') {
        return healthCheckAll({ telegramUserId, uiLanguage, nowMs });
      }
      if (payload.op === 'set_language') {
        return setLanguage({
          telegramUserId,
          uiLanguage,
          language: payload.language,
          callbackMeta,
          nowMs,
        });
      }
      if (payload.op === 'reload_ai') {
        const rendered = await renderAi({
          telegramUserId,
          uiLanguage,
          state: await loadState(nowMs),
          nowMs,
        });
        return { ...rendered, toast: s.callbackUpdated };
      }
      if (payload.op === 'view_soul_full') {
        const soulVersion = await getCurrentSoulVersion(executor);
        const soulText = soulVersion === null ? null : await getSoulText(executor, soulVersion);
        if (soulText === null) {
          return answer(s.callbackReviewUnavailable);
        }
        const backToken = await showButtons({
          telegramUserId,
          screen: 'ai',
          nowMs,
        });
        return {
          kind: 'reply',
          text: escapeTelegramHtml(soulText),
          buttons: [[button(backToken, s.backButton)]],
          asNewMessage: true,
        };
      }
      // ADR-0097 §5 — the cap number is an ADMIN action (any bot admin
      // except the read-only viewer), NOT owner-only: it is checked
      // BEFORE the owner/chief_editor blanket gate below, so editors
      // and reviewers can set/clear the cap too. Mode/event stay
      // under the blanket gate.
      if (payload.op === 'set_cap' || payload.op === 'set_cap_auto') {
        if (!canSetDailyCap(role)) {
          return answer(s.callbackPermissionDenied);
        }
        const applied = await applyCapChange({
          telegramUserId,
          uiLanguage,
          cap: payload.op === 'set_cap_auto' ? 'auto' : payload.cap,
          nowMs,
        });
        if (applied.kind === 'invalid') {
          return answer(s.callbackInvalidToken);
        }
        if (applied.kind === 'no_change') {
          return answer(s.callbackNoChange);
        }
        return { ...applied.rendered, toast: applied.toast };
      }
      // Mutations: owner + chief_editor ONLY. The token burns and nothing
      // moves for any other role — the denial is the toast, never a write.
      if (!canChangePublishingSettings(role)) {
        return answer(s.callbackPermissionDenied);
      }
      if (payload.op === 'add_admin_pointer') {
        return {
          kind: 'reply',
          text: escapeTelegramHtml(s.adminsAddPointer),
          asNewMessage: true,
        };
      }
      if (payload.op === 'toggle_approval') {
        return toggleApproval({ telegramUserId, role, uiLanguage, nowMs });
      }
      if (payload.op === 'toggle_auto_post') {
        return toggleAutoPost({ telegramUserId, role, uiLanguage, nowMs });
      }
      if (payload.op === 'toggle_inbound_approval') {
        return toggleInboundApproval({ telegramUserId, role, uiLanguage, nowMs });
      }
      if (payload.op === 'toggle_provider') {
        return toggleProvider({
          telegramUserId,
          uiLanguage,
          sourceId: payload.sourceId,
          enabled: payload.enabled,
          nowMs,
        });
      }
      if (payload.op === 'clear_queue_confirm') {
        return clearQueue({ telegramUserId, uiLanguage, nowMs });
      }
      // Slice 6 — post-management mutations delegate to the injected
      // service (which re-checks the role — defense in depth). Without
      // the service the toast is honest, never a pretend success.
      if (payload.op === 'pin_post' || payload.op === 'unpin_post') {
        if (postManagement === undefined) {
          return answer(s.callbackPostMgmtUnavailable);
        }
        if (payload.op === 'pin_post') {
          const outcome = await postManagement.pinPost({
            telegramUserId,
            role,
            refType: payload.refType,
            refId: payload.refId,
            channelMessageId: payload.channelMessageId,
          });
          switch (outcome.kind) {
            case 'pinned':
            case 'already_pinned': {
              const rendered = await renderPostDetail({
                telegramUserId,
                role,
                uiLanguage,
                ref: payload,
                nowMs,
              });
              return { ...rendered, toast: s.callbackPinned };
            }
            case 'denied':
              return answer(s.callbackPermissionDenied);
            case 'transport_unavailable':
              return answer(s.callbackPostMgmtUnavailable);
            case 'pin_failed':
              return answer(s.callbackPinFailed);
          }
        } else {
          const outcome = await postManagement.unpinPost({
            telegramUserId,
            role,
            channelMessageId: payload.channelMessageId,
          });
          switch (outcome.kind) {
            case 'unpinned':
            case 'not_pinned': {
              const rendered = await renderPostDetail({
                telegramUserId,
                role,
                uiLanguage,
                ref: {
                  refType: 'publication',
                  refId: '',
                  channelMessageId: payload.channelMessageId,
                },
                nowMs,
              });
              return { ...rendered, toast: s.callbackUnpinned };
            }
            case 'denied':
              return answer(s.callbackPermissionDenied);
            case 'transport_unavailable':
              return answer(s.callbackPostMgmtUnavailable);
            case 'unpin_failed':
              return answer(s.callbackPinFailed);
          }
        }
      }
      if (payload.op === 'delete_confirm') {
        if (postManagement === undefined) {
          return answer(s.callbackPostMgmtUnavailable);
        }
        const outcome = await postManagement.deletePost({
          telegramUserId,
          role,
          refType: payload.refType,
          refId: payload.refId,
          channelMessageId: payload.channelMessageId,
        });
        if (outcome.kind === 'denied') {
          return answer(s.callbackPermissionDenied);
        }
        if (outcome.kind === 'transport_unavailable') {
          return answer(s.callbackPostMgmtUnavailable);
        }
        if (outcome.kind === 'delete_failed') {
          return answer(s.callbackDeleteFailed);
        }
        // Deleted: the fresh posts list IS the confirmation (the post
        // is gone from it), with the toast on top.
        const rendered = await renderPosts({
          telegramUserId,
          role,
          uiLanguage,
          filter: 'all',
          nowMs,
        });
        return { ...rendered, toast: s.callbackDeleted };
      }
      if (payload.op === 'set_auto_pin') {
        if (postManagement === undefined) {
          return answer(s.callbackPostMgmtUnavailable);
        }
        const outcome = await postManagement.setAutoPin({
          telegramUserId,
          role,
          enabled: payload.enabled,
        });
        if (outcome.kind === 'denied') {
          return answer(s.callbackPermissionDenied);
        }
        if (outcome.kind === 'no_change') {
          return answer(s.callbackNoChange);
        }
        const rendered = await renderPosts({
          telegramUserId,
          role,
          uiLanguage,
          filter: 'all',
          nowMs,
        });
        return { ...rendered, toast: s.callbackSaved };
      }
      if (payload.op === 'set_retention') {
        if (postManagement === undefined) {
          return answer(s.callbackPostMgmtUnavailable);
        }
        const current = await postManagement.retentionRule();
        const outcome = await postManagement.setRetention({
          telegramUserId,
          role,
          rule: { ...current, enabled: payload.enabled },
        });
        if (outcome.kind === 'denied') {
          return answer(s.callbackPermissionDenied);
        }
        if (outcome.kind === 'invalid') {
          return answer(s.callbackInvalidToken);
        }
        if (outcome.kind === 'no_change') {
          return answer(s.callbackNoChange);
        }
        const rendered = await renderPosts({
          telegramUserId,
          role,
          uiLanguage,
          filter: 'all',
          nowMs,
        });
        return { ...rendered, toast: s.callbackSaved };
      }
      if (payload.op === 'start_edit') {
        if (postManagement === undefined) {
          return answer(s.callbackPostMgmtUnavailable);
        }
        const outcome = await postManagement.startEdit({
          telegramUserId,
          role,
          refType: payload.refType,
          refId: payload.refId,
          channelMessageId: payload.channelMessageId,
        });
        if (outcome.kind === 'denied') {
          return answer(s.callbackPermissionDenied);
        }
        return {
          kind: 'reply',
          text: escapeTelegramHtml(s.editPrompt),
          asNewMessage: true,
        };
      }
      if (payload.op === 'set_mode') {
        const outcome = await setPublishMode(executor, {
          mode: payload.mode,
          actorId: telegramUserId,
          nowMs,
        });
        if (outcome.kind === 'no_change') {
          return answer(s.callbackNoChange);
        }
        const rendered = await renderMode({
          telegramUserId,
          uiLanguage,
          state: await loadState(nowMs),
          nowMs,
        });
        return { ...rendered, toast: s.callbackSaved };
      }
      if (payload.op !== 'set_event') {
        return answer(s.callbackInvalidToken);
      }
      const outcome = await setEventMode(executor, {
        active: payload.active,
        trigger: 'manual',
        actorId: telegramUserId,
        nowMs,
      });
      if (outcome.kind === 'no_change') {
        return answer(s.callbackNoChange);
      }
      const rendered = await renderEvent({
        telegramUserId,
        uiLanguage,
        state: await loadState(nowMs),
        nowMs,
      });
      return { ...rendered, toast: s.callbackSaved };
    },

    async noteP0({ nowMs }) {
      return triggerEventOnP0(executor, { nowMs });
    },

    async gate(input) {
      return checkPublishGate(executor, input);
    },
  };
}
