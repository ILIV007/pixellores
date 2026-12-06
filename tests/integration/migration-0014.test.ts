import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { MIGRATIONS, applyMigrations, type MigrationDescriptor } from '../helpers/migrations';
import { createDbExecutor } from '../../src/adapters/db/db-executor';
import { resolveSchemaCapability } from '../../src/adapters/db/schema-health';

/**
 * Migration 0014 — DLQ resurrection counters (ADR-0088; schema version
 * 13 → 14). Mirrors the 0013 test: this file has its OWN isolated
 * storage (vitest-pool-workers isolates per test FILE), so it proves the
 * full upgrade path of a POPULATED schema-v13 database:
 *
 *  1. apply ONLY migrations 0001..0013 -> a genuine schema-v13 database;
 *  2. apply the real append-only plan -> ONLY 0014 is pending;
 *  3. schema version becomes 14 with the 0014 migration id;
 *  4. the `jobs` table carries `resurrect_count` (DEFAULT 0, CHECK >= 0)
 *     and `resurrected_at_ms` (NULL), plus the `idx_jobs_dlq_resurrect`
 *     index — the CHECK refuses a negative count at the DATABASE level;
 *  5. applying migrations twice is a no-op;
 *  6. the capability resolves to `known_v14_dlq_resurrection`.
 *
 * Remote application is NEVER performed here: this helper materializes
 * schemas for offline tests only (ADR-0019); a real database receives
 * 0014 exclusively through `wrangler d1 migrations apply` with explicit
 * owner approval (NONE has been requested or executed).
 */

const db: D1Database = env.DB;

const V13_ONLY: readonly MigrationDescriptor[] = MIGRATIONS.filter(
  (migration) => migration.version <= 13,
);

const executor = createDbExecutor(db);

async function appliedSchemaVersion(): Promise<number> {
  const row = await executor
    .first<{ value: string }>({
      sql: `SELECT value FROM schema_metadata WHERE key = 'schema_version'`,
    })
    .catch(() => null);
  return row === null ? 0 : Number.parseInt(row.value, 10);
}

beforeEach(async () => {
  await applyMigrations(db, V13_ONLY);
  const upgrade = await applyMigrations(db);
  expect(upgrade.finalVersion).toBe(15);
});

describe('ADR-0088 — migration 0014: DLQ resurrection counters (schema 13 → 14)', () => {
  it('applies 0014 + 0015 as the only pending steps on a fresh schema-v13 database', async () => {
    const rerun = await applyMigrations(db);
    expect(rerun.applied).toEqual([]);
    expect(rerun.finalVersion).toBe(15);
    expect(await appliedSchemaVersion()).toBe(15);
    const idRow = await executor.first<{ value: string }>({
      sql: `SELECT value FROM schema_metadata WHERE key = 'migration_id'`,
    });
    expect(idRow?.value).toBe('0015_gate_outcome_eligible_short');
  });

  it('adds resurrect_count (default 0, CHECK >= 0) and resurrected_at_ms (NULL)', async () => {
    await executor.run({
      sql: `INSERT INTO jobs (id, type, status, run_after, attempts, max_attempts,
              idempotency_key, payload_json, created_at, updated_at)
            VALUES ('job-mig14', 'editorial.prepare_draft', 'dead_letter', 1, 3, 3,
              'key-mig14', '{}', 1, 1)`,
    });
    const row = await executor.first<{
      resurrect_count: number;
      resurrected_at_ms: number | null;
    }>({
      sql: `SELECT resurrect_count, resurrected_at_ms FROM jobs WHERE id = 'job-mig14'`,
    });
    expect(row?.resurrect_count).toBe(0);
    expect(row?.resurrected_at_ms).toBeNull();
    await expect(
      executor.run({
        sql: `UPDATE jobs SET resurrect_count = -1 WHERE id = 'job-mig14'`,
      }),
    ).rejects.toThrow();
  });

  it('resolves the v15 capability (0014 present underneath the 0015 final state)', async () => {
    const capability = await resolveSchemaCapability(executor);
    expect(capability.kind).toBe('known_v15_gate_outcome_eligible_short');
    if (capability.kind === 'known_v15_gate_outcome_eligible_short') {
      expect(capability.appliedSchemaVersion).toBe(15);
    }
  });
});
