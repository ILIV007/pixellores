# ADR-0114 — Article albums (Phase 83)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner order 2026-12-14 16:17 Tehran: start albums + video/links)

## Decision

- Source-article media first (2026-12-14 plan, approach A): one pure
  extractor over the article/main block the enrichment fetch already
  isolates, scoped per host for Xbox Wire, PlayStation Blog, Gematsu
  and VGC only. Hero (og:image) first, then body order, cap 4,
  src/data-src/largest srcset at/under ~1920w, gallery link wins over
  a sub-800 thumbnail. Other hosts keep their feed/og path unchanged.
- Reuse the enrichment fetch: a draft-selected item under 2 images
  sets `wantMedia`; rich evidence then gets ONE direct fetch only
  (album hosts only, never Exa, text never replaced). Media merges
  into raw_json before any AI call, stored hero first, cap 4; the
  existing scheduler album (caption first, 1024 trim) sends it. No
  schema, R2, cron, quota or send-path change.
- Filters: listicle/roundup/winners keep hero only; chrome regions
  (related/share/author/nav), logos/avatars/emoji/ads/box art/store
  badges/YouTube thumbnails/SVG/GIF, known width under 800 and
  clearly portrait never enter. Shared dedup gains WordPress size
  variants and resize params; the emoji-photo bug is fixed at the
  shared `isHttpImageUrl` root, so stored emoji URLs drop on read.
- Named limits: fixtures, not live pages; no pre-send URL probe (one
  bad URL can still collapse an album to the existing single-photo
  fallback); URL dedup cannot catch a renamed duplicate (no visual
  key on URL assets); story-merge hero order unchanged. Steam
  screenshots stay optional Phase 85 only if natural diversity is thin.

App 1.79.0, schema 17, no migration, crons/quiet hours unchanged.
Proof is a natural 2-4 distinct-screenshot post, eyeballed.
