-- PIXEL — D1 migration 0017: resource indexes (ADR-0098).
--
-- Dec 8-12 2026 D1 rows read exceeded the free 5M/day while tables were
-- tiny: the */5 cron repeatedly full-scanned jobs (allowance counts),
-- media_assets (fresh-drain EXISTS + canonical URL), publications
-- (published history + draft NOT EXISTS), source_items (drain order),
-- stories (near-dup window) and draft_gate_evaluations (finalize).
-- Indexes only — no table/column/data change. Remote application is
-- performed exclusively by `wrangler d1 migrations apply` with explicit
-- owner approval.

CREATE INDEX IF NOT EXISTS idx_media_source_item_status
  ON media_assets(source_item_id, status, rights_status);
CREATE INDEX IF NOT EXISTS idx_media_canonical_url
  ON media_assets(canonical_url);
CREATE INDEX IF NOT EXISTS idx_jobs_type_created_status
  ON jobs(type, created_at, status);
CREATE INDEX IF NOT EXISTS idx_jobs_type_resurrected
  ON jobs(type, resurrected_at_ms);
CREATE INDEX IF NOT EXISTS idx_publications_status_published
  ON publications(status, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_publications_draft
  ON publications(draft_id);
CREATE INDEX IF NOT EXISTS idx_source_items_drain
  ON source_items(processing_status, (published_at IS NULL), published_at, fetched_at, id);
CREATE INDEX IF NOT EXISTS idx_stories_evidence_seen
  ON stories(last_evidence_at DESC, first_seen_at);
CREATE INDEX IF NOT EXISTS idx_gate_evaluations_outcome
  ON draft_gate_evaluations(last_outcome, draft_id);

UPDATE schema_metadata
   SET value = '17',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'schema_version';

UPDATE schema_metadata
   SET value = '0017_resource_indexes',
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'migration_id';

UPDATE schema_metadata
   SET value = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE key = 'applied_at';
