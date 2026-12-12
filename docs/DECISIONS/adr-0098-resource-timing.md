# ADR-0098 — Resource budget + owner-window timing + providers (Phase 68)

Status: implemented (app 1.64.0, schema 17), NOT deployed. DO NOT MERGE until
the D1 daily reset and remote migration 0017 has been applied first
(Workers Builds auto-deploys merges). Provider findings are included below.
Supersedes the twp1 window GATE (twp1 remains the descriptive classifier),
the P1 quiet exemption, unknown-emoji fail-open, and uniform capped slots.

## Evidence (Cloudflare analytics, owner-supplied 2026-12-12)

D1 rows read: Dec 8 5.067M, 9 5.466M, 10 5.716M, 11 5.480M, 12 partial
(08:06 UTC) 5.570M — over the free 5M/day. Workers requests/KV tiny,
queues <2,258/day, D1 writes <24.4k/100k, storage 18.3MB. Workers AI
Dec 10: 8,674/10,000 neurons (86.7%). Tables are tiny (Dec 5 jobs >=6,095,
source_items 868, stories 198; media 191 on Nov 28) — this was repeated
full scans on the */5 cron (288 ticks/day, 32 idle statements), not volume:
two jobs allowance scans per tick even when unlimited (alone about
2 x 6,095 x 288 = 3.51M rows/day at Dec 5 size, growing), unindexed
media EXISTS/canonical URL, publications history/draft, drain order
mismatch, near-dup stories + entity N+1, gate finalize, history re-read
per due row, 60s stranded grace re-queueing in-flight work, and the
schema-16 ingestion lists omitting known_v16 (legacy poll path).

## Fix

- Migration 0017 indexes only (media source/status + canonical URL, jobs
  type/created/status + type/resurrected, publications status/published
  - draft, source_items drain order, stories evidence/seen, gate outcome).
    Schema 17; `hasPollOwnership` is the single capability test (v16 fixed).
- Unlimited AUTO skips allowance counts; Infinity*0 midnight NaN fixed.
  History once per tick (cleared after a send); stranded grace 15m;
  near-dup entities one query. Poll classification was NOT batched:
  its reads are unique-index point lookups plus the new media index, and
  the duplicated commit paths made batching the riskiest change for the
  smallest rows-read gain.
- Workers AI: estimated, NON-refundable neuron pre-charge (official CF
  rates, chars/3 input, full output bound, +20%) — text 4,400/day/account,
  images 580, total <=4,980 < 50% of free. Failed attempts keep their
  neuron charge because Cloudflare bills them. No post cap and no quality
  change; the tradeoff is volume deferring to tomorrow at the ceiling.
  No P0/manual neuron exemption: priority is known only after drafting,
  so an exemption cannot be honest at charge time.
- Timing: ONE owner window [07:00, 02:00) Tehran for P1/P2/P3; only a
  verified P0 (score >=90; the auto bridge never mints one) is exempt.
  P0 due = max(now, prev+gap). Unknown emoji = P2. First post jittered
  off 07:00. Backlog P2/P3 pacing, no count cap: Q due-waiting, R minutes
  left, Q<3 base gap, else G=clamp(R/(Q+4),25,75) minutes, deterministic
  +/-10% slot jitter, 25m floor; near-stale (>=36h source) keeps the base
  gap; carryover stays queued, never a window-end burst. Manual publishOne
  and event mode bypass pacing slots (cap/claim rules unchanged). Capped
  slots are stratified (one random slot per equal stratum).
- Selection round-robin: one per source in rank order before any second.

## Resource budget (projection, to verify live after ship)

| Resource               | Before (evidence) | After (projected bound)               | Free   |
| ---------------------- | ----------------- | ------------------------------------- | ------ |
| D1 rows read/day       | 5.07-5.72M        | normal <1M, busy <1.5M                | 5M     |
| Workers AI neurons/day | 8,674 (Dec 10)    | <=4,980 by construction               | 10,000 |
| D1 writes/day          | <24.4k            | unchanged +1 neuron row write/AI call | 100k   |
| Queues/day             | <2,258            | lower (15m stranded grace)            | 10k    |
| Workers requests, KV   | tiny              | unchanged                             | —      |

Projection arithmetic: idle tick is ~32 indexed statements returning
roughly <=200 rows total (about 58k/day); the heaviest recurring read is
published history, now once per tick with due rows and bounded by actual
published rows (~100 today, hard limit 512 + joins), so even due rows on
every tick stay well under 0.6M/day; polls/drafts/sends are bounded
per-item indexed work at tens of items/day. That leaves >70% headroom
normally. Index maintenance adds writes only on the indexed tables'
existing small write volume. Verify with CF analytics the day after ship;
if D1 reads exceed 2.5M, the next lever is cron statement reduction, not
a post cap.

## Quiet hours (owner order 2026-12-12: background fully off, resources ~0)

