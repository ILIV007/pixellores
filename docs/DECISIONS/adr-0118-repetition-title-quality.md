# ADR-0118 — No repetition, complete titles (Phase 87)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner order 2026-12-15: repetition is bad; a clean,
tidy post whose title is complete and good)

Live msg 111: a 4,000-char interview extracted to one real claim plus
a future-release tautology, the raw summary declaring the evidence
insufficient, then a 16-word title repeated by a 27-word body and
`eligible_short`. Root causes, each fixed once: rewrite rule 2 put
every claim fact in the summary and rule 7 then asked for a title
hook (duplication by design); the only repetition guard was
verdict-vs-summary; nothing judged extraction against evidence size;
a thin original whose direct fetch landed in [800, 2000) never got
the Exa second look an uncertain original got.

Rewrite v8: the claims checklist spans title + body, each fact
exactly once (the number guard already judged the combined post); a
complete one-line informative title (who/what/key detail, no
clickbait or truncation, long game names whole — the schema refuses
a newline headline); the body starts at the next concrete detail,
one new detail or angle per sentence; closer and verdict distinct.
Grounding, Soul and emoji rules unchanged. One lexical guard on the
existing stems refuses near-duplicates with stable codes
(`body_repeats_title` at 70% of the first sentence, directional so a
long name plus substantial detail passes; `summary_sentence_repeated`
at 80%; the verdict bar now over title + body) on the existing Gemini
ladder, and again in the auto gate for any already-rewritten post —
a clean older rewrite passes, a repetitive one is retired by the
bridge or dead-lettered pre-send, never stranded and never edited by
deleting a sentence.

Extraction substance is one shared bounded check, not a semantic
classifier: a self-declared "not enough evidence to summarize" (a
rumor that lacks confirmation is real news and does not match), or
rich evidence (>= 2,000, one shared line) with under three meaningful
distinct claims — a vague future-release claim with no digit,
platform, season or month earns nothing. In the draft ladder that is
an invalid attempt: the one cheap 8B repair with a substance
instruction, then 70B, same <= 3 calls and budgets. A stored rich
under-extracted draft is never `eligible_short`; genuinely thin
briefs keep their exact bar, and no threshold or cap moved. Exa: a
thin direct result under the rich line gets the second look with the
direct text as fallback.

Limits: lexical guards catch near-duplicates, not paraphrased
repetition or a dull-but-distinct body; rich items that truly carry
under three facts now retire instead of posting short; one extra
cached Exa page at most per thin-direct draft. App 1.83.0, schema 17,
no migration, crons/quiet hours unchanged. Natural in-channel proof
pending a later message id.
