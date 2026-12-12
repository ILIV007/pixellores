import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { createDbExecutor } from '../../src/adapters/db/db-executor';
import { hasPollOwnership, resolveSchemaCapability } from '../../src/adapters/db/schema-health';

/** ADR-0098 migration 0017: resource indexes; EXPLAIN proves the former
 * full scans use them. Remote application is never performed here. */
const db: D1Database = env.DB;
const executor = createDbExecutor(db);
beforeEach(async () => {
  await applyMigrations(db);
});

async function plan(sql: string): Promise<string> {
  const { rows } = await executor.query<{ detail: string }>({ sql: `EXPLAIN QUERY PLAN ${sql}` });
  return rows.map((r) => r.detail).join(' | ');
}

describe('migration 0017 resource indexes', () => {
  it('resolves v17 with poll ownership (v16 too)', async () => {
    const cap = await resolveSchemaCapability(executor);
    expect(cap.kind).toBe('known_v17_resource_indexes');
    expect(hasPollOwnership(cap)).toBe(true);
    expect(
      hasPollOwnership({ kind: 'known_v16_gate_outcome_deferred', appliedSchemaVersion: 16 }),
    ).toBe(true);
    expect(hasPollOwnership({ kind: 'known_v4_admin_post', appliedSchemaVersion: 4 })).toBe(false);
  });
  it('hot queries use indexes, not table scans', async () => {
    const cases: readonly (readonly [string, string])[] = [
      [
        "SELECT COUNT(*) FROM jobs WHERE type='editorial.prepare_draft' AND created_at>=1 AND status!='dead_letter'",
        'idx_jobs_type_created_status',
      ],
      [
        "SELECT COUNT(*) FROM jobs WHERE type='editorial.prepare_draft' AND resurrected_at_ms>=1",
        'idx_jobs_type_resurrected',
      ],
      [
        "SELECT 1 FROM media_assets WHERE source_item_id='x' AND status IN ('validated','selected','uploaded')",
        'idx_media_source_item_status',
      ],
      ["SELECT 1 FROM media_assets WHERE canonical_url='x'", 'idx_media_canonical_url'],
      [
        "SELECT id FROM publications WHERE status='published' AND published_at<=1 ORDER BY published_at DESC LIMIT 10",
        'idx_publications_status_published',
      ],
      ["SELECT 1 FROM publications WHERE draft_id='x'", 'idx_publications_draft'],
      [
        "SELECT id FROM source_items WHERE processing_status='new' ORDER BY (published_at IS NULL) ASC, published_at ASC, fetched_at ASC, id ASC LIMIT 25",
        'idx_source_items_drain',
      ],
      [
        'SELECT id FROM stories WHERE first_seen_at>=1 ORDER BY last_evidence_at DESC LIMIT 20',
        'idx_stories_evidence_seen',
      ],
      [
        "SELECT draft_id FROM draft_gate_evaluations WHERE last_outcome='requires_review'",
        'idx_gate_evaluations_outcome',
      ],
    ];
    for (const [sql, index] of cases) {
      expect(await plan(sql), sql).toContain(index);
    }
  });
});
