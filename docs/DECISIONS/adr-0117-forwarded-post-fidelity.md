# ADR-0117 — Forwarded post clean and intact (Phase 86, AI-admin parity 1)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner order 2026-12-14; parity plan Phase 1)

The inbound pipeline read only `input.text`, so every photo/video caption
was silently dropped and every hidden `text_link` URL lost. Now the
validated caption/text envelope is reconstructed into the existing marker
dialect (`[label](url)`, `**bold**`, `` `code` ``, `> quote`;
`entities-markdown.ts`, non-overlapping by value so a bold wrapper never
eats a link, whole-line quotes only, other styling keeps its text), travels
through clean/classify/Soul/preservation as text, and `form-markers.ts`
parses it back into entities — markers also on rewrite failure and owner
edits, classic HTML renders `<a>`/`<code>` (non-https keeps its URL
visible), stored approvals carry the link URL. A typed-bad or
envelope-invalid caption is an honest rejection, never an empty photo.
Inbound rewrite prompt v2 orders the model to keep each `[label](url)`
exact; preservation still falls back wholesale if a URL drops.

Cleaner ports AI-admin's forwarded furniture only, markdown-aware: emoji/@
signature and labeled-contact lines, channel-link and invite lines, hashtag
walls and 5+ spam, inline via/source attribution, forward headers,
discount/deal lines, and source lines dropped whole (no source, ever).
Piracy/download language joins the magnet refusal. Footer stays
`👾 @pixellores`; no prompt protection, albums, scheduling or Rich blocks
yet (later parity phases). Limits: inline styling that overlaps a link,
mid-line quotes, multi-line bold/code and italic/spoiler keep text only;
a signature with a free-text description and no separator may survive.

App 1.82.0, schema 17, no migration, crons/quiet hours unchanged.
Live proof pending: one real forwarded photo post on the owner's phone.
