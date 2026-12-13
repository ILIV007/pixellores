# ADR-0101 — Trailer video rule + genuine multi-photo (Phase 70)

Status: implemented (app 1.66.0, schema 17, no migration, no R2).
Closes the ADR-0099 trailer limitation for lawful assets.

## Gaps found

`requiresVideo` was computed and dropped; a video enclosure was treated
as a photo; article fetch ran only for imageless items and read only
og/twitter images; Exa's article image was discarded; cross-item photo
dedup was exact-URL (the ?w=640 duplicate could return via a second
item); one invalid photo killed a whole album with failed_hold.

## Fix

- Normalize persists `requiresVideo` (classifier subject only — a passing
  body mention never requires video) and `videoUrl` in raw_json. A video
  asset is ONLY a direct https .mp4 the source itself provides: feed
  enclosure/media:content (declared type video/mp4, declared size
  <=20 MB Telegram URL bound), body <video>/<source>, article
  og:video/twitter:player:stream/<video>. YouTube/googlevideo hosts,
  player pages and other containers are never assets; nothing is
  downloaded or scraped, no R2. Telegram fetches the URL in sendVideo
  under the client 10s timeout; oversized/unfetchable = proved hold.
- Enqueue boundary rejects `trailer_video_missing` before Exa/AI; the
  scheduler send boundary re-checks every reference (persisted verdict,
  else classifier for pre-Phase-70 rows) and dead-letters with that code
  instead of photo/text. With an asset it sends video + caption, ledger
  asset type video, file_id saved. Trailer article fetch shares the
  existing 8/feed/poll + seen-cache budget.
- Photos: feed media+body, og/twitter, structured JSON-LD gallery, Exa
  /contents image merged into raw_json; cap 4. Dedup = size/quality-
  normalized URL + long file-name identity across CDN hosts, applied
  within and across items. Album proved bad_request tries each photo
  alone (uncertain stops, never auto-resent).

## Preserved / blocker / risks

AUTO unlimited, pacing, quiet 02:00-07:00, lanes, Workers AI/Gemini
Soul, Exa before rejection, freshness/neuron fix, photo-less <=10%,
no AI label. One extra indexed reference read per send; no new cron,
fetch budget or D1 scan. BLOCKER: most gaming trailers are YouTube-only
embeds — those stories are now held, so output may drop until the owner
decides a lawful route (official direct-file sources / licensed host);
YouTube downloading stays out on ToS grounds. File-name dedup could
merge two distinct long same-named files (accepted, photo-safe).
Natural proof pending: distinct album + trailer video message ids.
