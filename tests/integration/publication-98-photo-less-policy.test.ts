import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { MIGRATIONS, applyMigrations } from '../helpers/migrations';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import {
  enqueuePublication,
  findPublicationById,
  listPublicationMessages,
  readPhotoLessBudgetWindow,
} from '../../src/adapters/db/publication-outbox-store';
import { createMediaAssetStore } from '../../src/adapters/db/media-asset-store';
import {
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
  type PublicationChannelTransport,
} from '../../src/application/publishing/scheduler';
import type { ImageGenerationServicePort } from '../../src/domain/ai/image-types';
import { createLogger } from '../../src/observability/logger';
import { fixedClock, type MutableClock } from '../../src/shared/time/clock';

/**
 * Order 3 — the photo-less budget (owner order 2026-12-06): the store
 * read over the rolling window (last 20 published within 7 days,
 * photo-less = no SOURCE photo — Phase 66 order 3d: an AI-generated
 * image does NOT count as a photo) and the scheduler's slot
 * decisions — slot 1 regenerates first and falls back to text when
 * generation fails, slot 2 sends as text with no generation attempt,
 * an exhausted budget retries (photo_missing).
 */

const db: D1Database = env.DB;
const executor: DbExecutor = createDbExecutor(db);

/** Tehran 10:00:00 on 2023-11-15 — inside the morning_scan window (09:30–11:30). */
const NOW_MORNING = 1_700_029_800_000;
const DESTINATION = '@pixel_lores';
const IMAGE_URL_1 = 'https://cdn.example.com/a.jpg';

const IMAGE_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
const DAY_MS = 24 * 60 * 60_000;

let clock: MutableClock;

function silentLogger() {
  return createLogger({ level: 'error', sink: () => {} });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function insertStory(id: string): Promise<void> {
  await executor.run({
    sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type, priority,
            confidence, working_headline, first_seen_at, last_evidence_at, version,
            created_at, updated_at)
          VALUES (?, ?, 'draftable', 'official', 'industry', 62, 80, NULL, ?, ?, 1, ?, ?)`,
    params: [id, `key-${id}`, NOW_MORNING, NOW_MORNING, NOW_MORNING, NOW_MORNING],
  });
}

let draftVersionCounter = 0;

async function insertDraft(id: string, storyId: string): Promise<void> {
  draftVersionCounter += 1;
  const document = {
    schemaVersion: 1,
    headlineFa: 'تیتر خبر گیمینگ',
    summaryFa: 'خلاصهٔ خبر برای خوانندهٔ فارسی‌زبان',
    modelClaims: [],
  };
  await executor.run({
    sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
            facts_json, warnings_json, version, created_by, created_at, updated_at)
          VALUES (?, ?, 'approved', 'fa', 'standard', 'تیتر خبر گیمینگ', ?, '[]', '[]', ?, 'test', ?, ?)`,
    params: [id, storyId, JSON.stringify(document), draftVersionCounter, NOW_MORNING, NOW_MORNING],
  });
}

