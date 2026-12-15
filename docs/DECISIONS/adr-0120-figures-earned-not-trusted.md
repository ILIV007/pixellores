# ADR-0120 — Figures are earned, never trusted (Phase 89)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner order 2026-12-15 on album 120–123: fix the
figures/repetition leak everywhere, queued drafts included)

Msg 121 was a GTA 6 jewelry-heist story. A 60m sales line from the
source's final sentence — absent from the rewrite — sat in the draft as
`significance:'headline', main:true`, label «فروش 60 میلیون نسخه»,
value «60 میلیون», and the render printed it huge mid-post with the
number twice on one line. Phase 87's repetition guard reads prose, not
figures or label-value pairs, and the render trusted the model's
marker; msgs 107/109/110/116 showed the same shape, and dozens of
ready/queued drafts carried figures.

The marker is now only a nomination. `sanitizeFigures` in the one
editorial render re-earns the block deterministically: the headline
itself must be stat-led (sales / players / chart / score, or a record —
جواهرفروشی and فروشگاه are not sales), the figure's label must be the
same stat family (a record headline may carry any), so zoom, FPS,
price, date, size and incidental counts never render, and the number —
normalized across Persian/Latin digits, separators and units
(۶۰ میلیون = 60M = 60,000,000; 47 درصد = 47%) — must appear nowhere in
title, body, quote, verdict, postscript or an earlier figure. The game
name's own number is a name, not a repetition. A value repeated inside
its own label is stripped from the label.

The scheduler re-renders the stored document at send (text and caption;
the ready post and auto gate use the same render), so old ready/queued
drafts are rechecked pre-send with no migration: a bad figure is
sanitized away and the good post, its album/media, trailer link,
verdict and postscript still publish — a whole post is never rejected
for one figure. Msg 121 itself is not edited.

Limits: the families are lexical — a stat story whose title uses none
of these words loses only the block, and a number the prose already
states stays in the prose once instead of moving to mono. Prose-internal
repetition stays Phase 87's rewrite guard. App 1.85.0, schema 17, no
migration, crons unchanged. Natural proof: a later non-stat post with
no figures block, and a real sales/record post with each number once.
