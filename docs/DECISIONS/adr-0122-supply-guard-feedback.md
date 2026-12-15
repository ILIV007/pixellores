# ADR-0122 — Supply is AI-invalid-bound, not provider-bound (Phase 91)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner 2026-12-15: how many providers are off and
sending nothing, READY is only a few)

Live D1 that midday: 21 source rows, 10 enabled and ALL polling clean
(0 failures), 11 disabled — Nintendo Life (403 from the Worker, no
proxy/bypass) and 10 never-wired blueprint placeholders (watchlists,
IGDB metadata, Reddit signals, ModDB, itch) with no connector supply to
switch on; GamerPower still waits on the owner's attribution call.
24 items fetched that day (IGN 17), 35 ready but only 1 rewritten:
12 rewrite-deferred, 13 fact-guard findings, 7 missing verdict, 2
unreadable, 1 insufficient claims. Both AI budgets were spent by
midday — Gemini 34/34 effective with 26 invalid of 34 charged
attempts, Workers AI neurons 4,237/4,400 with 8B 33 invalid vs 12
succeeded and 70B 13/14 — and 15 draft + 12 rewrite jobs parked to
the next Tehran morning. More providers cannot help a budget-bound
funnel, and no cap is raised blindly: the Dec 14 ledger read 4,239
against 5,067 Cloudflare neurons, so headroom is not proven.

The artificial waste fixed here: a guard-refused rewrite handed the
next Gemini model the SAME prompt blind, and ai_runs recorded only
`invalid_output`. The stable guard/parse code (and digit token) now
rides the next attempt's prompt and lands in ai_runs as
`invalid_output:<code>`. Same guards, same caps, same quality bars —
the ladder just stops repeating the identical mistake, and the next
clean day names its losses exactly. gemini-3.8-flash averaged 36.5s
with 0 successes that day; its deadline/unavailable attempts refund,
so it stays as the last leg until the coded data judges it.

App 1.87.0, schema 17, no migration, crons unchanged. Unproven: a
clean day under 50% neurons, provider diversity in-channel, Exa
rescue, trailer video/link natural proof.
