# ADR-0092 — Phase 63: architecture correction (Gemini is the editor, never the draft fallback) + short news + AUTO daily cap + daily-operations menu + Auto-post toggle + Web App menu button

- Status: Accepted
- Date: 2026-12-06
- Deciders: Nova (Pixel merge + deploy delegated 2026-11-22; architecture + choice delegated 2026-12-05 ~14:06 Tehran; owner orders Dec 6 08:01 Tehran — 7 binding orders correcting Phase 62)

## Context

The owner reviewed Phase 62 (v1.55.0, PR #62) and corrected it in 7 orders:

1. **Architecture correction (most important).** Workers AI models are the agents that CREATE the texts; Gemini is the channel admin that EDITS the posts correctly and SENDS them. Gemini is NOT their fallback. Phase 62's fix (open Workers AI breaker → the ladder continues with Gemini drafting) is architecturally wrong and must be reverted. This matches the Nov 22 binding architecture (Workers AI = raw extraction/draft agents, Gemini = Soul rewrite/editor) — re-read in `~/MEMORY.md`'s Pixel bullet.
2. **Short news is wanted.** The ag2 gate refused 3 drafts on Dec 6 for `insufficient_summary` (source excerpts ~100 chars, too thin for a 100-word body).
3. **AUTO daily cap (default AUTO).** We have many providers for complete, fresh news from many places, so MORE posts per day is fine (as long as it is not too obvious/noisy). The total number of automatic posts must be AUTO: it adapts to how much fresh, substantive news there is (more news → more posts, less → fewer). DEFAULT = AUTO. The fixed cap 6 is superseded as the default.
4. **Panel control for the auto count.** The admin panel MUST let him change the number of automatic posts per day (a number, or AUTO).
5. **Web App menu button (bottom-left).** The site is STILL NOT added to the LEFT side of the bot keyboard. Phase 62 added a 🌐 Site inline button in /menu, but NOT the bot's persistent Menu Button (bottom-left, next to the message input). Set it via `setChatMenuButton` with a `web_app`.
6. **Menu = practical commands, not core settings.** The menu must surface the PRACTICAL, daily-use commands, NOT the bot's core settings that rarely change (e.g. Approve button, Manual post, posts-per-day count).
7. **Rename Bot On/Off → Auto-post On/Off.** The toggle controls AUTO-POSTING only; the bot itself stays ON because, besides auto-posting, it also does the AI-admin work.

Live D1 diagnosis (Dec 6 ~08:00–08:30 Tehran) for the drafting stall:

- `ai.circuit_breaker.workers-ai` = OPEN, **377 consecutive failures**, opened ~01:37 Dec 6. `ai.circuit_breaker.gemini` = closed, 0 failures.
- **Zero Workers AI `news_draft` ai_runs after Dec 5 04:46** (and 0 after v2.4 deployed Dec 5 14:10) — v2.4 (1024 tokens, 30 s per-attempt) has NEVER been exercised live by Workers AI drafting. Gemini `news_draft` runs succeed in 1.4–4.7 s (Dec 5 18:05, 18:40; Dec 6 00:25, 00:45) and created drafts. AI budgets Dec 6: gemini 5 requests, workers-ai 0; Dec 5: gemini 3, workers-ai 0 — Workers AI budget NOT exhausted (deadline attempts are refunded under charge-on-success), so budget is not the blocker.
- Root cause is NOT per-attempt slowness: qwen's 8–23 s `deadline_exceeded` times are wall-remainder times (the 60 s wall was consumed by gemma at 2048 tokens). The breaker opened Dec 5 ~04:44 on the OLD v2.2/v2.3 evidence and has never been probed since — no draft attempts after v2.4 deployed, so the half-open probe (15-min cooldown → single probe; success closes, failure re-opens) never ran. Policy v2.4 evidence: Nov 21 probe gemma 768 tokens → 16.5 s; 384 → 11.6 s; qwen 384 → 13.2 s; models max out whatever token budget they get. Dec 1–5: gemma at 2048 tokens hit the ~59.6 s wall; qwen attempts starved at 8–23 s by the already-consumed wall. v2.4: output 2048→1024, per-attempt deadline 30 s, wall stays 60 s. At 1024 tokens gemma should take ~22 s (under 30 s).
- Jobs Dec 6 (since 00:00 Tehran): `editorial.prepare_draft` 7 dead_letter (all `job_exhausted`, created 00:20 Dec 6, 3/3 attempts) + 3 succeeded (the 3 drafts). **Resurrected today: 10** (7 dead_letter, 3 succeeded). `countPrepareDraftJobsCreatedToday` excludes dead_letter, so createdToday = 0, resurrectedToday = 10, allowance 10 − 0 − 10 = **0** — the drain was skipped and fresh items got no draft job.
- The 6 recent drafts (Dec 5 18:06–Dec 6 00:46) are all `rejected` (Dec 5: stale; Dec 6: `insufficient_summary` — 3 drafts: Xbox gift guide, Lego PlayStation Kickstarter, Survival Machine on Xbox).

## Decision

### §1 — Ladder correction (amends ADR-0091 §5, restores ADR-0069 §6)

- `src/application/ai/ai-ladder.ts`: new optional gate `geminiAllowed?: boolean` (omitted = allowed). Gemini candidacy now requires `(gates.geminiAllowed?? true) && geminiEnabled && geminiKeyPresent && geminiPortPresent && geminiEligible`.
- `src/application/ai/draft-service.ts`: passes `geminiAllowed: false` — the draft ladder is Workers-AI-only (gemma → qwen → backup if wired). Gate 3 reverted: an open Workers AI breaker returns `{kind:'deferred', reason:'circuit_open', attempts:[]}` with ZERO calls, no Gemini fallback (ADR-0091's `ai.draft.circuit_open_fallback` log + filter removed). `classifyZeroCandidates` simplified to binding-missing / no_free_path; `classifyExhausted` lost the `geminiSkippedIneligible` branch.
- The REAL drafting fix is: revert the Gemini fallback (done here) + reset the stale breaker so v2.4 (1024 tokens, ~22 s expected for gemma) gets a live trial + split the allowance so recovery cannot starve fresh news (§4). The 48 h freshness gate and the ag2 quality bar are untouched. If the honest fix needs a deadline/budget change, it must be justified in a later ADR with live evidence — not silently loosened here.

### §2 — Short news (a separate, legitimate format)

- `src/domain/publishing/auto-gate.ts`: new verdict `eligible_short`; constants `AUTO_GATE_SHORT_MIN_CLAIMS = 1`, `AUTO_GATE_SHORT_MIN_SENTENCES = 1`, `AUTO_GATE_SHORT_MIN_WORDS = 15`, `AUTO_GATE_SHORT_MAX_WORDS = 99`. `meetsShortNewsBar` requires ≥1 grounded claim, ≥1 distinct fact, ≥1 sentence, 15–99 words. The short check runs at steps 7/8 (insufficient_claims / distinct-claims / insufficient_summary) BEFORE returning `requires_review`. The 99-word ceiling is load-bearing: a 1-claim draft with the 113-word LONG_SUMMARY stays `insufficient_claims` (thin main post, not a brief). The topic filter (step 6) runs BEFORE, so a discount brief is still `off_topic_discount`. No verdict required for short news.
- `src/application/publishing/auto-publish-bridge.ts`: the gate-passed path records `eligible_short` distinctly but rides the SAME rewrite + publish path (Gemini Soul rewrite still runs, photo rule still applies at send). `src/adapters/db/editorial-store.ts`: `GateEvaluationOutcome` gains `eligible_short`; `recordGateEvaluation` resets `consecutive_failures` to 0 for both eligible kinds.
- The 100–200-word bar for the main editorial posts is unchanged; short news is a separate format. Still real facts, still a photo, no discount/off-topic, quote only from a named source.

### §3 — AUTO daily cap (default AUTO)

- `src/domain/publishing/publishing-settings.ts`: `AUTO_CAP_FLOOR = 6`, `AUTO_CAP_CEILING = 12`, `computeAutoCap(freshCount)` = clamp(count, 6, 12). `DailyCapRecord` gains `auto: boolean`, `autoCap: number`, `autoCapDate: string`. `defaultDailyCapRecord()` is now `{cap:15, previousCap:15, changedTehranDate:'', auto:true, autoCap:6, autoCapDate:''}` — **DEFAULT = AUTO**. `effectiveDailyCap`: AUTO → stored `autoCap` for today (if `autoCapDate === tehranDate` and valid), else the fixed `cap` fallback; FIXED → old rule (change day keeps old cap, next day new cap). `nextDailyCapRecord` turns AUTO off (keeps autoCap/autoCapDate); new `nextAutoCapRecord` (switch to AUTO) and `refreshAutoCapRecord` (cron refresh, only autoCap/autoCapDate move).
- `src/adapters/db/publishing-settings-store.ts`: `parseCap` — auto fields OPTIONAL for old rows (live row predates them): absent `auto` = true (AUTO default), absent `autoCap` = floor 6. `setDailyCap` persists auto fields, and no-change now requires same number AND `auto === false`. New `setAutoCap` (switch to AUTO, with audit), `countFreshNewsItems` (COUNT of source_items published in last 48 h with `processing_status != 'rejected'` — the topic pre-filter already terminally rejected deal/entertainment rows), `refreshAutoCap` (idempotent once-per-day: no-op when AUTO off or today's autoCap already stored; else compute from fresh count + persist with audit, returns cap in force).
- `src/entrypoints/cron.ts`: `refreshAutoCap` runs FIRST (fail-closed, warn `cron.auto_cap_refresh_failed`, never blocks tick), then `computeDailyDraftHeadroom` with `allowance: effectiveCap + DAILY_DRAFT_ALLOWANCE_MARGIN` (so AUTO cap 12 funds 16 draft attempts; fixed 6 + 4 = 10 is the same rule, unchanged).
- The ceiling (12) is the flood guard: more news → more posts, but never more than 12/day. The floor (6) keeps the old minimum. The fixed `cap` is kept as the fallback and as the value restored when switching back to fixed.

### §4 — Allowance split (drain vs resurrection)

- `src/application/editorial/resurrect-dead-letters.ts`: `splitDraftAllowance(allowance)` — drain share = ceil(total/2), resurrection share = floor(total/2); with allowance 10: drain 5, resurrection 5. `DailyDraftHeadroom` now has `drainAllowanceRemaining`, `resurrectionAllowanceRemaining` (plus `allowanceRemaining` kept for logging), and `computeDailyDraftHeadroom` takes optional `allowance` (default `DAILY_DRAFT_ALLOWANCE` = 10). `resurrectDeadLetters` takes from the RESURRECTION share only; `allowanceRemainingAfter` = the DRAIN share (unchanged by resurrections); the skip-warn now logs both shares. `DAILY_DRAFT_ALLOWANCE_MARGIN = 4` added.
- This fixes the Dec 6 live failure: 10 resurrections consumed the whole allowance (10 − 0 − 10 = 0), so the drain was skipped and fresh items got no draft job. Recovery can no longer starve fresh news.

### §5 — Web App menu button (bottom-left)

- `src/adapters/telegram/bot-api-client.ts`: new `setChatMenuButton` / `getChatMenuButton` on `TelegramBotApiClient` (with `TelegramMenuButton`: `type: 'default' | 'commands' | 'web_app'`, optional `text`, optional `webAppUrl`). The menu button is set once via `setChatMenuButton` with `{type:'web_app', text:'🌐 Site', web_app:{url:'https://pixel-preview.pixellort.workers.dev/admin'}}` (no `chat_id` = default for all chats) and verified with `getChatMenuButton`. This is the persistent bottom-left Menu Button, distinct from the Phase 62 🌐 Site inline button in /menu (which stays).
- The menu button is a one-time bot configuration persisted by Telegram; if it is ever lost, re-run the one-time set call.

### §6 — Menu = daily operations (reorganizes Phase 62's grouped hub)

- `src/application/admin-panel/admin-panel-service.ts` (`renderMain`): top level is now DAILY OPERATIONS — [Auto-post toggle], [✅ Approve | 📝 Manual post], [📅 Cap: AUTO/6 | ▶️ Force tick], [🤖 Test AI | 🌐 Site (Web App)], [⚙️ Settings | 🔄 Refresh] — 8 callback buttons / 5 rows (Phase 62 discipline kept). The rarely-changed core settings (mode, providers, admins, event) live in the Settings submenu. One job per screen, unchanged.
- `src/admin/panel-strings.ts`: new `approveButton`, `forceTickButton`, `capAutoButton`, `capAutoLabel` (EN + FA).

### §7 — Auto-post On/Off (replaces Bot On/Off)

- `src/application/admin-panel/admin-panel-service.ts`: `toggleBot` replaced by `toggleAutoPost` (token `panel.toggle_auto_post`, payload `{op:'toggle_auto_post'}`). It toggles ONLY the auto-post switch (`readAutoPostEnabled` / `setAutoPostEnabled` on the new D1 key `publishing.auto_post`; absent/corrupt = true, ON is the default). The MODE is untouched — it lives in the Settings submenu (a core setting, rarely changed).
- `src/application/publishing/bridge-tick.ts`: for `source === 'cron'` only, reads the auto-post switch: if OFF, `effectiveMode = 'paused'` (log `auto_publish_skipped {reason:'auto_post_off'}`); manual Force tick (`web-panel` / `bot-panel`) still publishes. `bridgeReadyDrafts`, ready-post mode, sendGate, and `gateEnabled` all use `effectiveMode` (stored mode untouched).
- Turning auto-post OFF stops the scheduler's auto-publish but the bot stays ON: AI-admin work, manual posts, and the panel all keep working. Panel: `PanelState` gains `capAuto` and `autoPost` (loaded in `loadState` from `readPublishingSettings`).
- `src/admin/panel-strings.ts`: `botOnButton`/`botOffButton` replaced by `autoPostOnButton`/`autoPostOffButton` (EN: `🟢 Auto-post: ON` / `🔴 Auto-post: OFF`; FA: `🟢 اتو پست: روشن` / `🔴 اتو پست: خاموش`); callbacks `callbackBotOn`/`callbackBotOff` → `callbackAutoPostOn`/`callbackAutoPostOff`; new `callbackCapAuto`.

### §4 (panel) — Cap screen AUTO control

- `renderCap`: the AUTO button leads (marked ✅ when active), then the presets [6, 12, 15, 18]; the current line shows `AUTO` when auto, else the effective number. New `set_cap_auto` callback handler (token `panel.set_cap_auto`) calls `setAutoCap` with the floor (the cron refreshes it from the fresh-news count on the next tick), toast `callbackCapAuto`.
- Web panel: `setCap` accepts `'auto'` (calls `setAutoCap` with the floor, `effectiveFrom` = today); `SettingsData` gains `capAuto: boolean` (populated in `getSettings`). The web panel already shows the effective cap (which honors AUTO).

## Consequences

- Gemini never drafts again: the draft ladder is Workers-AI-only; Gemini's role is the Soul rewrite/editor stage only (as in the Nov 22 binding architecture). An open Workers AI breaker defers drafting with `circuit_open` and zero calls — the honest signal, not a silent fallback.
- The drafting stall is fixed at the root: the stale breaker (opened Dec 5 ~04:44 on v2.2/v2.3 evidence) is reset so v2.4 (1024 tokens, ~22 s expected for gemma) gets its first live trial, and the allowance split (§4) guarantees fresh items always get a drain share even on heavy resurrection days.
- Short news (15–99 words, ≥1 grounded claim) is a legitimate format; the 100–200-word main bar is unchanged.
- The daily cap is AUTO by default (6–12, from the fresh-news count in the last 48 h), changeable to a fixed number or back to AUTO from the bot panel (cap screen) and the web panel (`setCap: 'auto'`).
- The main menu is the daily-operations hub (Approve, Manual post, cap, Force tick, Test AI, Site, Auto-post toggle, Settings, Refresh); core settings live in the Settings submenu.
- The Auto-post toggle stops only auto-posting; the bot stays ON for AI-admin work, manual posts, and the panel.
- The site opens from the persistent bottom-left Menu Button (Web App) as well as from the /menu 🌐 Site inline button.

## Live evidence (to be filled at ship)

- Version: 1.56.0 (bump from 1.55.0), schema 15 (migration 0015:
  `draft_gate_evaluations.last_outcome` CHECK admits `eligible_short` —
  the table is recreated per the 0006 precedent; OD-024's migration
  renumbered 0015 → 0016).
- PR: (to be filled).
- Live verification: /version + /health + getChatMenuButton + publication proof (to be filled).
