/**
 * Admin PANEL v2 UI strings (ADR-0085 — the AI-admin + Fredy rebuild,
 * owner order 2026-11-28; design `pixel-panel-v2-design.md` §§2–17).
 *
 * COPY RULES (binding, design §0): no screen text longer than 6 lines;
 * NO `Send /menu…` anywhere — the `← Back` button IS the navigation;
 * labels + live values only, no explanatory paragraphs; toasts 1–3 words.
 * The SAME strict separation as `admin-manage-strings.ts`: the labels
 * localize; the managed DATA (mode names, cap numbers, Tehran dates,
 * stable error codes) is never translated or re-cased.
 */
import type { AdminUiLanguage } from './ui-language';
import type { PublishMode } from '../domain/publishing/publishing-settings';
import type { RetentionRule } from '../domain/publishing/post-management';

/** The allowlisted admin-panel command word (the slice-3 screen). */
export const MENU_COMMAND = 'menu' as const;

/** Panel screens: one job per screen, max 3–4 buttons per screen. */
export type PanelScreen =
  | 'main'
  | 'mode'
  | 'cap'
  | 'event'
  | 'schedule'
  | 'drafts'
  | 'posts'
  | 'manual'
  | 'providers'
  | 'ai'
  | 'settings'
  | 'stats'
  | 'admins'
  | 'debug'
  | 'help';

/** The Drafts & Queue counts line (design §6) — every count is a D1 read. */
export interface DraftQueueCounts {
  readonly ready: number;
  readonly approved: number;
  readonly approvalRequired: number;
  readonly rejected: number;
  readonly queued: number;
}

