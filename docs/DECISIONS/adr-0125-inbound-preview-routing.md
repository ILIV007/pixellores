# ADR-0125 — Inbound preview & routing (Phase 94, AI-admin parity 2)

**Status:** Accepted (2026-12-15)
**Deciders:** Nova (owner 2026-12-15: full permission; parity plan
Phase 2, matrix #23 #24 #27 #45)

Phase 86/90 already shipped fidelity, quoted footer/links, no Edit
button, Approval on the main menu, plain Site and `/` commands; this
phase closes only the real gaps.

- Full preview (#24): every part of a multi-part post is sent in its
  exact publish shape before the Publish/Reject control (classic text
  as classic HTML, rich parts as envelopes). A classic-decided media
  post no longer previews as text only — media part 1 rides the rich
  transport, as it publishes.
- Routing (#23): a SEPARATE audited `inbound.approval` settings switch
  (Settings: "My posts approval"), default ON including absent/corrupt.
  ON = preview, OFF = direct publish. It is deliberately not the
  publish mode: live mode is `auto`, so mode-tying would have silently
  flipped owner posts to direct on deploy, and approval mode would
  stop auto posting just to preview owner posts. Paused is checked
  before the pipeline, so a refused post spends no Gemini rewrite;
  edits still override paused.
- Report (#45): published and unconfirmed inbound sends get a quoted
  PV report with category, parts, the Gemini model that authored the
  rewrite (stored with the approval; cleaned-text fallback named
  honestly), Tehran time and channel message ids or the honest
  failure line. Uncertain sends are never resent.
- Expiry (#27): the existing daytime tick sweeps at most 5 expired
  pending approvals via the (state, expires_at_ms) index, guarded
  exactly once, with a PV notice in the creator's language. No new
  cron; quiet hours untouched; one indexed read per tick.

Deferred honestly: Regenerate. The stored approval carries final
parts, not the cleaned source, and inbound callbacks are answer-only
— doing it properly needs stored source + a callback preview path,
not a small bounded button. It is an enhancement, not parity.

App 1.4.90, schema 17, no migration, crons unchanged. Natural proof
is the owner's phone test (long post, toggle off/on, expiry).
