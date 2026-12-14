import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { MIGRATIONS, applyMigrations } from '../helpers/migrations';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import {
  findFreshestReadyDraft,
  findFreshestReadyDraftByContentType,
  findFreshestReadyDraftBySource,
} from '../../src/adapters/db/editorial-store';
import {
  findPublicationById,
  listDuePublications,
} from '../../src/adapters/db/publication-outbox-store';
import { createWebPanelService } from '../../src/application/web-panel/web-panel-service';
import {
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
} from '../../src/application/publishing/scheduler';
import { createLogger } from '../../src/observability/logger';
import { fixedClock } from '../../src/shared/time/clock';

/** Phase 80 (#33) — freshest manual + owner-scheduled post, real D1. */
const db: D1Database = env.DB;
const executor: DbExecutor = createDbExecutor(db);
/** Tehran 10:00 on 2023-11-15. */
const NOW = 1_700_029_800_000;
const logger = createLogger({ level: 'error', sink: () => {} });
const DOC = JSON.stringify({
  schemaVersion: 1,
  headlineFa: 'تیتر خبر گیمینگ',
  summaryFa: 'خلاصه خبر برای خواننده فارسی زبان با جزئیات تازه.',
  modelClaims: [],
  sourceReport: { excerptText: 'Evidence detail about the release. '.repeat(20) },
});

async function seed(id: string, publishedAt: number, createdAt: number, status = 'ready') {
  await executor.run({
    sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type, priority,
            confidence, working_headline, first_seen_at, last_evidence_at, version, created_at, updated_at)
          VALUES (?, ?, 'draftable', 'official', 'industry', 62, 80, NULL, ?, ?, 1, ?, ?)`,
    params: [`s-${id}`, `key-${id}`, NOW, NOW, NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
            author, published_at, fetched_at, content_hash, raw_json, processing_status)
          VALUES (?, 'src-80', ?, ?, 'Item', 'excerpt', NULL, ?, ?, ?, '{}', 'processed')`,
    params: [`i-${id}`, `ext-${id}`, `https://example.com/${id}`, publishedAt, NOW, `hash-${id}`],
  });
  await executor.run({
    sql: `INSERT INTO claims (id, story_id, claim_type, subject, predicate, object_text,
            normalized_value, confidence, status, created_at, updated_at)
          VALUES (?, ?, 'source_report', 'game', 'announced', 'a game', NULL, 80, 'supported', ?, ?)`,
    params: [`c-${id}`, `s-${id}`, NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO evidence (id, claim_id, source_item_id, stance, confidence, excerpt, created_at)
          VALUES (?, ?, ?, 'supports', 80, NULL, ?)`,
    params: [`e-${id}`, `c-${id}`, `i-${id}`, NOW],
  });
  await executor.run({
    sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
            facts_json, warnings_json, version, created_by, created_at, updated_at)
          VALUES (?, ?, ?, 'fa', 'standard', 'تیتر', ?, '[]', '[]', 1, 'test', ?, ?)`,
    params: [`d-${id}`, `s-${id}`, status, DOC, createdAt, createdAt],
  });
}

function panel(clockMs = NOW, rewrite = false) {
  return createWebPanelService({
    executor,
    clock: fixedClock(clockMs),
    channelChatId: '@pixellores',
    panelEnabled: true,
    ownerTelegramId: 2000000001,
    adminManageEnabled: false,
    aiFlags: {
      aiEnabled: true,
      geminiEnabled: false,
      imageEnabled: false,
      failoverEnabled: false,
      geminiRewriteEnabled: rewrite,
      eventRelationEnabled: false,
    },
    buildInfo: { version: 'test', commit: 'test', schema: 17 },
    logger,
  });
}
const schedule = (svc: ReturnType<typeof panel>, draftId: string, tehranLocal: string) =>
  svc.scheduleDraft({ telegramUserId: 2000000001, role: 'owner', draftId, tehranLocal });

