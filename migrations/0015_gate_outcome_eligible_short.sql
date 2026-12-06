-- PIXEL — D1 migration 0015: gate-outcome CHECK admits `eligible_short` (ADR-0092 §2).
--
-- THE BUG IT FIXES: ADR-0092 §2 adds the `eligible_short` gate verdict
-- (short news: 15–99 words, ≥1 grounded claim) and `recordGateEvaluation`
-- records it distinctly in `draft_gate_evaluations` — but migration 0013
-- pinned the CHECK to ('eligible_auto', 'requires_review', 'refused'),
-- so every `eligible_short` INSERT violates the CHECK and is silently
-- swallowed by the bridge's best-effort recorder (the draft still
-- bridges — the approval + enqueue path is unaffected — but the progress
-- table never records the eligible outcome, so a short-news draft's
-- `consecutive_failures` is never reset to 0 and the verdict is
-- invisible to the scan-order diagnosis). SQLite cannot ALTER a CHECK,
-- so the table is recreated (the 0006 precedent): new table with the
-- widened CHECK, copy rows, drop old, rename, re-create the index.
-- The FK (`draft_id REFERENCES drafts(id) ON DELETE CASCADE`) and the
-- progress index are preserved verbatim; existing rows are copied
-- byte-for-byte (no row can carry `eligible_short` yet — the CHECK
-- refused them all — so the copy is a pure widening, never a repair).
--
-- LINEAR MIGRATION PATH (append-only, AGENTS.md §6): 0001 (v1) -> 0002
-- (v2) -> 0003 (v3) -> 0004 (v4) -> 0005 (v5) -> 0006 (v6) -> 0007 (v7)
-- -> 0008 (v8) -> 0009 (v9) -> 0010 (v10) -> 0011 (v11) -> 0012 (v12)
-- -> 0013 (v13) -> 0014 (v14) -> THIS FILE (v15). Version 15 therefore
-- MEANS "gate-outcome CHECK admits eligible_short AND DLQ resurrection
-- counters present AND bridge gate-evaluation progress present AND AI
-- image provenance present AND the autonomous publications outbox
-- carries the Soul stamp". Remote application is performed exclusively
-- by `wrangler d1 migrations apply` with explicit owner approval.
--
-- NUMBER NOTE: OD-024 claimed 0015 in prose only (no file exists; it was
-- renumbered 0014 -> 0015 by PR #57 when the DLQ took 0014). The
-- short-news CHECK widening ships first and takes 0015, so OD-024's
-- migration is renumbered to 0016 in docs/OPEN_DECISIONS.md by the same
-- PR. No two migrations share a number; the chain stays linear.

CREATE TABLE draft_gate_evaluations_v15 (
  draft_id TEXT PRIMARY KEY REFERENCES drafts(id) ON DELETE CASCADE,
  last_evaluated_at_ms INTEGER NOT NULL,
  last_outcome TEXT NOT NULL CHECK (last_outcome IN ('eligible_auto', 'eligible_short', 'requires_review', 'refused')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_failure_reason TEXT,
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO draft_gate_evaluations_v15
  (draft_id, last_evaluated_at_ms, last_outcome, consecutive_failures, last_failure_reason, updated_at_ms)
SELECT
  draft_id, last_evaluated_at_ms, last_outcome, consecutive_failures, last_failure_reason, updated_at_ms
FROM draft_gate_evaluations;

DROP TABLE draft_gate_evaluations;

ALTER TABLE draft_gate_evaluations_v15 RENAME TO draft_gate_evaluations;

CREATE INDEX IF NOT EXISTS idx_gate_evaluations_progress
  ON draft_gate_evaluations(consecutive_failures, last_evaluated_at_ms);

UPDATE schema_metadata
   SET value = '15',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'schema_version';

UPDATE schema_metadata
   SET value = '0015_gate_outcome_eligible_short',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'migration_id';

UPDATE schema_metadata
   SET value = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'applied_at';
