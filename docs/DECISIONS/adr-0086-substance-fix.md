# ADR-0086 — Substance fix: the post must be a post (owner orders 2026-11-28)

- Status: Accepted
- Date: 2026-11-28
- Deciders: owner (explicit go-ahead «اره!» 2026-11-28 20:05 Tehran to build this exact scope) + coordinator investigation

## Context

Three fresh posts landed 2026-11-28 and all three failed the owner's
quality bar in a different way, each with a pinned root cause:

- Msg 31 (VGC podcast): one-sentence body, no quote, no verdict, record
  figure ($3.8B) only in the photo and rounded vs msg 16's precise
  $3.79B/32.5M, naming inconsistent (جی‌تی‌ای 6 / GTA 6 / Grand Theft
  Auto VI). The gate passed it with exactly 3 `modelClaims` — three
  unrelated podcast micro-topics — because the gate counts claims, not
  depth. Quote/verdict were never authored: prompt v4 makes them
  optional and never-invented.
- Msg 32 (toaster): an Amazon Black Friday discount post for character
  toasters, quote «I love this toaster» attributed to «the most-upvoted
  review». It passed the ≥3-claim gate legitimately (count, not topic):
  there is NO discount/off-topic filter for RSS news items anywhere, and
  the scheduler maps `discount` → `free_discount_indie` — a live
  contradiction with «discount posts NO». Owner deleted it.
- Msg 33 (Simpsons Hit & Run remake): shipped TEXT-ONLY, no photo. The
  VGC feed item carries NO image field, so og:image was the only
  source-photo path; `resolveOgImages` attempts at most 8 article fetches
  per poll in feed order (newer-first), fail-soft, no retry — an item
  outside the 8 freshest imageless keeps starving. The send terminal
  degrades to text BY DESIGN («Every failure degrades to text»).

The same day's drain burned a day's AI budget in ~2h (Workers AI 114/120,
Gemini 34/40): the re-enabled drain fed EVERY item — including junk — to
the models, 92 jobs × 3 attempts each. The rewrite job is enqueued at
draft CREATION, so Gemini also spent budget on drafts that would never
pass the gate.

The reference bar (fresh @subgamepc1 / @dlfoxi / @gamotionart reads
2026-11-28 ~18:00, `hidden_files/reference-quality-bar-2026-11-28.md`):
body 100–200 words, 3–5 beats each a NEW fact; photo on EVERY post;
quote ONLY from a credible NAMED source; details not summaries; rumor =
label + evidence; admin voice as a one-line «پ.ن: …» aside.

## Decision

### 1. No standalone game-name line (owner order 16:16)

Delete the game-name block from `buildTitleBlock`
(`src/domain/admin-post/editorial-post-render.ts`): bold title only.
Delete the now-dead `readLatinGameAlias` / `isLatinGameAlias` /
`isolateForEntity`. `readGameName` / `readGamePageUrl` validation stays
(gameName stays stored, never rendered). Render tests pin that a
document WITH `gameName` renders NO standalone line.

### 2. Substance floor in the auto-gate (`ag1` → `ag2`)

New steps after the grounding check, in gate order:

- **Topic (decision 7) comes first** — before the substance count.
- **Distinct facts**: dedupe normalized claim texts (trim, lowercase,
  collapse whitespace); fewer than 3 DISTINCT claims ⇒
  `requires_review` / `insufficient_claims`. Three copies of one fact
  no longer pass as three claims.
- **Summary floor**: `summaryFa` needs ≥2 sentences (a sentence ends
  on `[.!؟?]` followed by whitespace/end, so `3.79` decimals never
  split) AND ≥100 words ⇒ otherwise `requires_review` /
  `insufficient_summary`. The ≥2-sentence floor is the plan's explicit
  threshold; the 100-word lower bound is the reference bar's. No upper
  bound — length is the render caps' job, not the gate's. The beat
  target (3–5 beats) lives in prompt v5; the gate floors the failure
  mode (one-liners), it does not grade style.

### 3. Verdict from the Soul stage (wiring, not a new stage)