async function insertSourceItem(
  id: string,
  storyId: string,
  imageUrl: string | null,
  articleUrl: string,
): Promise<void> {
  await executor.run({
    sql: `INSERT OR IGNORE INTO sources (id, name, connector, lane, trust_tier, enabled, interval_seconds,
            priority, daily_request_budget, approval_policy, attribution_template, config_json,
            created_at, updated_at)
          VALUES ('src-photo', 'Photo Source', 'rss', 'editorial', 30, 1, 3600, 50, 100, 'threshold', NULL, '{}', ?, ?)`,
    params: [NOW_MORNING, NOW_MORNING],
  });
  await executor.run({
    sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
            author, published_at, fetched_at, content_hash, raw_json, processing_status)
          VALUES (?, 'src-photo', ?, ?, 'Photo item', 'body', NULL, ?, ?, 'hash-photo', ?, 'processed')`,
    params: [
      id,
      `ext-${id}`,
      articleUrl,
      NOW_MORNING,
      NOW_MORNING,
      JSON.stringify(imageUrl === null ? {} : { imageUrl }),
    ],
  });
  await executor.run({
    sql: `INSERT INTO claims (id, story_id, claim_type, subject, predicate, object_text,
            normalized_value, confidence, status, created_at, updated_at)
          VALUES (?, ?, 'source_report', 'game', 'announced', 'a game', NULL, 80, 'supported', ?, ?)`,
    params: [`claim-${id}`, storyId, NOW_MORNING, NOW_MORNING],
  });
  await executor.run({
    sql: `INSERT INTO evidence (id, claim_id, source_item_id, stance, confidence, excerpt, created_at)
          VALUES (?, ?, ?, 'supports', 80, NULL, ?)`,
    params: [`ev-${id}`, `claim-${id}`, id, NOW_MORNING],
  });
}

async function insertAsset(id: string, itemId: string, imageUrl: string): Promise<void> {
  await executor.run({
    sql: `INSERT INTO media_assets (id, source_item_id, type, canonical_url, source_url, mime_type,
            width, height, duration_seconds, file_size, sha256, visual_key, rights_status,
            attribution, r2_key, telegram_file_id, status, expires_at, created_at, updated_at)
          VALUES (?, ?, 'photo', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'attribution_required', 'cdn.example.com',
            NULL, NULL, 'validated', NULL, ?, ?)`,
    params: [id, itemId, imageUrl, imageUrl, NOW_MORNING, NOW_MORNING],
  });
}

/**
 * A directly-seeded published row: `withPhoto` binds one usage row (a
 * photo'd publication); without it the row has zero usages (a
 * photo-less publication). `publishedAtMs` defaults to NOW_MORNING.
 * `withAiPhoto` binds one usage of an AI-GENERATED asset — Phase 66
 * order 3d: it still counts as photo-less (an AI image is not a
 * source photo).
 */
async function insertPublished(
  id: string,
  input: { publishedAtMs?: number; withPhoto?: boolean; withAiPhoto?: boolean } = {},
): Promise<void> {
  // The default seed time is 2h before the scan: the scheduler policy
  // schedules a send 25–45 min after the last published post, so a seed
  // stamped "now" would defer the candidate (deferred_time) instead of
  // reaching the send terminal. 2h is still inside the 7-day window.
  const publishedAtMs = input.publishedAtMs ?? NOW_MORNING - 2 * 60 * 60_000;
  await insertStory(`s-${id}`);
  await insertDraft(`d-${id}`, `s-${id}`);
  await executor.run({
    sql: `INSERT INTO publications (id, story_id, draft_id, status, priority, approval_mode,
            scheduled_at, run_after, claimed_at, lease_until, published_at, attempts,
            max_attempts, idempotency_key, last_error, created_at, updated_at)
          VALUES (?, ?, ?, 'published', 62, 'safe_auto', NULL, ?, NULL, NULL, ?, 0, 3, ?, NULL, ?, ?)`,
    params: [
      id,
      `s-${id}`,
      `d-${id}`,
      NOW_MORNING,
      publishedAtMs,
      `pidek-${id}`,
      NOW_MORNING,
      NOW_MORNING,
    ],
  });
  if (input.withPhoto === true) {
    await insertSourceItem(`item-${id}`, `s-${id}`, IMAGE_URL_1, `https://example.com/${id}`);
    await insertAsset(`asset-${id}`, `item-${id}`, IMAGE_URL_1);
    await executor.run({
      sql: `INSERT INTO media_usages (media_asset_id, publication_id, ordinal, created_at)
            VALUES (?, ?, 0, ?)`,
      params: [`asset-${id}`, id, NOW_MORNING],
    });
  }
  if (input.withAiPhoto === true) {
    await insertSourceItem(`item-${id}`, `s-${id}`, null, `https://example.com/${id}`);
    await executor.run({
      sql: `INSERT INTO media_assets (id, source_item_id, type, canonical_url, source_url, mime_type,
              width, height, duration_seconds, file_size, sha256, visual_key, rights_status,
              attribution, r2_key, telegram_file_id, status, expires_at, created_at, updated_at,
              ai_provider, ai_model, ai_prompt, ai_seed)
            VALUES (?, ?, 'photo', NULL, NULL, 'image/jpeg', NULL, NULL, NULL, 7, ?, NULL, 'official',
              'ai-generated', NULL, 'file-ai-1', 'uploaded', NULL, ?, ?, 'workers-ai',
              '@cf/black-forest-labs/flux-1-schnell', 'Cinematic wide shot, no text in image', NULL)`,
      params: [
        `asset-ai-${id}`,
        `item-${id}`,
        await sha256Hex(IMAGE_BYTES),
        NOW_MORNING,
        NOW_MORNING,
      ],
    });
    await executor.run({
      sql: `INSERT INTO media_usages (media_asset_id, publication_id, ordinal, created_at)
            VALUES (?, ?, 0, ?)`,
      params: [`asset-ai-${id}`, id, NOW_MORNING],
    });
  }
}

