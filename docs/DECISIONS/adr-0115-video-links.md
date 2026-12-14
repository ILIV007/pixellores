# ADR-0115 — Direct video + article trailer links (Phase 84)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner orders 2026-12-14: albums + video/links; a clean YouTube link post is allowed)

## Decision

- Trailer subjects are no longer rejected at intake. The draft job's
  one direct article fetch (shared with Phase 83 album media, never
  Exa for rich evidence) may rescue, before any AI spend: a direct
  unsigned source MP4 (meta / article-block video / JSON-LD), probed
  by a one-byte range request on its own host — video/mp4 only, a
  declared total at or under Telegram's 20 MB by-URL bound, fail
  closed otherwise; or the article's own YouTube embed/watch/shorts
  link, normalized to a clean watch URL. Never searched, guessed,
  title-matched or downloaded; no HLS, signed players or age gates.
- Neither asset means permanent `trailer_video_missing` pre-AI, and
  the scheduler re-checks at the send boundary, cross-checking the
  document link against the source item's raw_json. The link renders
  deterministically as a Persian text_link («🎬 تماشای ویدیو»), no
  raw URL, no source line, before the postscript.
- PlayStation Blog direct MP4s are gameplay loops: stored separately
  as animation, unlabelled, never satisfying a trailer requirement,
  carrying a post only when it has under two source photos.
- Named limits: real direct trailer MP4 supply is near zero (2026-12-14
  live sample); fixtures, not live pages; a server that hides size or
  ignores Range fails closed to link/hold; video posts keep the
  existing caption path, no R2/schema/cron change.

App 1.80.0, schema 17, no migration, crons/quiet hours unchanged.
Proof is a natural trailer post (MP4 or article link), eyeballed.
