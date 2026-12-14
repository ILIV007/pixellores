import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { MIGRATIONS, applyMigrations } from '../helpers/migrations';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import {
  enqueuePublication,
  findPublicationById,
  listPublicationMessages,
} from '../../src/adapters/db/publication-outbox-store';
import { createMediaAssetStore } from '../../src/adapters/db/media-asset-store';
import {
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
  type PublicationChannelTransport,
} from '../../src/application/publishing/scheduler';
import { createLogger } from '../../src/observability/logger';
import { fixedClock, type MutableClock } from '../../src/shared/time/clock';

/**
 * ADR-0068 — the single-photo send (media by hotlink, no R2): when a
 * ready draft's story has a source item carrying an image URL, the
 * scheduler sends the post as a PHOTO (sendPhoto, URL or saved
 * file_id) with the rendered text as caption, and records the ledger
 * (file_id saved on a URL send, usage row ordinal 0). Every miss
 * degrades to the text send — never a throw, never a second send.
 *
 * ADR-0071 — the editorial album: when 2..4 source items carry distinct
 * images, the scheduler sends ONE media group (caption on the first
 * photo only) with per-ordinal delivery records + usage bindings, and
 * the shape-aware evidence check heals only on the exact ordinal set.
 */

const db: D1Database = env.DB;
const executor: DbExecutor = createDbExecutor(db);

/** Tehran 10:00:00 on 2023-11-15 — inside the morning_scan window (09:30–11:30). */
const NOW_MORNING = 1_700_029_800_000;
const DESTINATION = '@pixel_lores';
const IMAGE_URL = 'https://cdn.example.com/a.jpg';

let clock: MutableClock;

