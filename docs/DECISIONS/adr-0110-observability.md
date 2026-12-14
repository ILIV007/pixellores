# ADR-0110 — Observability: persisted intake verdicts + per-attempt ai_runs (Phase 79)

**Status:** Accepted (2026-12-14)
**Deciders:** Nova (owner go-ahead 2026-12-14 14:23 Tehran, base v1.74.0)

## Decision

- #58 Intake verdicts: the deterministic funnel decision (lane,
  reason, score, coverage, provider filter, disposition) is stamped
  into `source_items.raw_json.intakeVerdict` at drain and resurrection
  time — change-only, compare-and-swap on the raw_json bytes read, so
  a re-scan costs zero writes and a concurrent raw_json merge is
  never clobbered. A stamp past the 16 KiB reader bound is skipped.
  Stage-1 rejects carry `coverageSources: null` and
  `providerFilter: 'not_evaluated'`; nothing is invented. The panel
  reads the stamp (`derived: false`) and re-derives, labelled, only
  for pre-stamp rows. Stamp failure never blocks intake.
- B1 ai_runs honesty: one row per REAL draft provider call (at most
  3). The primary keeps the legacy id `drafts.ai_run_id` points at;
  other attempts (8B invalid, its repair, a transient alternate)
  ride the same fenced commit batch, or independent fenced inserts
  on deferred/refusal paths. Skips and pre-call budget denials
  (`providerCalled: false`) never become rows; a trailing skip no
  longer masks the last real call. Provider-reported tokens are kept
  per attempt when reported, never invented.
- B3 provenance for messages 47-95 was read read-only outside the
  repo (bounded D1 read); no code.

App 1.75.0, schema 17, no migration, no gate weakening. Natural
proof stays the gate.
