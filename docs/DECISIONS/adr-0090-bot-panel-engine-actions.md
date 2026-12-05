# ADR-0090 — Wire the bot panel's Force tick + Test AI to the PR #59 seams; align web approveDraft with the bot in paused mode

- Status: Accepted
- Date: 2026-12-05
- Deciders: Nova (Pixel merge + deploy delegated 2026-11-22; architecture + choice delegated 2026-12-05 ~14:06 Tehran; owner order Dec 5 ~19:38 Tehran: "continue and fix everything, I'll do the full test when it's all OK")

## Context

PR #59 (ADR-0089) wired the site panel's four actions to the bot v2 engine seams, but the bot panel's own Force tick and Test AI buttons stayed honestly disabled — the design doc (§19.6/§19.7) always meant the bot buttons to light up too, and the owner asked about the panels on Dec 5 ~18:23. A second, smaller divergence surfaced in the same review: the web panel's `approveDraft` approves the draft AND enqueues a publication in paused mode (a publication that can never send), while the bot's `approveAndEnqueue` reads settings first and refuses with `paused`.

## Decision

1. **Bot Force tick / Test AI reuse the PR #59 seams as-is.** `runBridgeTick` (`src/application/publishing/bridge-tick.ts`) and `runTestAiProbe` (`src/application/ai/test-ai-probe.ts`) are called from the bot panel service with injected-seam defaults (`injectedBridgeTick ?? runBridgeTick`, `injectedTestAi ?? runTestAiProbe`) so unit/integration tests can mock them. `BridgeTickDeps.source` gains `'bot-panel'` (log names take the caller's prefix; the cron keeps `'cron'`, byte-identical). No seam is re-implemented.
2. **The bot panel service gains OPTIONAL engine deps** (`botApi`, `aiBinding`, `logger`, `rewriteEnabled`, `imageGeneration`, `bridgeTick`, `testAi`) following the existing OPTIONAL pattern: absent = the op answers honestly unavailable and runs nothing. The webhook wires them from the values it already builds (the same Bot API instance, `env.AI`, `ctx.logger`, `AI_GEMINI_REWRITE_ENABLED`, and the image service — now built once and shared with the webhook scheduler instead of twice). `panelEnabled` is hardcoded `true` (the service is only constructed when the panel gate is on); a missing destination answers `callbackNoDestination`.
3. **Same permission as the other engine actions.** Both ops require `publication.publish` (a reviewer gets `denied`, including Test AI — the probe spends AI budget). On success the screen re-renders with a counts/result toast (Force tick → Schedule, Test AI → AI screen), mirroring the `reload_ai` idiom; on a tick exception the answer is the failure toast without a re-render. Toasts stay under Telegram's 200-char callback-answer limit.
4. **Web approveDraft refuses in paused mode, like the bot.** `approveDraft` (`src/application/web-panel/web-panel-service.ts`) now reads settings BEFORE the fenced transition and returns `{kind:'paused'}` (new kind on `ApproveDraftOutcome`) when the mode is paused — no transition, no enqueue, no write. The web handler returns the outcome directly and the web UI already maps `paused` to its toast, so neither changes. `rejectDraft` / `cancelPublication` / the bot's approve are untouched.
5. **`test_all_sources` stays honestly disabled** (out of scope). The button labels drop "— not available" for Force tick / Test AI only. No migration, no schema change. Version bumps to 1.54.0.

## Consequences

- The bot panel's Force tick and Test AI buttons work; the site panel's four actions (PR #59) are unchanged.
- A web Approve tap in paused mode now fails honestly instead of creating a publication that can never send; the next Approve tap after flipping back to Auto works (the draft was never transitioned).
- The probe spends at most two tiny Workers AI calls per tap; it never writes breaker state and never consumes the daily draft allowance.
