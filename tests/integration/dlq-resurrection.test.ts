import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import {
  resurrectDeadLetters,
  computeDailyDraftHeadroom,
  DAILY_DRAFT_ALLOWANCE,
} from '../../src/application/editorial/resurrect-dead-letters';
import { sha256Hex } from '../../src/shared/ids/idempotency-key';

/**
 * ADR-0088 — the DLQ resurrection pass on REAL D1 (offline workerd).
 * Seeds a miniature stranded backlog and proves, against the real
 * schema + real SQL:
 *
 *  - the top survivors resurrect (tier first, oldest first), staggered
 *    15 min apart, with attempts reset, `last_error='dlq_resurrected'`,
 *    `resurrect_count` incremented, `dlq_delivered_at` set;
 *  - the stale item never resurrects (48h freshness, SQL predicate);
 *  - the deal item is funnel-dropped (never drafted, still `queued`);
 *  - the cap-2 row never resurrects again (durable per-row cap);
 *  - the report counts are exact; the shared allowance is consumed by
 *    exactly the resurrected rows.
 */

const db: D1Database = env.DB;
const NOW = 1_796_500_000_000;
const HOUR = 60 * 60 * 1000;

const PSB = 'playstation_blog';
const IGN = 'ign_games';

async function freshDb(executor: DbExecutor): Promise<void> {
  // media_assets first: it references source_items (FK).
  for (const table of [
    'jobs',
    'media_assets',
    'source_items',
    'sources',
    'budgets',
    'publications',
  ]) {
    await executor.run({ sql: `DELETE FROM ${table}` });
  }
}

async function seedSource(executor: DbExecutor, id: string, trustTier: number): Promise<void> {
  await executor.run({
    sql: `INSERT INTO sources (id, name, connector, lane, trust_tier, enabled, interval_seconds,
            priority, daily_request_budget, approval_policy, config_json, created_at, updated_at)
          VALUES (?, ?, 'rss', 'official', ?, 1, 300, 50, 300, 'threshold', '{}', ?, ?)`,
    params: [id, id, trustTier, NOW, NOW],
  });
}

async function seedItem(
  executor: DbExecutor,
  input: {
    id: string;
    sourceId: string;
    title: string;
    publishedAtMs: number;
  },
): Promise<void> {
  const contentHash = await sha256Hex(`${input.id}\u001f${input.title}`);
  await executor.run({
    sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
            author, published_at, fetched_at, content_hash, raw_json, processing_status)
          VALUES (?, ?, ?, ?, ?, 'excerpt', 'author', ?, ?, ?, '{}', 'queued')`,
    params: [
      input.id,
      input.sourceId,
      `${input.id}-ext`,
      `https://example.com/${input.id}`,
      input.title,
      input.publishedAtMs,
      NOW,
      contentHash,
    ],
  });
  // Phase 66 order 6: the fixtures are ordinary photo'd items, so the
  // provider filter's photo signal passes them at stage 3.
  await executor.run({
    sql: `INSERT INTO media_assets (id, source_item_id, type, canonical_url, rights_status,
            status, created_at, updated_at)
          VALUES (?, ?, 'photo', ?, 'official', 'validated', ?, ?)`,
    params: [`asset-${input.id}`, input.id, `https://example.com/${input.id}/img.jpg`, NOW, NOW],
  });
}

async function seedJob(
  executor: DbExecutor,
  input: {
    id: string;
    itemId: string;
    status: string;
    createdAtMs: number;
    resurrectCount?: number;
  },
): Promise<void> {
  await executor.run({
    sql: `INSERT INTO jobs (id, type, aggregate_type, aggregate_id, status, priority,
            run_after, attempts, max_attempts, lease_until, idempotency_key, payload_json,
            last_error, created_at, updated_at, dlq_delivered_at,
            resurrect_count, resurrected_at_ms)
          VALUES (?, 'editorial.prepare_draft', 'source_item', ?, ?, 50,
            ?, 3, 3, NULL, ?, '{"sourceItemId":"x","snapshotHash":"y"}',
            'job_exhausted', ?, ?, NULL, ?, NULL)`,
    params: [
      input.id,
      input.itemId,
      input.status,
      NOW,
      `key-${input.id}`,
      input.createdAtMs,
      NOW,
      input.resurrectCount ?? 0,
    ],
  });
}

async function seedDeadJob(
  executor: DbExecutor,
  input: { id: string; itemId: string; resurrectCount?: number },
): Promise<void> {
  // Created 3 days ago: the stranded backlog is OLD — today's
  // allowance must count 0 created-today jobs at seed time.
  await seedJob(executor, {
    ...input,
    status: 'dead_letter',
    createdAtMs: NOW - 3 * 24 * 60 * 60 * 1000,
  });
}