function silentLogger() {
  return createLogger({ level: 'error', sink: () => {} });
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

async function insertDraft(
  id: string,
  storyId: string,
  summaryFa = 'خلاصهٔ خبر برای خوانندهٔ فارسی‌زبان',
): Promise<void> {
  draftVersionCounter += 1;
  const document = {
    schemaVersion: 1,
    headlineFa: 'تیتر خبر گیمینگ',
    summaryFa,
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
  /** Order 6 — every image URL of this item (raw_json.imageUrls); the
   * first entry must equal imageUrl. */
  imageUrls?: readonly string[],
): Promise<void> {
  // One source row per item (a multi-photo story needs several items in
  // one test — the id is per-item, never shared).
  const sourceId = `src-${id}`;
  await executor.run({
    sql: `INSERT INTO sources (id, name, connector, lane, trust_tier, enabled, interval_seconds,
            priority, daily_request_budget, approval_policy, attribution_template, config_json,
            created_at, updated_at)
          VALUES (?, 'Photo Source', 'rss', 'editorial', 30, 1, 3600, 50, 100, 'threshold', NULL, '{}', ?, ?)`,
    params: [sourceId, NOW_MORNING, NOW_MORNING],
  });
  await executor.run({
    sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
            author, published_at, fetched_at, content_hash, raw_json, processing_status)
          VALUES (?, ?, ?, ?, 'Photo item', 'body', NULL, ?, ?, 'hash-photo', ?, 'processed')`,
    params: [
      id,
      sourceId,
      `ext-${id}`,
      articleUrl,
      NOW_MORNING,
      NOW_MORNING,
      JSON.stringify(
        imageUrl === null
          ? {}
          : imageUrls !== undefined
            ? { imageUrl, imageUrls: [...imageUrls] }
            : { imageUrl },
      ),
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

async function insertAsset(
  id: string,
  itemId: string,
  rightsStatus: string,
  fileId: string | null = null,
  imageUrl: string = IMAGE_URL,
): Promise<void> {
  await executor.run({
    sql: `INSERT INTO media_assets (id, source_item_id, type, canonical_url, source_url, mime_type,
            width, height, duration_seconds, file_size, sha256, visual_key, rights_status,
            attribution, r2_key, telegram_file_id, status, expires_at, created_at, updated_at)
          VALUES (?, ?, 'photo', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, 'cdn.example.com',
            NULL, ?, 'validated', NULL, ?, ?)`,
    params: [id, itemId, imageUrl, imageUrl, rightsStatus, fileId, NOW_MORNING, NOW_MORNING],
  });
}

interface PhotoCall {
  readonly chatId: number | string;
  readonly photo: string;
  readonly captionText: string | null;
}

interface MessageCall {
  readonly chatId: number | string;
  readonly text: string;
}

interface MediaGroupCall {
  readonly chatId: number | string;
  readonly items: readonly { readonly media: string; readonly captionText: string | null }[];
}

interface MediaGroupReplyItem {
  readonly messageId: number;
  readonly fileId?: string;
}

function makeTransport(
  photoFileId: string | undefined = 'file-abc',
  options: {
    /** False = the transport has no media-group seam (the album degrades). */
    readonly withMediaGroup?: boolean;
    /** Fixed reply for the media-group send (the shape-gate test). */
    readonly mediaGroupReply?: readonly MediaGroupReplyItem[];
  } = {},
) {
  const messageCalls: MessageCall[] = [];
  const photoCalls: PhotoCall[] = [];
  const mediaGroupCalls: MediaGroupCall[] = [];
  const transport: PublicationChannelTransport = {
    async sendMessageRich(input) {
      messageCalls.push({ chatId: input.chatId, text: input.content.text });
      return { messageId: 101 };
    },
    async sendPhotoRich(input) {
      photoCalls.push({
        chatId: input.chatId,
        photo: input.photo,
        captionText: input.caption?.text ?? null,
      });
      return photoFileId === undefined ? { messageId: 102 } : { messageId: 102, photoFileId };
    },
    ...(options.withMediaGroup === false
      ? {}
      : {
          async sendMediaGroupRich(input: {
            readonly chatId: number | string;
            readonly items: readonly {
              readonly type: 'photo';
              readonly media: string;
              readonly caption?: {
                readonly kind: string;
                readonly text: string;
                readonly entities: readonly unknown[];
              };
            }[];
          }) {
            mediaGroupCalls.push({
              chatId: input.chatId,
              items: input.items.map((item) => ({
                media: item.media,
                captionText: item.caption?.text ?? null,
              })),
            });
            if (options.mediaGroupReply !== undefined) {
              return options.mediaGroupReply;
            }
            return input.items.map((item, ordinal) => ({
              messageId: 200 + ordinal,
              fileId: `file-mg-${ordinal}`,
            }));
          },
        }),
  };
  return { transport, messageCalls, photoCalls, mediaGroupCalls };
}

function buildScheduler(transport: PublicationChannelTransport) {
  return createPublicationScheduler({
    executor,
    destination: DESTINATION,
    transport,
    mediaAssets: createMediaAssetStore(executor),
    sendGate: { enabled: true },
    contextProvider: createStoriesPolicyContextProvider(executor),
    clock,
    logger: silentLogger(),
    scanLimit: 10,
  });
}

async function seedExhaustedPhotoLessBudget(): Promise<void> {
  // Order 3: two photo-less published posts inside the 7-day window
  // spend both budget slots, so the next no-photo post retries
  // (photo_missing) instead of taking a slot. Stamped 2h before the
  // scan: the policy schedules a send 25–45 min after the last
  // published post, so a seed stamped "now" would defer the
  // candidate (deferred_time) instead of reaching the send terminal.
  for (const suffix of ['seed-a', 'seed-b']) {
    await insertStory(`s-${suffix}`);
    await insertDraft(`d-${suffix}`, `s-${suffix}`);
    await executor.run({
      sql: `INSERT INTO publications (id, story_id, draft_id, status, priority, approval_mode,
              scheduled_at, run_after, claimed_at, lease_until, published_at, attempts,
              max_attempts, idempotency_key, last_error, created_at, updated_at)
            VALUES (?, ?, ?, 'published', 62, 'safe_auto', NULL, ?, NULL, NULL, ?, 0, 3, ?, NULL, ?, ?)`,
      params: [
        `pub-${suffix}`,
        `s-${suffix}`,
        `d-${suffix}`,
        NOW_MORNING,
        NOW_MORNING - 2 * 60 * 60_000,
        `pidek-${suffix}`,
        NOW_MORNING,
        NOW_MORNING,
      ],
    });
  }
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
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  clock = fixedClock(NOW_MORNING);
  draftVersionCounter = 0;
});

describe('publication-94 photo send (ADR-0068)', () => {
  it('sends a photo when a validated asset exists, saves the file_id, records the usage', async () => {
    await insertStory('s-photo-1');
    await insertDraft('d-photo-1', 's-photo-1');
    await insertSourceItem('item-1', 's-photo-1', IMAGE_URL, 'https://example.com/article-1');
    await insertAsset('asset-1', 'item-1', 'attribution_required');
    const { transport, messageCalls, photoCalls } = makeTransport('file-abc');
    await enqueuePublication(executor, {
      publicationId: 'pub-photo-1',
      draftId: 'd-photo-1',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-photo-1', outcome: 'sent' });
    expect(messageCalls).toHaveLength(0);
    expect(photoCalls).toHaveLength(1);
    expect(photoCalls[0]?.photo).toBe(IMAGE_URL);
    expect(photoCalls[0]?.captionText).toContain('تیتر خبر گیمینگ');

    const row = await findPublicationById(executor, 'pub-photo-1');
    expect(row?.status).toBe('published');
    const messages = await listPublicationMessages(executor, 'pub-photo-1');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message_id).toBe(102);

    // The ledger: the URL send's file_id is saved for reuse, and the
    // usage row records the photo on this publication (ordinal 0).
    const asset = await executor.first<{ status: string; telegram_file_id: string | null }>({
      sql: 'SELECT status, telegram_file_id FROM media_assets WHERE id = ?',
      params: ['asset-1'],
    });
    expect(asset?.status).toBe('uploaded');
    expect(asset?.telegram_file_id).toBe('file-abc');
    const usages = await executor.query<{ media_asset_id: string; ordinal: number }>({
      sql: 'SELECT media_asset_id, ordinal FROM media_usages WHERE publication_id = ?',
      params: ['pub-photo-1'],
    });
    expect(usages.rows).toHaveLength(1);
    expect(usages.rows[0]).toEqual({ media_asset_id: 'asset-1', ordinal: 0 });
  });

  it('inserts the URL asset when none exists and still sends the photo', async () => {
    await insertStory('s-photo-2');
    await insertDraft('d-photo-2', 's-photo-2');
    await insertSourceItem('item-2', 's-photo-2', IMAGE_URL, 'https://example.com/article-2');
    const { transport, messageCalls, photoCalls } = makeTransport('file-def');
    await enqueuePublication(executor, {
      publicationId: 'pub-photo-2',
      draftId: 'd-photo-2',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-photo-2', outcome: 'sent' });
    expect(messageCalls).toHaveLength(0);
    expect(photoCalls).toHaveLength(1);
    expect(photoCalls[0]?.photo).toBe(IMAGE_URL);
    const asset = await executor.first<{ status: string; attribution: string | null }>({
      sql: 'SELECT status, attribution FROM media_assets WHERE canonical_url = ?',
      params: [IMAGE_URL],
    });
    expect(asset?.status).toBe('uploaded');
    expect(asset?.attribution).toBe('cdn.example.com');
  });

  it('never sends as text when the story has no image and the photo-less budget is exhausted (ADR-0086 §5, Order 3)', async () => {
    await seedExhaustedPhotoLessBudget();
    await insertStory('s-photo-3');
    await insertDraft('d-photo-3', 's-photo-3');
    await insertSourceItem('item-3', 's-photo-3', null, 'https://example.com/article-3');
    const { transport, messageCalls, photoCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-photo-3',
      draftId: 'd-photo-3',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    // ADR-0086 §5, as narrowed by Order 3: with both photo-less slots
    // spent, the text fallback is GONE — no photo means no send. The
    // row retries in 10 minutes (a photo may arrive) instead of
    // shipping photo-less.
    expect(report.details[0]).toMatchObject({
      publicationId: 'pub-photo-3',
      outcome: 'retry_scheduled',
      code: 'photo_missing',
    });
    expect(photoCalls).toHaveLength(0);
    expect(messageCalls).toHaveLength(0);
    const row = await findPublicationById(executor, 'pub-photo-3');
    expect(row?.status).toBe('retry_wait');
    expect(row?.last_error).toBe('photo_missing');
  });

  it('never sends as text when the asset rights are not publishable (ADR-0086 §5: photo-mandatory)', async () => {
    await insertStory('s-photo-4');
    await insertDraft('d-photo-4', 's-photo-4');
    await insertSourceItem('item-4', 's-photo-4', IMAGE_URL, 'https://example.com/article-4');
    await insertAsset('asset-4', 'item-4', 'blocked');
    const { transport, messageCalls, photoCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-photo-4',
      draftId: 'd-photo-4',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    // ADR-0086 §5: an unusable photo is the same as no photo — the
    // post defers (photo_missing), never a text send.
    expect(report.details[0]).toMatchObject({
      publicationId: 'pub-photo-4',
      outcome: 'retry_scheduled',
      code: 'photo_missing',
    });
    expect(photoCalls).toHaveLength(0);
    expect(messageCalls).toHaveLength(0);
    const row = await findPublicationById(executor, 'pub-photo-4');
    expect(row?.status).toBe('retry_wait');
    expect(row?.last_error).toBe('photo_missing');
  });

  it('trims the caption to 1024 units and still sends the photo when the rendered text is too long for a caption (ADR-0071)', async () => {
    await insertStory('s-photo-5');
    await insertDraft('d-photo-5', 's-photo-5', 'خ'.repeat(1200));
    await insertSourceItem('item-5', 's-photo-5', IMAGE_URL, 'https://example.com/article-5');
    await insertAsset('asset-5', 'item-5', 'attribution_required');
    const { transport, messageCalls, photoCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-photo-5',
      draftId: 'd-photo-5',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    // ADR-0071 (owner order 2026-11-22: trim if needed, never a second
    // send): the 1024-unit caption cap trims the caption — the photo is
    // KEPT, and the text fallback happens only when no photo exists.
    expect(report.details[0]).toMatchObject({ publicationId: 'pub-photo-5', outcome: 'sent' });
    expect(messageCalls).toHaveLength(0);
    expect(photoCalls).toHaveLength(1);
    expect(photoCalls[0]?.photo).toBe(IMAGE_URL);
    expect(photoCalls[0]?.captionText).not.toBeNull();
    expect(photoCalls[0]?.captionText?.length).toBeLessThanOrEqual(1024);
    expect(photoCalls[0]?.captionText).toContain('تیتر خبر گیمینگ');
    expect(photoCalls[0]?.captionText).toContain('…');
  });
});

async function insertPublicationMessage(
  publicationId: string,
  messageId: number,
  ordinal: number,
): Promise<void> {
  await executor.run({
    sql: `INSERT INTO publication_messages (publication_id, chat_id, message_id, media_group_id, ordinal, text_hash, created_at)
          VALUES (?, ?, ?, NULL, ?, NULL, ?)`,
    params: [publicationId, DESTINATION, messageId, ordinal, NOW_MORNING],
  });
}

async function readUsages(publicationId: string) {
  const usages = await executor.query<{ media_asset_id: string; ordinal: number }>({
    sql: 'SELECT media_asset_id, ordinal FROM media_usages WHERE publication_id = ? ORDER BY ordinal ASC',
    params: [publicationId],
  });
  return usages.rows;
}

describe('publication-94 editorial album (ADR-0071)', () => {
  const IMAGE_B = 'https://cdn.example.com/b.jpg';
  const IMAGE_C = 'https://cdn.example.com/c.jpg';
  const IMAGE_D = 'https://cdn.example.com/d.jpg';
  const IMAGE_E = 'https://cdn.example.com/e.jpg';

  async function insertTwoPhotoStory(storyId: string): Promise<void> {
    await insertStory(storyId);
    await insertDraft(`d-${storyId}`, storyId);
    await insertSourceItem(
      `item-${storyId}-1`,
      storyId,
      IMAGE_URL,
      'https://example.com/article-1',
    );
    await insertSourceItem(`item-${storyId}-2`, storyId, IMAGE_B, 'https://example.com/article-2');
    await insertAsset(`asset-${storyId}-1`, `item-${storyId}-1`, 'attribution_required');
    await insertAsset(
      `asset-${storyId}-2`,
      `item-${storyId}-2`,
      'attribution_required',
      null,
      IMAGE_B,
    );
  }

  it('sends one media group of 2 photos, caption on the first only, records both ordinals + usages, saves file_ids', async () => {
    await insertTwoPhotoStory('album-1');
    const { transport, messageCalls, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-album-1',
      draftId: 'd-album-1',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-album-1', outcome: 'sent' });
    expect(messageCalls).toHaveLength(0);
    expect(photoCalls).toHaveLength(0);
    expect(mediaGroupCalls).toHaveLength(1);
    expect(mediaGroupCalls[0]?.items).toHaveLength(2);
    expect(mediaGroupCalls[0]?.items[0]).toEqual({
      media: IMAGE_URL,
      captionText: expect.stringContaining('تیتر خبر گیمینگ'),
    });
    expect(mediaGroupCalls[0]?.items[1]).toEqual({ media: IMAGE_B, captionText: null });

    const row = await findPublicationById(executor, 'pub-album-1');
    expect(row?.status).toBe('published');
    const messages = await listPublicationMessages(executor, 'pub-album-1');
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => [m.ordinal, m.message_id])).toEqual([
      [0, 200],
      [1, 201],
    ]);
    expect(await readUsages('pub-album-1')).toEqual([
      { media_asset_id: 'asset-album-1-1', ordinal: 0 },
      { media_asset_id: 'asset-album-1-2', ordinal: 1 },
    ]);
    const assets = await executor.query<{
      id: string;
      status: string;
      telegram_file_id: string | null;
    }>({
      sql: `SELECT id, status, telegram_file_id FROM media_assets WHERE id LIKE 'asset-album-1-%' ORDER BY id ASC`,
      params: [],
    });
    expect(assets.rows).toEqual([
      { id: 'asset-album-1-1', status: 'uploaded', telegram_file_id: 'file-mg-0' },
      { id: 'asset-album-1-2', status: 'uploaded', telegram_file_id: 'file-mg-1' },
    ]);
  });

  it('caps the album at 4 photos when 5 source items carry images', async () => {
    await insertStory('album-2');
    await insertDraft('d-album-2', 'album-2');
    const urls = [IMAGE_URL, IMAGE_B, IMAGE_C, IMAGE_D, IMAGE_E];
    for (let index = 0; index < urls.length; index += 1) {
      const n = index + 1;
      await insertSourceItem(
        `item-album-2-${n}`,
        'album-2',
        urls[index]!,
        `https://example.com/article-${n}`,
      );
      await insertAsset(
        `asset-album-2-${n}`,
        `item-album-2-${n}`,
        'attribution_required',
        null,
        urls[index]!,
      );
    }
    const { transport, mediaGroupCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-album-2',
      draftId: 'd-album-2',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-album-2', outcome: 'sent' });
    expect(mediaGroupCalls).toHaveLength(1);
    expect(mediaGroupCalls[0]?.items.map((item) => item.media)).toEqual([
      IMAGE_URL,
      IMAGE_B,
      IMAGE_C,
      IMAGE_D,
    ]);
    const messages = await listPublicationMessages(executor, 'pub-album-2');
    expect(messages).toHaveLength(4);
  });

  it('sends a single photo when only one of several items carries an image', async () => {
    await insertStory('album-3');
    await insertDraft('d-album-3', 'album-3');
    await insertSourceItem('item-album-3-1', 'album-3', IMAGE_URL, 'https://example.com/article-1');
    await insertSourceItem('item-album-3-2', 'album-3', null, 'https://example.com/article-2');
    await insertAsset('asset-album-3-1', 'item-album-3-1', 'attribution_required');
    const { transport, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-album-3',
      draftId: 'd-album-3',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-album-3', outcome: 'sent' });
    expect(photoCalls).toHaveLength(1);
    expect(photoCalls[0]?.photo).toBe(IMAGE_URL);
    expect(mediaGroupCalls).toHaveLength(0);
  });

  it('dedupes a repeated image URL to a single photo', async () => {
    await insertStory('album-4');
    await insertDraft('d-album-4', 'album-4');
    await insertSourceItem('item-album-4-1', 'album-4', IMAGE_URL, 'https://example.com/article-1');
    await insertSourceItem('item-album-4-2', 'album-4', IMAGE_URL, 'https://example.com/article-2');
    await insertAsset('asset-album-4-1', 'item-album-4-1', 'attribution_required');
    const { transport, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-album-4',
      draftId: 'd-album-4',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-album-4', outcome: 'sent' });
    expect(photoCalls).toHaveLength(1);
    expect(photoCalls[0]?.photo).toBe(IMAGE_URL);
    expect(mediaGroupCalls).toHaveLength(0);
  });

  it('skips a rights-blocked URL and sends the usable photo alone', async () => {
    await insertStory('album-5');
    await insertDraft('d-album-5', 'album-5');
    await insertSourceItem('item-album-5-1', 'album-5', IMAGE_URL, 'https://example.com/article-1');
    await insertSourceItem('item-album-5-2', 'album-5', IMAGE_B, 'https://example.com/article-2');
    await insertAsset('asset-album-5-1', 'item-album-5-1', 'blocked');
    await insertAsset('asset-album-5-2', 'item-album-5-2', 'attribution_required', null, IMAGE_B);
    const { transport, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-album-5',
      draftId: 'd-album-5',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-album-5', outcome: 'sent' });
    expect(photoCalls).toHaveLength(1);
    expect(photoCalls[0]?.photo).toBe(IMAGE_B);
    expect(mediaGroupCalls).toHaveLength(0);
  });

  it('degrades to a single photo with the first image when the transport has no media-group seam', async () => {
    await insertTwoPhotoStory('album-6');
    const { transport, photoCalls, mediaGroupCalls } = makeTransport(undefined, {
      withMediaGroup: false,
    });
    await enqueuePublication(executor, {
      publicationId: 'pub-album-6',
      draftId: 'd-album-6',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-album-6', outcome: 'sent' });
    expect(photoCalls).toHaveLength(1);
    expect(photoCalls[0]?.photo).toBe(IMAGE_URL);
    expect(mediaGroupCalls).toHaveLength(0);
  });

  it('parks uncertain with no ledger write when the media-group reply shape is wrong', async () => {
    await insertTwoPhotoStory('album-7');
    const { transport, mediaGroupCalls } = makeTransport(undefined, {
      mediaGroupReply: [{ messageId: 200 }],
    });
    await enqueuePublication(executor, {
      publicationId: 'pub-album-7',
      draftId: 'd-album-7',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({
      publicationId: 'pub-album-7',
      outcome: 'failed_unconfirmed',
      code: 'response_media_group_shape_invalid',
    });
    expect(mediaGroupCalls).toHaveLength(1);
    const messages = await listPublicationMessages(executor, 'pub-album-7');
    expect(messages).toHaveLength(0);
  });

  it('heals from a complete album proof and reconciles the missing usage binding', async () => {
    await insertTwoPhotoStory('album-8');
    const { transport, messageCalls, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-album-8',
      draftId: 'd-album-8',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    // A crashed earlier generation recorded both ordinals but died
    // before the usage binding landed.
    await insertPublicationMessage('pub-album-8', 301, 0);
    await insertPublicationMessage('pub-album-8', 302, 1);
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({
      publicationId: 'pub-album-8',
      outcome: 'healed_from_evidence',
    });
    expect(messageCalls).toHaveLength(0);
    expect(photoCalls).toHaveLength(0);
    expect(mediaGroupCalls).toHaveLength(0);
    const row = await findPublicationById(executor, 'pub-album-8');
    expect(row?.status).toBe('published');
    expect(await readUsages('pub-album-8')).toEqual([
      { media_asset_id: 'asset-album-8-1', ordinal: 0 },
      { media_asset_id: 'asset-album-8-2', ordinal: 1 },
    ]);
  });

  it('parks a partial album proof instead of healing or re-sending', async () => {
    await insertStory('album-9');
    await insertDraft('d-album-9', 'album-9');
    const urls = [IMAGE_URL, IMAGE_B, IMAGE_C];
    for (let index = 0; index < urls.length; index += 1) {
      const n = index + 1;
      await insertSourceItem(
        `item-album-9-${n}`,
        'album-9',
        urls[index]!,
        `https://example.com/article-${n}`,
      );
      await insertAsset(
        `asset-album-9-${n}`,
        `item-album-9-${n}`,
        'attribution_required',
        null,
        urls[index]!,
      );
    }
    const { transport, mediaGroupCalls } = makeTransport();
    await enqueuePublication(executor, {
      publicationId: 'pub-album-9',
      draftId: 'd-album-9',
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
    // Only ordinals 0..1 of a 3-photo album were recorded.
    await insertPublicationMessage('pub-album-9', 301, 0);
    await insertPublicationMessage('pub-album-9', 302, 1);
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({
      publicationId: 'pub-album-9',
      outcome: 'failed_unconfirmed',
      code: 'album_evidence_incomplete',
    });
    expect(mediaGroupCalls).toHaveLength(0);
  });
});

describe('publication-94 multi-photo from ONE source item (Order 6)', () => {
  const IMAGE_B = 'https://cdn.example.com/b.jpg';
  const IMAGE_C = 'https://cdn.example.com/c.jpg';
  const IMAGE_D = 'https://cdn.example.com/d.jpg';
  const IMAGE_E = 'https://cdn.example.com/e.jpg';

  async function insertOneItemThreePhotos(storyId: string): Promise<void> {
    await insertStory(storyId);
    await insertDraft(`d-${storyId}`, storyId);
    await insertSourceItem(`item-${storyId}`, storyId, IMAGE_URL, 'https://example.com/article-1', [
      IMAGE_URL,
      IMAGE_B,
      IMAGE_C,
    ]);
    await insertAsset(`asset-${storyId}-1`, `item-${storyId}`, 'attribution_required');
    await insertAsset(
      `asset-${storyId}-2`,
      `item-${storyId}`,
      'attribution_required',
      null,
      IMAGE_B,
    );
    await insertAsset(
      `asset-${storyId}-3`,
      `item-${storyId}`,
      'attribution_required',
      null,
      IMAGE_C,
    );
  }

  async function enqueue(storyId: string): Promise<void> {
    await enqueuePublication(executor, {
      publicationId: `pub-${storyId}`,
      draftId: `d-${storyId}`,
      destination: DESTINATION,
      priorityScore: 62,
      approvalMode: 'safe_auto',
      nowMs: clock.now(),
    });
  }

  it('a story whose ONE source item carries 3 photos publishes all 3 as one media group', async () => {
    await insertOneItemThreePhotos('multi-1');
    const { transport, messageCalls, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueue('multi-1');
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-multi-1', outcome: 'sent' });
    expect(messageCalls).toHaveLength(0);
    expect(photoCalls).toHaveLength(0);
    expect(mediaGroupCalls).toHaveLength(1);
    expect(mediaGroupCalls[0]?.items).toHaveLength(3);
    expect(mediaGroupCalls[0]?.items[0]).toEqual({
      media: IMAGE_URL,
      captionText: expect.stringContaining('تیتر خبر گیمینگ'),
    });
    expect(mediaGroupCalls[0]?.items[1]).toEqual({ media: IMAGE_B, captionText: null });
    expect(mediaGroupCalls[0]?.items[2]).toEqual({ media: IMAGE_C, captionText: null });

    const messages = await listPublicationMessages(executor, 'pub-multi-1');
    expect(messages.map((m) => [m.ordinal, m.message_id])).toEqual([
      [0, 200],
      [1, 201],
      [2, 202],
    ]);
    expect(await readUsages('pub-multi-1')).toEqual([
      { media_asset_id: 'asset-multi-1-1', ordinal: 0 },
      { media_asset_id: 'asset-multi-1-2', ordinal: 1 },
      { media_asset_id: 'asset-multi-1-3', ordinal: 2 },
    ]);
    const assets = await executor.query<{
      id: string;
      status: string;
      telegram_file_id: string | null;
    }>({
      sql: `SELECT id, status, telegram_file_id FROM media_assets WHERE id LIKE 'asset-multi-1-%' ORDER BY id ASC`,
      params: [],
    });
    expect(assets.rows).toEqual([
      { id: 'asset-multi-1-1', status: 'uploaded', telegram_file_id: 'file-mg-0' },
      { id: 'asset-multi-1-2', status: 'uploaded', telegram_file_id: 'file-mg-1' },
      { id: 'asset-multi-1-3', status: 'uploaded', telegram_file_id: 'file-mg-2' },
    ]);
  });

  it('caps the album at 4 photos when ONE source item carries 5', async () => {
    const storyId = 'multi-2';
    const urls = [IMAGE_URL, IMAGE_B, IMAGE_C, IMAGE_D, IMAGE_E];
    await insertStory(storyId);
    await insertDraft(`d-${storyId}`, storyId);
    await insertSourceItem(
      `item-${storyId}`,
      storyId,
      IMAGE_URL,
      'https://example.com/article-1',
      urls,
    );
    for (let index = 0; index < urls.length; index += 1) {
      await insertAsset(
        `asset-${storyId}-${index + 1}`,
        `item-${storyId}`,
        'attribution_required',
        null,
        urls[index]!,
      );
    }
    const { transport, mediaGroupCalls } = makeTransport();
    await enqueue(storyId);
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-multi-2', outcome: 'sent' });
    expect(mediaGroupCalls).toHaveLength(1);
    expect(mediaGroupCalls[0]?.items.map((item) => item.media)).toEqual([
      IMAGE_URL,
      IMAGE_B,
      IMAGE_C,
      IMAGE_D,
    ]);
    expect(await listPublicationMessages(executor, 'pub-multi-2')).toHaveLength(4);
  });

  it('mints the missing ledger rows at send time when only the first photo was ingested', async () => {
    // A legacy row: the item was ingested before Order 6 minted one
    // row per URL, so only the first photo has a media_assets row —
    // the send still carries all 3 (the resolver inserts the rest).
    const storyId = 'multi-3';
    await insertStory(storyId);
    await insertDraft(`d-${storyId}`, storyId);
    await insertSourceItem(`item-${storyId}`, storyId, IMAGE_URL, 'https://example.com/article-1', [
      IMAGE_URL,
      IMAGE_B,
      IMAGE_C,
    ]);
    await insertAsset(`asset-${storyId}-1`, `item-${storyId}`, 'attribution_required');
    const { transport, mediaGroupCalls } = makeTransport();
    await enqueue(storyId);
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-multi-3', outcome: 'sent' });
    expect(mediaGroupCalls).toHaveLength(1);
    expect(mediaGroupCalls[0]?.items.map((item) => item.media)).toEqual([
      IMAGE_URL,
      IMAGE_B,
      IMAGE_C,
    ]);
    const minted = await executor.query<{ canonical_url: string; status: string }>({
      sql: `SELECT canonical_url, status FROM media_assets WHERE source_item_id = ? ORDER BY canonical_url ASC`,
      params: [`item-${storyId}`],
    });
    expect(minted.rows).toEqual([
      { canonical_url: IMAGE_URL, status: 'uploaded' },
      { canonical_url: IMAGE_B, status: 'uploaded' },
      { canonical_url: IMAGE_C, status: 'uploaded' },
    ]);
  });

  it('skips a rights-blocked middle photo and still sends the other two as an album', async () => {
    const storyId = 'multi-4';
    await insertStory(storyId);
    await insertDraft(`d-${storyId}`, storyId);
    await insertSourceItem(`item-${storyId}`, storyId, IMAGE_URL, 'https://example.com/article-1', [
      IMAGE_URL,
      IMAGE_B,
      IMAGE_C,
    ]);
    await insertAsset(`asset-${storyId}-1`, `item-${storyId}`, 'attribution_required');
    await insertAsset(`asset-${storyId}-2`, `item-${storyId}`, 'blocked', null, IMAGE_B);
    await insertAsset(
      `asset-${storyId}-3`,
      `item-${storyId}`,
      'attribution_required',
      null,
      IMAGE_C,
    );
    const { transport, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueue(storyId);
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({ publicationId: 'pub-multi-4', outcome: 'sent' });
    expect(photoCalls).toHaveLength(0);
    expect(mediaGroupCalls).toHaveLength(1);
    expect(mediaGroupCalls[0]?.items.map((item) => item.media)).toEqual([IMAGE_URL, IMAGE_C]);
    expect(await readUsages('pub-multi-4')).toEqual([
      { media_asset_id: 'asset-multi-4-1', ordinal: 0 },
      { media_asset_id: 'asset-multi-4-3', ordinal: 1 },
    ]);
  });

  it('heals a one-item 3-photo album from a complete proof and reconciles the usages', async () => {
    await insertOneItemThreePhotos('multi-5');
    const { transport, messageCalls, photoCalls, mediaGroupCalls } = makeTransport();
    await enqueue('multi-5');
    // A crashed earlier generation recorded all three ordinals but
    // died before the usage binding landed.
    await insertPublicationMessage('pub-multi-5', 301, 0);
    await insertPublicationMessage('pub-multi-5', 302, 1);
    await insertPublicationMessage('pub-multi-5', 303, 2);
    const report = await buildScheduler(transport).scanDuePublications();

    expect(report.details[0]).toMatchObject({
      publicationId: 'pub-multi-5',
      outcome: 'healed_from_evidence',
    });
    expect(messageCalls).toHaveLength(0);
    expect(photoCalls).toHaveLength(0);
    expect(mediaGroupCalls).toHaveLength(0);
    const row = await findPublicationById(executor, 'pub-multi-5');
    expect(row?.status).toBe('published');
    expect(await readUsages('pub-multi-5')).toEqual([
      { media_asset_id: 'asset-multi-5-1', ordinal: 0 },
      { media_asset_id: 'asset-multi-5-2', ordinal: 1 },
      { media_asset_id: 'asset-multi-5-3', ordinal: 2 },
    ]);
  });

  it('Phase 70: trailer without lawful video dead-letters, never photo/text', async () => {
    await insertStory('tr1');
    await insertDraft('d-tr1', 'tr1');
    await insertSourceItem('item-tr1', 'tr1', IMAGE_URL, 'https://example.com/game-trailer');
    await executor.run({
      sql: `UPDATE source_items SET title='Game trailer revealed', raw_json=? WHERE id='item-tr1'`,
      params: [JSON.stringify({ imageUrl: IMAGE_URL, requiresVideo: true })],
    });
    const t = makeTransport();
    await enqueue('tr1');
    const r = await buildScheduler({
      ...t.transport,
      sendVideoRich: async () => ({ messageId: 300 }),
    }).scanDuePublications();
    expect(r.details[0]).toMatchObject({ outcome: 'dead_lettered', code: 'trailer_video_missing' });
    expect(t.photoCalls).toHaveLength(0);
    expect(t.messageCalls).toHaveLength(0);
  });
  it('Phase 70: trailer with direct mp4 sends video with caption', async () => {
    await insertStory('tr2');
    await insertDraft('d-tr2', 'tr2');
    await insertSourceItem('item-tr2', 'tr2', IMAGE_URL, 'https://example.com/game-trailer');
    await executor.run({
      sql: `UPDATE source_items SET raw_json=? WHERE id='item-tr2'`,
      params: [
        JSON.stringify({
          imageUrl: IMAGE_URL,
          requiresVideo: true,
          videoUrl: 'https://cdn.example.com/t.mp4',
        }),
      ],
    });
    const t = makeTransport();
    const videos: string[] = [];
    await enqueue('tr2');
    const r = await buildScheduler({
      ...t.transport,
      sendVideoRich: async (i) => {
        videos.push(i.video);
        return { messageId: 301, videoFileId: 'vf1' };
      },
    }).scanDuePublications();
    expect(r.details[0]).toMatchObject({ outcome: 'sent' });
    expect(videos).toEqual(['https://cdn.example.com/t.mp4']);
    expect(t.photoCalls).toHaveLength(0);
  });
  it('Phase 84: YouTube-only trailer publishes as album + deterministic link caption', async () => {
    const LINK = 'https://www.youtube.com/watch?v=abcDEF123_-';
    await insertStory('tr84');
    await insertDraft('d-tr84', 'tr84');
    await executor.run({
      sql: `UPDATE drafts SET document_json=? WHERE id='d-tr84'`,
      params: [
        JSON.stringify({
          schemaVersion: 1,
          headlineFa: 'تریلر تازه بازی',
          summaryFa: 'جزئیات تریلر بازی منتشر شد.',
          modelClaims: [],
          trailerLinkUrl: LINK,
        }),
      ],
    });
    await insertSourceItem('item-tr84', 'tr84', IMAGE_URL, 'https://example.com/game-trailer', [
      IMAGE_URL,
      'https://cdn.example.com/b.jpg',
    ]);
    await executor.run({
      sql: `UPDATE source_items SET raw_json=? WHERE id='item-tr84'`,
      params: [
        JSON.stringify({
          imageUrl: IMAGE_URL,
          imageUrls: [IMAGE_URL, 'https://cdn.example.com/b.jpg'],
          requiresVideo: true,
          trailerLinkUrl: LINK,
        }),
      ],
    });
    const t = makeTransport();
    const captions: { text: string; entities: readonly unknown[] }[] = [];
    await enqueue('tr84');
    const r = await buildScheduler({
      ...t.transport,
      sendMediaGroupRich: async (i) => {
        captions.push(i.items[0]!.caption!);
        return i.items.map((_x, n) => ({ messageId: 400 + n, fileId: `f${n}` }));
      },
    }).scanDuePublications();
    expect(r.details[0]).toMatchObject({ outcome: 'sent' });
    expect(captions[0]!.text).toContain('🎬 تماشای ویدیو');
    expect(captions[0]!.text).not.toContain('youtube');
    expect(captions[0]!.text.length).toBeLessThanOrEqual(1024);
    expect(captions[0]!.entities).toContainEqual(
      expect.objectContaining({ type: 'text_link', url: LINK }),
    );
  });
  it('Phase 84: foreign document link and PlayStation loop never satisfy a trailer', async () => {
    await insertStory('tr85');
    await insertDraft('d-tr85', 'tr85');
    await executor.run({
      sql: `UPDATE drafts SET document_json=? WHERE id='d-tr85'`,
      params: [
        JSON.stringify({
          schemaVersion: 1,
          headlineFa: 'تریلر بازی',
          summaryFa: 'جزئیات تریلر.',
          modelClaims: [],
          trailerLinkUrl: 'https://www.youtube.com/watch?v=zzzzzzzzzzz',
        }),
      ],
    });
    await insertSourceItem(
      'item-tr85',
      'tr85',
      IMAGE_URL,
      'https://blog.playstation.com/2026/trailer',
    );
    await executor.run({
      sql: `UPDATE source_items SET raw_json=? WHERE id='item-tr85'`,
      params: [
        JSON.stringify({
          imageUrl: IMAGE_URL,
          requiresVideo: true,
          animationUrl: 'https://cdn.example.com/loop.mp4',
          trailerLinkUrl: 'https://www.youtube.com/watch?v=abcDEF123_-',
        }),
      ],
    });
    const t = makeTransport();
    const videos: string[] = [];
    await enqueue('tr85');
    const r = await buildScheduler({
      ...t.transport,
      sendVideoRich: async (i) => {
        videos.push(i.video);
        return { messageId: 410 };
      },
    }).scanDuePublications();
    expect(r.details[0]).toMatchObject({ outcome: 'dead_lettered', code: 'trailer_video_missing' });
    expect(videos).toHaveLength(0);
    expect(t.photoCalls).toHaveLength(0);
  });
  it('Phase 84: ordinary PlayStation loop sends as unlabelled video when no album', async () => {
    await insertStory('ps84');
    await insertDraft('d-ps84', 'ps84');
    await insertSourceItem('item-ps84', 'ps84', IMAGE_URL, 'https://blog.playstation.com/2026/x');
    await executor.run({
      sql: `UPDATE source_items SET raw_json=? WHERE id='item-ps84'`,
      params: [
        JSON.stringify({
          imageUrl: IMAGE_URL,
          requiresVideo: false,
          animationUrl: 'https://cdn.example.com/loop.mp4',
        }),
      ],
    });
    const t = makeTransport();
    const videos: { video: string; caption?: string }[] = [];
    await enqueue('ps84');
    const r = await buildScheduler({
      ...t.transport,
      sendVideoRich: async (i) => {
        videos.push({ video: i.video, caption: i.caption?.text });
        return { messageId: 411, videoFileId: 'loop1' };
      },
    }).scanDuePublications();
    expect(r.details[0]).toMatchObject({ outcome: 'sent' });
    expect(videos[0]?.video).toBe('https://cdn.example.com/loop.mp4');
    expect(videos[0]?.caption).not.toContain('تریلر');
    expect(t.photoCalls).toHaveLength(0);
  });
  it('Phase 70: invalid album photo falls back to a usable single photo', async () => {
    await insertOneItemThreePhotos('multi-bad');
    const t = makeTransport();
    const bad = () => {
      const e = new Error('x') as Error & { code: string };
      e.name = 'TelegramApiError';
      e.code = 'telegram_bad_request';
      throw e;
    };
    await enqueue('multi-bad');
    const r = await buildScheduler({
      ...t.transport,
      sendMediaGroupRich: async () => bad(),
      sendPhotoRich: async (i) =>
        i.photo === IMAGE_URL ? bad() : { messageId: 302, photoFileId: 'f2' },
    }).scanDuePublications();
    expect(r.details[0]).toMatchObject({ outcome: 'sent' });
    expect(await listPublicationMessages(executor, 'pub-multi-bad')).toHaveLength(1);
  });
  it('Phase 70: cross-item same image ?w=640 is one photo', async () => {
    await insertStory('dup1');
    await insertDraft('d-dup1', 'dup1');
    await insertSourceItem(
      'item-dup1',
      'dup1',
      'https://cdn.example.com/hero-shot-2026.jpg',
      'https://example.com/a',
    );
    await insertSourceItem(
      'item-dup2',
      'dup1',
      'https://cdn.example.com/hero-shot-2026.jpg?w=640',
      'https://example.com/b',
    );
    const t = makeTransport();
    await enqueue('dup1');
    const r = await buildScheduler(t.transport).scanDuePublications();
    expect(r.details[0]).toMatchObject({ outcome: 'sent' });
    expect(t.mediaGroupCalls).toHaveLength(0);
    expect(t.photoCalls).toHaveLength(1);
  });
});
