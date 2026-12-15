# ADR-0119 — Isolated spoilers, faithful names (Phase 88)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner order 2026-12-15 on msg 115: spelling
errors in names, and never the whole post as spoiler)

Msg 115 (read narrowly from D1) was an IGN cancellation story with no
plot spoiler; its 2,113-char excerpt said another show gets "a
proper ending", and the renderer's headline+summary+excerpt
`\bending\b` test blurred the whole prose. Negan was written «نگن».

Rewrite v9: proper names follow the source excerpt — established
Persian only when certain, otherwise the source's Latin spelling,
never an invented transliteration; a small observed-name repair
(Negan «نگن» -> «نیگان», only when the excerpt carries Negan) fixes
the known slip deterministically. A real plot spoiler (story ending,
final boss, twist, character death — never a cancellation, a final
season or production ending) goes in ONE summary sentence, copied
verbatim into `spoilerSentence`; the rewrite guard refuses a marked
or unsafe isolation for the next model, and the auto gate holds a
stored marked-but-unisolated rewrite (`spoiler_not_isolated`, retired
by the bridge / dead-lettered pre-send). The renderer hides only that
verbatim beat; the excerpt triggers nothing, and title, remaining
body, verdict, postscript and footer stay visible. Msg 115 itself is
not edited or deleted — no correction was ordered.

Limits: a plot spoiler with no strong marker and no model isolation
can still render visible; the name map covers observed slips only,
the prompt carries the general rule. App 1.84.0, schema 17, no
migration, crons unchanged. Natural proof: a later cancellation/
ending post fully visible, and a real spoiler post with only its beat
hidden.
