# ADR-0105 — Final engineering: queue place, date-first backfill, closed gaps (Phase 74)

Status: implemented (app 1.70.0, schema 17, no migration, no R2).

## Japan delay — root cause (narrow D1 point reads, 2026-12-13)

Japan (`eddr_d94a60`, enqueued Dec 6 22:25 Tehran, P1/80, attempts 2
`photo_missing`) published Dec 7 05:00:53, attempt 3. The two
"unused" regen images were never Japan's: `media_usages` binds
`mda:22def6b7` to `eddr_decc753b` (published 01:45:48) and
`mda:957be9cf` to `eddr_a5f0e8aa` (02:15:49) — old generated rows had
`source_item_id NULL`, so timing misattributed them. Japan's recorded
`run_after` pushes (01:45:46, 02:15:48, 02:45:49) are exactly the
previous send + the 30m P1 gap: another row sent each tick and Japan
deferred on the gap, attempt restored. The structural flaw: queue
position was the MUTABLE `run_after` (due SQL + tick order), and a
deferral rewrites it to the future slot — any row enqueued (or never
deferred) with an earlier `run_after` jumps ahead, so a deferred row
can lose every tick. Per-tick `run_after` of the other rows is not
retained, so the exact tick-by-tick tie is unrecoverable; the
mechanism and the misattribution are proven. Fix: position is
priority, then (P1 source tiebreak in-tick), then oldest `created_at`;
`run_after` only gates due-ness. Regression test: deferred old row
beats a newer row with earlier `run_after`. Limit: the P1 source
tiebreak can still prefer a higher-trust source by design.

## Backfill / gaps verified

- og:image fetch order trusted feed order; now newest by the item's
  own parsed date (undated last, feed order ties, output unchanged),
  hard-tested with an oldest-first feed. Drain/selection/DLQ
  freshest-first tests already existed (ADR-0100).
- Event-relation breaker + per-provider refund, early budget
  warning/reserve: already in code (ai-policy-v2.3,
  `ai-budget-pressure.ts`, `ai-failover` tests); neurons settle to
  actual (ADR-0100), failures keep the estimate because CF bills
  them. No gap remains; the MEMORY line was stale.
- Resources/CPU: no new query/cron/fetch; due set stays index-bounded
  (sorting ≤ scan limit rows), date sort is ≤ feed cap. Quiet
  02:00–07:00 zero cron + code early-returns, bounded ticks,
  queue concurrency 1, neuron ceiling — unchanged. Clean-day proof
  is the Dec 15 check (Dec 14 UTC), not this phase's claim.

## No-AI draft path — formally dropped

Blueprint §7's deterministic template predates the binding rules:
Persian Soul post, Workers AI raw extraction only, Gemini Soul last,
raw never sent, substance/quote/grounding gates. A template cannot
translate or voice a post; it would either publish raw English
(violates the rules) or sit unpublishable. AI down = honest deferral
(breaker/budget), and the human admin-post/inbound path remains the
no-autonomous-AI route. Blueprint file untouched; this ADR supersedes
that line.

## Open decisions / failover / catalog

- OD-015 closed in code already: the bridge enqueues a rewrite for
  ANY gate-approved un-rewritten ready draft (stale retired first).
- OD-019 closed, delegated default: a generated image NEVER joins a
  real-photo album (regen is the photo-less subset only; no AI label
  rule stands).
- OD-010: the R2 machine-staged upload path has no production caller
  and R2 is owner-banned; live editorial hotlinks carry
  `attribution_required` + host (ADR-0068). Closed as moot unless a
  staged-media path is ever proposed again — then evidence first.
- OD-009 stays OPEN (owner): deleting provenance is his call.
  Storage was 18.3 MB on Dec 12 (500 MB cap); recommendation A
  (purge `raw_json` only) when storage actually matters.
- Backup failover verified read-only Dec 13: `AI_FAILOVER_ENABLED=
false`, no `BACKUP_WORKERS_AI_API_TOKEN` secret, no
  `BACKUP_CF_ACCOUNT_ID` var on pixel-preview. Not enabled without a
  correctly scoped token via the secure route. OpenRouter key absent.
- Entity catalog stays empty on purpose: story dedup is catalog-free
  (ADR-0102); no need shown.

## Preserved / blockers

AUTO unlimited, pacing/gaps (only queue position changed), quiet
hours, lanes, freshness/media/Soul/providers/panel, no AI label, no
manual channel post. Owner: OD-009, backup token, discussion group,
trailer lawful route, phone test after clean-day proof, inbound gate,
ADMIN_MANAGE, GamerPower attribution, @pixellort (low).
