# ADR-0096 — Phase 66: owner-ordered quality fixes (bidi, AI label, verdict/substance, night flood, regen waste, provider filters, Exa enrichment)

**Status:** Accepted (2026-12-07, Phase 66)
**Deciders:** Nova (coordinator, owner standing grant 2026-12-05; Pixel merge/deploy/content delegated 2026-11-28, widened)
**Context:** ADR-0086 (substance fix), ADR-0092 (architecture: Workers AI drafts, Gemini edits/sends only), ADR-0094 (Soul rewrite on every path), ADR-0095 (Phase 65: repetition guard, varied closers, photo-less budget, no auto preview, substance bar, multi-photo, پ.ن last — shipped v1.61.0, PR #67, Dec 7 ~00:55).

## Live evidence (Dec 7, 2026)

Nova's checkup of the 12 posts published Dec 6–7 (msgs 34–45, read from
the @Nova_IVbot queue) found systemic flaws. Caveat, stated in the
checkup and binding here: 11 of the 12 drafts were approved BEFORE
v1.61.0 went live, so the Phase 65 guards never saw them — the flaws
are the OLD pipeline's output, not proof the guards are broken. The
one live proof of the new bar is the GTA 6 VGC draft rejected 3× by
the substance bar. Owner order Dec 7 ~08:02: «افرین! این ایرادات باید
درست بشن!» — fix ALL the flaws, plus bidi, the AI label, and
per-provider filters. Exa verdict (researched, owner-approved): yes,
narrowly — /contents for thin drafts, /search for targeted fact-checks
only. Owner order Dec 7 ~08:29: use the Exa token OPTIMALLY.

- **Bidi:** raw post bytes wrap EACH Latin word in its own U+2066 LRI
  … U+2069 PDI pair (`⁦GTA⁩ ⁦VI⁩`) — the two isolates get
  RTL-ordered on display → "VI GTA". Confirmed in msg 45 raw caption
  (`⁦Attack⁩ ⁦on⁩ ⁦Titan⁩ ⁦3⁩`).
- **AI label:** «تصویر: ساختهٔ هوش مصنوعی» appended under AI-regenerated
  posts (7 in a row, msgs 39–45). Owner: no AI-made label anywhere.
- **Verdict repeats summary 12/12** (msg 42 word-for-word). **پ.ن
  mid-post** in msgs 35 + 37. **Thin substance** (most posts 1–2
  facts; Corenswet = 1 vague claim). **Regen waste:** Japan got 3
  generations, 2 unused. **Overnight flood:** 9 posts 00:40–05:01,
  ~30 min apart. **🚨 overuse** on routine news (msgs 35, 40–43).
  **Typo** «بازیکنرای» in msg 44.
- **Msg 37 content error (serious):** claims the GTA VI Gustavo choice
  «روی داستان بازی تأثیر داره» — FALSE (verified via VGC + guides:
  shoot = Jason kills him, spare = Andrés shoots him; dies either way;
  no Criminal Profile / pay / ending change). Also frames a documented
  fact as rumor with unnamed source «گزارش‌ها».
- **PV preview:** an approval-pending post reached the owner's PV with
  no photo. D1: the only pending publication
  (`pub:auto:eddr_2e3f7c91d4de186436aefbf9afefb98d`, GTA 6 Amateur Hour
  guide, priority 60, run_after 09:30 Tehran Dec 7) was enqueued
  00:30:47 Dec 7 — 24 minutes BEFORE PR #67 merged (00:55:01) and
  before the deploy went live. At enqueue the live code was v1.59.0,
  whose Link 4.5 previewed EVERY newly-enqueued publication (the exact
  bug reported Dec 6 22:33). Hypothesis (a) STALE preview is confirmed
  with hard evidence; NOT a regression. v1.61.0 gates auto previews on
  `reviewEnabled` (`ADMIN_REVIEW_ENABLED` = false live) and only
  previews current-pass enqueues. No redundant second gate inside
  `sendReadyPost` (Ponytail — the tick gate is correct and tested).

## Decision

### 1. Bidi — one isolation pair per Latin phrase

`LATIN_RUN` in `editorial-post-render.ts` and `persian-format.ts`
had no space in its character class, so "GTA VI" matched as two runs.
Fix: match whole Latin phrases (segments joined by single spaces,
apostrophe in the middle class for "Child's Play") in ONE LRI…PDI
pair, in both files. Unit tests assert phrase order
(`⁦GTA VI⁩`, `⁦Attack on Titan 3⁩`,
`⁦Professor Layton and the New World of Steam⁩`).

