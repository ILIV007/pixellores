# ADR-0095 — og:image backfill newest-first (photo pipeline starvation fix)

**Status:** Accepted (2026-12-06, Phase 65)
**Deciders:** Nova (coordinator, owner standing grant 2026-12-05)
**Context:** ADR-0068 (og:image resolution bounds), ADR-0079 (cap 2 → 8,
ingest commit mints one media row per inserted imaged item), ADR-0086
§9 (og:image oldest-first "fair queue"), ADR-0088 amendment (DLQ
resurrection newest-first — the same starvation pattern, fixed the same
way). Photo-mandatory at send (ADR-0086 §5) and AI images OFF for news
(owner decision 2026-11-28) are untouched.

## Live evidence (Dec 6, 2026)

The Soul rewrite works — the Fareidolia draft (Gematsu, fresh 18:26)
got a Gemini Soul rewrite (news_rewrite succeeded 18:45:55, rewritten
conversational Soul voice, no repeated sentence). But it NEVER
published: publication `pub:auto:eddr_1165a448e26a568784ff4f88f3cd2b80`
is `dead_letter`, attempts 3/3, last_error `attempt_budget_spent` — all
3 attempts failed `photo_missing` (19:35, ~19:50, ~20:05). The Gematsu
RSS item carries NO image (raw_json has no image fields, zero
media_assets rows).

Measured the same evening, live:

- The Gematsu feed returns **20 items, ALL imageless in the RSS**
  (0 with an image field) — every Gematsu image must come from the
  per-poll og:image article fetch. The Fareidolia item is the FRESHEST
  in the feed (pubDate 10:15:14 UTC = 13:45:14 Tehran).
- `resolveOgImages` (`src/connectors/rss.ts`) iterates OLDEST-first
  within the poll window, cap 8 per feed per poll. With a 20-item
  all-imageless window the 8 oldest consume the cap; the 12 freshest —
  including any item that just arrived — get no fetch.
- The arrival poll is the ONLY chance an item gets an image: item ids
  are fresh UUIDs per poll attempt (`poll-handler.ts`), and the ingest
  commit mints media rows only for inserted items — a re-processed
  duplicate never mints a row, and its in-memory re-resolved imageUrl
  is discarded (raw_json is written only on insert). Send-time photo
  resolution reads the image URL from raw_json only, so an item
  committed imageless can never gain a photo later.
- Gematsu D1: 165 source_items, **150 imageless** — the accumulated
  backlog of this same starvation. Budget is NOT the cause
  (150/day, 94 used at 21:32, no last_error, 0 consecutive failures).

So a fresh item must win an article fetch on its arrival poll, and
oldest-first denied it: it had to wait for ~12 newer items (~12 h at
Gematsu's rate) to enter the oldest-8 — but drafting happens within
hours, and its 3 publication attempts all failed before that.
Photo-mandatory worked as designed (no text-only post went out); the
pipeline starved its own fresh item.

## Decision

### 1. og:image backfill newest-first

`resolveOgImages` iterates NEWEST-first (index 0 → end; the feed
arrives newer-first). The cap stays 8 per feed per poll; every other
behaviour is unchanged (fail-soft on fetch failure, budget denial
stops og:image for the poll, items commit with or without an image,
returned item order unchanged).

Why this is the complete fix for the observed failure: a fresh item is
at the front of the feed on its arrival poll, so it wins one of the 8
fetches immediately (Gematsu publishes ~1–2 items/hour — far under the
cap). A burst of >8 new imageless items in one poll leaves the excess
for the next changed poll, where they are still near the front.

Why this does not re-introduce msg 33 (the VGC Simpsons item starved
under the old freshest-first): that starvation happened under cap 2 —
only the 2 freshest items won a fetch per poll. With cap 8 the
freshest items all win on arrival. The oldest items in the window are
the ones that can safely wait: only fresh items can publish
(fresh-first drain, newest-first DLQ, 48h gate), and photo-mandatory
means an imageless old item simply never publishes — never a
photo-less post, as msg 33 was.

### 2. What is NOT built (deliberate)

No draft-time og:image fetch. It would add a new network fetch +
budget charge + D1 write to the draft path for a failure mode the
evidence does not show (no budget denials, no transport errors on
Gematsu). If an arrival-poll fetch ever fails transiently, the item
stays imageless — that is the documented residual below, and the
draft-time fetch is its named follow-up if live evidence ever shows
it. No new image system; the existing og:image fetch is reused.
AI image generation stays OFF.

## Residual (honest)

- An item whose arrival-poll article fetch fails (budget denial,
  transport throw, no og:image on the page, >8 new items in one poll)
  stays imageless — first-poll-only minting has no second chance.
  Follow-up if evidence shows it: fetch og:image at prepare-draft
  time for the item being drafted.
- The 150 already-committed imageless Gematsu items cannot gain
  images from polls (duplicate re-commit mints no row). Most are past
  drafting age; no backfill is attempted — they age out by design.
- The dead-letter Fareidolia publication stays dead-letter (no manual
  requeue/resurrection — the daily allowance is a designed guard).

## Tests

- New regression test (RED-first, failed on oldest-first): a 20-item
  all-imageless feed in the Gematsu shape — the freshest item gets its
  og:image on the arrival poll, the 8 freshest win the cap, the first
  article fetch is the freshest item's URL.
- The three order-pinning og:image tests flipped to newest-first
  (two-item fetch order, cap-8 budget, no-og:image article).
- No migration, schema stays 15.

**Version:** 1.59.0 (app), schema stays 15, no migration.