beforeEach(async () => {
  await applyMigrations(db, MIGRATIONS);
  for (const t of [
    'publication_messages',
    'publications',
    'audit_events',
    'drafts',
    'evidence',
    'claims',
    'stories',
    'source_items',
    'sources',
    'settings',
    'budgets',
  ])
    await db.prepare(`DELETE FROM ${t}`).run();
  await executor.run({
    sql: `INSERT INTO sources (id, name, connector, lane, trust_tier, enabled, interval_seconds,
            priority, daily_request_budget, approval_policy, config_json, created_at, updated_at)
          VALUES ('src-80', 'Source', 'rss', 'editorial', 30, 1, 3600, 50, 100, 'threshold', '{}', ?, ?)`,
    params: [NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO settings (key, value_json, schema_version, updated_by, updated_at)
          VALUES ('publishing.mode', '{"mode":"auto"}', 1, NULL, ?)`,
    params: [NOW],
  });
});

describe('Phase 80 panel', () => {
  it('manual picks freshest SOURCE, not oldest or latest-created backlog', async () => {
    await seed('old', NOW - 20 * 3_600_000, NOW - 60_000); // drafted last, stale news
    await seed('fresh', NOW - 3_600_000, NOW - 5 * 3_600_000);
    expect((await findFreshestReadyDraft(executor))?.id).toBe('d-fresh');
    expect((await findFreshestReadyDraftBySource(executor, { sourceId: 'src-80' }))?.id).toBe(
      'd-fresh',
    );
    expect(
      (await findFreshestReadyDraftByContentType(executor, { contentType: 'industry' }))?.id,
    ).toBe('d-fresh');
  });

  it('schedule refusals leave draft ready; valid schedule sets run_after+scheduled_at', async () => {
    await seed('a', NOW - 3_600_000, NOW);
    const svc = panel();
    expect((await schedule(svc, 'd-a', '2023-11-15T09:00')).kind).toBe('invalid_time');
    expect((await schedule(svc, 'd-a', '2023-11-18T12:00')).kind).toBe('invalid_time');
    expect((await schedule(svc, 'd-a', '2023-11-16T03:00')).kind).toBe('quiet_hours');
    expect((await schedule(svc, 'd-a', '2023-11-16T01:57')).kind).toBe('quiet_hours'); // after last tick
    expect((await schedule(panel(NOW, true), 'd-a', '2023-11-15T12:00')).kind).toBe(
      'rewrite_pending',
    );
    expect(
      (
        await svc.scheduleDraft({
          telegramUserId: 1,
          role: 'reviewer',
          draftId: 'd-a',
          tehranLocal: '2023-11-15T12:00',
        })
      ).kind,
    ).toBe('denied');
    const ready = await executor.first<{ status: string }>({
      sql: "SELECT status FROM drafts WHERE id='d-a'",
      params: [],
    });
    expect(ready?.status).toBe('ready');
    const ok = await schedule(svc, 'd-a', '2023-11-15T12:00');
    expect(ok).toEqual({
      kind: 'scheduled',
      publicationId: 'pub:scheduled:d-a',
      runAfterMs: NOW + 2 * 3_600_000,
    });
    const row = await findPublicationById(executor, 'pub:scheduled:d-a');
    expect(row?.run_after).toBe(NOW + 2 * 3_600_000);
    expect(row?.scheduled_at).toBe(NOW + 2 * 3_600_000);
    expect((await schedule(svc, 'd-a', '2023-11-15T13:00')).kind).toBe('not_ready');
  });

  it('approval mode refuses schedule', async () => {
    await seed('a', NOW - 3_600_000, NOW);
    await db
      .prepare(`UPDATE settings SET value_json='{"mode":"approval"}' WHERE key='publishing.mode'`)
      .run();
    expect((await schedule(panel(), 'd-a', '2023-11-15T12:00')).kind).toBe('not_auto');
  });

  it('scan does not claim before time, then sends at time despite a just-published post', async () => {
    await seed('a', NOW - 3_600_000, NOW);
    await schedule(panel(), 'd-a', '2023-11-15T12:00');
    // A post published 1 minute before the slot: normal gap policy would defer.
    await seed('h', NOW - 3_600_000, NOW, 'approved');
    await executor.run({
      sql: `INSERT INTO publications (id, story_id, draft_id, status, priority, approval_mode,
              scheduled_at, run_after, claimed_at, lease_until, published_at, attempts,
              max_attempts, idempotency_key, last_error, created_at, updated_at, soul_version)
            VALUES ('pub-h','s-h','d-h','published',80,'auto',NULL,?,NULL,NULL,?,1,3,'key-h',NULL,?,?,NULL)`,
      params: [NOW, NOW + 2 * 3_600_000 - 60_000, NOW, NOW],
    });
    let sends = 0;
    const make = (at: number) =>
      createPublicationScheduler({
        executor,
        destination: '@pixellores',
        transport: {
          sendMessageRich: async () => {
            sends += 1;
            return { messageId: 500 + sends };
          },
        },
        sendGate: { enabled: true },
        contextProvider: createStoriesPolicyContextProvider(executor),
        clock: fixedClock(at),
        logger,
        scanLimit: 10,
      });
    await make(NOW + 3_600_000).scanDuePublications();
    expect(sends).toBe(0);
    const report = await make(NOW + 2 * 3_600_000).scanDuePublications();
    expect(sends).toBe(1);
    expect(
      report.details.some((d) => d.publicationId === 'pub:scheduled:d-a' && d.outcome === 'sent'),
    ).toBe(true);
  });
  it('refuses a slot where news is stale; due scheduled beats scan limit', async () => {
    await seed('old', NOW - 40 * 3_600_000, NOW);
    expect((await schedule(panel(), 'd-old', '2023-11-16T12:00')).kind).toBe('stale_at_time');
    await seed('a', NOW - 3_600_000, NOW);
    await schedule(panel(), 'd-a', '2023-11-15T12:00');
    await seed('hi', NOW - 3_600_000, NOW, 'approved');
    await executor.run({
      sql: `INSERT INTO publications (id, story_id, draft_id, status, priority, approval_mode,
              scheduled_at, run_after, claimed_at, lease_until, published_at, attempts,
              max_attempts, idempotency_key, last_error, created_at, updated_at, soul_version)
            VALUES ('pub-hi','s-hi','d-hi','pending',95,'auto',NULL,?,NULL,NULL,NULL,0,3,'key-hi',NULL,?,?,NULL)`,
      params: [NOW, NOW, NOW],
    });
    const due = await listDuePublications(executor, { nowMs: NOW + 2 * 3_600_000, limit: 1 });
    expect(due[0]?.id).toBe('pub:scheduled:d-a');
  });
});