async function enqueue(id: string, draftId: string): Promise<void> {
  await enqueuePublication(executor, {
    publicationId: id,
    draftId,
    destination: DESTINATION,
    priorityScore: 62,
    approvalMode: 'safe_auto',
    nowMs: clock.now(),
  });
}

function makeImageService(
  mode: 'generated' | 'deferred',
): ImageGenerationServicePort & { calls: number } {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async generateImage(input) {
      calls += 1;
      if (mode === 'deferred') {
        return { kind: 'deferred', reason: 'provider_unavailable', attempts: [] };
      }
      return {
        kind: 'generated',
        image: {
          bytes: IMAGE_BYTES,
          contentType: 'image/jpeg',
          modelId: '@cf/black-forest-labs/flux-1-schnell',
          prompt: `Cinematic wide shot, cinematic gaming scene, featuring ${input.headline}, no text in image, no logo, no watermark`,
          seed: null,
          neurons: 58,
          sha256Hex: await sha256Hex(IMAGE_BYTES),
        },
        attempts: [],
      };
    },
  };
}

function makeTransport() {
  const messageCalls: { text: string }[] = [];
  const bytesCalls: { byteLength: number }[] = [];
  const transport: PublicationChannelTransport = {
    async sendMessageRich(input) {
      messageCalls.push({ text: input.content.text });
      return { messageId: 101 };
    },
    async sendPhotoRich() {
      return { messageId: 102, photoFileId: 'file-abc' };
    },
    async sendPhotoBytesRich(input) {
      bytesCalls.push({ byteLength: input.photo.bytes.byteLength });
      return { messageId: 103, photoFileId: 'file-gen-1' };
    },
  };
  return { transport, messageCalls, bytesCalls };
}

function buildScheduler(
  transport: PublicationChannelTransport,
  imageGeneration: ImageGenerationServicePort | undefined,
) {
  return createPublicationScheduler({
    executor,
    destination: DESTINATION,
    transport,
    mediaAssets: createMediaAssetStore(executor),
    imageGeneration,
    sendGate: { enabled: true },
    contextProvider: createStoriesPolicyContextProvider(executor),
    clock,
    logger: silentLogger(),
    scanLimit: 10,
  });
}

