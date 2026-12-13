# ADR-0099 — Editorial lanes replace binary topic filtering (Phase 68)

Status: implemented on PR #70, NOT deployed. Owner correction 2026-12-12:
half the screen items rejected by the bounded IGN filter are interesting and
should be shown; rebuild the filter system. Supersedes blanket film/TV and
entertainment-category rejection in ADR-0088/0098.

## Decision

One pure, pre-AI `classifyEditorial` decision is used by the shared drain/DLQ
funnel, enqueue boundary and bridge auto-gate (the bridge acts on hard
rejects; lane was decided from the stored source at intake). It returns
lane, 0-100 score, stable reason, hard/commerce flags and `requiresVideo`.

- `core_gaming`: explicit gaming or a gaming-provider item with no screen or
  reject signal; includes game reviews, trailers and free games.
- `industry`: sales figures, earnings, layoffs, acquisitions, closures and
  comparable games-business news.
- `geek_culture`: screen/anime only when a named game adaptation or major
  geek franchise has a major event (trailer/teaser, reveal/first look,
  release/premiere, major casting/director, renewal or record) and at least
  100 stored characters. Avengers and Sonic trailers are eligible.
- `reject`: commerce/deals/products/shopping, guides/walkthroughs, piracy
  downloads, NSFW, unsafe leaks, celebrity gossip, routine screen
  reviews/recaps/box office, books, unknown/low-interest screen and thin
  geek items. Signal/metadata-only, stale and duplicates remain owned by
  their existing SQL/freshness/near-dup gates.

Eligibility uses stored title, URL slug, categories and lead text only, so
boundaries agree. Score additionally uses real trust tier, photo, evidence
length, cross-outlet coverage already computed by the funnel, and freshness.
RSS views/comments do not exist and are never inferred. No AI call, query,
fetch or migration is added; ADR-0098 resource projections are unchanged.

Selection is gaming-first per pass, not a daily or total cap: geek culture
gets at most `floor(limit/4)` slots in a normal pass (2 of 10), gaming fills
the rest and unused geek slots, and a one-item pass stays gaming when
possible. Small passes may allow one geek item. Existing per-source
round-robin, provider, Exa, substance, fact, photo and timing gates remain.

## Trailer limitation

`requiresVideo` marks trailer/teaser subjects but is not persisted and does
not bypass any gate. Phase 69 still must provide a lawful video asset and
send-boundary enforcement; until then the existing pipeline may still send a
trailer story with photos, so this ADR does not claim the trailer-video rule
is live.

## Risks

Named-franchise lists need occasional additions. Ambiguous entertainment
without screen signals can still default to core; a major-franchise item with
a routine angle can pass if it also carries a major-event word. Live channel
mix and false positives/negatives must be checked after deploy.
