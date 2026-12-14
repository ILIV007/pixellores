# ADR-0113 — Checkup fixes: msg 106, rewrite attempts, Telegram detail (Phase 82)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner continue/fix/checkup order 2026-12-14)

## Decision

- Msg 106 root cause: a pre-v8 draft's unverified claims inverted a
  result (semifinal 2-0 became champion vs the finalist), Phase 77
  recovery rewrote them, digit guards passed. Two small guards, no
  sports regex, no gate weakening: (1) a RECOVERY draft whose
  news_draft prompt is older than current is retired terminally
  (`stale_draft_prompt`, zero Gemini calls), never rewritten;
  (2) rewrite prompt v7 carries the stored source excerpt as truth
  check only (shrunk to fit the input cap, no new facts) and Gemini
  must flag `claimsContradicted` for a material contradiction —
  the guard refuses that attempt before any other check. Channel
  msg 106 itself is not edited (no owner order).
- Rewrite attempts: one ai_runs row per REAL Gemini call (primary
  keeps ordinal-0 id; skips/pre-call denials are not calls, legacy
  denial semantics preserved when nothing ran).
- Telegram bad_request: description maps at the adapter boundary to
  a CLOSED safe detail code (caption_too_long, entities_invalid,
  media_url_unfetchable, ...); last_error becomes
  `telegram_bad_request:<detail>`. Raw description, URLs, ids and
  content never leave the client; unknown stays undetailed.
- Manual single-provider pipeline run: still NOT done. Poll jobs
  exist, but poll+drain+draft+rewrite is async queue work with its
  own intervals/quiet/resource gates — no genuinely small safe seam
  inside a panel callback, and a half seam would claim a post it
  cannot deliver. Copy stays honest.

App 1.78.0, schema 17, no migration, 800-char floor unchanged,
crons unchanged.