### 2. AI disclosure line removed

`AI_IMAGE_DISCLOSURE_LINE` (`image-policy.ts`) + its append in the
scheduler's `resolveGeneratedImage` are deleted; the caption is now
the rendered text exactly. The image itself stays. Tests assert the
line is absent.

### 3. Spelling denylist (msg 44 typo)

New `checkRewriteSpelling` in `rewrite-guard.ts` + seeded
`PERSIAN_SPELLING_DENYLIST` (`بازیکنرای`), refusal code
`spelling_denied`, wired in the rewrite-service guard chain after
numbers, before repetition (retry-once-then-reject like other guards).
Matching folds Arabic letters and strips ZWNJ so variants match;
denylist is distinctive-misspellings-only.

### 4. Rewrite prompt v4

Rule 5: 🚨 only genuinely breaking/determining news (shutdown,
record, major launch/cancellation — something that changes today's
reader behavior); routine official announcement (reveal, date, port,
trailer) is 🎮 or 🔵, not 🚨. Rule 3: Iranian angle only when
genuinely relevant — never forced (fixes the msg-43 non-sequitur).

### 5. Category-based auto priority — only breaking news stays P1 overnight

Root cause of the flood: EVERY publication got priority 80
(`AUTO_PUBLISH_PRIORITY_SCORE` / `HUMAN_PUBLISH_PRIORITY_SCORE`),
80 is P1 (75–89), and P1 is NOT quiet-gated (blueprint pin; quiet
01:00–08:30). New `autoPriorityScoreForCategory` (P1=80, P2=60):
only 🚨 stays P1; 🔴/🏆/🎮/🟢/🔵 → P2 (60, quiet-gated until the
07:00 window); unknown/missing emoji fails open to P1. Human-approved
stays 80 untouched. ~30-min spacing is the anti-robot gap rule
(unchanged). Integration proof over real D1: a 🎮 draft at 03:00
Tehran enqueues at 60 and stays pending with run_after ≥07:00.

### 6. Regen reuse + photo-less budget counts AI images

`resolveGeneratedImage` always generated fresh and
`insertGeneratedAsset` did NOT store `source_item_id`. Fix: store it

