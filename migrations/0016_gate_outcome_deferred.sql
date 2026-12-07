-- PIXEL — D1 migration 0016: gate-outcome CHECK admits `deferred` (OD-024, ADR-0097 §5).
--
-- THE BUG IT FIXES: a deferral (category cap, guide lane, or rewrite
-- seam) writes NOTHING to `draft_gate_evaluations`: the draft stays
-- `ready` with `consecutive_failures` reset to 0 (the eligible gate row
-- is recorded before the lane/cap step), so it keeps its place at the
-- front of the progress-ordered scan. In a MIXED pool, five deferred
-- drafts at the front can head-block an alternative sitting behind them
-- (scan limit 5) — the same shape as the ADR-0074 livelock, one layer
-- down. The fix records every deferral distinctly
-- (`last_outcome = 'deferred'` with reason `category_share_cap` /
-- `guide_lane` / `rewrite_deferred`) and the UPSERT counts a deferral
-- as a failure (+1), so repeatedly-deferred drafts sink below
-- unevaluated ones in the existing `consecutive_failures` scan order —
-- no scan change is needed. But migration 0015 pinned the CHECK to
-- ('eligible_auto', 'eligible_short', 'requires_review', 'refused'), so
-- every `deferred` INSERT violates the CHECK and is silently swallowed
-- by the bridge's best-effort recorder. SQLite cannot ALTER a CHECK, so
-- the table is recreated (the 0006 precedent): new table with the
-- widened CHECK, copy rows, drop old, rename, re-create the index.
-- The FK (`draft_id REFERENCES drafts(id) ON DELETE CASCADE`) and the
-- progress index are preserved verbatim; existing rows are copied
-- byte-for-byte (no row can carry `deferred` yet — the CHECK refused
-- them all — so the copy is a pure widening, never a repair).
--
-- LINEAR MIGRATION PATH (append-only, AGENTS.md §6): 0001 (v1) -> 0002
-- (v2) -> 0003 (v3) -> 0004 (v4) -> 0005 (v5) -> 0006 (v6) -> 0007 (v7)
-- -> 0008 (v8) -> 0009 (v9) -> 0010 (v10) -> 0011 (v11) -> 0012 (v12)
-- -> 0013 (v13) -> 0014 (v14) -> 0015 (v15) -> THIS FILE (v16).
-- Version 16 therefore MEANS "gate-outcome CHECK admits deferred AND
-- DLQ resurrection counters present AND bridge gate-evaluation progress
-- present AND AI image provenance present AND the autonomous
-- publications outbox carries the Soul stamp". Remote application is
-- performed exclusively by `wrangler d1 migrations apply` with explicit
-- owner approval.

CREATE TABLE draft_gate_evaluations_v16 (
  draft_id TEXT PRIMARY KEY REFERENCES drafts(id) ON DELETE CASCADE,
  last_evaluated_at_ms INTEGER NOT NULL,
  last_outcome TEXT NOT NULL CHECK (last_outcome IN ('eligible_auto', 'eligible_short', 'requires_review', 'refused', 'deferred')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_failure_reason TEXT,
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO draft_gate_evaluations_v16
  (draft_id, last_evaluated_at_ms, last_outcome, consecutive_failures, last_failure_reason, updated_at_ms)
SELECT
  draft_id, last_evaluated_at_ms, last_outcome, consecutive_failures, last_failure_reason, updated_at_ms
FROM draft_gate_evaluations;

DROP TABLE draft_gate_evaluations;

ALTER TABLE draft_gate_evaluations_v16 RENAME TO draft_gate_evaluations;

CREATE INDEX IF NOT EXISTS idx_gate_evaluations_progress
  ON draft_gate_evaluations(consecutive_failures, last_evaluated_at_ms);

UPDATE schema_metadata
   SET value = '16',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'schema_version';

UPDATE schema_metadata
   SET value = '0016_gate_outcome_deferred',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'migration_id';

UPDATE schema_metadata
   SET value = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'applied_at';
