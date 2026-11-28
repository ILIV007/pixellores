# ADR-0085 — Admin panel v2 rebuild (bot): design §§2–17 + §19 seams

- Status: Accepted
- Date: 2026-11-28
- Deciders: coordinator (owner-ordered rebuild; design doc + §20 decisions already resolved)

## Context

The v1 bot panel (ADR-0075's combined panel) exists but is flag-disabled
(`ADMIN_PANEL_ENABLED=false`) and its copy/behaviour no longer matches the
v2 design (`pixel-panel-v2-design.md` §§0–22): the design specifies exact
terse copy for every screen, in-place navigation, and seven §19 seams
(READY-post sender, `publishOne`, tick publish report, stock-based manual
trigger, re-evaluation, providers toggle, force tick / Test AI honestly
disabled) that v1 never had. The site panel (PR #47) mirrors the DESIGN,
not in-progress bot code — the bot panel is rebuilt from the design doc.

The rebuild PR DELETES the v1 files by wholesale content replacement in
the same paths (`src/application/admin-panel/admin-panel-service.ts`,
`src/admin/panel-strings.ts`) — v1 code is fully gone, paths kept to avoid
import churn. The flag stays `false` in the rebuild PR; enabling is a
separate flag-flip PR.

## Decision

1. **In-place navigation.** Panel `reply` results on a callback edit the
   SAME message via `editMessageText` (text + buttons) when
   (chatId, messageId) are present; edit errors are swallowed with a warn
   log and the callback is still answered (toast) — the common failure is
   the no-op "message is not modified" (e.g. Refresh with no changes),
   which is exactly correct to swallow; a deleted-message case degrades
   to "tap does nothing, re-run /menu". Fallback to a fresh `sendSafely`
   only when no messageId exists. No `editMessageReplyMarkup` client
   method: every re-render changes text, so `editMessageText` suffices.
   Mutation callbacks return a re-rendered screen (`reply` + 1–3 word
   toast) for: set_mode, set_cap, set_event, toggle_bot,
   toggle_approval, provider toggle, set_auto_pin, set_retention, pin /
   unpin, delete confirm (posts list), clear queue (schedule). Draft
   approve/reject/reevaluate/test_ai stay answer-toasts. The client does
   NOT expose Telegram error descriptions, so "not modified" cannot be
   distinguished from other 400s — hence swallow-all with warn.
2. **Channel Edit is a status line only** ("Channel Edit: always on —
   edits update the channel in place"), NOT a toggle — no backing setting
   exists; a fake toggle would violate honesty. Main dashboard row 6 =
   Approval toggle only (§20.4 honest string supersedes design §3's
   row-6 Channel Edit toggle).
3. **Web Admin button omitted** — no public worker URL exists in env;
   shown only when the site panel is live and the URL is knowable to the
   worker.
4. **Manual trigger (§8/§19.4) is stock-based, not fresh-fetch**: pick
   the oldest ready draft of that provider/category (new store fns
   `findOldestReadyDraftBySource`, `findOldestReadyDraftByContentType`)
   → approve → enqueue `pub:manual:<draftId>` (priority 80) → `publishOne`
   immediately (auto) or READY preview (approval). Rationale: the
   editorial pipeline is async queue work (prepare+rewrite jobs with AI
   calls) and cannot complete inside a webhook callback; By Category
   already specifies the stock-based behaviour in the design. A
   fresh-fetch trigger job is follow-up work. The duplicate case is
   unreachable on the stock path (ready drafts have no publication;
   approve transition is fenced; race loser gets `⚠️ Already processed`).
   Manual report fields: Category, Source, Channel Message ID, Content
   ID, Source URL, Headline (+ time). AI Model / quality score / Tokens
   Used omitted — not durably recorded per draft. Dry run: one button,
   queue head (oldest ready draft overall) → rich preview to PV via the
   ready-post service, no publish, no queue.
5. **Approval-mode READY post = panel Draft Preview.** No proactive PV
   send in approval mode — the bridge never enqueues there, nothing
   exists to trigger it; the owner opens /menu drafts. Draft detail in
   approval mode shows ✅ Publish / ❌ Reject labels. Draft Publish in
   approval mode = enqueue + `publishOne` immediately (approval rows
   would otherwise sit: the scheduler send gate is off in approval
   mode; the claim protects against double-send).
6. **`publishOne` (§19.2) on the scheduler**: reuses
   `claimPublicationSafe` + draft read + status gate + freshness (shared
   `deadLetterIfStale`, also used by the scan loop) + `sendClaimed`;
   SKIPS the policy timing decision (owner-ordered immediate) but keeps
   the claim + the cap (inside `sendClaimed`, ADR-0084) + evidence heal.
   Returns `ScanDetail` + `channelMessageId` (from
   `listPublicationMessages` after sent/healed). Cap refusal maps to
   `deferred_policy` (`⚠️ Cap reached`); `failed_unconfirmed` →
   `⚠️ Send uncertain`; `retry_scheduled` → `⚠️ Queued`;
   `not_claimable`/`fence_rejected` → `⚠️ Already processed`. The
   scheduler's injected clock is the single time source (a direct
   `Date.now()` in the first draft broke fixed-clock tests and drifted
   from claim/send timestamps — fixed before handoff). Exported
   `PublicationScheduler = ReturnType<typeof createPublicationScheduler>`.
7. **One shared transport adapter**: `createBotApiPublicationTransport`
   (scheduler.ts) replaces the cron's ~50-line inline adapter and serves
   the webhook's panel scheduler too. The media split (https URL vs bare
   file_id) is the CLIENT's own contract, carried over verbatim from the
   cron's inline adapter — the first draft split on a `file_id:` prefix,
   which was wrong; the cron adapter is the reference. The adapter's
   `sendMediaGroupRich` items are the client's shape
   (`TelegramMediaGroupItemInput`), not the scheduler's bare `media`
   string — the interface initially declared the scheduler shape and the
   typecheck caught the mismatch.
8. **READY-post sender (§19.1)**: new module
   `src/application/admin-panel/ready-post-service.ts`; the cron calls it
   after the bridge for THIS pass's newly-created publication ids only
   (bridge report gains `enqueuedPublications: [{publicationId,
draftId}]`) — at-most-once attempt, no retry, no new tables; failure
   = logged warn, the post still publishes on the tick. Gated on the
   panel flag. Header prepended to the rendered envelope (entities
   shifted by header UTF-16 length, re-validated via
   `createRichTextEnvelope`); on validation failure (4096 overflow) the
   fallback is two messages (header plain, then post with buttons).
   Tokens: `ready_send_now` / `ready_cancel` panel ops, owner-bound,
   10-min TTL. Auto keyboard: ❌ Cancel / 🚀 Send Now; approval
   keyboard: ✅ Publish / ❌ Reject — the first draft of the service
   labelled the second button ❌ Cancel in both modes while the
   `readyRejectButton` string sat unused; fixed to ❌ Reject in approval
   mode (the READY Cancel op's edit title was already
   `🚫 Rejected` there). The panel tokens live in extracted
   `panel-tokens.ts` so the READY sender (cron + webhook) can mint the
   same owner-bound tokens without constructing the panel service;
   contract unchanged (admin_action_tokens row, `dashboard.view`, target
   `panel`, 10-min TTL, owner row ensured first).
9. **READY Send Now / Cancel semantics**: Send Now → `publishOne` via
   the shared path; success = edit READY message into the compact
   report (`✅ Published` + HH:MM + #msgId + publicationId) + disabled
   `🚀 Sent` button (fresh no-op token answering
   `⚠️ Already processed`) + toast `🚀 Sent`; failure → toast only
   (`⚠️ Send failed` / `⚠️ Cap reached` / `⚠️ Send uncertain`), the
   message stays live. Cancel → `cancelPublicationById`, edit message
   header to `🚫 Cancelled` + disabled button, toast `🚫 Cancelled`.
10. **Tick publish report (§7)**: the cron sends one compact
    `✅ Published` report to the owner PV per row THIS scan actually
    sent (heals excluded — already published earlier). Best-effort: a
    failed report never fails the scan. Gated on the panel flag.
11. **Webhook wiring**: the webhook builds a second scheduler handle
    (SAME factory, SAME transport adapter, SAME media ledger and image
    service as the cron) with `sendGate: {enabled: false}` — `publishOne`
    only; the scan is never called from the webhook, so no tick can fire
    from a callback. The ready-post service and the fenced
    `setUiLanguage` closure (ADR-0035 store) are built there too; all
    three are wired ONLY while the panel flag is ON (and, for the
    scheduler/ready-post, a target channel + Bot API client exist) —
    otherwise the panel's publish ops answer honestly that publishing is
    unavailable and write nothing.
12. **Re-evaluate (§6) is REAL now**: wired to
    `reevaluateDraftFactGuard` (updated → `✅ Saved`;
    unchanged/not_applicable/skipped/concurrent_change →
    `⚠️ Unchanged`); permission `draft.approve`.
13. **Providers screen (§10)**: reuses `listProvidersWithHealth`
    (joined items/ready/published counts) + `setSourceEnabled`
    (owner+chief_editor via the panel mutation gate). Healthy =
    `itemsTotal > 0 || lastSuccessAt !== null`; ❌ when enabled &&
    itemsTotal===0 OR consecutiveFailures>0; ⛔ disabled. Health Check
    All toast `🩺 {n}/{m} healthy` (enabled providers only). Test All
    Sources honestly disabled (no per-source probe engine). Lane-label
    rows (`─── … ───`) are show-screen buttons (re-render the same
    screen), not dead buttons. AI provider toggles are display-only.
14. **Schedule screen (§5)**: counts line
    `✅ {counted} · ⏳ {waiting} · ⚠️ {due} · ❌ {failed}` (waiting =
    pending+retry_wait via `countPublicationsByStatus`; due =
    `countDuePublications`; failed = status failed). Today's published
    latest 5 via new store fn `listTodayPublished` (publications→drafts
    join, `tehranDayStartMs` filter) + headline,
    `✅ HH:MM — {headline 40}`. Cap picker marks the current with ✓.
    Force tick button `▶️ Force tick — not available`, toast
    `⚠️ Not available` (tick composition lives in cron.ts, no callable
    seam; follow-up, not smuggled in). Test AI button
    `🧪 Test AI — not available`, toast `⚠️ Not available`.
15. **`/start` rebuilt**: new `panel_start` router action → panel
    service `start()` (Fredy welcome + Language + Open Dashboard
    buttons), gated on panel flag + authorized + private + fresh; flag
    OFF keeps the exact legacy 3-liner. `setMyCommands` NOT built (no
    existing registration path). Language picker = new message
    (`asNewMessage`), en/fa buttons + Back, toast `✅ Saved`;
    `set_language` uses the callback message (date, message_id) as the
    ADR-0035 fence — `updateId` + `messageDateMs` + `messageId` are
    threaded router action → ingress → `handleCallback` `callbackMeta`;
    missing meta → honest fallback (re-render the picker).
16. **New commands** `/providers`, `/stats`, `/health` (design §2
    /start) → `panel_screen` actions (providers/stats/debug), same gates
    as /menu, no-arg only. `/help` rebuilt as a flat list + role line
    (`🎫 Your role: …` / `🎫 You are not an admin.`), answering ANYONE
    (the `/menu` line stays gated to authorized admins).
17. **Debug screen (§16)**: the "Last tick / bridge enqueued" line is
    omitted — no durable tick ledger exists (follow-up: cron writes
    `bridge.last_tick`). Webhook line = "Webhook: healthy" only (no "0
    pending" — no source for the number).
18. **Event screen**: KEPT (engine-backed, owner uses it for P0 events;
    the design has no copy for it) with v1 copy minus the hint line;
    reachable from Settings. Main shows the event line ONLY when active.
19. **Posts screen**: v1 filter + retention line kept; the auto-pin
    state line is added to the text (so toggle re-renders change text).
    Delete confirm: post age > 48h → "Too old to delete — ask the owner
    to remove it." + Cancel only.
20. **Admins screen (§15)**: Add Admin button appears ONLY when
    `ADMIN_MANAGE_ENABLED` is on; tapping it replies with the pointer
    "Use /admins add <ID> <role>." (full inline add flow is a slice-2
    follow-up). Owner row shows "Iliya" (from ownerTelegramId), others
    show the numeric id, "(You)" for the viewer, " · inactive" for
    non-active rows.
21. **AI & Soul (§12)**: Reload (re-render + toast `✅ Updated`) and
    View Full (full Soul text as a new message + Back) added.
22. **Manual screen drops** v1's pending-inbound list + recent owner
    posts (design §8 replaces the screen; inbound approvals arrive as PV
    messages with their own buttons). **Draft detail Preview**: the
    detail screen IS the preview (review render); no separate Preview
    button (it would re-render identical text).
23. **Panel service result kinds**: `reply` gains optional
    `asNewMessage?: boolean` and `toast?: string`; new kind
    `ready_post` (`{publicationId, draftId, dryRun?}`) mediated by the
    ingress via the injected `readyPost` service (the panel service stays
    pure-return; the ingress owns delivery). Panel service gains optional
    deps: `publisher?: PublicationScheduler`,
    `setUiLanguage?` (fenced save closure). Ready-post service takes
    `strings` per call, not at construction — the service is built once
    but the owner's UI language varies per call.
24. **Toasts re-tersed to 1–3 words** throughout (mode/cap/event/
    approval/auto-pin/retention → `✅ Saved`; bot toggle →
    `🟢 Bot ON` / `🔴 Bot OFF`; approve → `✅ Approved`; reject →
    `🚫 Rejected`; not ready → `⚠️ Not ready`; invalid →
    `⚠️ Invalid button`; denied → `🚫 Denied`; no change →
    `⚠️ No change`; cleared → `✅ Cleared`; empty queue → `✅ Empty`;
    pin → `✅ Pinned`; unpin → `✅ Unpinned`; deleted → `✅ Deleted`;
    edit done → `✅ Edited`).
25. **Presets stay [6, 12, 15, 18]** (ADR-0084), 6 first; the default cap
    in force remains 15 (`DEFAULT_DAILY_CAP`) until the owner sets one.

## Verification

- Full `npm run check` green (lint + format:check + typecheck + test +
  test:secrets + scan:secrets + build) — see the PR handoff for the
  exact result.
- Tests: v1 panel tests updated to the v2 contract (44 + 30 + 6),
  bridge `toEqual` expectations updated for `enqueuedPublications`
  (4 sites), 5 new `publishOne` tests in
  `publication-82-scheduler.test.ts`, 11 new tests in
  `admin-panel-ready-post.test.ts` (READY sender auto/approval/unknown/
  send-failure/dry-run, READY Send Now/Cancel ops incl. the unwired
  honest path, Providers list/toggle/empty). The typecheck caught the
  transport media-group shape mismatch, five v1 action-name references
  (`pinPost`/`unpinPost`/`startEdit`/`deleteRequest`/`deleteConfirm`
  vs the token map's `postPin`/`postUnpin`/`postEdit`/
  `postDeleteRequest`/`postDeleteConfirm`), and a missing `setAutoPin`
  token action — all fixed in source, not worked around in tests.
- The approval-mode ❌ Reject label and the `publishOne` injected-clock
  fixes were found by the new tests (RED first, then the source fix).

## Honest gaps (follow-ups, not in this PR)

- Force tick: no callable seam (tick composition lives in cron.ts).
  Button + toast are honestly disabled.
- Test AI: no per-source probe engine. Honestly disabled.
- Fresh-fetch manual trigger: the stock-based trigger ships; a
  fresh-fetch trigger job is follow-up work.
- Debug "Last tick / bridge enqueued": no durable tick ledger; follow-up
  is a cron-written `bridge.last_tick`.
- Full inline Add Admin flow: pointer only; slice-2 follow-up.
- `setMyCommands` registration: no existing path; not invented here.
- The cron READY sender + tick reports are wired but have no dedicated
  cron-level test (the cron entrypoint has no harness); covered at the
  service level (ready-post sender, `publishOne`) + live verification.
- `readyPublishedLine` exists twice under the same name: the strings
  function `(time, messageId, publicationId)` and the ready-post-service
  export `(strings, {nowMs, messageId, publicationId})` — same line,
  different call shapes; a rename is a tidy-up, not a fix.
- No migration, schema stays 13, app stays 1.49.0.
