# ADR-0106 — Neuron settlement + active 8B ID (Phase 75)

**Status:** Accepted (2026-12-13)
**Deciders:** Nova (Pixel delegated; owner order 2026-12-13)

## Evidence

Analytics 2026-12-13: `@cf/meta/llama-3.1-8b-instruct` 22 Worker calls,
0 tokens, 0 neurons; every draft fell through to the 70B. That ID is
deprecated and absent from the account catalog; the active
`-instruct-fast` ID answered the real draft prompt over REST in 2.9 s
(2,277 in / 404 out / 23.5 neurons). ADR-0100 settlement ran only on
`ok`, so each dead call kept its conservative pre-charge: the internal
ledger refilled to 4,333/4,400 within hours of an audited correction.

Quality audit of the same 11 drafts: 6/6 fact-guard rejections were one
sidebar `rumour` headline in whole-page direct-fetch boilerplate; 7/9
rejected drafts carried 1 claim because the prompt never asked for a
claim count. The 3 insufficient-claims calls were correct per the rules.

## Decision

- ai-policy-v2.6: primary `@cf/meta/llama-3.1-8b-instruct-fast` (both
  accounts), 70B alternate unchanged, Workers AI drafts / Gemini Soul.
- Every terminal path settles: reported use -> actual (including an
  empty answer, whose usage the adapter now carries); proven
  no-inference failures (call never started, model unavailable/retired
  incl. REST 410, auth, provider quota, image invalid prompt) release
  the pre-charge; timeouts and unclassified transients keep it, since
  the call may still have computed. One terminal settlement per
  attempt, atomic delta floored at 0 — no double refund. Caps unchanged
  (text 4,400 + images 580 < 50% of free).
- Direct-fetch enrichment prefers `<article>`/`<main>` and drops
  nav/header/footer/aside. Draft prompt v6 asks one distinct claim per
  summary beat (3-5 when supported). No gate or guard weakening.

App 1.71.0, schema 17, no migration. Stored contaminated drafts are
not rescued; clean-day natural proof stays the gate.
