# ADR-0087 — Drain + gate: one slow model must not eat the invocation, and a deterministically failing draft must retire

- Status: Accepted
- Date: 2026-12-05
- Deciders: coordinator investigation (Pixel merge + deploy delegated to Nova 2026-11-22; content decisions delegated 2026-11-28)

## Context

The pipeline is fully dead, not just draining. Live D1 evidence (2026-12-05
~13:10–13:30 Tehran, preview D1):

- **Zero drafts Dec 1–5.** `editorial.prepare_draft`: 590 dead-lettered
  (`job_exhausted`), 198 succeeded (all Nov 21–30). No pending/queued jobs —
  the queue is empty. `sources.fetch_poll` still succeeds (5,307) — ingestion
  is alive, drafting is not.
- **Every draft job dies on latency.** `ai_runs` Dec 1–5: 0 succeeded, 174
  failed. Gemma runs hit `deadline_exceeded` at ~59.6 s — the FULL 60 s wall.
  Qwen runs hit `deadline_exceeded` at 8.5–19.5 s — starved remnants, gemma
  having already burned ~40 s of the wall.
- **Root cause: the 60 s wall is shared by every attempt, and the service
  returns immediately on ANY `deadline_exceeded`.** Policy v2.2 raised
  `maxOutputTokens` 384 → 2,048 ("models max out whatever token budget they
  get"); the Nov 21 probe showed gemma 768 tokens → 16.5 s, so at 2,048
  tokens gemma needs 40–60 s — prompt v5 (ADR-0086) demands MORE output
  (100–200-word summaries, 3–5 beats, verdict, quotes), pushing it over the
  edge. Nov 28 still had 129 successes; Nov 29+ essentially zero. The
  draft service passes the SAME 60 s wall deadline to every attempt and
  returns immediately on `deadline_exceeded` (adapter outcome or
  service-level race) — no fallback to qwen/Gemini. `deadline_exceeded`
  maps to RETRYABLE in the prepare-draft handler — NOT parked (parking,
  ADR-0083, is only for `budget_pressure`/`budget_denied`) — so each job
  burns its 3 attempts in quick succession (backoff base 2 s) and
  dead-letters `job_exhausted`.
- **Circuit breaker `ai.circuit_breaker.workers-ai`: OPEN, 361 consecutive
  failures, opened Dec 5 ~04:44 Tehran.** Threshold 5, cooldown 15 min.
  It is a symptom guard doing its job, not the root cause — it self-heals
  via probes once calls succeed. Failed attempts are REFUNDED
  (charge-on-success), which is why budgets read 0 while `ai_runs` shows
  failures.
- **The gate hold is orphaned rows, not a live hold.** `draft_gate_evaluations`:
  45 `requires_review` rows with `consecutive_failures` up to 571, last
  evaluated Dec 2. All 45 point to drafts already status `rejected` — the
  bridge retires stale drafts (>48 h, ADR-0079 §3.3) to `rejected` but never
  updates their eval row to `refused`. The bridge scans ONLY `ready` drafts
  (limit 5/pass, progress-ordered), so it stopped touching them when they
  left `ready` on Dec 2. Bridge re-evaluation burns NO AI (pure
  deterministic fact-guard rebuild, ADR-0074/0082) — the livelock cost is
  D1 writes + cron time, not budget. But for any future ready draft, a
  `requires_review` verdict on frozen bytes is deterministic: the bridge
  re-evaluates it every 5-min tick forever (consecutive_failures
  unbounded), because the only terminal exits are stale-retirement (48 h)
  and off-topic retirement (ADR-0086 §7).
- **Drain (Link 2) already bounded:** `FRESH_ITEMS_DRAIN_LIMIT = 10` per cron
  pass. The midnight burst is parked jobs becoming due at once + fresh
  items, not an unbounded enqueue. `source_items` 868; `stories` 198.

## Decision

### 1. Per-attempt deadline: 30 s (draft service)

Each provider attempt gets its own deadline — `min(wall deadline, attempt
start + 30 s)` — passed to BOTH the port `complete()` call and the
service-level `awaitWithDeadline` race, instead of the shared 60 s wall
deadline. The 60 s wall still bounds the whole invocation (loop-top check

- authorization). New policy constant `AI_ATTEMPT_DEADLINE_MS = 30_000`
  in `policy.ts`, policy version v2.3 → v2.4 (deadline/token change, models
  unchanged — same convention as v2.1).

### 2. Continue the ladder on `deadline_exceeded` (draft service)

When an attempt ends in `deadline_exceeded` (adapter outcome or
service-level race), the service records the attempt, refunds, notes the
breaker failure — then CONTINUES to the next candidate while wall remains,
instead of returning immediately. The loop-top wall check still stops
further work when the 60 s wall is gone. A slow primary can no longer eat
the invocation: gemma timing out at 30 s leaves ~30 s for qwen (and, when
enabled, Gemini).

### 3. Output bound 2,048 → 1,024 tokens (draft service only)

`AI_BOUNDS.maxOutputTokens` is used ONLY by the draft service (event-relation
has its own 768 bound; rewrite has its own 1,024). Grounding: 1,024 ≈
content (~400–600 tokens) + thinking headroom; the Nov 21 probe scales
768 tokens → ~16.5 s, so 1,024 ≈ ~22 s — inside the 30 s per-attempt cap
with headroom, and qwen gets the remaining ~30 s of the wall.

### 4. Spread deadline retries: 15 min (prepare-draft handler + classifier)

`classifyExhausted` now returns `deadline_exceeded` when the ladder
exhausted on slow providers (attempts with outcome `deadline_exceeded`),
instead of the generic `provider_unavailable` — without this the
spacing below could never fire for the live failure mode (all attempts
timing out). A `deadline_exceeded` deferral then carries
`retryAfterMs = AI_CIRCUIT_BREAKER_COOLDOWN_MS` (15 min, imported from
the breaker module — single source of truth). Rationale: retrying into
a possibly-open breaker burns attempts for nothing (the breaker opens
after 5 consecutive failures across jobs); aligning the job retry with
the breaker cooldown gives the provider 15 min to recover and preserves
the job through a slow-provider window instead of dead-lettering it in
minutes. 15 min is under the engine's 1 h backoff cap, so it works via
the normal `retryAfterFloorMs` path — no parking, no midnight deferral.
(This deliberately changes the ADR-0083 control pinned in
editorial-64: a deadline failure is no longer a "normal" short retry —
it gets the 15-min spacing; budget failures still park to midnight.)

### 5. Terminal retirement for deterministically failing drafts (bridge)

When a `requires_review` (non-off-topic) or `refused` verdict is recorded
and the draft's `consecutive_failures` reaches 3 (i.e. this evaluation is
the 3rd consecutive failure), the bridge retires the draft terminally —
fenced status → `rejected`, quality-rejection row namespaced
`gate:<content_hash>`, eval row recorded `refused` — mirroring the
stale/off-topic retirement paths. Rationale: the verdict is deterministic
on frozen bytes; the ADR-0074/0082 rebuild gets its chance in the first
passes; a human edit changing the verdict is protected because review is
currently off (`ADMIN_REVIEW_ENABLED=false`) and the draft would re-enter
as a new ready draft on any future edit. New report counter `retiredGate`.

