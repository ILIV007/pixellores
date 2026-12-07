# ADR-0097 — Phase 67: drain pacing, rumor-lens English tokens, scheduler owner-bucket counting, rewrite midnight deferral, OD-024 deferral recording

- Status: Accepted
- Date: 2026-12-07
- Deciders: coordinator (owner order Dec 7 ~10:15: "just continue and complete Pixel")

## Context

Phase 66 shipped v1.62.0 (PR #68) but left five known gaps, all confirmed
against live D1 on Dec 7:

1. **Morning starvation.** The overnight burst spent the whole drain share
   (8/8) by ~04:35, so news arriving later waited until midnight. Phase 66
   blamed the counter (`countPrepareDraftJobsCreatedToday` counting
   resurrection-created jobs) — live D1 disproves that theory: resurrection
   UPDATEs dead-lettered rows in place (it inserts nothing); the 8 jobs
   resurrected on Dec 7 were all rows created BEFORE Dec 7, and the 8 jobs
   created Dec 7 were all drain jobs with `resurrected_at_ms IS NULL`.
   The share is spent by THE DRAIN ITSELF, in the first tick(s) of the
   day — a flat daily budget with no pacing. Counting only drain-created
   jobs would be a no-op (8 → 8 on the live data) and is NOT done.
2. **Rumor-lens false positive.** The Ed Boon post (msg 34) was refused
   `rumor_marker_not_observed_in_evidence`: the claim (Persian) carries
   «شایعات» while the evidence (English RSS) carries "rumors" — the
   marker list was Persian-only, and matching was case-sensitive.
3. **PR #51 counting gap (ADR-0084 honest gap).** The scheduler's
   `recordPublicationCounted` counted EVERY scheduler send — including an
   approval-mode owner send — in the `daily_posts` counted bucket, so one
   owner post could push `counted` over the cap and defer autonomous rows
   until the reset.
4. **Rewrite midnight deferral clamped to 1h.** The rewrite handler's
   quota/budget-pressure path returns `retryAfterMs =
msUntilNextTehranMidnight` with the generic reason code
   `job_handler_retryable_error`; the engine honors a retryAfter floor
   past its 1h backoff cap ONLY for `job_budget_parked` (ADR-0083), so
   the midnight deferral was clamped to 1h and a denied rewrite re-ran
   hourly, burning its 10 attempts before the reset.
5. **OD-024 (open since Nov 28).** A deferral (category cap, guide lane,
   rewrite seam) wrote NOTHING to `draft_gate_evaluations`: the draft
   kept its eligible row (failures 0) and head-blocked the
   progress-ordered scan in a mixed pool.

## Decision

1. **Drain pacing.** `computeDailyDraftHeadroom` releases the drain share
   proportionally to the elapsed Tehran day: `pacedDrainCap =
ceil(drainShare × dayFraction)`, `drainAllowanceRemaining = max(0,
pacedDrainCap − createdToday)`. The first slot opens ~30 min into the
   day; half the share is available by noon; the full share by midnight.
   The resurrection share is NOT paced (recovery of <47h items must not
   wait). The 47h freshness gate, the AUTO cap, and the split itself are
   untouched. (A side effect the owner already asked for: pacing the
   drain also spreads publishing through the day instead of the overnight
   flood.)
2. **Rumor lens.** `FACT_GUARD_RUMOR_MARKERS` gains the English tokens
   `rumor` (covers rumor/rumors/rumored) and `rumour` (UK spelling).
   `markersIn` lowercases the haystack before matching (the normalization
   does not lowercase; Persian has no case, so this is a no-op for it).
   The report version stays 1 (ADR-0066: bumping would strand stored v1
   reports).
3. **Owner-bucket counting.** The scheduler's `recordPublicationCounted`
   routes approval-mode rows to `recordOwnerPublication` (the separate
   `daily_posts_owner` bucket); autonomous rows keep the existing rule
   (P0 increments only the bypass counter).
4. **Midnight deferral.** The rewrite handler's quota/budget-pressure
   path returns reason code `job_budget_parked` (the same code the
   prepare-draft budget park already uses) — the engine then honors the
   midnight floor whole.
5. **OD-024.** Migration 0016 (schema 15 → 16) widens the
   `draft_gate_evaluations.last_outcome` CHECK with `deferred`; the
   `recordGateEvaluation` UPSERT counts a deferral as a failure (+1);
   the bridge records every deferral distinctly at its three sites
   (`category_share_cap`, `guide_lane`, `rewrite_deferred`). The scan
   needs NO change — it already orders by `consecutive_failures ASC`, so
   repeatedly-deferred drafts sink below unevaluated ones.

## Amendment — Dec 7 ~11:50 owner correction (SUPERSEDES the Dec 6 AUTO-cap design)

Owner order, verbatim in substance: publishing stays on AUTO; the number
of posts is VARIABLE AND FREE — THERE IS NO LIMIT IN AUTO MODE. A cap
exists ONLY if an admin sets one from inside the bot. WHEN a cap is set,
posts must be SPREAD THROUGH THE DAY at RANDOM times across the whole
posting window — never back-to-back until the quota is spent. The cap is
a FREE-FORM choice: the admins pick any number, NOT a preset amount
(Dec 7 ~11:51 refinement).

What changed:

5. **AUTO = no limit.** `effectiveDailyCap` returns Infinity while
   `auto` is on; the publish gate never returns `cap_reached` in AUTO
   mode and the cron's `refreshAutoCap` returns Infinity (no daily
   recompute, no write, no audit). The draft allowance becomes
   unbounded in AUTO mode (bounded by the Workers AI budget headroom
   and the quality gates, not a count). The Dec 6 `[6, 12]` auto cap
   (`computeAutoCap`) is superseded and retained for back-compat only.
   The stored `autoCap`/`autoCapDate` fields are vestigial (kept so
   old rows still parse). `nextDailyCapRecord` never stores Infinity
   as `previousCap` (a switch from AUTO keeps the last fixed cap).