beforeEach(async () => {
  await applyMigrations(db, MIGRATIONS);
  for (const table of [
    'media_usages',
    'media_assets',
    'evidence',
    'claims',
    'source_items',
    'sources',
    'publication_messages',
    'publications',
    'drafts',
    'stories',
    'budgets',
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  clock = fixedClock(NOW_MORNING);
  draftVersionCounter = 0;
});

describe('publication-98 photo-less budget window (Order 3)', () => {
  it('an empty window reads { total: 0, photoLess: 0 }', async () => {
    expect(await readPhotoLessBudgetWindow(executor, { nowMs: NOW_MORNING })).toEqual({
      total: 0,
      photoLess: 0,
    });
  });

  it('counts photo-less as published rows with zero usages, photo-d as rows with usages', async () => {
    await insertPublished('pub-w-1', { withPhoto: true });
    await insertPublished('pub-w-2');
    await insertPublished('pub-w-3', { withPhoto: true });
    expect(await readPhotoLessBudgetWindow(executor, { nowMs: NOW_MORNING })).toEqual({
      total: 3,
      photoLess: 1,
    });
  });

  it('Phase 66 order 3d: a post with ONLY an AI-generated image still counts as photo-less', async () => {
    // The Dec 7 bug: 7 AI images in a row never consumed the budget,
    // because every regen records a usage row.
    await insertPublished('pub-ai-1', { withAiPhoto: true });
    await insertPublished('pub-ai-2', { withAiPhoto: true });
    await insertPublished('pub-src-1', { withPhoto: true });
    expect(await readPhotoLessBudgetWindow(executor, { nowMs: NOW_MORNING })).toEqual({
      total: 3,
      photoLess: 2,
    });
  });

  it('a photo-less post older than 7 days falls out of the window', async () => {
    await insertPublished('pub-old', { publishedAtMs: NOW_MORNING - 8 * DAY_MS });
    await insertPublished('pub-new', { withPhoto: true });
    expect(await readPhotoLessBudgetWindow(executor, { nowMs: NOW_MORNING })).toEqual({
      total: 1,
      photoLess: 0,
    });
  });

  it('the limit bounds the window to the newest rows', async () => {
    await insertPublished('pub-l-1', { publishedAtMs: NOW_MORNING - 3 * DAY_MS });
    await insertPublished('pub-l-2', { publishedAtMs: NOW_MORNING - 2 * DAY_MS });
    await insertPublished('pub-l-3', {
      publishedAtMs: NOW_MORNING - DAY_MS,
      withPhoto: true,
    });
    expect(await readPhotoLessBudgetWindow(executor, { nowMs: NOW_MORNING, limit: 2 })).toEqual({
      total: 2,
      photoLess: 1,
    });
  });
});

describe('publication-98 photo-less scheduler slots (Order 3)', () => {
  it('slot 1: generation succeeds — the generated image rides the send, no text', async () => {
    await insertStory('s-pl-1');
    await insertDraft('d-pl-1', 's-pl-1');
    await insertSourceItem('item-pl-1', 's-pl-1', null, 'https://example.com/article-1');
    const imageService = makeImageService('generated');
    const { transport, messageCalls, bytesCalls } = makeTransport();
    await enqueue('pub-pl-1', 'd-pl-1');
    const report = await buildScheduler(transport, imageService).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-pl-1', outcome: 'sent' });
    expect(imageService.calls).toBe(1);
    expect(bytesCalls).toHaveLength(1);
    expect(messageCalls).toHaveLength(0);
  });

  it('slot 1: generation fails — the post falls back to the photo-less slot and sends as text', async () => {
    await insertStory('s-pl-2');
    await insertDraft('d-pl-2', 's-pl-2');
    await insertSourceItem('item-pl-2', 's-pl-2', null, 'https://example.com/article-2');
    const imageService = makeImageService('deferred');
    const { transport, messageCalls, bytesCalls } = makeTransport();
    await enqueue('pub-pl-2', 'd-pl-2');
    const report = await buildScheduler(transport, imageService).scanDuePublications();

    // Regen-first fell back: a provider failure never kills the post.
    expect(report.details[0]).toMatchObject({ publicationId: 'pub-pl-2', outcome: 'sent' });
    expect(imageService.calls).toBe(1);
    expect(bytesCalls).toHaveLength(0);
    expect(messageCalls).toHaveLength(1);
    expect(messageCalls[0]?.text).toContain('تیتر خبر گیمینگ');
    const row = await findPublicationById(executor, 'pub-pl-2');
    expect(row?.status).toBe('published');
    const messages = await listPublicationMessages(executor, 'pub-pl-2');
    expect(messages).toHaveLength(1);
    // The text send records NO usage rows — the next window counts
    // this publication as photo-less.
    const usages = await executor.query<{ publication_id: string }>({
      sql: `SELECT publication_id FROM media_usages WHERE publication_id = ?`,
      params: ['pub-pl-2'],
    });
    expect(usages.rows).toHaveLength(0);
  });

  it('slot 2: one photo-less post already in the window — text send with NO generation attempt', async () => {
    await insertPublished('pub-pl-seed');
    await insertStory('s-pl-3');
    await insertDraft('d-pl-3', 's-pl-3');
    await insertSourceItem('item-pl-3', 's-pl-3', null, 'https://example.com/article-3');
    const imageService = makeImageService('generated');
    const { transport, messageCalls, bytesCalls } = makeTransport();
    await enqueue('pub-pl-3', 'd-pl-3');
    const report = await buildScheduler(transport, imageService).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-pl-3', outcome: 'sent' });
    expect(imageService.calls).toBe(0);
    expect(bytesCalls).toHaveLength(0);
    expect(messageCalls).toHaveLength(1);
  });

  it('budget exhausted: two photo-less posts in the window — the next no-photo post retries, zero sends', async () => {
    await insertPublished('pub-pl-seed-a');
    await insertPublished('pub-pl-seed-b');
    await insertStory('s-pl-4');
    await insertDraft('d-pl-4', 's-pl-4');
    await insertSourceItem('item-pl-4', 's-pl-4', null, 'https://example.com/article-4');
    const imageService = makeImageService('generated');
    const { transport, messageCalls, bytesCalls } = makeTransport();
    await enqueue('pub-pl-4', 'd-pl-4');
    const report = await buildScheduler(transport, imageService).scanDuePublications();

    expect(report.details[0]).toMatchObject({
      publicationId: 'pub-pl-4',
      outcome: 'retry_scheduled',
      code: 'photo_missing',
    });
    expect(imageService.calls).toBe(0);
    expect(bytesCalls).toHaveLength(0);
    expect(messageCalls).toHaveLength(0);
    const row = await findPublicationById(executor, 'pub-pl-4');
    expect(row?.status).toBe('retry_wait');
    expect(row?.last_error).toBe('photo_missing');
  });
});
