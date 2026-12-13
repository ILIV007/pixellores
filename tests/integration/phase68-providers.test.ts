import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { createDbExecutor } from '../../src/adapters/db/db-executor';
import { listFreshSourceItems } from '../../src/adapters/db/editorial-store';
const db: D1Database = env.DB;
const ex = createDbExecutor(db);
const NOW = 1_800_000_000_000;
beforeEach(async () => {
  await applyMigrations(db);
});
async function source(id: string, policy = 'threshold') {
  await ex.run({
    sql: `INSERT INTO sources (id,name,connector,lane,trust_tier,enabled,interval_seconds,priority,daily_request_budget,approval_policy,config_json,created_at,updated_at) VALUES (?,?,'rss','editorial',86,1,900,50,150,?,'{}',?,?)`,
    params: [id, id, policy, NOW, NOW],
  });
}
async function item(id: string, s: string, at: number | null) {
  await ex.run({
    sql: `INSERT INTO source_items (id,source_id,external_id,canonical_url,title,body_excerpt,published_at,fetched_at,content_hash,raw_json,processing_status) VALUES (?,?,?,?,?,'x',?,?,?,'{}','new')`,
    params: [id, s, id, `https://e.com/${id}`, id, at, NOW, id],
  });
}
describe('phase68 fresh selection', () => {
  it('stale/undated/signal-only do not block; max 4 per source', async () => {
    await source('a');
    await source('b');
    await source('r', 'signal_only');
    await source('n', 'never_publish');
    for (let i = 0; i < 10; i++) await item(`stale${i}`, 'a', NOW - 49 * 3600e3 - i);
    for (let i = 0; i < 8; i++) await item(`a${i}`, 'a', NOW - 3600e3 + i);
    await item('b1', 'b', NOW - 1000);
    await item('undated', 'b', null);
    await item('reddit', 'r', NOW - 1000);
    await item('igdb', 'n', NOW - 1000);
    const rows = await listFreshSourceItems(ex, { limit: 25, freshAfterMs: NOW - 48 * 3600e3 });
    expect(rows.map((r) => r.id)).toEqual(['b1', 'a7', 'a6', 'a5', 'a4']); // ADR-0100 freshest-first;
  });
});
