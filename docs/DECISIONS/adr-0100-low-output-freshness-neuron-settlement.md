# ADR-0100 — Low-output fix: freshness before spend, neuron settlement (Phase 69)

Status: implemented (app 1.65.0, schema 17, no migration). Immediate fix
jumping ahead of the trailer/media phase, which remains next. Amends
ADR-0083 (parking), ADR-0088 (selection order), ADR-0098 (neuron charge).

## Evidence (live, 2026-12-13)

v1.64.0 live 07:16 Tehran; 83 draft jobs 07:20–08:20; neuron budget
4,352/4,400 by 07:26:50; 7 of 8 drafts retired `stale_source_age`, only
msg 96 published by 11:49; 75 jobs parked until 00:05 next day; VGC
132/150 requests by 11:45. The neuron estimate ran ~3x actual.

## Root causes (in code)

1. Drain SQL and selection were OLDEST-first inside the 48h window
   (`editorial-store.ts`, `selection.ts`), so the morning backlog drafted
   48h-edge items first; the prepare-draft handler had NO freshness
   re-check before Exa/AI, so they crossed 48h and the bridge retired them.
2. ADR-0098 pre-charged neurons at chars/3 + FULL output bound + 20%,
   non-refundable, while the Workers AI adapter DISCARDED the reported
   `usage.neurons` ("provider extras ... are ignored").
3. Budget parking resumed at Tehran midnight + 5m (00:05), inside the
   night tail, and parked jobs were drafted stale the next day.
4. RSS og:image re-fetched the same imageless newest 8 article pages on
   every changed poll (1+8 requests/poll at 900s); a re-polled duplicate
   can never heal its photo (ADR-0095), so all of it was waste.

## Fix

- Freshest-first per source in drain SQL (4/source bound kept) and inside
  a trust tier in selection; round-robin and the 3-lane mix (<=2 geek per
  normal 10) unchanged. Drain window and a new handler gate share
  `DRAFT_MAX_AGE_MS` = 48h minus the DLQ's measured 60m pipeline margin:
  undated/edge/stale-parked items are terminal `editorial_stale_source`
  BEFORE Exa/AI. Exa still runs before final substance rejection for
  fresh items. Publishing pacing unchanged (no morning dump, no cap).
- Neuron settlement: the conservative pre-charge still gates every call
  against 4,400, then an answered call settles to provider-reported
  `usage.neurons`, else official rates on reported tokens. No reported
  usage (failures, deadlines) keeps the estimate — Cloudflare bills them.
  Text 4,400 + images 580 stays <50% of free; a settled actual above its
  estimate is charged honestly (the estimate is full-output +20%, so this
  is a tail case, and the next pre-charge sees it).
- Parking resumes 07:00 Tehran of the NEXT budget day
  (`msUntilNextBudgetResume`), never 00:05 and never the same budget day.
  Jobs already parked for 00:05 keep that run_after; the handler gate
  expires the stale ones without AI.
- RSS cursor carries bounded (120/feed) short hashes of imageless article
  URLs seen in a committed poll; og:image fetches only never-seen URLs.

## Preserved / risks

AUTO unlimited, capped spread, quiet 02:00–07:00 zero cron, Workers AI
drafts / Gemini Soul only, no invented signals, no manual channel post.
Unlimited drafting is still not time-paced: a large fresh backlog can
spend much of the day's AI budget early, but now on fresh items that can
publish, at actual neuron cost. Today's (Dec 13) already-charged estimate
row is not rewritten; natural proof is the next full day (posts spread,
stale spend zero, neuron row vs CF analytics, VGC requests ~polls+new).