### 6. Orphaned eval reconciliation (bridge, once per pass)

One bounded UPDATE at the start of each bridge pass finalizes eval rows
whose draft is terminally gone: `last_outcome='refused'` where
`last_outcome='requires_review'` and the draft status is
`rejected`/`superseded`/`failed`. Best-effort (warn + continue on failure).
Heals the 45 orphaned rows on the first pass after deploy and covers all
retirement paths going forward — no manual D1 write, no migration.

## Consequences

- A slow primary no longer kills the job: the ladder falls through within
  the 60 s wall, and the per-draft cost drops to ~1 attempt when the
  primary is healthy (fallback only when needed). Jobs survive short
  provider slowness (15-min retry spacing) instead of dead-lettering in
  minutes.
- The bridge stops re-evaluating the same frozen failing draft forever:
  after 3 consecutive failures the draft retires terminally and the eval
  row says `refused`. Orphaned eval rows self-heal.
- Midnight-burst pacing is still bounded only by the existing budget
  parking (ADR-0083) + the 10-item drain limit; whether the fresh daily
  budget lasts past 00:55 can only be judged at the next Tehran midnight
  — the per-draft cost drop is the pacing improvement, not a new cap.
- No migration. Schema stays 13. `AI_POLICY_VERSION` v2.3 → v2.4,
  `AI_BOUNDS.maxOutputTokens` 2,048 → 1,024.

## Honest gaps NOT changed here

- Human-approval path does NOT route through Gemini (approved verdict-less
  drafts publish raw); PR #51 counting gap; rewrite-handler midnight
  deferral clamped to 1 h; OD-024 (migration 0014, own PR).

## Tests

- Draft service: a slow primary (deadline) → the ladder continues and the
  alternate can succeed within the wall; a never-settling primary is cut
  at the 30 s per-attempt deadline and the ladder continues; per-attempt
  deadline is 30 s, not the 60 s wall; `maxOutputTokens` passed to the
  port is 1,024; the exhausted-ladder classification returns
  `deadline_exceeded` (not `provider_unavailable`) when attempts timed out.
- Prepare-draft handler: a `deadline_exceeded` deferral carries
  `retryAfterMs` = the 15-min breaker cooldown (editorial-64's old
  ADR-0083 control — deadline keeps a SHORT retry — is updated: deadline
  now spaces 15 min; budget still parks to midnight).
- Bridge: a draft failing the gate 3 consecutive times retires
  (`rejected` + eval `refused`) instead of staying `ready`; orphaned
  `requires_review` evals for `rejected` drafts finalize to `refused` on
  the next pass; a draft failing twice is still left `ready`.
