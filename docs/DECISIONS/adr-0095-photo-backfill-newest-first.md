# ADR-0095 — og:image backfill newest-first (photo pipeline starvation fix)

**Status:** Accepted (2026-12-06, Phase 65) — **extended same day** by the
owner's four orders (22:33 Tehran, verified live by the parent): repetition,
post-structure variety, the photo-less policy, and the approval-preview bug.
The extension is §"Extension — owner orders Dec 6 ~22:33" below; the
backfill decision above is unchanged.
**Deciders:** Nova (coordinator, owner standing grant 2026-12-05)
**Context:** ADR-0068 (og:image resolution bounds), ADR-0079 (cap 2 → 8,
ingest commit mints one media row per inserted imaged item), ADR-0086
§9 (og:image oldest-first "fair queue"), ADR-0088 amendment (DLQ
resurrection newest-first — the same starvation pattern, fixed the same
way). Photo-mandatory at send (ADR-0086 §5) and AI images OFF for news
(owner decision 2026-11-28) are untouched.

## Live evidence (Dec 6, 2026)

The Soul rewrite works — the Fareidolia draft (Gematsu, fresh 18:26)
got a Gemini Soul rewrite (news_rewrite succeeded 18:45:55, rewritten
conversational Soul voice, no repeated sentence). But it NEVER
published: publication `pub:auto:eddr_1165a448e26a568784ff4f88f3cd2b80`
is `dead_letter`, attempts 3/3, last_error `attempt_budget_spent` — all
3 attempts failed `photo_missing` (19:35, ~19:50, ~20:05). The Gematsu
RSS item carries NO image (raw_json has no image fields, zero
media_assets rows).

Measured the same evening, live:

- The Gematsu feed returns **20 items, ALL imageless in the RSS**
  (0 with an image field) — every Gematsu image must come from the
  per-poll og:image article fetch. The Fareidolia item is the FRESHEST
  in the feed (pubDate 10:15:14 UTC = 13:45:14 Tehran).
- `resolveOgImages` (`src/connectors/rss.ts`) iterates OLDEST-first
  within the poll window, cap 8 per feed per poll. With a 20-item
  all-imageless window the 8 oldest consume the cap; the 12 freshest —
  including any item that just arrived — get no fetch.
- The arrival poll is the ONLY chance an item gets an image: item ids
  are fresh UUIDs per poll attempt (`poll-handler.ts`), and the ingest
  commit mints media rows only for inserted items — a re-processed
  duplicate never mints a row, and its in-memory re-resolved imageUrl
  is discarded (raw_json is written only on insert). Send-time photo
  resolution reads the image URL from raw_json only, so an item
  committed imageless can never gain a photo later.
- Gematsu D1: 165 source_items, **150 imageless** — the accumulated
  backlog of this same starvation. Budget is NOT the cause
  (150/day, 94 used at 21:32, no last_error, 0 consecutive failures).

