# ADR-0088 — DLQ resurrection + the deterministic intake funnel (resource efficiency as architecture)

- Status: Accepted (pending owner confirmation to apply — see §10; design decided by Nova under the Dec 5 owner order "انتخاب و معماری کامل پروژه با خودت")
- Date: 2026-12-05
- Deciders: Nova (Pixel merge + deploy delegated 2026-11-22; content decisions delegated 2026-11-28; architecture + choice delegated 2026-12-05 ~14:06 Tehran)

## Context

### The pipeline is dead and the backlog is stranded (live D1, 2026-12-05 ~14:30–15:00 Tehran)

- `editorial.prepare_draft`: **590 dead-lettered `job_exhausted`**, 198 succeeded (all Nov 21–30), zero pending. `source_items`: 590 `queued`, 198 processed, 80 rejected. The 590 queued items map exactly to the 590 dead-lettered jobs.
- **Fresh stranded: 183** (was 185 at ~13:30 — the 48h window slides; items age out every hour). Oldest fresh item was 47.98h old at measurement: minutes from expiry. ~407 stale, parked forever by the freshness rule.
- `ai_runs` Dec 1–4: 32/38/31/41 runs, **zero succeeded** — the dead pipeline burning attempts against the 60s wall. Dec 5: 1 run, 0 succeeded. Nov 30 (last live day): 38 runs, 5 succeeded.
- Live: version 1.49.0, commit a86a915 (PR #56, ADR-0087), schema 13, mode AUTO, cap 6/day, **0 posts since Nov 28** (channel silent 7 days). No new feed items since Dec 4 evening (press went quiet, not a Pixel bug).
- Today's AI budget (Tehran 2026-12-05): `workers-ai` 0/120 charged — a full fresh day. Gemini row absent (= 0/40).

### Why the pipeline died (ADR-0087, not repeated here)

Gemma hit `deadline_exceeded` at ~59.6s (policy v2.2's 2,048 output tokens) and the draft service returned immediately on ANY `deadline_exceeded` — no fallback ever ran. ADR-0087 shipped the fix (per-attempt 30s deadline, continue-on-deadline, 1,024 tokens, policy v2.4, 15-min deadline-retry spacing, gate-failure retirement + orphaned-eval reconciliation, proven live at the 14:00 tick). ADR-0087 did NOT resurrect the 590: re-enqueueing a dead-lettered item's job returns `existing` from `createJob` (UNIQUE `idempotency_key` on `(sourceItemId, snapshotHash)`), and the drain just marks the item `queued` again. The drain also scans `processing_status='new'` ONLY — the 590 sit at `queued` and are invisible to it.

### The owner order that frames this ADR (Dec 5 ~14:06 + ~14:09 Tehran, binding)

1. The choice AND the complete architecture are Nova's; build it properly, professionally, so the system stays perfect; posting must start.
2. Resource efficiency is an architectural requirement, not an optimization pass:
   - **Deterministic first, AI last.** Roughly half the items must be dropped by a cheap deterministic system before any AI call. The intake pre-filter (owner order (h), ADR-0086 §8) is the base; the funnel goes deeper.
   - **Top-only selection.** From each source and globally, only the TOP items go forward to drafting — ranked deterministically before AI, never everything ingested.
   - **KV / D1 / AI / subrequest budgets, architected properly.** Minimize KV reads/writes, minimize D1 queries, keep AI calls per draft minimal, respect the Workers 50-subrequest budget (the TradeAgent Dec 4 21:00 lesson).
   - **The resurrection respects the funnel.** Resurrecting the ~183 fresh items does NOT mean drafting all of them: deterministic filter + top-selection first, draft only the survivors. Pacing/budgeting accounts for the funnel's reduction.

## Decision

### 1. Durable DLQ resurrection (not a manual DB poke, not a one-off hack)

A new bounded cron pass, `resurrectDeadLetters` (`src/application/editorial/resurrect-dead-letters.ts`), runs inside the existing cron entrypoint, in the same `EDITORIAL_ENABLED` gate as the drain, **before** `reconcileDeadLetters` (so a row about to be resurrected never gets a pointless DLQ notification; the resurrection also sets `dlq_delivered_at`, marking the DLQ reference consumed-by-resurrection — resurrection takes precedence over DLQ notification for that row).

Candidate scan (one indexed query, `job-store.ts`): `editorial.prepare_draft` jobs where `status='dead_letter'` AND `last_error='job_exhausted'` AND `resurrect_count < DLQ_MAX_RESURRECTIONS` (2), joined to `source_items` on `aggregate_id` where `processing_status='queued'` AND `published_at` is within `FRESHNESS_MAX_AGE_MS` (48h, reused from `draft-freshness.ts`, never redefined), ordered by `published_at ASC` (oldest first = closest to expiry first), overscan LIMIT 25. The join rides `idx_jobs_aggregate (aggregate_type, aggregate_id, created_at)`; no new full-table scan.

Guarded resurrection (one D1 `batch()` of ≤3 statements, each individually fenced): `status dead_letter → pending`, `attempts → 0`, `run_after = nowMs + i × AI_CIRCUIT_BREAKER_COOLDOWN_MS` (15 min stagger — never a burst; reuses the ADR-0087 spacing), `last_error = 'dlq_resurrected'`, `dlq_delivered_at = nowMs`, `resurrect_count = resurrect_count + 1`, `resurrected_at_ms = nowMs`. The fence is `status='dead_letter' AND resurrect_count = <observed>` — a concurrent writer moves the row and the statement is a no-op (changes = 0, counted as skipped, never retried blindly). **Payload and idempotency key are never touched** — the `enqueue-prepare-draft` contract (deterministic key `(sourceItemId, snapshotHash)`) is preserved; a future drain re-enqueue of the same item still resolves the SAME row.

Durable per-row cap: `resurrect_count` (migration 0014, §6). A row dead-lettered twice after resurrection is genuinely stuck (or its item is stale by then) and never resurrects again. No infinite resurrection, ever, by construction — the cap is in the row, not in a log line.

### 2. The deterministic intake funnel (applies to resurrection AND the drain)

Every candidate — resurrected or freshly drained — passes four cheap stages before any AI call. All stages are pure/deterministic over already-stored fields (`title`, `body_excerpt`, `content_hash`, `canonical_url`, `source`, `published_at`, `fetched_at`); no new D1 column was needed for any signal.

- **Stage 0 — freshness (SQL).** The 48h predicate is in the candidate scan itself. Stale items never reach the funnel: 407/590 stranded (69%) die here, zero AI, zero further work.
- **Stage 1 — topic filter, extended (`topic-filter.ts`).** The existing deal/commerce patterns are unchanged (their false-positive guards — `sale` not `sales`, 100%-off is a free game — stand). Added, narrowly, the entertainment-vertical rules the Dec 5 live batch proved necessary: `recap` AND (`season`|`episode`) in the same item (a TV recap), `red carpet`, `box office`. Deliberately NOT added: a bare `season|episode` pattern — the live batch contains three real gaming stories it would have wrongly dropped ("Dispatch Season 2 announced", ×3 sources; a game's season 2 is gaming news). The entertainment drop is a NEW terminal reason `off_topic_entertainment` (distinct from `off_topic_discount` in the enqueue result and the drain report) — same terminal disposition (item → `rejected`, zero AI), honest naming.
- **Stage 2 — near-dup within the selection set (reuses `scoreNearDup` / `classifyNearDupScore`, §4).** Candidates are compared against each other (and, in the handler, against recent stories — unchanged). The entity-aware score is used when entity evidence exists; when it does not, the title-only rule (§4) applies. A merge-band pair keeps the higher-ranked item; a hold-band pair holds the NEWER item this pass (it stays `queued`/fresh for a later pass or ages out — never drafted, never rejected).
- **Stage 3 — top-selection (`domain/editorial/selection.ts`, pure).** Survivors rank by `(trust_tier DESC, published_at ASC, id ASC)`: best sources first, oldest first inside a tier (closest to expiry first). Per-source cap 2 per pass (a mix, never one source's flood), global per-pass cap from §3.

The drain uses the same funnel: `listFreshSourceItems` returns candidate rows (title, excerpt, source, tier, `published_at`) with overscan 25, and `enqueueFreshSourceItems` applies stages 1–3 before calling the existing `enqueueEditorialPrepareDraft` boundary. The drain's oldest-first fairness is preserved INSIDE the ranking (tier first, oldest first within a tier); its 10/pass limit is unchanged.

### 3. Pacing + budgets: one shared daily draft allowance, budget-aware

- **Shared daily draft allowance: 10/day** = publish cap 6/day (ADR-0084) + gate-loss margin 4. It counts drain-created prepare-draft jobs today + jobs resurrected today (`resurrected_at_ms >= tehranDayStartMs(nowMs)`, existing helper — no new time math). The cron computes the remaining allowance ONCE per tick; resurrection takes `min(3, remaining)`, the drain takes `min(10, remaining − resurrected)`. At 0 remaining both steps skip with a log line. The allowance is the binding constraint: the funnel can select at most 10 drafts/day however many items are fresh.
- **Per-pass resurrection cap: 3.** The 10/day allowance spreads over ≥4 ticks; the 15-min `run_after` stagger spreads the three jobs' executions over ~30 min of wall time. No burst, ever.
- **AI-budget gate:** the pass reads `workers-ai` usage (`readAiBudget`) and requires effective headroom ≥ 1 — effective cap is `120 − 6` (the ADR-0041/v2.3 reserve). At zero headroom the pass skips (counter `budgetBlocked`); enqueued jobs that later hit `budget_pressure` still park to midnight per ADR-0083 (the backstop, not the plan). Gemini (40/day) is the ladder's fallback leg and is never planned on.
- **Publish-cap honesty:** the allowance counts DRAFTS, not posts. If the gate passes fewer than expected, the channel posts fewer than 6 — drafting beyond the allowance to chase the cap would burn AI on drafts the cap cannot publish. The first live days measure the true gate pass rate; the margin (4) is a single constant to retune from that evidence, not a redesign.

Arithmetic on the live backlog (measured, §7): 183 fresh, funnel keeps ~178 rankable, allowance 10/day, freshness window sliding — at most ~15–20 of the 183 can ever draft before they expire. **The resurrection restarts posting from the best items; it does not save the backlog.** The ADR states this plainly: most of the 183 age out, by design — drafting all of them would need 18× the daily allowance and 3× the publish cap.

### 4. Hardening: a title alone must never merge two different games (live bug, fixed here)

Live D1 fact: `entity_aliases` has **0 rows** and `story_entities` has **0 rows** (198 stories) — the entity-mention catalog is empty, so the handler's near-dup entity component is ALWAYS 0 in production and `scoreNearDup` reduces to title-only. Under policy `nd1`, a title-only score ≥ 0.80 merges as an update and the item never posts. The live batch proves the failure: "Frostrail launches in Early Access on January 21, 2027" vs "Shadowstone launches in Early Access on January 21, 2027" scores **0.80 on title alone — two different games, one template**. Under the old rule the second game would merge into the first and never post.

Fix (smallest complete change, `near-dup.ts`): `NearDupScore` gains `entityEvidence: boolean` (true only when BOTH sides carry entity ids). `classifyNearDupScore` keeps the existing rule when entity evidence exists (combined ≥ 0.80 AND title ≥ 0.60 → merge; ≥ 0.60 → review). When entity evidence is absent, merge requires **title ≥ 0.90**; 0.60–0.90 is review (held, never merged). The entity-present behavior is byte-identical; only the evidence-free case tightens. The funnel's within-set dedup uses the same function, so it degrades honestly to title-only today and activates entity evidence automatically if the catalog is ever populated. (Populating the catalog is a separate, owner-decided content task — not this PR.)

### 5. What the hardening sweep found — and did not change

Grep of every `deadline_exceeded` site, every immediate return on error, every retry loop, every orphanable state row in the editorial chain:

- Draft service: continue-on-deadline already shipped (ADR-0087) — verified in code (`continue` after recording the attempt; per-attempt 30s deadline; ladder classification returns `deadline_exceeded`). No change.
- Prepare-draft handler: `classifyAiOutcome` maps every deferred reason to the engine's bounded retry (3 attempts, then dead-letter); unknown deferred reasons fall through to retry, never to a silent success. Bounded. No change.
- Engine dispatch / DLQ reconcile: failures are counted and the pass continues (fail-closed per step, never aborting the tick). No change.
- Bridge: orphaned evals fixed by ADR-0087 (reconciliation proven live). No change.
- Known gaps NOT changed here (ADR-0087 honest gaps, unchanged): human-approval path does not route through Gemini; PR #51 counting gap; rewrite-handler midnight deferral clamped to 1h; OD-024 (see §6).
- Observation, NOT changed (needs an owner decision on review surfacing, not a silent fix): a `needs_review` near-dup verdict returns `permanent editorial_near_dup_review` and leaves the item at `processing_status='queued'` — held forever, never re-entering the drain, visible only via the `story_merges` ledger row (`disposition='needs_review'`). The hold is safe (never posts a wrong merge); the surfacing is the gap.

### 6. Migration 0014 (schema 13 → 14) — and the OD-024 renumber

`migrations/0014_dlq_resurrection.sql`: `jobs.resurrect_count INTEGER NOT NULL DEFAULT 0 CHECK (>= 0)`, `jobs.resurrected_at_ms INTEGER NULL`, index `idx_jobs_dlq_resurrect (status, last_error, resurrect_count)`, `schema_metadata` 13 → 14 with `migration_id = '0014_dlq_resurrection'`. Plus the `schema-health.ts` v14 capability (`known_v14_dlq_resurrection` + `SCHEMA_DLQ_RESURRECTION_MIGRATION_ID`), the `tests/helpers/migrations.ts` list entry, and a `migration-0014` integration test (registered in `test:db`).

OD-024 claimed migration 0014 in prose only (no file exists); the DLQ ships first and takes 0014, so **OD-024's migration is renumbered to 0015** in `docs/OPEN_DECISIONS.md` by this PR. No two migrations share a number; the chain stays linear (…0013 → 0014 → 0015-when-written).

### 7. Evidence (measured live Dec 5, ~14:30–15:00 Tehran, preview D1)

Measured live (D1 `pixel-db-preview`):

| Signal                                                | Value                                                                         |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| prepare_draft dead_letter `job_exhausted` / succeeded | 590 / 198                                                                     |
| source_items queued / processed / rejected            | 590 / 198 / 80                                                                |
| Fresh stranded (<48h, dead-letter + queued)           | **183** (oldest 47.98h, newest 10.45h)                                        |
| Fresh by source                                       | IGN 68, Gematsu 47, Eurogamer 21, VGC 18, GameSpot 15, Xbox Wire 8, PS Blog 6 |
| Exact `content_hash` dups inside the 183              | 0                                                                             |
| `entity_aliases` / `story_entities` rows              | **0 / 0** (198 stories)                                                       |
| ai_runs Dec 1–4 (runs / succeeded)                    | 32/0, 38/0, 31/0, 41/0                                                        |
| AI budget today (Tehran Dec 5)                        | workers-ai 0/120, gemini 0/40                                                 |

Funnel simulation on the live 183 (replica of the shipped rules, run against the fetched titles + 250-char excerpt heads — see `EVIDENCE.md` in the delivery notes; the shipped code runs the FULL stored excerpt, so shipped filtering is ≥ measured):

| Funnel stage (this batch)                                 | Dropped                                                                      | Kept                                                          |
| --------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Freshness (already applied in the scan)                   | 407 of 590 stranded                                                          | 183                                                           |
| Existing deal filter (title + excerpt)                    | 0                                                                            | 183                                                           |
| Entertainment rules (§2 stage 1)                          | 2 (Percy Jackson TV recap, Avengers red carpet — both IGN)                   | 181                                                           |
| Near-dup hold (title-only, 0.60–0.90)                     | 3 held (newer of each pair; incl. Frostrail/Shadowstone 0.80 template twins) | 178 rankable                                                  |
| Top-selection (tier desc, oldest first, per-source cap 2) | — (selection, not rejection)                                                 | top 15 span all 7 sources, 2 each                             |
| Daily draft allowance                                     | —                                                                            | 10/day shared; ~15–20 of the 183 can ever draft before expiry |

Honest reading: on THIS clean batch the content filters drop only 5/183 (2.7%) — the batch is mainstream gaming news with no deals. The "roughly half" requirement is met in aggregate, not per-batch: freshness removes 69% of the stranded population, the deal filter removed 23/29 items on Nov 29 (79% that morning), and top-selection + the 10/day allowance keep ~90% of any fresh batch away from AI. The ADR does not inflate the batch number: on a clean batch, selection does the work; on a junk batch, the filters do.

Resource numbers (measured from code + live state; projected where the tick has not run yet):

| Resource                            | Per cron tick (5 min) — measured from code                                                                                                | Note                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| KV reads / writes (editorial chain) | **0 / 0**                                                                                                                                 | No KV callers in the editorial/cron path (the `cache-store` adapter has no callers in `src/`); KV is not part of this chain |
| D1 calls, existing tick             | ~40–60 statements (dispatch + reconcile + drain + bridge + scan)                                                                          | The live worker sustains this every 5 min                                                                                   |
| D1 calls, added by resurrection     | **≤7 calls**: 1 candidate scan, 1 entity IN query, 2 budget reads, 2 day-counts, 1 batch (≤3 guarded UPDATEs)                             | No new fetch subrequests; writes batched into one D1 `batch()` call                                                         |
| AI calls per draft                  | ~1 successful attempt (charge-on-success; deadline attempts refunded)                                                                     | ADR-0087: 30s attempt deadline + 1,024 tokens; ladder continues instead of dying                                            |
| AI calls per published post         | **Projected: ~1.7** (10 drafts/day → 6 posts at ≥60% gate pass) — unmeasured until the first live days; the gate pass rate is the unknown | Nov 30 baseline was 38 runs / 5 succeeded ai_runs with 0 posts — the old regime is not a baseline for the new one           |
| Drafts attempted per pass           | ≤3 resurrected + ≤10 drained, ≤10/day shared allowance                                                                                    | Down from unbounded-attempts-per-day (Nov 29: whole budget in ~50 min)                                                      |

### 8. Observability

The resurrection pass returns a report and the cron logs one line reusing the existing pattern (`cron.dlq_resurrected {scanned, funnelDropped:{deal, entertainment, nearDupHeld}, selected, resurrected, skippedCap, skippedBudget, alreadyAtCap}`), logged at info when `scanned > 0 || resurrected > 0`, plus `cron.dlq_resurrect_failed` (warn) on exception — the pass never fails the tick. Counters are per-pass; the daily allowance is recomputed from D1 every tick (no KV counter, no read-modify-write churn, no hot key).

### 9. Consequences

- Posting restarts from the best fresh items within the first ticks after deploy (3 resurrected per tick, staggered 15 min, oldest-first) — the channel's first posts since Nov 28 come from tier-96 official blogs and tier-86 press, not from the oldest junk.
- The backlog mostly expires by design; the mechanism is a restart + steady-state guard, not a backlog drain. Future dead-letters (a job can still exhaust on a bad provider day) resurrect automatically, at most twice, instead of stranding another 590.
- Drafting is capped at 10/day shared across drain + resurrection: the AI budget can no longer burn in ~50 min, and the publish cap can no longer be chased by drafting 30 items for 6 slots.
- Two different games sharing a title template can no longer merge silently (title-only merge bar 0.90; the Frostrail/Shadowstone pair holds instead).
- No new tables, no new KV keys, no new fetch calls, no new provider. One migration (0014), two new modules, three small diffs to existing files.

### 10. Application note (process, not architecture)

This ADR + the accompanying patch were authored 2026-12-05 and held for an explicit owner go-ahead to run `git`/`npm`/`wrangler` on the repo, after the runtime's execution-risk check flagged the repo's own `AGENTS.md` (which embeds shell commands) during a read. The design, the migration, the modules and the tests are complete in the delivery notes; the mechanical apply (worktree → branch `phase/57-dlq-resurrection-funnel` → `npm run check` → PR → merge → deploy → live verification → first-post watch) is a separate, already-specified step. Nothing in this ADR depends on that hold: the numbers above are measured live, the code is written, and the first-post quality bar (100–200 words / 3–5 beats, photo on EVERY post, quote ONLY from a credible NAMED source, form #4, footer `> 👾 @pixellores`) is the acceptance gate for the deploy, not an afterthought.

## Amendment — dead-lettered rows do not consume the allowance (2026-12-05, PR #58)

Live verification of the #57 deploy caught this within the first hour: the resurrection pass ran on the 16:35 Tehran tick and did nothing — no `cron.dlq_resurrected` line, no D1 change — while the exact scan query returned 172 fresh stranded rows. Root cause, measured live on the preview D1:

- `computeDailyDraftHeadroom` counted **29 prepare-draft jobs created 2026-12-05 00:10–04:40 Tehran** (all `dead_letter`, all from the pre-#57 drain, which had no daily cap) against the 10/day allowance → `allowanceRemaining = 0` → the pass returned early, and the drain was frozen too (`drainLimit = min(10, 0) = 0`).
- Those 29 jobs charged **0 Workers AI budget** (`budgets` scope `ai`, `workers-ai`, bucket `2026-12-05`: `requests = 0`; headroom 120 − 6 − 0 = 114). A failure is not a draft.
- The skip was **silent by design**: the pass returns a zero report and the cron logs only when `scanned > 0 || resurrected > 0`, so nothing anywhere said the pipeline was frozen.

Fix (this PR, no migration — a SQL predicate + two log lines):

- `countPrepareDraftJobsCreatedToday` excludes `status = 'dead_letter'`. The allowance now bounds live drafts (pending / queued / running / succeeded) + resurrected-today; the resurrection's own counters still bound the recovery and the AI headroom gate still bounds real spend. Edge noted, not fixed here: a drain that creates jobs which all die the same day no longer spends allowance on them — acceptable because the drain can only create jobs for fresh items without a prepare-draft row (finite feed supply), and the per-pass + headroom gates still bind.
- Both silent early returns in `resurrectDeadLetters` now warn (`editorial.dlq_skipped_allowance`, `editorial.dlq_skipped_budget`, counts only, no content) so a frozen pass is visible in the tail on the next tick.

Expected live effect on deploy: allowance 10 again today, first tick resurrects 3 (oldest-first), first posts ~1h later via the normal gate → bridge → scheduler path.

## Tests

- Unit: `selection` ranking (tier desc, oldest first, per-source cap 2, deterministic ties); `resurrect-dead-letters` (funnel counts incl. the Dispatch-S2 non-drop, allowance math, 15-min stagger, cap-2 skip, budget-blocked skip, guarded-UPDATE fencing); `topic-filter` entertainment cases (Percy recap + Avengers red carpet dropped; Dispatch S2, PlayStation Podcast, Star Wars Episode 10 casting NOT dropped by the entertainment rules — the last is film news but has no recap/red-carpet/box-office marker, so it stays the gate's problem, honestly); `near-dup` title-only 0.80 → `needs_review` (was `merged_as_update`), 0.95 → merge, entity-present case unchanged.
- Integration (real D1, registered in `test:db`): `migration-0014` (schema 14, columns + CHECK + index, capability `known_v14_dlq_resurrection`); `dlq-resurrection` end-to-end (seed dead-letter jobs + queued items incl. a stale one, a cap-2 row, an off-topic one; run the pass; assert exactly the top survivors resurrected with staggered `run_after`, the rest untouched, the report counts exact); drain selection updates in `slice09-autonomous-wiring`.
- RED-first where the suite allows: the near-dup 0.80 test fails on the old code (merge) and passes on the new (review); the resurrection pass test fails without the migration (missing column).