- `rewrite-prompt.ts` v1→v2: the JSON shape gains `"verdict": string`
  and the rule — one closing takeaway grounded ONLY in the claims, no
  new facts, no invented numbers. The prompt also gains the rumor rule
  (a `#شایعه`/`#لیک` draft's headline carries «احتمال»/«شایعه»), the
  admin-voice aside (Soul may close with a one-line «پ.ن: …»), and the
  naming rule (use the game name exactly as the raw draft writes it —
  same Latin form, never a Persian rendering).
- `rewrite-schema.ts`: `verdict: z.string().min(1).max(300)` REQUIRED —
  missing = `invalid_output`. `AiRewriteOutput` gains `verdict`.
- `rewrite-guard.ts`: `checkRewritePreservesNumbers` also checks the
  rewritten verdict's digit-sequences against the raw fact basis.
- `mapper.ts` `applyRewriteToDocument`: accepts the verdict, sets
  `document.verdict`, preserves the overwritten one as `rawVerdict`
  (same pattern as `rawHeadlineFa`/`rawSummaryFa`). `StoredDraftDocument`
  gains `rawVerdict?`.
- **Gate enforcement**: the auto-gate requires a verdict —
  `requires_review` / `missing_verdict` when `document.verdict` is
  absent/empty. Reading (A): the gate reads the ONE `verdict` field,
  whether model-authored (prompt v4) or Soul-authored (rewrite v2). A
  raw draft WITH a model verdict passes the gate and earns the Soul
  rewrite; a verdict-less raw draft goes to human review and NEVER
  reaches Gemini — which is exactly owner order (i): Gemini only for
  approved posts. CONSEQUENCE (owner-confirmed): auto-publish
  effectively requires the rewrite flag ON, or a model-authored verdict;
  verdict-less drafts go to human review.

### 4. Figures — no source change

Verbatim passthrough verified (`schema.ts:49` → mapper spread →
renderer digit-folding only); the GTA render test pins `$3.79B` /
`32.5M` byte-for-byte.

### 5. Naming — prompt v5

`AI_PROMPT_VERSION` v4→v5. Rule 7 gains the canonical-naming rule:
whenever the game is named in `headlineFa` or `summaryFa`, use the
`gameName` value VERBATIM (exact Latin form) — never a Persian
rendering, never a different English expansion. Prompt v5 DEMANDS
(rather than optionally allowing): 100–200-word summaries in 3–5 beats
with concrete numbers/dates/names; a quote ONLY with a NAMED credible
source (no credible quote = omit the key); a verdict when the evidence
carries an evaluation; refusal to draft discount/deal items (defense in
depth — the deterministic filter is the primary layer); rumor labels
with evidence.

### 6. Quote credibility (owner binding 17:56)

One shared predicate, `hasCredibleAttribution` (new
`src/domain/editorial/quote-credibility.ts`): an attribution is credible
iff present, non-empty, and NOT an anonymous generic — «the
most-upvoted review», «top review», «anonymous», a bare generic noun
(«a user», «reviewers», «customers», …). Enforced in TWO layers: the
mapper strips a non-credible quote at draft creation (so new drafts
never store one), and the renderer drops it at render time (so old
stored drafts — the toaster's — never render it). A post with no
credible quote ships with NO quote. The toaster quote
`{"attribution": "the most-upvoted review", "text": "I love this toaster"}`
is the regression fixture for both layers.

### 7. Topic / discount filter — one classifier, two deterministic seams

New pure module `src/domain/publishing/topic-filter.ts`,
`classifyTopicText({title, excerpt?, claimTexts?})` → `ok` or
`off_topic_discount` with a STABLE pattern key (never source text, so
refusals stay log-safe). It matches deal/commerce language (discount,
%-off 1–99, coupon, promo code, sale as a word — never «sales», price
drop, `تخفیف`/`حراج`, title-only «deal(s)») and a small household-product
denylist (toaster, blender, microwave, … — title-only). Deliberately NOT
a general topic classifier: a non-gaming post with no commerce language
is outside its scope and stays the substance gate's / human review's
problem. No standalone «black friday» / «cyber monday» pattern: a
«Black Friday sales record» story is legitimate sales-figures news; the
deal words around a sale are the signal, not the event name. Free
games are never caught («free»/«رایگان» is not a pattern; «100% off»
is excluded from the %-off pattern because that is how free games are
described).

- **Seam (h) — intake, BEFORE any AI call (owner order 20:05).**
  `enqueueEditorialPrepareDraft` already reads the full item
  (title + excerpt) before creating the job, so the filter lives there:
  a tripped item returns `{kind: 'rejected', reason:
'off_topic_discount'}` — no job, zero AI tokens, from ANY caller.
  The drain (`enqueueFreshSourceItems`) marks such items terminal via a
  new fenced `markSourceItemRejected` (`processing_status` → `rejected`,
  a value the migration-0001 CHECK already allows) so they never
  re-enter the scan; the report gains `filteredOffTopic`. This is why
  the budgets burned in ~2h — junk reached the models — and this seam
  is the fix.
- **Seam (d) — pre-gate.** The auto-gate classifies the stored
  document's headline + summary + claim texts after the grounding step
  and before the substance count; a trip is `requires_review` /
  `off_topic_discount`. The bridge translates THAT reason into a
  TERMINAL retirement (quality-rejection row namespaced
  `offtopic:<content_hash>` + fenced draft status → `rejected`,
  mirroring the stale path; counted as `rejectedOffTopic`), because a
  discount draft is a policy rejection, not a «human should look»
  case. Old drafts already in the queue are caught here.

### 8. Photo-mandatory at the send terminal (owner binding 17:56/17:58)

In `sendClaimed`, after source-photo resolution AND the generated-image
attempt both resolve to `none`, the row does NOT send. It goes to
`markClaimedRetryWait` with errorCode `photo_missing` and a 10-minute
re-evaluation delay (`planRetryAfterProvedFailure` with
`POLICY_DEFER_REEVALUATE_MS` — the same primitive as the proved-failure
retry), returning `retry_scheduled` / `photo_missing`. The attempt
budget bounds the loop: when attempts are spent, the claim boundary
dead-letters the row (`attempt_budget_spent`) — terminal, human-visible,
never a silent text post. A photo-less post going out is impossible.
The retry has a point: the og:image fix below can resolve an image on
a later poll, and then the same row sends with a photo.

SCOPE (decided with the implementation): the refusal applies only
when the photo resolution actually ran. Production cron ALWAYS wires
the media seam (`mediaAssets`), so the rule always bites in
production. A seam-less scheduler (`photo_seam_absent`) cannot look
for photos at all — it keeps its text-send contract instead of
bricking every send in a configuration that never had photos (the
scheduler's own contract suite runs seam-less).

### 9. og:image starvation — oldest-first (fair queue)

`resolveOgImages` attempts imageless items OLDEST-first within the
poll instead of newest-first (same cap 8, same fail-soft semantics).
New arrivals keep pushing the freshest items out of the attempt window;
oldest-first is the fair queue — an item still in the feed window gets
its attempt before newer ones do. Residual limit, stated honestly: an
item that leaves the feed window before ANY attempt never gets an image;
the photo gate (decision 8) then holds its post instead of shipping it
photo-less.

### 10. Gemini only for approved posts (owner order 20:05 (i))

- The creation-time rewrite enqueue is DELETED from the
  prepare-draft handler (and its `rewrite` option + the engine-env
  wiring). No Gemini call happens for a draft that may be rejected.
- The bridge enqueues the rewrite job AFTER the gate passes (eligible
  verdict recorded), then defers the draft this pass
  (`deferredRewrite`, left `ready`). The rewrite seam moves from before
  the gate to after the eligible recording, before lane/cap. The
  handler's ready-only rule is satisfied by construction: the draft
  stays `ready` until approval. The next pass the rewritten bytes are
  re-gated, the seam sees `rewritten`, and the draft bridges. A
  `failed` rewrite is never bridged. `enqueueRewriteDraftForDraft` is
  unchanged (deterministic id/key — a re-enqueue is the same job row),
  only its caller moves (bridge instead of prepare-draft handler).
- Soul is the LAST step before publish: gate/approval → Gemini Soul
  rewrite (Soul doc + channel memory/naming) → publish.

### 11. Discount mix slot reconciled

`discount` is removed from `CONTENT_TYPE_TO_MIX`
(`scheduler-policy.ts`): a discount story no longer maps to the
`free_discount_indie` mix slot. The vocabulary comment drops from 24
to 23 labels. (The intake + pre-gate filters are the enforcement; the
mapping removal ends the live contradiction.)

## Consequences

- Auto-publish now needs substance (≥3 distinct claims, ≥2 sentences,
  ≥100 words), a verdict, a credible quote or none, a photo, and a
  non-discount topic. Drafts that fail go to human review or terminal
  rejection — the pipeline publishes less, better.
- With the rewrite flag ON, the auto path is: gate (model verdict
  required) → Gemini rewrite (Soul verdict) → re-gate → publish.
  Gemini spend moves from «every draft at creation» to «gate-approved
  drafts only».
- The human-approval path does NOT route through Gemini: a
  human-approved verdict-less draft publishes raw. That is an honest
  gap, not a hidden one — the panel approve flow has no rewrite step
  today; a follow-up can enqueue the rewrite on approve if the owner
  wants Soul on manual approvals too.
- No migration. Schema stays 13. `AUTO_GATE_VERSION` ag1→ag2,
  `AI_PROMPT_VERSION` v4→v5, `AI_REWRITE_PROMPT_VERSION` v1→v2.
- Honest gaps NOT changed here: PR #51 counting gap (owner sends count
  in the autonomous bucket); the rewrite handler's midnight deferral
  still clamped to 1h (ADR-0083 follow-up); OD-024 (migration 0014).

## Tests

- Gate: `insufficient_summary` (1 sentence, <100 words), distinct-claim
  dedupe (3 copies of one fact), `missing_verdict`, `off_topic_discount`
  (toaster-shape doc), eligible case with verdict + substance.
- Render: a document WITH `gameName` renders NO standalone line (GTA
  pin kept); the toaster quote never renders.
- Mapper + rewrite handler: anonymous quote stripped at creation;
  rewrite applies `verdict`, preserves the overwritten one as
  `rawVerdict`; rewrite prompt v2 / schema / guard byte pins updated.
- Drain + enqueue: a toaster-shape item is rejected at intake with zero
  job created and the item terminally `rejected`; a free-game item is
  NOT filtered.
- Bridge: an eligible draft gets its rewrite job enqueued after the
  gate and defers; a rewritten draft bridges; an off-topic verdict
  retires the draft.
- Scheduler: photo `none` → `retry_scheduled` / `photo_missing`, never
  a text send; budget-spent → boundary dead-letter.
- RSS: og:image attempts go oldest-first.
- Scheduler-policy: `discount` no longer maps.
