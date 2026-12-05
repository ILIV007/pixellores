-- PIXEL — D1 migration 0014: DLQ resurrection counters (ADR-0088).
--
-- THE BUG IT FIXES: 590 `editorial.prepare_draft` jobs dead-lettered
-- `job_exhausted` (Dec 1–5, gemma hitting the 60s wall — ADR-0087) and
-- their 590 source items sit stranded at `processing_status='queued'`.
-- Re-enqueueing resolves the SAME job row (`existing` on the UNIQUE
-- idempotency key) and the drain scans `new` only, so the stranded rows
-- can never re-enter the pipeline — no manual D1 write may fix them
-- (house rule: the mechanism, not a poke).
--
-- Two layers, both recorded here:
--
--   jobs.resurrect_count    durable per-row resurrection cap (ADR-0088
--                           §1): a dead-lettered row resurrects at most
--                           DLQ_MAX_RESURRECTIONS (2) times, ever. The
--                           cap lives in the row, not in a log line, so
--                           no row can resurrect forever by construction.
--   jobs.resurrected_at_ms  the last resurrection instant (NULL = never
--                           resurrected): the shared daily draft
--                           allowance (ADR-0088 §3) counts resurrections
--                           of the current Tehran day from this column.
--
-- The resurrection itself is a guarded UPDATE (status dead_letter ->
-- pending, attempts -> 0, run_after staggered, last_error ->
-- 'dlq_resurrected', dlq_delivered_at set) — NO DDL beyond these two
-- columns, no payload or idempotency-key touch, no new table.
--
-- LINEAR MIGRATION PATH (append-only, AGENTS.md §6): 0001 (v1) -> 0002
-- (v2) -> 0003 (v3) -> 0004 (v4) -> 0005 (v5) -> 0006 (v6) -> 0007 (v7)
-- -> 0008 (v8) -> 0009 (v9) -> 0010 (v10) -> 0011 (v11) -> 0012 (v12)
-- -> 0013 (v13) -> THIS FILE (v14). Version 14 therefore MEANS
-- "DLQ resurrection counters present AND bridge gate-evaluation
-- progress present AND AI image provenance present AND the autonomous
-- publications outbox carries the Soul stamp". Remote application is
-- performed exclusively by `wrangler d1 migrations apply` with explicit
-- owner approval.
--
-- NUMBER NOTE (ADR-0088 §6): OD-024 claimed 0014 in prose only (no file
-- exists); the DLQ ships first and takes 0014, so OD-024's migration is
-- renumbered to 0015 in docs/OPEN_DECISIONS.md by the same PR. No two
-- migrations share a number; the chain stays linear.

ALTER TABLE jobs ADD COLUMN resurrect_count INTEGER NOT NULL DEFAULT 0
  CHECK (resurrect_count >= 0);

ALTER TABLE jobs ADD COLUMN resurrected_at_ms INTEGER NULL;

CREATE INDEX IF NOT EXISTS idx_jobs_dlq_resurrect
  ON jobs(status, last_error, resurrect_count);

UPDATE schema_metadata
   SET value = '14',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'schema_version';

UPDATE schema_metadata
   SET value = '0014_dlq_resurrection',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'migration_id';

UPDATE schema_metadata
   SET value = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'applied_at';