6. **Capped-day pacing.** When a FINITE cap is in force, the scheduler's
   send terminal waits for the next random slot: `dailyPublishSlots`
   derives `cap` sorted uniform-random instants across the 19h window
   (07:00–02:00 Tehran) from a seeded PRNG keyed by (window start,
   cap) — every tick agrees with NO storage; the k-th cap-consuming
   publication of the window takes slot k. A post before its slot
   defers with code `pacing_wait` on the same 10-minute re-evaluate
   as a cap refusal. P0 never waits; unlimited AUTO never paces.
   Slot generation is bounded at 256 (a free-form cap can be absurd;
   beyond that the AI budget binds first). The window count
   (`countPublishedSince`) mirrors `recordPublicationCounted` exactly
   (auto/safe_auto, not P0).
7. **Free-form cap, admin action.** `isValidDailyCap` is now any
   positive safe integer — no preset list, no clamp. The bot panel's
   preset buttons are gone; the cap screen tells the admin to type
   `/menu cap <n>` (or `/menu cap auto` to clear back to no-limit
   AUTO). The web panel's number input lost its `max="30"` clamp and
   gained an AUTO button. Setting/clearing the cap is an admin action:
   any bot admin except the read-only `viewer` may do it
   (`canSetDailyCap`); mode/event stay owner/chief_editor-only.
   Displays render unlimited as ∞ (`formatDailyCap`); the web API
   serializes it as null (JSON has no Infinity).

## Consequences (amendment)

- AUTO mode posts as much quality news as arrives; the count is no
  longer a throttle anywhere in the chain (gate, drain allowance).
- A capped day spreads its posts randomly across 07:00–02:00 instead
  of publishing them as soon as ready.
- An admin can set any cap number from the bot (`/menu cap 7`) or the
  web panel, and clear it the same way; editors/reviewers can do it
  too, not just the owner/chief_editor.
- Schema unchanged by the amendment (no new migration).
