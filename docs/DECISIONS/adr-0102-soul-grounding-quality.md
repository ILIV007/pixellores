# ADR-0102 — Soul/grounding/content quality (Phase 71)

Status: implemented (app 1.67.0, schema 17, no migration). Rewrite
prompt v5 (Soul v1 unchanged).

## Gaps (step-0 audit + checklist)

Quote credibility checked attribution shape only (rumor→Sony msg 82,
reporter prose 63); near-dup title Jaccard missed same story reworded
(56/64, 75/78, catalog empty); distinct claims were exact-text only and
پ.ن padded substance; Exa fact-check ran only on missing numbers;
mixed-script names/typos, colon/& bidi, repeated/non-numeric figures,
no spoiler label, formulaic «باید دید», 🚨 prompt-only, game-page URL
parsed but never stored/rendered.

## Fix

- Quote stored only if verbatim inside quote marks in the (Exa-enriched)
  evidence, named speaker + speech verb beside it, no rumor/leak marker
  nearby; insider/source/rumor attributions never credible. Doubt drops
  the quote, never the post. Old stored drafts keep the render backstop.
- Story key without a catalog: distinctive title tokens + same event
  class within 72h merges as update, in funnel and against recent
  stories (one extra column, no new query). Template twins with no
  shared entity stay distinct. Limit: genuine same-game same-event
  follow-up within 72h merges.
- Substance: near-identical claims (Jaccard ≥0.6, same numbers) are one
  fact, quote-echo claims add nothing, body floor excludes پ.ن.
  Announcement-only/short bars unchanged on top. Exa enrichment already
  precedes AI/gate; heavy numeric/legal/rumor claims now also get the
  ONE cached fact-check search (observation only — a search miss never
  blocks a grounded draft; ungrounded numbers still require review).
- Rewrite guard: audit typos (می‌آاد/یادآوردی/کدم یکی/ششتا/معتقدست),
  mixed Persian+Latin token, «باید دید» refused; 🚨 downgraded unless
  raw facts are decisive. Verdict-repetition/dryness/closer-hash kept
  (distribution tested). Render: colon/& inside one bidi isolation,
  one consistent GTA name, no standalone game line, ⚠️ اسپویلر label,
  figures numeric/once/not in prose, inline text_link only for an
  allowlisted store URL verbatim from the source on the game name.
- Guides were already hard-rejected (ADR-0099, tested); dangerous
  leaks extended (source code/full game/build/ending). Rich publish
  report verified in code: link/source/format/Tehran time/photo/why —
  no gap, no change.

## Preserved / risks

AUTO unlimited, <50% resources (no new query/cron; ≤1 cached Exa search
per heavy draft), quiet zero cron, 3 lanes, Workers AI drafts/Gemini
Soul only, freshness/neuron/media, no AI label, no manual post.
Quotes will be rarer (verbatim English only) and output may dip;
natural proof pending (clean posts, no repeat story, album/video Dec 15).
Panel rewrite options stay in the panel phase.