So a fresh item must win an article fetch on its arrival poll, and
oldest-first denied it: it had to wait for ~12 newer items (~12 h at
Gematsu's rate) to enter the oldest-8 — but drafting happens within
hours, and its 3 publication attempts all failed before that.
Photo-mandatory worked as designed (no text-only post went out); the
pipeline starved its own fresh item.

## Decision

### 1. og:image backfill newest-first

`resolveOgImages` iterates NEWEST-first (index 0 → end; the feed
arrives newer-first). The cap stays 8 per feed per poll; every other
behaviour is unchanged (fail-soft on fetch failure, budget denial
stops og:image for the poll, items commit with or without an image,
returned item order unchanged).

Why this is the complete fix for the observed failure: a fresh item is
at the front of the feed on its arrival poll, so it wins one of the 8
fetches immediately (Gematsu publishes ~1–2 items/hour — far under the
cap). A burst of >8 new imageless items in one poll leaves the excess
for the next changed poll, where they are still near the front.

Why this does not re-introduce msg 33 (the VGC Simpsons item starved
under the old freshest-first): that starvation happened under cap 2 —
only the 2 freshest items won a fetch per poll. With cap 8 the
freshest items all win on arrival. The oldest items in the window are
the ones that can safely wait: only fresh items can publish
(fresh-first drain, newest-first DLQ, 48h gate), and photo-mandatory
means an imageless old item simply never publishes — never a
photo-less post, as msg 33 was.

### 2. What is NOT built (deliberate)

No draft-time og:image fetch. It would add a new network fetch +
budget charge + D1 write to the draft path for a failure mode the
evidence does not show (no budget denials, no transport errors on
Gematsu). If an arrival-poll fetch ever fails transiently, the item
stays imageless — that is the documented residual below, and the
draft-time fetch is its named follow-up if live evidence ever shows
it. No new image system; the existing og:image fetch is reused.
AI image generation stays OFF.

## Residual (honest)

- An item whose arrival-poll article fetch fails (budget denial,
  transport throw, no og:image on the page, >8 new items in one poll)
  stays imageless — first-poll-only minting has no second chance.
  Follow-up if evidence shows it: fetch og:image at prepare-draft
  time for the item being drafted.
- The 150 already-committed imageless Gematsu items cannot gain
  images from polls (duplicate re-commit mints no row). Most are past
  drafting age; no backfill is attempted — they age out by design.
- The dead-letter Fareidolia publication stays dead-letter (no manual
  requeue/resurrection — the daily allowance is a designed guard).

## Tests

- New regression test (RED-first, failed on oldest-first): a 20-item
  all-imageless feed in the Gematsu shape — the freshest item gets its
  og:image on the arrival poll, the 8 freshest win the cap, the first
  article fetch is the freshest item's URL.
- The three order-pinning og:image tests flipped to newest-first
  (two-item fetch order, cap-8 budget, no-og:image article).
- No migration, schema stays 15.

**Version:** 1.59.0 (app), schema stays 15, no migration.

## Extension — owner orders Dec 6 ~22:33 (Phase 65, v1.60.0)

The owner reviewed the two newest posts himself (Power Rangers
delisting, Japan releases — both auto-approved, rewritten, 0
media_assets, scheduled 23:16/23:17) and sent four corrections. All
four are part of Phase 65. The backfill above stays the primary photo
path.

### Order 1 — repetition: the verdict restates the summary

Live evidence: in BOTH posts the verdict restates the summary (same
facts, near-identical wording); the headline restates the summary's
main point too. Post A says "delisted from all platforms" 3×
(headline + summary + verdict) and "online support ends late this
month" 2×. Post B says "various platforms" in summary + پ.ن + verdict,
"Japan" in headline + summary + پ.ن + verdict.

Root cause (the exact place): the Soul rewrite, not the draft. The
draft prompt v5 rule 7b already writes a verdict ONLY when the
evidence has an evaluation — it is unchanged. The rewrite prompt v2
rule 7 REQUIRED a verdict and its fallback was «یک جمع‌بندی خنثی از
همان فکت‌ها» (a neutral summary of the same facts) — by design a
restatement, used whenever the raw draft carried no evaluation.

Fix (rewrite prompt v3, `pixel-news-rewrite-v3`):

- Rule 7 rewritten: the verdict must ADD a new angle only — a
  consequence, an implication, a question to the reader, or what to
  watch next — and must NEVER restate the summary's facts. The v2
  neutral-summary fallback is gone. The headline is a short punchy
  hook, not a full restatement of the summary's first sentence.
- Verdict stays REQUIRED (schema + guard `empty_rewrite` unchanged):
  the auto-gate step 9 requires a verdict in the document, and making
  it optional would push verdict-less posts to human review.
- Deterministic guard (`checkRewriteVerdictRepetition` in
  `rewrite-guard.ts`): normalized word-overlap between verdict and
  summary (ADR-0066 digit folding, punctuation split keeping
  ZWNJ-joined words whole, Persian stopwords dropped, one suffix strip
  only with length floors); refuse with code
  `verdict_repeats_summary` at overlap ≥ 0.7 (verdicts with < 4
  content words pass). A refusal rejects the attempt — the ladder
  falls to the next Gemini model, same as a numbers refusal; it never
  publishes a repeated verdict. Calibration on the real posts: Post A
  overlap 0.765 (refused), Post B 0.75 (refused), a genuine new-angle
  verdict 0.4 (passes).

### Order 2 — no پ.ن on every post; no predictable pattern

Live evidence: both posts share the IDENTICAL structure (headline +
summary + «پ.ن:» + verdict) and both end the summary with a «پ.ن:»
line. The rewrite prompt v2 said the پ.ن was optional («می‌توانی…،
اجباری نیست») but Gemini wrote it every time.

Fix (rewrite prompt v3):

- New rule 8: the summary's closing MUST vary per post — one of five
  shapes: «پ.ن:» admin aside / a question to the reader / a one-line
  reaction / a short context note / NO closer at all. The پ.ن is the
  exception, never the default.
- Deterministic shape: `pickCloserShape(draftId)` (FNV-1a hash of the
  draft id mod 5) is passed into the rewrite user prompt as an
  explicit per-post instruction. `stripTrailingPostscript(summary,
shape)` enforces it: a trailing «پ.ن:» line (or inline trailing
  «پ.ن: …») is stripped when the shape is not `ps`; a mid-summary
  «پ.ن» is left alone; a summary is never emptied.
- Honest limit: the shape is hash-based, not stateful — it varies
  across posts but does not GUARANTEE two consecutive published posts
  differ (no cross-post state is kept). The sanitizer is the hard
  enforcement; the prompt is the variety instruction. A stateful
  round-robin was deliberately not built (it would need a D1 counter
  advancing on rewrites that never publish).

### Order 3 — photo-less policy (supersedes "AI images OFF" for this subset)

Owner order: "photo-less posts must be as low as possible — around
10%! And of that [photo-less share], half should get an
AI-regenerated image and become photo'd!" Reading: photo-less ≤10% of
all posts; of those, HALF get an AI-regenerated image first — truly
photo-less ends at ~5%. This CHANGES the original brief's "AI image
generation stays OFF": regeneration is now ON for (half of) the
photo-less posts. The backfill above stays primary; this is the safety
net.

Fix (new `src/domain/publishing/photo-less-policy.ts` + store query +
scheduler restructure; the PR #33 image path is reused, not rebuilt):

- Budget window: the last 20 published posts within 7 days
  (`readPhotoLessBudgetWindow`: one bounded newest-first ids query +
  one `media_usages ... IN (...) GROUP BY` — a published post with 0
  usage rows is photo-less, since a text send records no usages). The
  7-day bound keeps pre-policy photo-less posts (e.g. msg 33, Nov 28)
  from consuming slots.
- Cap: at most 2 photo-less per window (10%). Slot order is the
  "half": the FIRST photo-less candidate per window is regen-first
  (attempt generation via the existing `resolveGeneratedImage`; on
  failure it falls back to the photo-less slot — a provider failure
  must not kill the post); the SECOND candidate is photo-less-allowed
  (publish as text, no regen attempt); at 2 the post retries
  `photo_missing` as before. The budget read is best-effort — a D1
  failure fails closed to retry.
- `AI_IMAGE_ENABLED` flipped `"false"` → `"true"` in the
  `[env.preview]` block of `wrangler.jsonc` only (dev default stays
  `"false"`). The image service is therefore wired in the cron and the
  web panel when the Workers AI binding is present (it is). Image
  policy caps are unchanged (10 attempts/day, 2000 neurons/day,
  flux-1-schnell 58/image) — they bound the regen cost.
- The photo-mandatory block now reads `photo.kind === 'none' &&
reason !== 'photo_seam_absent' && !photoLessAllowed`. All other
  `none` reasons (rights, ledger, seam) keep today's retry behavior;
  the budget is consulted only for `photo_no_image` /
  `photo_no_source_item`.
- Residual: the two posts live at ship time (Power Rangers 23:16,
  Japan releases 23:17, both 0 media_assets) were scheduled under the
  old code and will die `photo_missing` before this deploy lands —
  they are not rescued (no manual requeue/hand-publish, per the
  standing rule); the policy governs the pipeline from this deploy on.

### Order 4 — approval-preview bug

Live evidence: the bot sent two posts "for approval" while
approval/review mode is OFF (`ADMIN_REVIEW_ENABLED=false`), with a
header carrying non-post text (the time). Root cause: Link 4.5 in
`runBridgeTick` previewed EVERY publication the bridge created this
pass — including auto-bridged ones — with header `readyTitle` +
`readyNextTickLine` («📅 Ready to publish» + «⏰ Next bridge tick:
~5 min»).

Fix:

- The Link 4.5 preview list is split by origin: swept
  human-approved publications are previewed ALWAYS (the
  human-approval path); auto-bridged publications are previewed ONLY
  when review is ON. `reviewEnabled` is a new optional
  `BridgeTickDeps` field (absent = false, fail closed), wired from
  `parseAdminReviewConfig(...).reviewEnabled` in the cron and passed
  explicitly as `false` from the web-panel and bot-panel Force ticks
  (neither carries the flag — they fail closed to no auto preview;
  human-approved previews still go out). The manual-preview call
  sites (telegram-ingress tap, web-panel approval-mode publish) are
  untouched — they are explicit owner actions.
- The header is dropped entirely from `sendReadyPost` AND
  `sendDryRunPreview`: the preview is the rendered post + its buttons,
  nothing else. `readyTitle`, `readyNextTickLine`, `readyDryRunTitle`
  are removed from `AdminPanelUiStrings` (EN + FA). The Link 5 rich
  `✅ Published` report is untouched — it is the post-publish
  notification and stays for every sent post.

## Tests (extension)

- Orders 1+2: `tests/unit/ai-rewrite-stage.test.ts` (58) — v3 byte-pins,
  guard on the verbatim Post A/B fixtures (both refused), new-angle
  pass, picker distribution (≥3 shapes over 12 ids) + stability,
  sanitizer strip/keep/never-empty; `tests/integration/rewrite-draft.test.ts`
  (14), `phase64-soul-rewrite-report.test.ts` (8),
  `bridge-content-quality-gates.test.ts` (12) — v2 pins → v3.
- Order 3: `tests/unit/photo-less-policy.test.ts` (5) — all three
  decisions + boundaries; `tests/integration/publication-98-photo-less-policy.test.ts`
  (8, real D1) — store window counting (empty, photo-less vs photo'd,
  7-day exclusion, newest-first limit) + scheduler (slot 1 generated
  send; slot 1 regen-fails → text send; slot 2 text send with 0 image
  calls; exhausted → `retry_scheduled`/`photo_missing`). Seven existing
  tests that asserted the old absolute ADR-0086 §5 rule ("never sent
  as text") were updated to the owner order (97: generation-fails /
  caption-too-long / service-not-wired now assert a text send on the
  photo-less slot; 82/85/94 retry-path tests seed the budget to
  exhaustion first).
- Order 4: new `tests/integration/phase65-approval-preview.test.ts`
  (3, real D1) — review OFF + auto → 0 previews, publication still
  bridged; review ON + auto → preview sent, header absent; swept
  human-approved + review OFF → preview sent, no header.
  `tests/integration/admin-panel-ready-post.test.ts` updated — sent
  text equals exactly the rendered post, buttons unchanged.

## Extension — owner orders #5, #6, #7 + media correction (Dec 6 ~23:18–23:25, v1.61.0)

### Media correction (parent, Dec 6 ~23:24 — read first)

The parent's earlier "0 media" readings were WRONG — a bad JOIN via
`story_merges` that silently returns 0. The correct check is a DIRECT
query on `media_assets.source_item_id` (from the draft's
`sourceReport.sourceItemId`). Verified by direct queries:

- Power Rangers (IGN): **1 photo, status uploaded, telegram_file_id
  PRESENT, created 21:40** (before the 21:50 draft) — that is why
  published msg 35 has a photo. The "0 media" for this draft was a
  join error.
- Corenswet (IGN): **1 photo, status validated, created 22:35, NO
  file_id yet** (the scheduler uploads at send time). The order-5
  claim "0 media / will die photo_missing" was WRONG. Its publication
  is still pending (scheduled ~00:08 Dec 7); it should land WITH a
  photo.
- Japan (Gematsu): **0 media rows — genuinely photo-less.** Its
  publication is `retry_wait`, attempt 1, `photo_missing` (23:58).
- Fareidolia (dead_letter photo_missing 3x) is still a genuine photo
  failure — the scheduler itself failed 3 times. That one stands.

Implication: the backfill fix is WORKING for new items (Corenswet
validated 22:35, after the v1.59.0 deploy at 22:07). Honest precision:
Corenswet's image came from the IGN RSS (`imageUrl` in raw_json), so
its row was minted at ingest from the RSS image — it proves the
post-deploy ingest→media pipeline works for new items, but the STRICT
newest-first backfill proof (a fresh Gematsu item gaining a row on its
arrival poll) is STILL pending: no fresh Gematsu item has arrived
since the deploy. Japan is the remaining photo-less case; under Order
3 it would have taken the regen-first slot — under the live old code
it will die `photo_missing` (~00:17) before this deploy lands
(~01:00). Not rescued (no manual requeue/hand-publish).

### Msg 35 quality verdict (published Power Rangers post)

Repetition (counted): "delisted from all platforms" 3× (headline +
summary + verdict); "online support/servers end late this month" 2×
(summary + verdict); "soon no access" in the summary + implied by the
verdict; the full game name 3×. The verdict adds ZERO new
information — pure restatement of the summary's two facts, in a MORE
formal register («حذف شده»، «خاموش خواهند شد») than the summary's
conversational Soul voice. Voice is inconsistent within one post.
Substance: exactly 2 facts, both from the 2-sentence source excerpt —
no third beat (no WHY, no what-happens-to-owners, no quote). The پ.ن
is the only fresh angle, but it sits in the MIDDLE (before the
verdict). Photo: present (1 photo, uploaded). Better than Corenswet
(Soul in the summary + a photo), but it FAILS orders 1–2 (repetition

- predictable structure) and the verdict kills the Soul voice at the
  end. This post is the concrete test case for orders 1, 2 and 7.

### Order 5 — the Soul/substance bar (MOST IMPORTANT)

Live evidence: the Corenswet draft (eddr_096fa61e79…, auto_approved
22:46, rewrite: rewritten v2) is an ANNOUNCEMENT, not a post. The
source excerpt is 2 vague sentences with NO substance — no quote, no
detail, no specifics about WHAT Corenswet actually said. Llama
extracted exactly 1 claim. The summary is one announcement sentence
("he reacted and talked about the path ahead") with zero content. The
Soul rewrite RAN but the output stayed dry/formal — because there is
nothing to rewrite WITH. Gemini cannot invent what he said. The
rewrite stage polishes thin drafts instead of rejecting them. The
short-news gate (eligible_short, ≥1 claim) let a 1-vague-claim
announcement through. Owner: "without Soul, dry and lifeless... the
topic is interesting but there is NOTHING in the post... it's
half-finished!"

Fix (two enforcement points):

- DRAFT/GATE: the short-news bar is raised — a short post needs ≥2
  DISTINCT facts OR a real quote. `meetsShortNewsBar` now requires
  `distinctClaimCount >= AUTO_GATE_SHORT_MIN_DISTINCT_CLAIMS (2)` or
  `hasDocumentQuote()` (presence of a non-empty `quote.text` — the
  mapper only writes the field with credible attribution, ADR-0086
  §6). The Corenswet draft (verbatim: 1 claim, no quote, 1-sentence /
  28-word summary) now evaluates to `requires_review` /
  `insufficient_claims`, NOT `eligible_short`. The full bar (3 claims
  / 2 sentences / 100 words), topic-filter order, and verdict step are
  untouched.
- REWRITE: the rewrite is now JUDGED. `checkRewriteAddsSoul({ rawSummaryFa,
rewrittenSummaryFa })` refuses with code `rewrite_still_dry` when the
  fraction of the rewritten summary's content stems present in the raw
  summary's stem set is ≥ 0.8 — only a true echo is refused, so a
  revoiced rewrite that keeps the facts but changes the wording passes
  (reuses the repetition guard's `rewriteContentStems`, no new
  stemmer). Chained in `rewriteNewsDraft` as numbers → repetition →
  dryness, first failure wins, same rejected-attempt semantics.
  "Retry once, then reject" is the pre-existing architecture:
  `AI_REWRITE_MAX_ATTEMPTS_PER_DRAFT = 2` (policy.ts:170) enforced by
  the rewrite-draft-handler (invocation 1 fails → pending → invocation
  2 fails → `rewrite.status = 'failed'`), and the bridge NEVER bridges
  a failed rewrite (auto-publish-bridge.ts:666) — so a dry-on-all-models
  rewrite never becomes a post. Calibration: verbatim echo 1.0 →
  refused; one-word change on a 13-stem summary ≈ 0.92 → refused;
  exactly 4/5 kept = 0.8 → refused (inclusive); genuinely revoiced
  ~0.15 → passes; 3/5 kept = 0.6 → passes. Honest caveat: on very
  short summaries a single-verb swap can still hit 0.8 — the cost is
  one ladder step (the next model gets a fresh chance to revoice), not
  a lost post.
- NOT built: the full-article-text fetch. Rejection is the enforcement;
  the fetch (which would let thin drafts be enriched instead of
  rejected) is the named follow-up.

### Order 6 — multi-photo: send them ALL, as a rich slideshow

Owner: "if the provider had several photos in media form, send them
ALL! ... put the photos as a rich slideshow!"

Where the one-photo limit was (confirmed by reading the chain): the
send path ALREADY had a multi-photo album (`resolveEditorialPhotoAssets`,
`EDITORIAL_ALBUM_MAX_PHOTOS = 4`, album plan → `sendMediaGroupRich`,
caption on the first photo) — but the album only ever grew via
_several reference items × 1 photo_. Upstream, one photo per item was
baked in at every step: `extractOgImage` (rss.ts) returned the FIRST
og:image only; `ParsedFeedItem` carried a single `imageUrl`;
`normalize.ts` validated a single `imageUrl` into `raw_json.imageUrl`;
the poll-handler kept one `mediaAssetId` per item; the ingest minted
one row per item; the scheduler read ONE `extractImageUrlFromRawJson`
per reference item.

Fix: (a) `extractOgImages()` (og:image + twitter:image, distinct,
document order, cap 4; `og:image:width/:height/:secure_url` never
match; NO inline-`<img>` scraping — too noisy); `resolveOgImages`
sets `imageUrl` = first + `imageUrls` when >1 (one article fetch, no
extra requests; items with a feed image still skip the fetch). (b) The
plumbing carries it: `ParsedFeedItem.imageUrls` (optional),
`normalize.ts` validates/dedupes/caps at 4 into `raw_json.imageUrls`
(key written only when >1, so single-image rows are byte-identical to
before), poll-handler one fresh id per URL, ingest mints one
`media_assets` row per distinct URL (same `WHERE NOT EXISTS` dedup;
attribution is now the URL's own host). (c) The scheduler's new shared
`collectEditorialPhotoCandidates()` gathers ALL distinct URLs of ALL
reference items, in order; `resolveEditorialPhotoAssets` resolves them
with the existing ledger lookup + rights gate + insert fallback,
stopping at 4 _usable_ photos (a refused URL never consumes a slot).
The evidence path (`resolveEditorialAlbumBindings`) mirrors it exactly
— it must re-derive the exact album the send path builds, or a
multi-photo album could send but never heal (this also fixes a latent
mismatch: the old evidence code returned `album_evidence_underivable`
if _any_ URL was unresolvable, while the send path _skips_ such URLs
— now both skip in order).

Send shipped: **media group, NOT sendRichMessage slideshow.**
`sendMediaGroupRich` is the existing ADR-0071 seam (caption on the
first photo, per-ordinal delivery records, usage bindings, shape gate,
shape-aware evidence heal). `sendRichMessageBlocks` (Bot API 10.1) is
a blocks transport for text/panel posts with no photo-slideshow
contract and no ledger/evidence discipline — using it would have meant
building a new send transport. The media group IS the swipeable
slideshow in the channel client. Photo-mandatory now means: at least
one photo, and ALL available photos go out (up to 4). A single-photo
post where the source had 3 photos is a defect by test (1 item → 3-photo
album with ordinals/usages/file_ids; 5 URLs → capped at 4; legacy
single-row item self-heals to 3 at send time; blocked middle photo
skipped, other 2 still album).

### Order 7 — the پ.ن goes LAST

Owner: "پ.ن هم باید اصلا خط اخر باشه!" — the پ.ن must be the VERY
LAST line of the post (after the verdict, before the footer). Msg 35's
layout (پ.ن in the middle, verdict after it) is the bug.

Fix (render-time only — the stored document and the auto-gate, which
reads `summaryFa` for the summary floor, are untouched): the render
splits a trailing «پ.ن: ...» from the summary (`splitTrailingPostscript`,
mirroring the two trailing shapes `stripTrailingPostscript` recognizes
— a final line starting with `پ.ن`, or an inline trailing `پ.ن: …`)
into a separate postscript block. New block order: Title → Body
(without the پ.ن) → Quote → Figures → Verdict → **Postscript** →
Footer. New `BlockRole 'postscript'` + `buildPostscriptBlock` (plain
text, same treatment as the verdict). Caption priority: title 0,
figures 1, body 2, quote 3, verdict 4, postscript 5, footer 6 — a
postscript that would push the caption over budget is dropped only
after the verdict is kept, never ahead of it. A mid-summary «پ.ن» is
not trailing and stays in the body; a summary that would empty out is
returned unsplit.

## Tests (extension, orders 5–7)

- Order 5: `tests/unit/auto-gate.test.ts` (42) — Corenswet verbatim
  pin (`requires_review` / `insufficient_claims`), same brief + a real
  quote → `eligible_short`, two copies of one fact → still
  `insufficient_claims`, empty quote text → no quote; two pre-existing
  tests that encoded the old ≥1-claim bar updated. `tests/unit/ai-rewrite-stage.test.ts`
  (65) — dryness guard (echo 1.0 / 0.92 / 0.8 refused, revoiced 0.15 /
  0.6 passes) + service-chain tests. `npx tsc --noEmit` clean on the
  Order 5 files.
- Order 6: 8 files, 144 passed — `connectors-rss` 24,
  `feed-reader-image` 18, `ingestion-normalization` 31,
  `ingest-media-assets` 5, `publication-94-photo-send` 19 (14 old + 5
  new), `publication-85-album-wiring` 18, round15-design-ownership +
  recovery. `tsc --noEmit` clean; scoped `eslint` on touched files
  clean.
- Order 7: `tests/unit/editorial-post-render.test.ts` (36: 29
  pre-existing + 7 new) — trailing پ.ن line + verdict → byte-exact
  expected text (پ.ن after the verdict, last content line, occurs once);
  inline trailing پ.ن splits the same way; no پ.ن → unchanged
  (GTA expected text byte-for-byte); پ.ن with no verdict → پ.ن last;
  mid-summary پ.ن → stays in the body; caption with fitting postscript
  → identical to text render; caption over budget → verdict kept,
  postscript dropped, `trimmed: true`, ≤1024 units.

**Version:** 1.61.0 (app), schema stays 15, no migration.