export interface AdminPanelUiStrings {
  /** /help line advertising the admin panel (gated). */
  readonly helpMenuLine: string;
  /** Denial text for an AUTHORIZED actor whose role may not change settings. */
  readonly permissionDenied: string;
  /** ADR-0097 §5 — the cap number is an admin action (any bot admin except viewer). */
  readonly capPermissionDenied: string;
  /** Usage/honest-invalid-argument text. */
  readonly invalidUsage: string;
  /** Shared navigation. */
  readonly backButton: string;
  /** AI presence words (booleans ONLY, never values). */
  readonly aiPresent: string;
  readonly aiAbsent: string;
  readonly aiFlagOn: string;
  readonly aiFlagOff: string;
  readonly debugUnavailable: string;
  /** /start (design §2) — the Fredy single-message shape. ADR-0094:
   *  welcome + what the bot does + how to open the dashboard, one
   *  idea per line, ONE 👾 on the title only. Version, provider
   *  counts, tick interval and cap live on /health, /stats and the
   *  dashboard — never on the welcome screen. */
  readonly startTitle: string;
  readonly startTagline: string;
  readonly startMenuLine: string;
  readonly languageButton: (languageName: string) => string;
  readonly openDashboardButton: string;
  /** Language picker (design §2). */
  readonly languageTitle: string;
  readonly languageCurrentLine: (languageName: string) => string;
  readonly languageEnglishButton: string;
  readonly languagePersianButton: string;
  /** Main dashboard (design §3). */
  readonly mainTitle: string;
  readonly mainModeTodayLine: (mode: PublishMode, counted: number, cap: number) => string;
  readonly mainSoulAiLine: (
    soulVersion: number | null,
    geminiOn: boolean | null,
    workersAiOn: boolean | null,
  ) => string;
  readonly mainWorkerLine: (version: string | null, schema: number | null) => string;
  readonly mainChannelEditLine: string;
  readonly mainEventLine: string;
  readonly mainCapPendingLine: (cap: number, effectiveFrom: string) => string;
  /** ADR-0092 §7 — the auto-post switch (replaces Bot On/Off). */
  readonly autoPostOnButton: string;
  readonly autoPostOffButton: string;
  /** Phase 62 — grouped main menu: one button per hub (was 15 buttons). */
  readonly publishingButton: string;
  readonly contentButton: string;
  readonly statusButton: string;
  readonly siteButton: string;
  readonly scheduleButton: string;
  readonly draftsButton: string;
  readonly postsButton: string;
  readonly aiButton: string;
  readonly settingsButton: string;
  readonly statsButton: string;
  readonly manualButton: string;
  readonly providersButton: string;
  readonly debugButton: string;
  readonly refreshButton: string;
  readonly helpButton: string;
  readonly approvalOnButton: string;
  readonly approvalOffButton: string;
  readonly inboundApprovalOnButton: string;
  readonly inboundApprovalOffButton: string;
  readonly adminsButton: string;
  /** ADR-0092 §6 — daily-operation buttons on the main menu. */
  readonly approveButton: string;
  readonly forceTickButton: string;
  readonly capAutoButton: string;
  readonly capAutoLabel: string;
  /** Mode screen (design §4): labels only, current marked ●. */
  readonly modeTitle: string;
  readonly modeCurrentMarker: string;
  readonly modeButton: string;
  readonly capButton: string;
  readonly eventButton: string;
  /** Cap screen. */
  readonly capTitle: string;
  readonly capCurrentLabel: string;
  readonly capTodayLabel: string;
  readonly capPendingLabel: string;
  /** ADR-0097 §5/§6 — how to type any cap number / clear back to AUTO. */
  readonly capSetHint: string;
  /** Event screen (kept from v1 — no design copy; copy trimmed). */
  readonly eventTitle: string;
  readonly eventActiveLine: string;
  readonly eventInactiveLine: string;
  readonly eventEndsLine: string;
  readonly eventOnButton: string;
  readonly eventOffButton: string;
  /** Schedule screen (design §5). */
  readonly scheduleTitle: string;
  readonly schedulePostingLabel: string;
  readonly schedulePostingOn: string;
  readonly schedulePostingOff: string;
  readonly scheduleCapLabel: string;
  readonly scheduleWindowLabel: string;
  readonly scheduleWindowValue: string;
  readonly scheduleNextTickLabel: string;
  readonly scheduleNextTickValue: string;
  readonly schedulePauseButton: string;
  readonly scheduleResumeButton: string;
  readonly scheduleCapButton: (cap: number) => string;
  readonly scheduleForceTickButton: string;
  readonly scheduleClearQueueButton: string;
  readonly scheduleTodayLine: (counted: number, cap: number) => string;
  readonly scheduleCountsLine: (
    published: number,
    queued: number,
    due: number,
    failed: number,
  ) => string;
  readonly schedulePublishedLine: (time: string, headline: string) => string;
  /** Clear-queue confirm (design §5.1). */
  readonly clearQueueConfirmTitle: string;
  readonly clearQueueCountLine: (count: number) => string;
  readonly clearQueueConfirmButton: string;
  readonly clearQueueCancelButton: string;
  /** Drafts & Queue screen (design §6). */
  readonly draftsTitle: string;
  readonly draftsEmpty: string;
  readonly draftsCountsLine: (counts: DraftQueueCounts) => string;
  /** Draft detail (design §6). */
  readonly draftDetailTitle: string;
  readonly draftDetailGateLabel: string;
  readonly draftDetailFindingsLabel: string;
  readonly draftDetailApproveButton: string;
  readonly draftDetailPublishButton: string;
  readonly draftDetailRejectButton: string;
  readonly draftDetailReevaluateButton: string;
  /** Manual Post screen (design §8). */
  readonly manualTitle: string;
  readonly manualSubtitle: string;
  readonly manualByProviderLabel: string;
  readonly manualByCategoryLabel: string;
  readonly manualProviderButton: (name: string, items: number, ready: number) => string;
  readonly manualCategoryButton: (category: string, ready: number) => string;
  readonly manualDryRunButton: string;
  readonly manualOrSendLine: string;
  readonly manualReportTitle: (source: string) => string;
  readonly manualReportCategoryLabel: string;
  readonly manualReportSourceLabel: string;
  readonly manualReportMessageLabel: string;
  readonly manualReportContentLabel: string;
  readonly manualReportUrlLabel: string;
  readonly manualReportHeadlineLabel: string;
  readonly manualReportPublishedLabel: string;
  /** Providers screen (design §10). */
  readonly providersTitle: string;
  readonly providersSourceLabel: string;
  readonly providersAiLabel: string;
  readonly providersLaneLine: (lane: string, enabled: boolean, priority: number) => string;
  readonly providersEnabledLabel: string;
  readonly providersPriorityLabel: string;
  readonly providersItemsLine: (items: number, ready: number, published: number) => string;
  readonly providersNoItemsLine: (error: string | null) => string;
  readonly providersLastPollLine: (relative: string) => string;
  readonly providersLastPollNever: string;
  readonly providersLastErrorLine: (error: string) => string;
  readonly providersNeverFetched: string;
  readonly providersDisabledLine: (name: string) => string;
  readonly providersToggleOnButton: (name: string) => string;
  readonly providersToggleOffButton: (name: string) => string;
  readonly providersTestAllButton: string;
  readonly providersHealthCheckButton: string;
  readonly providersHealthLine: (healthy: number, total: number) => string;
  readonly providersEmpty: string;
  /** Posts screen (design §11) + housekeeping (slice 6). */
  readonly postsTitle: string;
  readonly postsEmpty: string;
  readonly postsFilterAll: string;
  readonly postsFilterExpired: string;
  readonly postsAutoPinLine: (on: boolean) => string;
  readonly postsAutoPinOnButton: string;
  readonly postsAutoPinOffButton: string;
  readonly postsRetentionLine: (rule: RetentionRule) => string;
  readonly postsRetentionOnButton: string;
  readonly postsRetentionOffButton: string;
  /** Post detail screen (slice 6). */
  readonly postDetailTitle: string;
  readonly postDetailCategoryLabel: string;
  readonly postDetailPublishedLabel: string;
  readonly postDetailPinnedLabel: string;
  readonly postDetailExpiredLabel: string;
  readonly postDetailPinButton: string;
  readonly postDetailUnpinButton: string;
  readonly postDetailEditButton: string;
  readonly postDetailDeleteButton: string;
  /** Delete confirmation (slice 6). */
  readonly deleteConfirmTitle: string;
  readonly deleteTooOldLine: string;
  readonly deleteConfirmButton: string;
  readonly deleteCancelButton: string;
  /** Edit capture prompt (slice 6). */
  readonly editPrompt: string;
  /** AI & Soul screen (design §12). */
  readonly aiSoulTitle: string;
  readonly soulVersionLabel: string;
  readonly soulCurrent: string;
  readonly soulPersonaLabel: string;
  readonly soulUnavailable: string;
  readonly aiGeminiRewriteLabel: string;
  readonly aiWorkersAiLabel: string;
  readonly aiImageLabel: string;
  readonly aiFailoverLabel: string;
  readonly aiBackupTokenLabel: string;
  readonly aiBackupConfigured: string;
  readonly aiBackupNotConfigured: string;
  readonly aiReloadButton: string;
  readonly aiViewFullButton: string;
  readonly testAiButton: string;
  /** Settings screen (design §13). */
  readonly settingsTitle: string;
  readonly settingsGeneralHeader: string;
  readonly settingsContentHeader: string;
  readonly settingsAiHeader: string;
  readonly settingsQualityHeader: string;
  readonly settingsModeCapEventLine: (mode: PublishMode, cap: number, eventOn: boolean) => string;
  readonly settingsLanguageLine: (languageName: string) => string;
  readonly settingsFormLine: string;
  readonly settingsAiLine: (rewriteOn: boolean | null, imageOn: boolean | null) => string;
  readonly settingsQualityLine: string;
  /** Stats screen (design §14). */
  readonly statsTitle: string;
  readonly statsTodayHeader: string;
  readonly statsTotalsHeader: string;
  readonly statsAiHeader: string;
  readonly statsWorkerHeader: string;
  readonly statsTodayLine: (
    counted: number,
    cap: number,
    owner: number,
    queued: number,
    rejected: number,
  ) => string;
  readonly statsLastPublishedLine: (relative: string) => string;
  readonly statsLastPublishedNone: string;
  readonly statsTotalsLine: (
    stories: number,
    drafts: number,
    claims: number,
    items: number,
  ) => string;
  readonly statsAiLine: (gemini: number, workersAi: number, images: number) => string;
  readonly statsWorkerLine: (
    version: string | null,
    commit: string | null,
    schema: number | null,
  ) => string;
  /** Admins screen (design §15). */
  readonly adminsTitle: string;
  readonly adminsEmpty: string;
  readonly adminsManageOffNote: string;
  readonly adminsAddButton: string;
  readonly adminsAddPointer: string;
  readonly adminsInactiveSuffix: string;
  readonly adminsYouSuffix: string;
  /** Debug screen (design §16). */
  readonly debugTitle: string;
  readonly debugWorkerLine: (
    version: string | null,
    commit: string | null,
    schema: number | null,
  ) => string;
  readonly debugWebhookLine: string;
  readonly debugD1Line: (stories: number, drafts: number, items: number) => string;
  readonly debugFlagsLine: (panelOn: boolean, failoverOn: boolean, imageOn: boolean) => string;
  /** Help screen (design §17). */
  readonly helpTitle: string;
  readonly helpSendPost: string;
  readonly helpApproveDrafts: string;
  readonly helpChangeMode: string;
  readonly helpWindowLine: (cap: number) => string;
  readonly helpWebPanel: string;
  /** READY post (design §7). */
  readonly readyCancelButton: string;
  readonly readySendButton: string;
  readonly readySentButton: string;
  readonly readyPublishButton: string;
  readonly readyRejectButton: string;
  readonly readyCancelledTitle: string;
  readonly readyRejectedTitle: string;
  readonly readyPublishedTitle: string;
  readonly readyPublishedLine: (time: string, messageId: number, publicationId: string) => string;
  /** The rich `✅ Published` report (ADR-0094): headline + post link + practical details. */
  readonly publishedLinkLabel: string;
  readonly publishedFormatLabel: string;
  readonly publishedFormatShort: string;
  readonly publishedFormatMain: string;
  readonly publishedPhotoLabel: string;
  readonly publishedPhotoYes: string;
  readonly publishedPhotoNo: string;
  readonly publishedTodayLabel: string;
  readonly publishedWhyLabel: string;
  readonly publishedWhyAuto: string;
  readonly publishedWhyHuman: string;
  readonly publishedWhyManual: string;
  /** Callback answers (toasts) — 1–3 words (design §1). */
  readonly callbackSaved: string;
  readonly callbackUpdated: string;
  readonly callbackAutoPostOn: string;
  readonly callbackAutoPostOff: string;
  readonly callbackCapAuto: string;
  readonly callbackDraftApproved: string;
  /** ADR-0094 — the human-approval Soul gate's answers. */
  readonly callbackRewritePending: string;
  readonly callbackRewriteFailed: string;
  readonly callbackDraftRejected: string;
  readonly callbackDraftNotReady: string;
  readonly callbackDraftNotFound: string;
  readonly callbackReevaluateSaved: string;
  readonly callbackReevaluateUnchanged: string;
  readonly callbackTestAiUnavailable: string;
  readonly callbackForceTickUnavailable: string;
  readonly callbackForceTickDone: (bridged: number, enqueued: number, published: number) => string;
  readonly callbackTickFailed: string;
  readonly callbackTestAiOk: (modelId: string, latencyMs: number) => string;
  readonly callbackTestAiFailed: (reason: string) => string;
  readonly callbackClearQueueDone: string;
  readonly callbackClearQueueEmpty: string;
  readonly callbackPausedCannotApprove: string;
  readonly callbackNoDestination: string;
  readonly callbackEnqueueFailed: string;
  readonly callbackReviewUnavailable: string;
  readonly callbackInvalidToken: string;
  readonly callbackPermissionDenied: string;
  readonly callbackNoChange: string;
  readonly callbackPostMgmtUnavailable: string;
  readonly callbackPinned: string;
  readonly callbackUnpinned: string;
  readonly callbackPinFailed: string;
  readonly callbackNotPinned: string;
  readonly callbackDeleted: string;
  readonly callbackDeleteFailed: string;
  readonly callbackEditDone: string;
  readonly callbackEditFailed: string;
  readonly callbackEditFailedRetryable: string;
  readonly callbackEditInvalidText: string;
  readonly callbackNoChangeAutoPin: string;
  readonly callbackManualNoDrafts: string;
  readonly callbackManualNoItems: (provider: string) => string;
  readonly callbackManualPublished: (provider: string) => string;
  readonly callbackManualQueued: string;
  readonly callbackManualPreviewSent: string;
  readonly callbackReadySent: string;
  readonly callbackReadyCancelled: string;
  readonly callbackReadyAlreadyProcessed: string;
  readonly callbackReadyCapReached: string;
  readonly callbackReadySendFailed: string;
  readonly callbackReadySendUncertain: string;
  readonly callbackReadyNotFound: string;
  readonly callbackReadyUnavailable: string;
  readonly callbackProviderToggled: string;
}