- `findGeneratedAssetBySourceItem` (newest 'uploaded' generated asset
  for the item — only 'uploaded' assets hold a telegram_file_id;
  'validated' assets' bytes are gone) + scheduler reuses it. AND the
  budget window counted publications with ZERO media_usages — a regen
  post HAS a usage, so it never counted (why 7 AI images ran in a row).
  Fix: count posts without a SOURCE photo (join media_usages →
  media_assets, `ai_model IS NULL`).

### 7. Per-provider filters (stage 3 of the shared intake funnel)

**Honest constraint: RSS feeds carry NO view counts and NO comment
counts — those signals are not obtainable.** Real signals: hasPhoto
(og:image / media_assets), source trust tier, and cross-outlet
coverage (funnel stage-2 near-dup siblings from DIFFERENT sources).
Exa does NOT give view/comment counts either — it does not solve the
popularity filter. Design: stage 3 in the shared funnel, after topic
(1) and near-dup (2); coverage = distinct OTHER sources in
merge/hold near-dup pairs (same-source siblings do NOT count);
filtered rows are HELD this pass only (stay `new`/`queued`), never
terminally rejected — coverage can arrive later, the 47h freshness
gate ages them out. Config in `sources.config_json` under
`providerFilter` (`rule` / `minTrustTier` / `requirePhoto` /
`minCoverage`); invalid config fails open to defaults. Defaults:
trust floor 90, coverage min 2, evidence min 200 chars — tuned so the
channel does not starve (Dec 1–5 dead-pipeline lesson). Live source
data (Dec 7): all 7 enabled sources are RSS; excerpt lengths Gematsu
avg 102 (13/13 thin), VGC avg 55 (9/9 thin), IGN avg 605 (28/36
thin); photo rates Gematsu 2/13, IGN 34/36, VGC 8/9.

### 8. Exa enrichment + targeted fact-check

New client `src/adapters/ai/exa-client.ts` (Gemini-adapter
discipline: injected transport, key in `x-api-key` header only,
`redirect: 'manual'`, bounded reader, typed outcomes, never logs the
key/bodies; fixed origin `https://api.exa.ai`). New service
`src/application/editorial/exa-enrichment.ts`, hooked into
`prepare-draft-handler.ts` behind the independent fail-closed
`EDITORIAL_EXA_ENRICHMENT_ENABLED` gate (ships `true` on preview)
AND the `EXA_API_KEY` worker secret (set Dec 7 as a Cloudflare secret
on pixel-preview; no key ⇒ no dep ⇒ zero Exa calls).

- `/contents`: ONLY for thin excerpts (< 200 chars) that would
  otherwise fail the substance bar — BEFORE the AI call, so the AI +
  evidence/fact guards all judge the SAME enriched text (≤4000 chars,
  `truncated: true`), with an `enrichment` provenance record in
  `document_json`. Batch API (1–100 URLs/call); this service passes
  its job's single URL; any future multi-URL caller reuses it.
- `/search`: ONLY when the fact guard reports missing number/date
  tokens — ONE Lite search (`type: 'lite'`, 3 results, highlights
  only) for the FIRST such claim; an `externalCorroboration`
  observation (lexical digit-folded match, never a truth verdict)
  rides in `document_json`. No unwitnessed numbers ⇒ zero searches.
- Cache per URL/query in KV (30d TTL) — the same article is NEVER
  fetched twice; cache is fail-soft (absent binding ⇒ uncached, never
  a failed draft). Direct fetch as fallback ONLY when Exa was
  attempted and failed, through the guarded safe-fetch transport
  (HTTPS-only, the article's OWN host as the allowlist, validated
  redirects, 10s deadline, 512 KiB cap); direct-fetch results are NOT
  cached (a transient Exa outage must not lock the fallback text in
  for 30 days). Any failure returns null and the draft proceeds on
  its original excerpt exactly as before.
- Expected volume: thin drafts are a minority of ~10–15 drafts/day —
  a few hundred /contents pages/month at most ($1/1,000 pages ≈
  $0.30/mo) + a few dozen Lite searches/month, far inside the free
  tier ($10/mo + $10 onboarding bonus, ~2,500 Lite searches/mo).

### 9. Published posts corrected in place (msg 37 + msg 44)

Via @Pixel_IVbot `editMessageCaption` (both HTTP 200, verified from
API responses): msg 37 rewritten (Gustavo dies either way — shoot =
Jason, spare = Andrés; no profile/pay/ending effect; verdict = new
angle; پ.ن last; 🎮; "GTA VI" / «Child's Play» single-isolated);
msg 44 typo fixed + AI-disclosure line removed. No delete/repost.

## What this phase does NOT do

- **Full-article fetch is Exa, not a scraper** — the ADR follow-up
  from Phase 65 is closed by §8 above.
- **No per-post search, no per-attempt re-fetch** — the cost rules in
  §8 forbid both; a design choice that would multiply calls loses to
  the cheaper one.
- **No redundant second preview gate** — the PV case is a stale
  v1.59.0 preview (§Live evidence), not a regression.
- **Repetition guard NOT re-proven here** — the 12/12 verdict
  repetition predates v1.61.0; the guard's first live proof is still
  the next FRESH draft (the GTA 6 VGC rejection is the only live
  proof so far, and it proves the substance bar, not the repetition
  guard). The remaining work is re-running the guard on queued old
  drafts and/or dropping a verdict that adds nothing.

## Verification

- `npm run check` (full gate) — see the PR.
- Handler integration test (real D1): a thin item enriches before the
  AI call (the AI evidence input carries the enriched marker, not the
  thin RSS excerpt), the fact guard flags the unwitnessed number, ONE
  search runs, and `document_json` carries `enrichment` +
  `externalCorroboration` in the same commit; gate-off test asserts
  both keys are absent (accepted shape byte-identical).
- Live verification pending: a FRESH post proving bidi phrase order,
  no AI label, verdict adds a new angle, پ.ن last, substance ≥2
  facts, photo or regen, no approval preview in auto mode — plus a
  fresh thin draft carrying `enrichment.source: 'exa_contents'` (the
  key-validity test: a bad key returns 401 → `auth_failed` → fail
  closed, no enrichment record).

## Migration / version

No migration, schema stays 15. App version bumped by the phase PR.
