# ADR-0103 — Providers/content completion (Phase 72)

Status: implemented (app 1.68.0, schema 17, no migration).

## Audit (2026-12-13, one polite read-only request per public feed)

Enabled 7: Eurogamer/GameSpot/Gematsu/IGN/PS Blog/VGC/Xbox Wire.
Wire-first 8 gaps were DSOGaming, Epic, GamerPower, Esports Insider.
Tested 200+parsed+fresh: DSOGaming (10, mods/PC), Esports Insider (10,
full text+photos), Nintendo Life (25), TorrentFreak (19, full text),
ModDB headlines/news, ComicBook gaming. HLTV 403 — not wired, no retry
around a block. ComicBook (listicle/insider noise) and ModDB/itch
(thin devlogs, no fame signal; DSOGaming is the human fame filter)
stay off. VideoCardz never; SteamDB never scraped.

## Wired (code catalog, seed disabled, enabled in D1 after deploy)

DSOGaming 3600s/60, Esports Insider 3600s/40, Nintendo Life 1800s/100,
TorrentFreak 3600s/40 — all threshold 88, existing round-robin (one per
source before any second), provider filter (trust/photo/coverage/
evidence, no invented views/comments), Exa before substance rejection.
Per-provider host filters pre-AI: Nintendo Life `/news/` only; ESI
major/final/champion/record only, no qualifiers; TorrentFreak gaming
DRM/crack/emulator only; DSOGaming unofficial ports refused (rights
unclear). Humble Choice rejected as paid, never "free". Added load:
<= ~76 polls/day of <=25 items, conditional GET, indexed classification
— inside ADR-0098 <1M normal / <50% projection; neuron ceiling and
drain bounds unchanged, so AI spend cannot rise past the cap.

## Content lanes / honest blockers

- Mods: DSOGaming. Esports/Nintendo: above. Free games: RSS free-game
  news already passes (100% off/free is not commerce); no discount.
- Crack: full report only — report outlet + named DRM + named
  group/scene + status, else rejected pre-AI; download/torrent-link/
  magnet language hard-rejected, download links stripped at ingest,
  and the one owner-ordered source link renders (allowlisted
  DSOGaming/TorrentFreak only). Bare "torrent" in reporting no longer
  rejects. Limit: an excerpt missing group/DRM is refused even if the
  full article has it (Exa runs after intake).
- Epic: NOT registered. `freeGamesPromotions` has no official Epic
  documentation or terms (only third-party reverse-engineering);
  region/format cannot be resolved from a documented public source.
  Connector stays unregistered; no scraping.
- GamerPower: documented free API, but terms require an active
  attribution hyperlink wherever data is shown — conflicts with the
  owner's no-source-line rule, and it needs a new connector family.
  Owner call needed before wiring.
- Most-played/trending/watchlists: no lawful keyless route — Steam
  charts HTML is scraping, SteamDB banned, no Steam key; existing
  D1 has no chart data to derive watchlists from. Steam/GitHub
  watchlists stay empty, Reddit OAuth absent, Bluesky/IGDB
  signal/catalog-only, YouTube no lawful video path.
- Lore/tools/Farsi‌سازی/Iran angle/meme: no quality legal feed found in
  the catalog/research; owner/discussion-group input, not invented.
- OD-009/010/015/019 and entity catalog unchanged (owner/engineering).

## Preserved

AUTO unlimited, quiet 02:00-07:00 zero cron, 3 lanes <=2 geek/10,
freshness/neuron/media/trailer/Soul, no AI label, no manual post.
Natural proof pending: first posts from new sources + Dec 15 clean day.