/**
 * Render a daily-cap value: a finite cap as its number, unlimited
 * AUTO (Infinity, ADR-0097 §5) as ∞ — never the literal "Infinity".
 */
export function formatDailyCap(cap: number): string {
  return Number.isFinite(cap) ? String(cap) : '∞';
}

export const ADMIN_PANEL_STRINGS: Readonly<Record<AdminUiLanguage, AdminPanelUiStrings>> = {
  en: {
    helpMenuLine: '/menu — Admin dashboard',
    permissionDenied:
      'Access denied: only the owner and chief editor can change publishing settings.',
    capPermissionDenied: 'Access denied: only bot admins can change the daily cap.',
    invalidUsage:
      'Invalid argument. Usage: /menu — /menu mode — /menu cap — /menu cap <number|auto> — /menu event — /menu schedule — /menu drafts — /menu posts — /menu manual — /menu providers — /menu ai — /menu settings — /menu stats — /menu admins — /menu debug — /menu help.',
    backButton: '← Back',
    aiPresent: 'present',
    aiAbsent: 'absent',
    aiFlagOn: 'ON',
    aiFlagOff: 'OFF',
    debugUnavailable: 'unavailable',
    startTitle: '👾 Welcome to Pixel!',
    startTagline: 'Soul-voiced gaming news for @pixellores',
    startMenuLine: 'Open the dashboard with /menu — everything lives there.',
    languageButton: (languageName) => `🌐 Language: ${languageName}`,
    openDashboardButton: '📋 Open Dashboard',
    languageTitle: '🌐 Language',
    languageCurrentLine: (languageName) => `Current: ${languageName}`,
    languageEnglishButton: '🇬🇧 English',
    languagePersianButton: '🇮🇷 فارسی',
    mainTitle: '👾 Pixel — Dashboard',
    mainModeTodayLine: (mode, counted, cap) =>
      `Mode: ${mode} · Today: ${counted} of ${formatDailyCap(cap)}`,
    mainSoulAiLine: (soulVersion, geminiOn, workersAiOn) =>
      `Soul: ${soulVersion === null ? '—' : `v${soulVersion}`} · AI: Gemini ${geminiOn === null ? '—' : geminiOn ? 'ON' : 'OFF'} · Workers AI ${workersAiOn === null ? '—' : workersAiOn ? 'ON' : 'OFF'}`,
    mainWorkerLine: (version, schema) =>
      `Worker: ${version ?? '—'} · schema ${schema === null ? '—' : String(schema)} · healthy`,
    mainChannelEditLine: 'Channel Edit: always on — edits update the channel in place',
    mainEventLine: 'Event is ON — the cap is lifted.',
    mainCapPendingLine: (cap, effectiveFrom) =>
      `New cap from tomorrow: ${formatDailyCap(cap)} (${effectiveFrom})`,
    autoPostOnButton: '🟢 Auto-post: ON',
    autoPostOffButton: '🔴 Auto-post: OFF',
    publishingButton: '📅 Publishing',
    contentButton: '📝 Content',
    statusButton: '📊 Status',
    siteButton: 'Site',
    scheduleButton: '📅 Schedule',
    draftsButton: '📚 Drafts & Queue',
    postsButton: '📝 Posts',
    aiButton: '🤖 AI & Soul',
    settingsButton: '⚙️ Settings',
    statsButton: '📊 Stats',
    manualButton: '✍️ Manual Post',
    providersButton: '📡 Providers',
    debugButton: '🐛 Debug',
    refreshButton: '🔄 Refresh',
    helpButton: '❓ Help',
    approvalOnButton: '🟢 Approval: ON',
    approvalOffButton: '⚪ Approval: OFF',
    inboundApprovalOnButton: '🟢 My posts approval: ON',
    inboundApprovalOffButton: '⚪ My posts approval: OFF (direct)',
    adminsButton: '👥 Admins',
    approveButton: '✅ Approve',
    forceTickButton: '▶️ Force tick',
    capAutoButton: '🔄 AUTO',
    capAutoLabel: 'AUTO',
    modeTitle: 'Publishing mode',
    modeCurrentMarker: '●',
    modeButton: 'Mode',
    capButton: 'Daily cap',
    eventButton: 'Event mode',
    capTitle: 'Daily cap',
    capCurrentLabel: 'Cap in force today:',
    capTodayLabel: 'Published today:',
    capPendingLabel: 'New cap from tomorrow:',
    capSetHint:
      'Any number: /menu cap 10 · No limit: /menu cap auto — while a cap is set, posts spread at random times across 07:00–02:00 Tehran.',
    eventTitle: 'Event mode',
    eventActiveLine: 'Event mode is ON — the daily cap is lifted.',
    eventInactiveLine: 'Event mode is off.',
    eventEndsLine:
      'It ends when you turn it off, after 6 hours, or after 2 hours with no fresh P0.',
    eventOnButton: 'Turn event ON',
    eventOffButton: 'Turn event OFF',
    scheduleTitle: '📅 Schedule',
    schedulePostingLabel: 'Posting:',
    schedulePostingOn: 'on (auto)',
    schedulePostingOff: 'off (paused)',
    scheduleCapLabel: 'Daily cap:',
    scheduleWindowLabel: 'Window:',
    scheduleWindowValue: '07:00–02:00 Tehran',
    scheduleNextTickLabel: 'Next bridge tick:',
    scheduleNextTickValue: '~5 min',
    schedulePauseButton: '⏸️ Pause posting',
    scheduleResumeButton: '▶️ Resume posting',
    scheduleCapButton: (cap) => `📊 Daily cap: ${formatDailyCap(cap)}`,
    scheduleForceTickButton: '▶️ Force tick',
    scheduleClearQueueButton: '🗑️ Clear queue',
    scheduleTodayLine: (counted, cap) => `Today: ${counted} of ${formatDailyCap(cap)}`,
    scheduleCountsLine: (published, queued, due, failed) =>
      `✅ ${published} · ⏳ ${queued} queued · ⚠️ ${due} due · ❌ ${failed}`,
    schedulePublishedLine: (time, headline) => `✅ ${time} — ${headline}`,
    clearQueueConfirmTitle: 'Clear the queue?',
    clearQueueCountLine: (count) => `${count} waiting publications will be cancelled.`,
    clearQueueConfirmButton: '✅ Yes, clear',
    clearQueueCancelButton: '❌ Cancel',
    draftsTitle: '📚 Drafts & Queue',
    draftsEmpty: 'No ready drafts.',
    draftsCountsLine: (c) =>
      `Ready ${c.ready} · Approved ${c.approved} · Needs approval ${c.approvalRequired} · Rejected ${c.rejected} · Queued ${c.queued}`,
    draftDetailTitle: 'Draft',
    draftDetailGateLabel: 'Fact-guard:',
    draftDetailFindingsLabel: 'findings',
    draftDetailApproveButton: '✅ Approve',
    draftDetailPublishButton: '✅ Publish',
    draftDetailRejectButton: '❌ Reject',
    draftDetailReevaluateButton: '🔄 Re-evaluate',
    manualTitle: '✍️ Manual Post',
    manualSubtitle:
      'Publish the freshest ready draft now. This does not poll the provider or run the pipeline.',
    manualByProviderLabel: '─── By Provider ───',
    manualByCategoryLabel: '─── By Category ───',
    manualProviderButton: (name, items, ready) => `📰 ${name} — ${items} items · ${ready} ready`,
    manualCategoryButton: (category, ready) => `${category} — ${ready} ready`,
    manualDryRunButton: '🧪 Dry run',
    manualOrSendLine: 'Or just send a post in this chat — same preview, same buttons.',
    manualReportTitle: (source) => `MANUAL PUBLISH — ${source}`,
    manualReportCategoryLabel: 'Category:',
    manualReportSourceLabel: 'Source:',
    manualReportMessageLabel: 'Channel Message ID:',
    manualReportContentLabel: 'Content ID:',
    manualReportUrlLabel: 'Source URL:',
    manualReportHeadlineLabel: 'Headline:',
    manualReportPublishedLabel: 'Published:',
    providersTitle: '📡 Providers',
    providersSourceLabel: '─── Source Providers ───',
    providersAiLabel: 'AI Providers',
    providersLaneLine: (lane, enabled, priority) =>
      `Lane: ${lane} · Enabled: ${enabled ? 'ON' : 'OFF'} · Priority: ${priority}`,
    providersEnabledLabel: 'Enabled:',
    providersPriorityLabel: 'Priority:',
    providersItemsLine: (items, ready, published) =>
      `Items: ${items} · Ready: ${ready} · Published: ${published}`,
    providersNoItemsLine: (error) =>
      error === null
        ? 'Items: 0 · Last error: (none — never fetched)'
        : `Items: 0 · Last error: ${error}`,
    providersLastPollLine: (relative) => `Last poll: ${relative}`,
    providersLastPollNever: 'Last poll: never',
    providersLastErrorLine: (error) => `Last error: ${error}`,
    providersNeverFetched: '(none — never fetched)',
    providersDisabledLine: (name) => `⛔ ${name} — disabled`,
    providersToggleOnButton: (name) => `🟢 ${name}: ON`,
    providersToggleOffButton: (name) => `🔴 ${name}: OFF`,
    providersTestAllButton: '🧪 Test All Sources',
    providersHealthCheckButton: '🩺 Health Check All',
    providersHealthLine: (healthy, total) => `🩺 ${healthy}/${total} healthy`,
    providersEmpty: 'No providers configured.',
    postsTitle: '📝 Posts',
    postsEmpty: 'No published posts yet.',
    postsFilterAll: 'All',
    postsFilterExpired: 'Expired',
    postsAutoPinLine: (on) => `Auto-pin P0: ${on ? 'ON' : 'OFF'}`,
    postsAutoPinOnButton: '📌 Auto-pin P0: ON',
    postsAutoPinOffButton: '📌 Auto-pin P0: OFF',
    postsRetentionLine: (rule) =>
      `Retention: ${rule.enabled ? 'on' : 'off'} — expired after ${rule.defaultDays}d (${rule.freeGameDays}d for free games).`,
    postsRetentionOnButton: '🧹 Retention: ON',
    postsRetentionOffButton: '🧹 Retention: OFF',
    postDetailTitle: 'Post',
    postDetailCategoryLabel: 'Category:',
    postDetailPublishedLabel: 'Published:',
    postDetailPinnedLabel: 'Pinned:',
    postDetailExpiredLabel: 'Expired:',
    postDetailPinButton: '📌 Pin',
    postDetailUnpinButton: '📍 Unpin',
    postDetailEditButton: '✏️ Edit',
    postDetailDeleteButton: '🗑️ Delete',
    deleteConfirmTitle: 'Delete this post?',
    deleteTooOldLine: 'Too old to delete — ask the owner to remove it.',
    deleteConfirmButton: '✅ Yes, delete',
    deleteCancelButton: '❌ Cancel',
    editPrompt: 'Send the new text for this post now (30 minutes).',
    aiSoulTitle: '🤖 AI & Soul',
    soulVersionLabel: 'Soul:',
    soulCurrent: 'current',
    soulPersonaLabel: 'Persona:',
    soulUnavailable: 'Soul is not available in this deployment.',
    aiGeminiRewriteLabel: 'Gemini (rewrite):',
    aiWorkersAiLabel: 'Workers AI (extraction):',
    aiImageLabel: 'Image generation:',
    aiFailoverLabel: 'Failover:',
    aiBackupTokenLabel: 'Backup token:',
    aiBackupConfigured: 'configured',
    aiBackupNotConfigured: 'not configured',
    aiReloadButton: '🔄 Reload',
    aiViewFullButton: '👁 View Full',
    testAiButton: '🧪 Test AI',
    settingsTitle: '⚙️ Settings',
    settingsGeneralHeader: 'General',
    settingsContentHeader: 'Content',
    settingsAiHeader: 'AI',
    settingsQualityHeader: 'Quality',
    settingsModeCapEventLine: (mode, cap, eventOn) =>
      `Mode: ${mode} · Daily cap: ${formatDailyCap(cap)} · Event: ${eventOn ? 'on' : 'off'}`,
    settingsLanguageLine: (languageName) => `UI language: ${languageName}`,
    settingsFormLine: 'Render form: #4',
    settingsAiLine: (rewriteOn, imageOn) =>
      `Rewrite (Gemini Soul): ${rewriteOn === null ? '—' : rewriteOn ? 'ON' : 'OFF'} · Image generation: ${imageOn === null ? '—' : imageOn ? 'ON' : 'OFF'}`,
    settingsQualityLine: 'Fact-guard: strict (v1, digit folding)',
    statsTitle: '📊 Stats',
    statsTodayHeader: 'Today',
    statsTotalsHeader: 'Totals',
    statsAiHeader: 'AI today',
    statsWorkerHeader: 'Worker',
    statsTodayLine: (counted, cap, owner, queued, rejected) =>
      `📤 ${counted} of ${formatDailyCap(cap)} · 👤 ${owner} owner · 📅 ${queued} queued · 🚫 ${rejected} rejected`,
    statsLastPublishedLine: (relative) => `Last published: ${relative}`,
    statsLastPublishedNone: 'Last published: none yet',
    statsTotalsLine: (stories, drafts, claims, items) =>
      `Stories ${stories} · Drafts ${drafts} · Claims ${claims} · Items ${items}`,
    statsAiLine: (gemini, workersAi, images) =>
      `Gemini ${gemini} · Workers AI ${workersAi} · Images ${images}`,
    statsWorkerLine: (version, commit, schema) =>
      `${version ?? '—'} · ${commit ?? '—'} · schema ${schema === null ? '—' : String(schema)} · live`,
    adminsTitle: '👥 Admins',
    adminsEmpty: 'No admins yet.',
    adminsManageOffNote: 'Admin management is off — read-only.',
    adminsAddButton: '➕ Add Admin',
    adminsAddPointer: 'Use /admins add <ID> <role>.',
    adminsInactiveSuffix: ' · inactive',
    adminsYouSuffix: ' (You)',
    debugTitle: '🔍 Status',
    debugWorkerLine: (version, commit, schema) =>
      `Worker: ${version ?? '—'} · ${commit ?? '—'} · schema ${schema === null ? '—' : String(schema)}`,
    debugWebhookLine: 'Webhook: healthy',
    debugD1Line: (stories, drafts, items) =>
      `D1: stories ${stories} · drafts ${drafts} · items ${items}`,
    debugFlagsLine: (panelOn, failoverOn, imageOn) =>
      `Flags: panel ${panelOn ? 'ON' : 'OFF'} · failover ${failoverOn ? 'ON' : 'OFF'} · image ${imageOn ? 'ON' : 'OFF'}`,
    helpTitle: '❓ Help',
    helpSendPost: 'Send a post: write it in this chat.',
    helpApproveDrafts: 'Approve drafts: /menu drafts.',
    helpChangeMode: 'Change mode/cap: /menu schedule.',
    helpWindowLine: (cap) => `Window: 07:00–02:00 Tehran · Cap: ${formatDailyCap(cap)}.`,
    helpWebPanel: 'Web panel: Phase 3.',
    readyCancelButton: '❌ Cancel',
    readySendButton: '🚀 Send Now',
    readySentButton: '🚀 Sent',
    readyPublishButton: '✅ Publish',
    readyRejectButton: '❌ Reject',
    readyCancelledTitle: '🚫 Cancelled',
    readyRejectedTitle: '🚫 Rejected',
    readyPublishedTitle: '✅ Published',
    readyPublishedLine: (time, messageId, publicationId) =>
      `${time} · #${messageId} · ${publicationId}`,
    publishedLinkLabel: 'Post:',
    publishedFormatLabel: 'Format:',
    publishedFormatShort: 'Short news',
    publishedFormatMain: 'Main post',
    publishedPhotoLabel: 'Photo:',
    publishedPhotoYes: 'Yes',
    publishedPhotoNo: 'No',
    publishedTodayLabel: 'Today:',
    publishedWhyLabel: 'Why:',
    publishedWhyAuto: 'Auto — passed the auto gate',
    publishedWhyHuman: 'Human approval — approved by the owner',
    publishedWhyManual: 'Manual — published from the panel',
    callbackSaved: '✅ Saved',
    callbackUpdated: '✅ Updated',
    callbackAutoPostOn: '🟢 Auto-post ON',
    callbackAutoPostOff: '🔴 Auto-post OFF',
    callbackCapAuto: '🔄 Cap: AUTO',
    callbackDraftApproved: '✅ Approved',
    callbackRewritePending: '✍️ Soul rewrite running — the post publishes once it lands',
    callbackRewriteFailed: '❌ Soul rewrite failed — the draft needs review',
    callbackDraftRejected: '🚫 Rejected',
    callbackDraftNotReady: '⚠️ Not ready',
    callbackDraftNotFound: '⚠️ Not found',
    callbackReevaluateSaved: '✅ Saved',
    callbackReevaluateUnchanged: '⚠️ Unchanged',
    callbackTestAiUnavailable: '⚠️ Not available',
    callbackForceTickUnavailable: '⚠️ Not available',
    callbackForceTickDone: (bridged, enqueued, published) =>
      `✅ Tick done · ${bridged} bridged · ${enqueued} queued · ${published} published`,
    callbackTickFailed: '⚠️ Tick failed',
    callbackTestAiOk: (modelId, latencyMs) => `✅ AI OK — ${modelId} (${latencyMs}ms)`,
    callbackTestAiFailed: (reason) => `⚠️ AI failed — ${reason}`,
    callbackClearQueueDone: '✅ Cleared',
    callbackClearQueueEmpty: '✅ Empty',
    callbackPausedCannotApprove: '⚠️ Paused',
    callbackNoDestination: '⚠️ No destination',
    callbackEnqueueFailed: '⚠️ Queue refused',
    callbackReviewUnavailable: '⚠️ Unavailable',
    callbackInvalidToken: '⚠️ Invalid button',
    callbackPermissionDenied: '🚫 Denied',
    callbackNoChange: '⚠️ No change',
    callbackPostMgmtUnavailable: '⚠️ Unavailable',
    callbackPinned: '✅ Pinned',
    callbackUnpinned: '✅ Unpinned',
    callbackPinFailed: '⚠️ Pin failed',
    callbackNotPinned: '⚠️ Not pinned',
    callbackDeleted: '✅ Deleted',
    callbackDeleteFailed: '⚠️ Delete failed',
    callbackEditDone: '✅ Edited',
    callbackEditFailed: '⚠️ Edit failed',
    callbackEditFailedRetryable: '⚠️ Retry edit',
    callbackEditInvalidText: '⚠️ Invalid text',
    callbackNoChangeAutoPin: '⚠️ No change',
    callbackManualNoDrafts: '❌ No ready drafts',
    callbackManualNoItems: (provider) => `❌ No items from ${provider}`,
    callbackManualPublished: (provider) => `✅ ${provider} published!`,
    callbackManualQueued: '⚠️ Queued',
    callbackManualPreviewSent: '✅ Preview sent',
    callbackReadySent: '🚀 Sent',
    callbackReadyCancelled: '🚫 Cancelled',
    callbackReadyAlreadyProcessed: '⚠️ Already processed',
    callbackReadyCapReached: '⚠️ Cap reached',
    callbackReadySendFailed: '⚠️ Send failed',
    callbackReadySendUncertain: '⚠️ Send uncertain',
    callbackReadyNotFound: '⚠️ Not found',
    callbackReadyUnavailable: '⚠️ Unavailable',
    callbackProviderToggled: '✅ Saved',
  },
  fa: {
    helpMenuLine: '/menu — داشبورد مدیریت',
    permissionDenied: 'دسترسی رد شد: فقط مالک و سردبیر ارشد می‌توانند تنظیمات انتشار را عوض کنند.',
    capPermissionDenied: 'دسترسی رد شد: فقط مدیران ربات می‌توانند سقف روزانه را عوض کنند.',
    invalidUsage:
      'پارامتر نامعتبر است. کاربرد: /menu — /menu mode — /menu cap — /menu cap <number|auto> — /menu event — /menu schedule — /menu drafts — /menu posts — /menu manual — /menu providers — /menu ai — /menu settings — /menu stats — /menu admins — /menu debug — /menu help.',
    backButton: '← بازگشت',
    aiPresent: 'موجود',
    aiAbsent: 'ناموجود',
    aiFlagOn: 'روشن',
    aiFlagOff: 'خاموش',
    debugUnavailable: 'در دسترس نیست',
    startTitle: '👾 به پیکسل خوش آمدید!',
    startTagline: 'اخبار بازی با صدای سول برای @pixellores',
    startMenuLine: 'داشبورد را با /menu باز کن — همه‌چیز آنجاست.',
    languageButton: (languageName) => `🌐 زبان: ${languageName}`,
    openDashboardButton: '📋 بازکردن داشبورد',
    languageTitle: '🌐 زبان',
    languageCurrentLine: (languageName) => `زبان فعلی: ${languageName}`,
    languageEnglishButton: '🇬🇧 انگلیسی',
    languagePersianButton: '🇮🇷 فارسی',
    mainTitle: '👾 پیکسل — داشبورد',
    mainModeTodayLine: (mode, counted, cap) =>
      `حالت: ${mode} · امروز: ${counted} از ${formatDailyCap(cap)}`,
    mainSoulAiLine: (soulVersion, geminiOn, workersAiOn) =>
      `سول: ${soulVersion === null ? '—' : `v${soulVersion}`} · هوش مصنوعی: جمینای ${geminiOn === null ? '—' : geminiOn ? 'روشن' : 'خاموش'} · Workers AI ${workersAiOn === null ? '—' : workersAiOn ? 'روشن' : 'خاموش'}`,
    mainWorkerLine: (version, schema) =>
      `ورکر: ${version ?? '—'} · اسکیما ${schema === null ? '—' : String(schema)} · سالم`,
    mainChannelEditLine: 'ادیت چنل: همیشه روشن — ادیت‌ها در جای خود روی چنل اعمال می‌شوند',
    mainEventLine: 'ایونت روشن است — سقف برداشته شده است.',
    mainCapPendingLine: (cap, effectiveFrom) =>
      `سقف جدید از فردا: ${formatDailyCap(cap)} (${effectiveFrom})`,
    autoPostOnButton: '🟢 اتو پست: روشن',
    autoPostOffButton: '🔴 اتو پست: خاموش',
    publishingButton: '📅 انتشار',
    contentButton: '📝 محتوا',
    statusButton: '📊 وضعیت',
    siteButton: 'سایت',
    scheduleButton: '📅 زمان‌بندی',
    draftsButton: '📚 درفت‌ها و صف',
    postsButton: '📝 پست‌ها',
    aiButton: '🤖 هوش مصنوعی و سول',
    settingsButton: '⚙️ تنظیمات',
    statsButton: '📊 آمار',
    manualButton: '✍️ پست دستی',
    providersButton: '📡 منابع',
    debugButton: '🐛 دیباگ',
    refreshButton: '🔄 تازه‌سازی',
    helpButton: '❓ راهنما',
    approvalOnButton: '🟢 تأیید: روشن',
    approvalOffButton: '⚪ تأیید: خاموش',
    inboundApprovalOnButton: '🟢 تأیید پست‌های من: روشن',
    inboundApprovalOffButton: '⚪ تأیید پست‌های من: خاموش (مستقیم)',
    adminsButton: '👥 ادمین‌ها',
    approveButton: '✅ تایید',
    forceTickButton: '▶️ فورس تیک',
    capAutoButton: '🔄 خودکار',
    capAutoLabel: 'خودکار',
    modeTitle: 'حالت انتشار',
    modeCurrentMarker: '●',
    modeButton: 'حالت',
    capButton: 'سقف روزانه',
    eventButton: 'حالت ایونت',
    capTitle: 'سقف روزانه',
    capCurrentLabel: 'سقف امروز:',
    capTodayLabel: 'منتشرشدهٔ امروز:',
    capPendingLabel: 'سقف جدید از فردا:',
    capSetHint:
      'هر عددی: /menu cap 10 · بدون محدودیت: /menu cap auto — وقتی سقف تعیین شده باشد، پست‌ها در زمان‌های تصادفی در بازهٔ ۰۷:۰۰ تا ۰۲:۰۰ تهران پخش می‌شوند.',
    eventTitle: 'حالت ایونت',
    eventActiveLine: 'حالت ایونت روشن است — سقف روزانه برداشته شده است.',
    eventInactiveLine: 'حالت ایونت خاموش است.',
    eventEndsLine: 'با خاموش‌کردن دستی، بعد از ۶ ساعت، یا بعد از ۲ ساعت بدون P0 تازه تمام می‌شود.',
    eventOnButton: 'روشن‌کردن ایونت',
    eventOffButton: 'خاموش‌کردن ایونت',
    scheduleTitle: '📅 زمان‌بندی',
    schedulePostingLabel: 'انتشار:',
    schedulePostingOn: 'روشن (auto)',
    schedulePostingOff: 'خاموش (paused)',
    scheduleCapLabel: 'سقف روزانه:',
    scheduleWindowLabel: 'پنجره:',
    scheduleWindowValue: '۰۷:۰۰ تا ۰۲:۰۰ تهران',
    scheduleNextTickLabel: 'تیک بعدی پل:',
    scheduleNextTickValue: 'حدود ۵ دقیقه',
    schedulePauseButton: '⏸️ توقف انتشار',
    scheduleResumeButton: '▶️ ازسرگیری انتشار',
    scheduleCapButton: (cap) => `📊 سقف روزانه: ${formatDailyCap(cap)}`,
    scheduleForceTickButton: '▶️ فورس تیک',
    scheduleClearQueueButton: '🗑️ خالی‌کردن صف',
    scheduleTodayLine: (counted, cap) => `امروز: ${counted} از ${formatDailyCap(cap)}`,
    scheduleCountsLine: (published, queued, due, failed) =>
      `✅ ${published} · ⏳ ${queued} در صف · ⚠️ ${due} سررسید · ❌ ${failed}`,
    schedulePublishedLine: (time, headline) => `✅ ${time} — ${headline}`,
    clearQueueConfirmTitle: 'صف خالی شود؟',
    clearQueueCountLine: (count) => `${count} انتشار منتظر لغو می‌شود.`,
    clearQueueConfirmButton: '✅ بله، خالی کن',
    clearQueueCancelButton: '❌ لغو',
    draftsTitle: '📚 درفت‌ها و صف',
    draftsEmpty: 'درفت آماده‌ای نیست.',
    draftsCountsLine: (c) =>
      `آماده ${c.ready} · تأییدشده ${c.approved} · نیازمند تأیید ${c.approvalRequired} · ردشده ${c.rejected} · در صف ${c.queued}`,
    draftDetailTitle: 'درفت',
    draftDetailGateLabel: 'فکت‌گارد:',
    draftDetailFindingsLabel: 'یافته',
    draftDetailApproveButton: '✅ تأیید',
    draftDetailPublishButton: '✅ انتشار',
    draftDetailRejectButton: '❌ رد',
    draftDetailReevaluateButton: '🔄 ارزیابی دوباره',
    manualTitle: '✍️ پست دستی',
    manualSubtitle:
      'تازه‌ترین درفت آماده همین حالا منتشر می‌شود. منبع دوباره خوانده نمی‌شود و پایپ‌لاین اجرا نمی‌شود.',
    manualByProviderLabel: '─── بر اساس منبع ───',
    manualByCategoryLabel: '─── بر اساس دسته ───',
    manualProviderButton: (name, items, ready) => `📰 ${name} — ${items} آیتم · ${ready} آماده`,
    manualCategoryButton: (category, ready) => `${category} — ${ready} آماده`,
    manualDryRunButton: '🧪 تست خشک',
    manualOrSendLine: 'یا فقط یک پست در همین چت بفرستید — همان پیش‌نمایش، همان دکمه‌ها.',
    manualReportTitle: (source) => `انتشار دستی — ${source}`,
    manualReportCategoryLabel: 'دسته:',
    manualReportSourceLabel: 'منبع:',
    manualReportMessageLabel: 'شناسهٔ پیام چنل:',
    manualReportContentLabel: 'شناسهٔ محتوا:',
    manualReportUrlLabel: 'لینک منبع:',
    manualReportHeadlineLabel: 'تیتر:',
    manualReportPublishedLabel: 'منتشرشده:',
    providersTitle: '📡 منابع',
    providersSourceLabel: '─── منابع خبری ───',
    providersAiLabel: 'سرویس‌های هوش مصنوعی',
    providersLaneLine: (lane, enabled, priority) =>
      `لین: ${lane} · فعال: ${enabled ? 'روشن' : 'خاموش'} · اولویت: ${priority}`,
    providersEnabledLabel: 'فعال:',
    providersPriorityLabel: 'اولویت:',
    providersItemsLine: (items, ready, published) =>
      `آیتم: ${items} · آماده: ${ready} · منتشرشده: ${published}`,
    providersNoItemsLine: (error) =>
      error === null
        ? 'آیتم: ۰ · آخرین خطا: (هیچ — هرگز واکشی نشده)'
        : `آیتم: ۰ · آخرین خطا: ${error}`,
    providersLastPollLine: (relative) => `آخرین نظرسنجی: ${relative}`,
    providersLastPollNever: 'آخرین نظرسنجی: هرگز',
    providersLastErrorLine: (error) => `آخرین خطا: ${error}`,
    providersNeverFetched: '(هیچ — هرگز واکشی نشده)',
    providersDisabledLine: (name) => `⛔ ${name} — غیرفعال`,
    providersToggleOnButton: (name) => `🟢 ${name}: روشن`,
    providersToggleOffButton: (name) => `🔴 ${name}: خاموش`,
    providersTestAllButton: '🧪 تست همهٔ منابع',
    providersHealthCheckButton: '🩺 بررسی سلامت همه',
    providersHealthLine: (healthy, total) => `🩺 ${healthy}/${total} سالم`,
    providersEmpty: 'منبعی پیکربندی نشده است.',
    postsTitle: '📝 پست‌ها',
    postsEmpty: 'هنوز پستی منتشر نشده است.',
    postsFilterAll: 'همه',
    postsFilterExpired: 'منقضی‌شده',
    postsAutoPinLine: (on) => `پین خودکار P0: ${on ? 'روشن' : 'خاموش'}`,
    postsAutoPinOnButton: '📌 پین خودکار P0: روشن',
    postsAutoPinOffButton: '📌 پین خودکار P0: خاموش',
    postsRetentionLine: (rule) =>
      `نگهداری: ${rule.enabled ? 'روشن' : 'خاموش'} — انقضا بعد از ${rule.defaultDays} روز (${rule.freeGameDays} روز برای بازی رایگان).`,
    postsRetentionOnButton: '🧹 نگهداری: روشن',
    postsRetentionOffButton: '🧹 نگهداری: خاموش',
    postDetailTitle: 'پست',
    postDetailCategoryLabel: 'دسته:',
    postDetailPublishedLabel: 'منتشرشده:',
    postDetailPinnedLabel: 'پین‌شده:',
    postDetailExpiredLabel: 'منقضی‌شده:',
    postDetailPinButton: '📌 پین',
    postDetailUnpinButton: '📍 آنپین',
    postDetailEditButton: '✏️ ادیت',
    postDetailDeleteButton: '🗑️ حذف',
    deleteConfirmTitle: 'این پست حذف شود؟',
    deleteTooOldLine: 'برای حذف خیلی قدیمی است — از مالک بخواهید خودش حذفش کند.',
    deleteConfirmButton: '✅ بله، حذف کن',
    deleteCancelButton: '❌ لغو',
    editPrompt: 'متن جدید این پست را همین حالا بفرستید (۳۰ دقیقه).',
    aiSoulTitle: '🤖 هوش مصنوعی و سول',
    soulVersionLabel: 'سول:',
    soulCurrent: 'فعلی',
    soulPersonaLabel: 'شخصیت:',
    soulUnavailable: 'سول در این استقرار در دسترس نیست.',
    aiGeminiRewriteLabel: 'جمینای (بازنویسی):',
    aiWorkersAiLabel: 'Workers AI (استخراج):',
    aiImageLabel: 'تولید تصویر:',
    aiFailoverLabel: 'فیل‌اور:',
    aiBackupTokenLabel: 'توکن پشتیبان:',
    aiBackupConfigured: 'پیکربندی شده',
    aiBackupNotConfigured: 'پیکربندی نشده',
    aiReloadButton: '🔄 بازخوانی',
    aiViewFullButton: '👁 نمایش کامل',
    testAiButton: '🧪 تست هوش مصنوعی',
    settingsTitle: '⚙️ تنظیمات',
    settingsGeneralHeader: 'عمومی',
    settingsContentHeader: 'محتوا',
    settingsAiHeader: 'هوش مصنوعی',
    settingsQualityHeader: 'کیفیت',
    settingsModeCapEventLine: (mode, cap, eventOn) =>
      `حالت: ${mode} · سقف روزانه: ${formatDailyCap(cap)} · ایونت: ${eventOn ? 'روشن' : 'خاموش'}`,
    settingsLanguageLine: (languageName) => `زبان رابط: ${languageName}`,
    settingsFormLine: 'فرم رندر: #۴',
    settingsAiLine: (rewriteOn, imageOn) =>
      `بازنویسی (سول جمینای): ${rewriteOn === null ? '—' : rewriteOn ? 'روشن' : 'خاموش'} · تولید تصویر: ${imageOn === null ? '—' : imageOn ? 'روشن' : 'خاموش'}`,
    settingsQualityLine: 'فکت‌گارد: سخت‌گیرانه (v1، تا کردن ارقام)',
    statsTitle: '📊 آمار',
    statsTodayHeader: 'امروز',
    statsTotalsHeader: 'مجموع',
    statsAiHeader: 'هوش مصنوعی امروز',
    statsWorkerHeader: 'ورکر',
    statsTodayLine: (counted, cap, owner, queued, rejected) =>
      `📤 ${counted} از ${formatDailyCap(cap)} · 👤 ${owner} مالک · 📅 ${queued} در صف · 🚫 ${rejected} ردشده`,
    statsLastPublishedLine: (relative) => `آخرین انتشار: ${relative}`,
    statsLastPublishedNone: 'آخرین انتشار: هنوز هیچ',
    statsTotalsLine: (stories, drafts, claims, items) =>
      `استوری ${stories} · درفت ${drafts} · ادعا ${claims} · آیتم ${items}`,
    statsAiLine: (gemini, workersAi, images) =>
      `جمینای ${gemini} · Workers AI ${workersAi} · تصویر ${images}`,
    statsWorkerLine: (version, commit, schema) =>
      `${version ?? '—'} · ${commit ?? '—'} · اسکیما ${schema === null ? '—' : String(schema)} · زنده`,
    adminsTitle: '👥 ادمین‌ها',
    adminsEmpty: 'هنوز ادمینی نیست.',
    adminsManageOffNote: 'مدیریت ادمین خاموش است — فقط‌خواندنی.',
    adminsAddButton: '➕ افزودن ادمین',
    adminsAddPointer: 'از /admins add <ID> <role> استفاده کنید.',
    adminsInactiveSuffix: ' · غیرفعال',
    adminsYouSuffix: ' (شما)',
    debugTitle: '🔍 وضعیت',
    debugWorkerLine: (version, commit, schema) =>
      `ورکر: ${version ?? '—'} · ${commit ?? '—'} · اسکیما ${schema === null ? '—' : String(schema)}`,
    debugWebhookLine: 'وب‌هوک: سالم',
    debugD1Line: (stories, drafts, items) =>
      `دیتابیس: استوری ${stories} · درفت ${drafts} · آیتم ${items}`,
    debugFlagsLine: (panelOn, failoverOn, imageOn) =>
      `فلگ‌ها: پنل ${panelOn ? 'روشن' : 'خاموش'} · فیل‌اور ${failoverOn ? 'روشن' : 'خاموش'} · تصویر ${imageOn ? 'روشن' : 'خاموش'}`,
    helpTitle: '❓ راهنما',
    helpSendPost: 'ارسال پست: در همین چت بنویسید.',
    helpApproveDrafts: 'تأیید درفت: /menu drafts.',
    helpChangeMode: 'تغییر حالت/سقف: /menu schedule.',
    helpWindowLine: (cap) => `پنجره: ۰۷:۰۰ تا ۰۲:۰۰ تهران · سقف: ${formatDailyCap(cap)}.`,
    helpWebPanel: 'پنل وب: فاز ۳.',
    readyCancelButton: '❌ لغو',
    readySendButton: '🚀 ارسال فوری',
    readySentButton: '🚀 ارسال شد',
    readyPublishButton: '✅ انتشار',
    readyRejectButton: '❌ رد',
    readyCancelledTitle: '🚫 لغو شد',
    readyRejectedTitle: '🚫 رد شد',
    readyPublishedTitle: '✅ منتشر شد',
    readyPublishedLine: (time, messageId, publicationId) =>
      `${time} · #${messageId} · ${publicationId}`,
    publishedLinkLabel: 'پست:',
    publishedFormatLabel: 'قالب:',
    publishedFormatShort: 'خبر کوتاه',
    publishedFormatMain: 'پست اصلی',
    publishedPhotoLabel: 'عکس:',
    publishedPhotoYes: 'بله',
    publishedPhotoNo: 'خیر',
    publishedTodayLabel: 'امروز:',
    publishedWhyLabel: 'دلیل:',
    publishedWhyAuto: 'خودکار — گذر از گیت خودکار',
    publishedWhyHuman: 'تایید انسانی — تایید شده توسط مالک',
    publishedWhyManual: 'دستی — منتشر شده از پنل',
    callbackSaved: '✅ ذخیره شد',
    callbackUpdated: '✅ به‌روز شد',
    callbackAutoPostOn: '🟢 اتو پست روشن',
    callbackAutoPostOff: '🔴 اتو پست خاموش',
    callbackCapAuto: '🔄 سقف: خودکار',
    callbackDraftApproved: '✅ تأیید شد',
    callbackRewritePending: '✍️ بازنویسی Soul در حال انجام است — پست بعد از آن منتشر می‌شود',
    callbackRewriteFailed: '❌ بازنویسی Soul ناموفق بود — پیش‌نویس نیاز به بازبینی دارد',
    callbackDraftRejected: '🚫 رد شد',
    callbackDraftNotReady: '⚠️ آماده نیست',
    callbackDraftNotFound: '⚠️ پیدا نشد',
    callbackReevaluateSaved: '✅ ذخیره شد',
    callbackReevaluateUnchanged: '⚠️ بدون تغییر',
    callbackTestAiUnavailable: '⚠️ در دسترس نیست',
    callbackForceTickUnavailable: '⚠️ در دسترس نیست',
    callbackForceTickDone: (bridged, enqueued, published) =>
      `✅ تیک انجام شد · ${bridged} بریج · ${enqueued} در صف · ${published} منتشر`,
    callbackTickFailed: '⚠️ تیک ناموفق',
    callbackTestAiOk: (modelId, latencyMs) => `✅ هوش مصنوعی سالم — ${modelId} (${latencyMs}ms)`,
    callbackTestAiFailed: (reason) => `⚠️ هوش مصنوعی ناموفق — ${reason}`,
    callbackClearQueueDone: '✅ خالی شد',
    callbackClearQueueEmpty: '✅ خالی است',
    callbackPausedCannotApprove: '⚠️ متوقف است',
    callbackNoDestination: '⚠️ مقصد نیست',
    callbackEnqueueFailed: '⚠️ صف رد کرد',
    callbackReviewUnavailable: '⚠️ در دسترس نیست',
    callbackInvalidToken: '⚠️ دکمه نامعتبر',
    callbackPermissionDenied: '🚫 دسترسی رد شد',
    callbackNoChange: '⚠️ بدون تغییر',
    callbackPostMgmtUnavailable: '⚠️ در دسترس نیست',
    callbackPinned: '✅ پین شد',
    callbackUnpinned: '✅ آنپین شد',
    callbackPinFailed: '⚠️ پین ناموفق',
    callbackNotPinned: '⚠️ پین نیست',
    callbackDeleted: '✅ حذف شد',
    callbackDeleteFailed: '⚠️ حذف ناموفق',
    callbackEditDone: '✅ ویرایش شد',
    callbackEditFailed: '⚠️ ویرایش ناموفق',
    callbackEditFailedRetryable: '⚠️ دوباره تلاش کن',
    callbackEditInvalidText: '⚠️ متن نامعتبر',
    callbackNoChangeAutoPin: '⚠️ بدون تغییر',
    callbackManualNoDrafts: '❌ درفت آماده‌ای نیست',
    callbackManualNoItems: (provider) => `❌ آیتمی از ${provider} نیست`,
    callbackManualPublished: (provider) => `✅ ${provider} منتشر شد!`,
    callbackManualQueued: '⚠️ در صف ماند',
    callbackManualPreviewSent: '✅ پیش‌نمایش رفت',
    callbackReadySent: '🚀 ارسال شد',
    callbackReadyCancelled: '🚫 لغو شد',
    callbackReadyAlreadyProcessed: '⚠️ پردازش شده',
    callbackReadyCapReached: '⚠️ سقف پر شد',
    callbackReadySendFailed: '⚠️ ارسال ناموفق',
    callbackReadySendUncertain: '⚠️ ارسال نامشخص',
    callbackReadyNotFound: '⚠️ پیدا نشد',
    callbackReadyUnavailable: '⚠️ در دسترس نیست',
    callbackProviderToggled: '✅ ذخیره شد',
  },
};
