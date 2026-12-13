/**
 * ADR-0104 — bounded, read-only panel provenance. Manual admin screen
 * only (never cron): every list is capped, no raw feed JSON, URLs,
 * secrets or provider responses leave this boundary in the API shape
 * built by the service. Intake reject reasons were never persisted, so
 * the service re-derives the deterministic classifier verdict from the
 * stored title/excerpt and labels it as derived.
 */
import type { DbExecutor } from './db-executor';

export interface PanelProvenanceRows {
  readonly drafts: readonly Record<string, unknown>[];
  readonly items: readonly Record<string, unknown>[];
  readonly merges: readonly Record<string, unknown>[];
  readonly quality: readonly Record<string, unknown>[];
  readonly media: readonly Record<string, unknown>[];
  readonly failures: readonly Record<string, unknown>[];
  readonly budgets: readonly Record<string, unknown>[];
}

export async function readPanelProvenance(
  executor: DbExecutor,
  input: { readonly nowMs: number; readonly bucketDate: string },
): Promise<PanelProvenanceRows> {
  const [drafts, items, merges, quality, media, failures, budgets] = await Promise.all([
    executor.query<Record<string, unknown>>({
      sql: `SELECT d.id, d.status, d.title, d.created_at, d.document_json,
                   s.content_type, g.last_outcome, g.last_failure_reason
            FROM drafts d JOIN stories s ON s.id = d.story_id
            LEFT JOIN draft_gate_evaluations g ON g.draft_id = d.id
            ORDER BY d.created_at DESC LIMIT 15`,
    }),
    executor.query<Record<string, unknown>>({
      sql: `SELECT i.title, i.body_excerpt, i.canonical_url, i.processing_status,
                   i.fetched_at, i.published_at, i.raw_json, s.name AS source_name,
                   s.trust_tier, s.config_json,
                   EXISTS (SELECT 1 FROM media_assets m WHERE m.source_item_id = i.id) AS has_photo
            FROM source_items i JOIN sources s ON s.id = i.source_id
            WHERE i.processing_status IN ('rejected','duplicate','failed','new')
            ORDER BY i.fetched_at DESC LIMIT 15`,
    }),
    executor.query<Record<string, unknown>>({
      sql: `SELECT disposition, reason_code, similarity_score, created_at_ms
            FROM story_merges ORDER BY created_at_ms DESC LIMIT 10`,
    }),
    executor.query<Record<string, unknown>>({
      sql: `SELECT reason, rejected_at_ms FROM quality_rejections
            WHERE expires_at_ms > ? ORDER BY rejected_at_ms DESC LIMIT 10`,
      params: [input.nowMs],
    }),
    executor.query<Record<string, unknown>>({
      sql: `SELECT type, status, COUNT(*) AS count FROM media_assets
            WHERE created_at >= ? GROUP BY type, status ORDER BY type, status LIMIT 20`,
      params: [input.nowMs - 7 * 24 * 60 * 60 * 1000],
    }),
    executor.query<Record<string, unknown>>({
      sql: `SELECT 'publication' AS kind, status, last_error, updated_at FROM publications
            WHERE last_error IS NOT NULL
            UNION ALL
            SELECT 'job:' || type, status, last_error, updated_at FROM jobs
            WHERE last_error IS NOT NULL
            ORDER BY updated_at DESC LIMIT 15`,
    }),
    executor.query<Record<string, unknown>>({
      sql: `SELECT scope, budget_key, requests, input_tokens, output_tokens
            FROM budgets WHERE bucket_date = ? ORDER BY scope, budget_key LIMIT 40`,
      params: [input.bucketDate],
    }),
  ]);
  return {
    drafts: drafts.rows,
    items: items.rows,
    merges: merges.rows,
    quality: quality.rows,
    media: media.rows,
    failures: failures.rows,
    budgets: budgets.rows,
  };
}