Before: the owner window gated only SENDING. The `*/5` cron still fired
60 ticks/night (02:00–06:55 Tehran), each running the whole chain
(~32 indexed idle statements, <=200 rows, plus due-source scheduling
<=10, dispatch <=25, DLQ resurrection, drain <=10, bridge <=5, scan
<=10), and the queue consumer fetched feeds and ran Workers AI/Exa/
Gemini drafting all night. Live old code was the same shape with the
unindexed scans and P1 allowed to send.

After: Cloudflare crons are UTC and Tehran is fixed UTC+03:30, so
wrangler declares `*/5` only inside [07:00, 02:00) Tehran as three
expressions (03:30–22:25 UTC; 3 of the Free plan's 5 account triggers,
dedicated account) — 228 ticks/day, ZERO cron invocations 02:00–07:00.
Defense in code: a quiet scheduled tick early-returns before engine
resolution (zero D1/KV/fetch/AI/queue), and the queue consumer checks
the clock per message and acks quiet deliveries with zero D1 — like the
ADR-0040 policy pause, only the queue reference drops; the durable row
is untouched (retry would burn the platform budget and could DLQ it).
Residual night consumption is only the delivery invocation of messages
already queued/retried before 02:00, each acked immediately, plus the
bounded tail of a pass that started at 01:55. On-demand HTTP (webhook,
panel, Force tick, Send Now, manual trigger, AI-admin) is NOT gated —
it consumes only when the owner acts; a queued rewrite job created
manually at night waits for 07:00 dispatch, and no background discovery
means a P0 cannot publish itself overnight (manual/Force tick still
can). Resume: 07:00 cron re-dispatches pending/retry_wait and
stranded-queued (15m grace) <=25/tick, reclaims expired leases, due
sources <=10 with current-time holds (no catch-up poll burst), drain
<=10 round-robin, and the existing first-post jitter + backlog pacing
prevent a morning dump. Freshness is 48h, so 5 quiet hours lose nothing
that was fresh at 02:00 except items already >43h old.

## Risks

- Neuron estimate is conservative (full output bound +20%): actual use
  will usually be below the charged estimate, so drafting may defer
  earlier than strictly necessary. Tune from live analytics, not guesses.
- Backlog Q counts due rows only; rows already deferred to future slots
  are not double-counted. P1 latency can now wait for 07:00 by design.
- Schema 17 must be applied remotely before/with the deploy that expects it.

## Providers (live audit 2026-12-12, same phase)

- RSS: `content:encoded`/Atom `content` wins when >80 chars longer than
  description/summary; description+encoded `<img>` and itch `imageurl`
  collected, media fields first, size/quality-normalized dedup (numeric
  width/w/height/h/quality/q only), at most 4. Categories (<=12) ride
  `raw_json` (no migration). Canonical URL slug + categories reach the
  topic filter at drain, DLQ and enqueue boundary (URL-only deals/e-bikes,
  deal/TV categories refused; sales figures still pass).
- Fresh drain SQL: `published_at >= now-48h` (undated can never pass the
  bridge freshness gate, so it no longer wastes AI or head-blocks),
  signal-only excluded, ROW_NUMBER bounded 4/source, then round-robin.
- `signal_only`/`never_publish` enforced in drain+DLQ SQL, enqueue
  boundary, and bridge (ready draft retired) — Reddit/Bluesky/IGDB cannot
  publish if enabled. None enabled here.
- Epic: productHome slug before bundle/addon mappings, keyImages +
  description; NOT registered (terms/region/format decision still open).
  GitHub titles repo-prefixed (watchlist still empty). Steam skips
  `is_external_url` press items (apps still unconfigured).
- Exa already ran before AI/substance for thin excerpts; threshold raised
  200 -> 800 chars (use even when uncertain, KV-cached, fail-soft). Thin
  low-trust items with no photo can still be held by provider filter before
  drafting — photo-mandatory, not a substance rejection.
- Poll intervals/budgets are owner-owned D1 fields (seed upsert never
  overwrites them) and blueprint is frozen, so no code change: on
  2026-12-13 after reset, set PS Blog/Xbox 300s -> 900-1800s (budget
  300 -> ~120) and consider Eurogamer 900s -> 1800s; verify enabled rows
  first with one narrow read.
- Provider arithmetic: worst case every RSS poll changed (conditional GET
  normally prevents this): PS/Xbox 288x10x2 + IGN 96x20 + Eurogamer 96x100
  - VGC/Gematsu/GameSpot ~96x60 + ModDB/itch small = roughly 25k items/day;
    indexed classification at ~4 rows/item = ~100k rows read, plus <=8
    og:image fetches/feed/poll charged to existing request budgets (no D1
    scan). Included in the <1M normal / <1.5M busy projection above.
- Remaining blockers: YouTube playlists/key + trailer video route, Reddit
  OAuth, Steam apps, GitHub repos, Epic registration decision, Bluesky/IGDB
  catalog-only, Nintendo dead, thin VGC/Gematsu/ModDB/itch bodies (Exa now
  covers <800 chars when a photo/trust passes).
