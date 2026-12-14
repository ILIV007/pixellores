# ADR-0109 — Evidence: Exa band, fact-check, crack, store links (Phase 78)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner order 2026-12-14 11:13 Tehran, base v1.73.0)

## Decision

- #38 Exa uncertain band: evidence in [800,2000) chars tries the
  direct article fetch first, then cached Exa; enriched text is kept
  only on a +200-char gain; rich evidence (>=2000) is never fetched.
  Stable reason codes throughout. The per-draft Exa cap holds by
  construction (one bounded path per draft) — there is no spend
  counter, because KV has no compare-and-swap, so a counter could
  not be honest under concurrency.
- #39 Fact-check: up to 3 heavy claims checked, recorded in
  `checks[]`. A heavy-claim miss is a gate limitation label, not a
  hold: the bridge retires `requires_review` after 3 ticks, so a
  hold would delayed-reject grounded drafts.
- #5 Crack: a report-outlet crack item is deferred at intake and
  re-judged post-enrichment over full evidence; piracy / download /
  magnet language is terminal pre-AI; an incomplete report is
  terminal with zero AI.
- #52 Store links: allowlisted store hrefs from the fetched article
  block are kept in `raw_json.gamePageUrls`, capped at 4; rendering
  unchanged. Nintendo is not in the allowlist, so none are kept.

App 1.74.0, schema 17, no migration, no gate weakening. Natural
proof stays the gate.
