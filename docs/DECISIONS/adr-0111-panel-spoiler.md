# ADR-0111 — Panel parity + spoiler entity (Phase 80)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner go-ahead 2026-12-14 14:23 Tehran, base v1.75.0)

## Decision

- #33 Freshest manual: bot and web manual triggers (provider,
  category, dry run) take the freshest ready draft by source
  published_at, draft creation as tiebreak — never the oldest.
  Copy is honest: manual does not poll the provider or run the
  pipeline; no safe small single-provider pipeline seam exists
  inside a panel callback (async queue work), so that part is
  NOT done and not claimed. Bot rewrite options stay web-only.
- #33 Scheduled post (web Queue): one ready, Soul-rewritten draft
  at a Tehran wall-clock time via outbox run_after/scheduled_at
  (`pub:scheduled:`). Refused before approval: past/>48h, quiet
  02:00-07:00 Tehran (incl. 01:56-01:59, after the last tick),
  approval/paused/auto-post off, rewrite pending, stale at slot.
  A due scheduled row goes first and skips timing policy only
  inside the posting window; claim/freshness/Soul/cap/evidence
  guards still bind, and a night retry never sends at night.
- #11 Spoiler: prose (body, verdict, postscript) carries a real
  Telegram spoiler entity, clamped on caption trim; title label,
  quote, figures and footer stay visible.

App 1.76.0, schema 17, no migration, no gate weakening, crons
unchanged. Natural proof stays the gate.