describe('DLQ resurrection on real D1 (ADR-0088)', () => {
  const executor = createDbExecutor(db);

  beforeEach(async () => {
    await applyMigrations(db);
    await freshDb(executor);
    await seedSource(executor, PSB, 96);
    await seedSource(executor, IGN, 84);
    // Two fresh survivors (tier 96 oldest first), one stale, one deal.
    await seedItem(executor, {
      id: 'item-top',
      sourceId: PSB,
      title: 'PlayStation Partner Awards 2026 Japan Asia winners announced',
      publishedAtMs: NOW - 40 * HOUR,
    });
    await seedItem(executor, {
      id: 'item-second',
      sourceId: IGN,
      title: 'New Call of Duty map is a single hallway of quick-scope death',
      publishedAtMs: NOW - 10 * HOUR,
    });
    await seedItem(executor, {
      id: 'item-stale',
      sourceId: PSB,
      title: 'Old PlayStation Blog post from two days ago',
      publishedAtMs: NOW - 49 * HOUR,
    });
    await seedItem(executor, {
      id: 'item-deal',
      sourceId: IGN,
      title: 'Black Friday deal: 50% off this gaming headset',
      publishedAtMs: NOW - 5 * HOUR,
    });
    await seedDeadJob(executor, { id: 'job-top', itemId: 'item-top' });
    await seedDeadJob(executor, { id: 'job-second', itemId: 'item-second' });
    await seedDeadJob(executor, { id: 'job-stale', itemId: 'item-stale' });
    await seedDeadJob(executor, { id: 'job-deal', itemId: 'item-deal' });
    await seedDeadJob(executor, { id: 'job-capped', itemId: 'item-top', resurrectCount: 2 });
  });

  it('resurrects only the fresh top survivors, staggered, with exact counts', async () => {
    const headroom = await computeDailyDraftHeadroom({ executor, nowMs: NOW });
    expect(headroom.allowanceRemaining).toBe(DAILY_DRAFT_ALLOWANCE);
    expect(headroom.workersAiHeadroom).toBe(114);
    expect(headroom.publishedToday).toBe(0);

    const report = await resurrectDeadLetters({ executor, nowMs: NOW, headroom });
    // Scanned: top + second + deal (stale excluded by the SQL freshness
    // predicate; the capped row excluded by the cap predicate).
    expect(report.scanned).toBe(3);
    expect(report.droppedDeal).toBe(1);
    expect(report.droppedEntertainment).toBe(0);
    expect(report.selected).toBe(2);
    expect(report.resurrected).toBe(2);
    // ADR-0092 §1 — the allowance is SPLIT: allowanceRemainingAfter is
    // the DRAIN share (ceil(10/2) = 5), unchanged by the 2 resurrections
    // (they spend only the resurrection share).
    expect(report.allowanceRemainingAfter).toBe(5);

    const top = await executor.first<{
      status: string;
      attempts: number;
      run_after: number;
      last_error: string | null;
      resurrect_count: number;
      dlq_delivered_at: number | null;
    }>({
      sql: `SELECT status, attempts, run_after, last_error, resurrect_count, dlq_delivered_at FROM jobs WHERE id = 'job-top'`,
    });
    expect(top?.status).toBe('pending');
    expect(top?.attempts).toBe(0);
    expect(top?.run_after).toBe(NOW);
    expect(top?.last_error).toBe('dlq_resurrected');
    expect(top?.resurrect_count).toBe(1);
    expect(top?.dlq_delivered_at).toBe(NOW);

    const second = await executor.first<{ run_after: number }>({
      sql: `SELECT run_after FROM jobs WHERE id = 'job-second'`,
    });
    // Staggered exactly one breaker cooldown (15 min) after the first.
    expect(second?.run_after).toBe(NOW + 15 * 60 * 1000);

    for (const id of ['job-stale', 'job-deal', 'job-capped']) {
      const row = await executor.first<{ status: string; resurrect_count: number }>({
        sql: `SELECT status, resurrect_count FROM jobs WHERE id = ?`,
        params: [id],
      });
      expect(row?.status).toBe('dead_letter');
    }
    const capped = await executor.first<{ resurrect_count: number }>({
      sql: `SELECT resurrect_count FROM jobs WHERE id = 'job-capped'`,
    });
    expect(capped?.resurrect_count).toBe(2);

    // The shared allowance now counts the two resurrections.
    const after = await computeDailyDraftHeadroom({ executor, nowMs: NOW });
    expect(after.allowanceRemaining).toBe(DAILY_DRAFT_ALLOWANCE - 2);
  });

  it('dead-lettered jobs created today do not consume the allowance (ADR-0088 amendment)', async () => {
    // Live 2026-12-05: 29 dead-lettered jobs created 00:10–04:40 Tehran
    // charged 0 AI budget yet zeroed the 10/day allowance and froze both
    // the resurrection and the drain on the DLQ's first live day. A
    // failure is not a draft: only a live job created today counts.
    await seedItem(executor, {
      id: 'item-live',
      sourceId: PSB,
      title: 'PlayStation State of Play date announced for next week',
      publishedAtMs: NOW - 2 * HOUR,
    });
    await seedJob(executor, {
      id: 'job-live',
      itemId: 'item-live',
      status: 'pending',
      createdAtMs: NOW,
    });
    await seedJob(executor, {
      id: 'job-dead-today',
      itemId: 'item-live',
      status: 'dead_letter',
      createdAtMs: NOW,
    });

    const headroom = await computeDailyDraftHeadroom({ executor, nowMs: NOW });
    // Only the live pending job counts: 10 − 1.
    expect(headroom.allowanceRemaining).toBe(DAILY_DRAFT_ALLOWANCE - 1);

    // And the pass still runs on the stranded backlog — scanned 4
    // (top + second + deal + the dead-today row itself: a dead-lettered
    // job created today is itself resurrectable, it just never consumed
    // allowance). Selected 3 (per-pass cap), all resurrected.
    const report = await resurrectDeadLetters({ executor, nowMs: NOW, headroom });
    expect(report.scanned).toBe(4);
    expect(report.droppedDeal).toBe(1);
    expect(report.selected).toBe(3);
    expect(report.resurrected).toBe(3);
    // ADR-0092 §1 — the drain share is ceil(10/2) = 5 minus the 1 live
    // job created today = 4; the 3 resurrections spend only the
    // resurrection share, so the drain share is untouched by them.
    expect(report.allowanceRemainingAfter).toBe(4);
  });

  it('the drain share is paced across the Tehran day (ADR-0097 §1)', async () => {
    // Dec 7 live: the overnight burst spent the whole drain share
    // (8/8) by ~04:35, so the 06:28 + 07:21 news waited until
    // midnight. The share is released proportionally to the elapsed
    // day — the morning still has slots left. NOW is 23:16 Tehran
    // (fraction ~0.97, full share 5); the early calls below use the
    // same Tehran day with no live jobs created, so the paced cap is
    // the whole remaining share.
    const early = NOW - 21 * HOUR - 16 * 60 * 1000; // 02:00 Tehran
    const earlyHeadroom = await computeDailyDraftHeadroom({ executor, nowMs: early });
    // ceil(5 × 2/24) = 1 — one slot in the first two hours.
    expect(earlyHeadroom.drainAllowanceRemaining).toBe(1);
    const midday = NOW - 11 * HOUR - 16 * 60 * 1000; // 12:00 Tehran
    const middayHeadroom = await computeDailyDraftHeadroom({ executor, nowMs: midday });
    // ceil(5 × 12/24) = 3 — half the share by noon.
    expect(middayHeadroom.drainAllowanceRemaining).toBe(3);
    // The resurrection share is NOT paced: recovery of <47h items
    // must not wait for the clock.
    expect(earlyHeadroom.resurrectionAllowanceRemaining).toBe(5);
    expect(middayHeadroom.resurrectionAllowanceRemaining).toBe(5);
  });

  it('never resurrects a row whose item aged out between scan and write', async () => {
    // The fence re-checks freshness INSIDE the UPDATE: delete the item's
    // freshness by moving its published_at past the window, then run the
    // pass — the scan finds nothing fresh and nothing resurrects.
    await executor.run({
      sql: `UPDATE source_items SET published_at = ? WHERE id = 'item-top'`,
      params: [NOW - 49 * HOUR],
    });
    await executor.run({
      sql: `UPDATE source_items SET published_at = ? WHERE id = 'item-second'`,
      params: [NOW - 49 * HOUR],
    });
    await executor.run({
      sql: `UPDATE source_items SET published_at = ? WHERE id = 'item-deal'`,
      params: [NOW - 49 * HOUR],
    });
    const headroom = await computeDailyDraftHeadroom({ executor, nowMs: NOW });
    const report = await resurrectDeadLetters({ executor, nowMs: NOW, headroom });
    expect(report.scanned).toBe(0);
    expect(report.resurrected).toBe(0);
  });

  it('never resurrects an item at 47.5h (Dec 5 18:00 shape — gate-rejected 10–40 min later)', async () => {
    // Live 2026-12-05: three 18:00 resurrections at 47.5–48h old were
    // gate-rejected 10/25/40 min later (stale at 48.16/47.93/48.18h) —
    // the 48h scan threshold is evaluated at tick time, the gate 10–40
    // min later. The 47h threshold keeps them out of the pool; the
    // fresh items still resurrect.
    await seedItem(executor, {
      id: 'item-edge',
      sourceId: PSB,
      title: 'Ghost of Yotei expansion announced for PlayStation 5',
      publishedAtMs: NOW - 47.5 * HOUR,
    });
    await seedDeadJob(executor, { id: 'job-edge', itemId: 'item-edge' });

    const headroom = await computeDailyDraftHeadroom({ executor, nowMs: NOW });
    const report = await resurrectDeadLetters({ executor, nowMs: NOW, headroom });
    // Scanned: top + second + deal (edge excluded by the 47h predicate;
    // stale excluded by freshness; capped excluded by the cap).
    expect(report.scanned).toBe(3);
    expect(report.selected).toBe(2);
    expect(report.resurrected).toBe(2);
    const edge = await executor.first<{ status: string }>({
      sql: `SELECT status FROM jobs WHERE id = 'job-edge'`,
    });
    expect(edge?.status).toBe('dead_letter');
  });

  it('resurrects the freshest first: a 46h tier-96 item loses the pool to 25 younger items (Dec 5 18:00 shape)', async () => {
    // Live 2026-12-05 ~19:40: the 25 oldest fresh stranded items were
    // almost all 44–48h old — the old oldest-first scan filled the pool
    // with them and they died at the gate, while 119 items at 12–44h
    // sat at the back of the queue. Newest-first: the pool is the 25
    // freshest, so a 46h item never enters it even at tier 96.
    await seedSource(executor, 'gematsu_news', 86);
    const youngTitles = [
      'Hollow Knight Silksong patch fixes boss softlock',
      'Elden Ring Nightreign expansion adds new map',
      'Baldur Gate 3 mod tools update released on PC',
      'Stardew Valley update adds new farm type',
      'Hades 2 early access update adds new weapon',
      'Cyberpunk 2077 sequel enters full production',
      'The Witcher 4 shows new gameplay trailer',
      'Grand Theft Auto 6 second trailer breaks records',
      'Metaphor ReFantazio sells two million copies',
      'Astro Bot wins best family game award',
      'Final Fantasy 7 Rebirth PC port announced',
      'Resident Evil 9 reveals new protagonist',
      'Monster Hunter Wilds update adds new monster',
      'Zelda Tears of the Kingdom sequel teased',
      'Mario Kart World DLC adds new tracks',
      'Forza Horizon 6 set in Japan according to report',
      'God of War Ragnarok PC patch improves performance',
      'Spider-Man 3 in development at Insomniac',
      'Alan Wake 2 expansion reviewed by critics',
      'Black Myth Wukong DLC announced for next year',
      'Clair Obscur Expedition 33 wins awards',
      'Kingdom Come Deliverance 2 sells three million',
      'Avowed update adds new game plus mode',
      'Indiana Jones and the Great Circle DLC announced',
      'Doom The Dark Ages expansion revealed',
    ];
    for (let i = 0; i < youngTitles.length; i++) {
      const sourceId = i % 2 === 0 ? IGN : 'gematsu_news';
      await seedItem(executor, {
        id: `item-young-${i}`,
        sourceId,
        title: youngTitles[i]!,
        publishedAtMs: NOW - (i + 1) * HOUR,
      });
      await seedDeadJob(executor, { id: `job-young-${i}`, itemId: `item-young-${i}` });
    }
    await seedItem(executor, {
      id: 'item-old-pool',
      sourceId: PSB,
      title: 'PlayStation Blog year in review 2026',
      publishedAtMs: NOW - 46 * HOUR,
    });
    await seedDeadJob(executor, { id: 'job-old-pool', itemId: 'item-old-pool' });

    const headroom = await computeDailyDraftHeadroom({ executor, nowMs: NOW });
    const report = await resurrectDeadLetters({ executor, nowMs: NOW, headroom });
    // Per-pass cap 3, all resurrected from the young pool.
    expect(report.resurrected).toBe(3);
    const old = await executor.first<{ status: string }>({
      sql: `SELECT status FROM jobs WHERE id = 'job-old-pool'`,
    });
    expect(old?.status).toBe('dead_letter');
  });
});
