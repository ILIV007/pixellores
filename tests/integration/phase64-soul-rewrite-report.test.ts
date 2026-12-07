import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import { fixedClock, type MutableClock } from '../../src/shared/time/clock';
import { createLogger, type LogSink } from '../../src/observability/logger';
import { ADMIN_PANEL_STRINGS } from '../../src/admin/panel-strings';
import { createAdminPanelService } from '../../src/application/admin-panel/admin-panel-service';
import { createReadyPostService } from '../../src/application/admin-panel/ready-post-service';
import {
  ADMIN_PANEL_TOKEN_ACTIONS,
  mintPanelToken,
} from '../../src/application/admin-panel/panel-tokens';
import { createAiRewriteService } from '../../src/application/ai/rewrite-service';
import { createEditorialRewriteDraftHandler } from '../../src/application/editorial/rewrite-draft-handler';
import { runBridgeTick } from '../../src/application/publishing/bridge-tick';
import {
  createPublicationScheduler,
  createStoriesPolicyContextProvider,
  type PublicationChannelTransport,
} from '../../src/application/publishing/scheduler';
import {
  enqueuePublication,
  findPublicationById,
} from '../../src/adapters/db/publication-outbox-store';
import { findDraftById } from '../../src/adapters/db/editorial-store';
import { createWebPanelService } from '../../src/application/web-panel/web-panel-service';
import type { AiCallOutcome, AiProviderPort } from '../../src/domain/ai/types';
import type { TelegramRichBlock } from '../../src/adapters/telegram/bot-api-client';
import { toBoldUnicode } from '../../src/admin/unicode-fonts';

/**
 * ADR-0094 — the Soul rewrite on the human-approval path + the rich
 * publish report + the /start tidy, over REAL workerd D1. The ONLY
 * artificial pieces are the Gemini PORT (zero network, zero live
 * inference), the fake channel transport, and the capturing Bot API
 * (it records the READY preview and the rich report instead of
 * calling Telegram).
 *
 * Proven here end-to-end:
 *  - the bot panel Approve defers while the Soul rewrite is pending
 *    (no publication, a rewrite job row exists) and refuses a failed
 *    rewrite outright;
 *  - the rewrite handler rewrites an `approved` draft (the handler
 *    used to no-op on anything but `ready`);
 *  - the bridge tick sweeps the rewritten draft into a `pub:human`
 *    publication + READY preview, and the scan defers it on P1
 *    latency (never sends early);
 *  - publishOne sends the SOUL text (never the raw draft) and the
 *    rich `✅ Published` report carries the headline, the
 *    t.me/pixellores/<id> link, and the practical details;
 *  - the send-terminal guard defers a raw publication enqueued
 *    directly (retry_wait, zero sends) and converges once the
 *    rewrite lands;
 *  - the report falls back to one plain envelope when the rich
 *    method is absent;
 *  - the web panel Approve defers the same way;
 *  - /start is three lines with ONE 👾 (EN + FA).
 */

const db: D1Database = env.DB;
const NOW = 1_770_000_000_000;
const OWNER_ID = 126679582;
const DESTINATION = '@pixellores';
const STORY_ID = 'edst_p64_test';
const DRAFT_ID = 'edd_p64_test';
const JOB_ID = 'edrw_p64_job';
const PUBLICATION_ID = `pub:human:${DRAFT_ID}`;

const logger = createLogger({ level: 'error', sink: (() => {}) as unknown as LogSink });

function rawDocumentJson(options: { rewriteStatus?: string } = {}): string {
  const document: Record<string, unknown> = {
    schemaVersion: 1,
    locale: 'fa',
    headlineFa: 'تیتر خام',
    summaryFa: 'خلاصهٔ خام خبر برای خوانندهٔ فارسی‌زبان',
    modelClaims: [{ text: 'ادعای مدل' }],
    sourceReport: { sourceName: 'IGN' },
  };
  if (options.rewriteStatus !== undefined) {
    document['rewrite'] = {
      status: options.rewriteStatus,
      model: 'gemini-3.5-flash-lite',
      promptVersion: 'pixel-news-rewrite-v4',
      soulVersion: 'v1',
      attempts: 1,
    };
  }
  return JSON.stringify(document);
}

const VALID_REWRITE_JSON = JSON.stringify({
  headlineFa: 'تیتر بازنویسی‌شده',
  // Phase 65 order 5: the rewritten summary is a genuine revoicing of
  // the raw summary (same fact, different words) — a near-verbatim echo
  // is refused by the dryness guard (`rewrite_still_dry`), so the canned
  // rewrite must actually revoice to pass the seam.
  summaryFa:
    'بذار این خبر رو به زبون خودمونی برات بگم: یه خبر تازه از دنیای بازی رسیده که برای خواننده‌های فارسی‌زبان مهمه و حسابی سروصدا کرده.',
  verdict: 'برداشت Soul: خبر ارزش دنبال‌کردن دارد.',
  categoryEmoji: '🔵',
  trustLabel: '#گزارش‌شده',
});

async function seedStoryAndDraft(
  executor: DbExecutor,
  options: { status?: string; documentJson?: string } = {},
): Promise<void> {
  await executor.run({
    sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type, priority,
            confidence, first_seen_at, last_evidence_at, version, created_at, updated_at)
          VALUES (?, ?, 'draftable', 'reported', 'official_news', 50, 0, ?, ?, 1, ?, ?)`,
    params: [STORY_ID, `story-key-${DRAFT_ID}`, NOW, NOW, NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
            facts_json, warnings_json, ai_run_id, version, created_by, created_at, updated_at)
          VALUES (?, ?, ?, 'fa', 'news_v1', 'تیتر خام', ?, '[]', '[]', NULL, 1, 'test', ?, ?)`,
    params: [
      DRAFT_ID,
      STORY_ID,
      options.status ?? 'ready',
      options.documentJson ?? rawDocumentJson(),
      NOW,
      NOW,
    ],
  });
}

async function seedModeAuto(executor: DbExecutor): Promise<void> {
  // runBridgeTick reads the mode EXPLICITLY: a missing row is `paused`.
  // The updated_by COLUMN stays NULL (it FKs admins — no owner row
  // exists in this harness); the actor lives inside the JSON value.
  await executor.run({
    sql: `INSERT INTO settings (key, value_json, schema_version, updated_by, updated_at)
          VALUES ('publishing.mode', ?, 1, NULL, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    params: [JSON.stringify({ mode: 'auto', updated_by: OWNER_ID, updated_at_ms: NOW }), NOW],
  });
}

async function seedSoulPointer(executor: DbExecutor): Promise<void> {
  await executor.run({
    sql: `INSERT INTO settings (key, value_json, schema_version, updated_by, updated_at)
          VALUES ('soul.current_version', '{"version": 1}', 1, NULL, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    params: [NOW],
  });
}

function createFakeGeminiPort(outcomes: readonly AiCallOutcome[]): AiProviderPort {
  const queue = [...outcomes];
  return {
    provider: 'gemini',
    async complete(_input) {
      const next = queue.shift();
      if (next === undefined) {
        throw new Error('fake port exhausted its scripted outcomes');
      }
      return next;
    },
  };
}

async function runRewriteHandler(
  executor: DbExecutor,
  clock: MutableClock,
): Promise<{ kind: string }> {
  await executor.run({
    sql: `INSERT INTO jobs (id, type, status, priority, run_after, attempts, max_attempts,
            lease_until, idempotency_key, payload_json, created_at, updated_at)
          VALUES (?, 'editorial.rewrite_draft', 'claimed', 50, ?, 1, 10, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET status = 'claimed', attempts = 1,
            lease_until = excluded.lease_until, updated_at = excluded.updated_at`,
    params: [
      JOB_ID,
      NOW,
      NOW + 60_000,
      `test-${JOB_ID}`,
      JSON.stringify({ draftId: DRAFT_ID }),
      NOW,
      NOW,
    ],
  });
  const live = new Set<() => void>();
  const service = createAiRewriteService({
    config: {
      aiEnabled: true,
      geminiEnabled: true,
      rewriteEnabled: true,
      geminiApiKeyPresent: true,
      workersAiBindingPresent: false,
    },
    executor,
    ports: { gemini: createFakeGeminiPort([{ kind: 'ok', rawText: VALID_REWRITE_JSON }]) },
    clock,
    logger,
    deadlineScheduler: (callback) => {
      live.add(callback);
      return () => {
        live.delete(callback);
      };
    },
  });
  const handler = createEditorialRewriteDraftHandler({
    executor,
    rewriteService: service,
    rewriteEnabled: true,
    nowMs: () => clock.now(),
    logger,
  });
  const outcome = await handler.execute({
    jobId: JOB_ID,
    generation: 1,
    payload: { draftId: DRAFT_ID },
  });
  return outcome as { kind: string };
}

interface CapturedBotApi {
  readonly richBlocks: { chatId: number | string; blocks: readonly TelegramRichBlock[] }[];
  readonly richTexts: { chatId: number | string; text: string }[];
  readonly client: unknown;
}

function createCapturingBotApi(options: { richBlocks?: boolean } = {}): CapturedBotApi {
  const richBlocks: CapturedBotApi['richBlocks'] = [];
  const richTexts: CapturedBotApi['richTexts'] = [];
  const client: Record<string, unknown> = {
    async sendMessageRich(input: { chatId: number | string; content: { text: string } }) {
      richTexts.push({ chatId: input.chatId, text: input.content.text });
      return { messageId: 1000 + richTexts.length };
    },
    async sendPhotoRich() {
      throw new Error('unexpected photo send');
    },
    async sendMediaGroupRich() {
      throw new Error('unexpected media group send');
    },
    async sendPhotoBytesRich() {
      throw new Error('unexpected photo-bytes send');
    },
    async editMessageText() {
      return true;
    },
  };
  if (options.richBlocks !== false) {
    client['sendRichMessageBlocks'] = async (input: {
      chatId: number | string;
      blocks: readonly TelegramRichBlock[];
    }) => {
      richBlocks.push({ chatId: input.chatId, blocks: input.blocks });
      return { messageId: 2000 + richBlocks.length };
    };
  }
  return { richBlocks, richTexts, client };
}

function createCapturingTransport(): PublicationChannelTransport & {
  readonly calls: { chatId: number | string; text: string }[];
} {
  const calls: { chatId: number | string; text: string }[] = [];
  return {
    calls,
    async sendMessageRich(input) {
      calls.push({ chatId: input.chatId, text: input.content.text });
      return { messageId: 42 };
    },
  };
}

function buildPanel(executor: DbExecutor, clock: MutableClock, botApi: unknown) {
  return createAdminPanelService({
    executor,
    clock,
    ownerTelegramId: OWNER_ID,
    publishDestination: DESTINATION,
    logger,
    botApi: botApi as never,
    rewriteEnabled: true,
  });
}

async function tapApprove(
  panel: ReturnType<typeof buildPanel>,
  executor: DbExecutor,
): Promise<{ kind: string; callbackText?: string }> {
  const token = await mintPanelToken(executor, OWNER_ID, {
    telegramUserId: OWNER_ID,
    action: ADMIN_PANEL_TOKEN_ACTIONS.draftApprove,
    payload: { op: 'draft_approve', draftId: DRAFT_ID },
    targetId: DRAFT_ID,
    nowMs: NOW,
  });
  const result = await panel.handleCallback({
    telegramUserId: OWNER_ID,
    role: 'owner',
    uiLanguage: 'en',
    token,
  });
  return result as { kind: string; callbackText?: string };
}

beforeEach(async () => {
  await applyMigrations(db);
  await db.prepare('DELETE FROM publication_messages').run();
  await db.prepare('DELETE FROM publications').run();
  await db.prepare('DELETE FROM drafts').run();
  await db.prepare('DELETE FROM stories').run();
  await db.prepare('DELETE FROM sources').run();
  await db.prepare('DELETE FROM source_items').run();
  await db.prepare('DELETE FROM admin_action_tokens').run();
  await db.prepare('DELETE FROM admins').run();
  await db.prepare('DELETE FROM jobs').run();
  await db.prepare('DELETE FROM ai_runs').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM media_usages').run();
  await db.prepare('DELETE FROM media_assets').run();
  await db.prepare('DELETE FROM budgets').run();
});

describe('Phase 64 — the human-approval Soul path (ADR-0094)', () => {
  it('the bot panel Approve defers while the Soul rewrite is pending (no publication, job row exists)', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    await seedStoryAndDraft(executor);
    await seedSoulPointer(executor);
    const { client } = createCapturingBotApi();
    const panel = buildPanel(executor, clock, client);

    const result = await tapApprove(panel, executor);
    expect(result.kind).toBe('answer');
    expect(result.callbackText).toBe(ADMIN_PANEL_STRINGS.en.callbackRewritePending);

    const draft = await findDraftById(executor, DRAFT_ID);
    expect(draft?.status).toBe('approved');
    expect(await findPublicationById(executor, PUBLICATION_ID)).toBeNull();
    const job = await executor.first<{ type: string }>({
      sql: `SELECT type FROM jobs WHERE type = 'editorial.rewrite_draft'`,
    });
    expect(job?.type).toBe('editorial.rewrite_draft');
  });

  it('the bot panel Approve refuses a failed rewrite (human review, nothing enqueued)', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    await seedStoryAndDraft(executor, {
      status: 'approved',
      documentJson: rawDocumentJson({ rewriteStatus: 'failed' }),
    });
    await seedSoulPointer(executor);
    const { client } = createCapturingBotApi();
    const panel = buildPanel(executor, clock, client);

    const result = await tapApprove(panel, executor);
    expect(result.kind).toBe('answer');
    expect(result.callbackText).toBe(ADMIN_PANEL_STRINGS.en.callbackRewriteFailed);
    expect(await findPublicationById(executor, PUBLICATION_ID)).toBeNull();
  });

  it('the web panel Approve defers the same way', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    await seedStoryAndDraft(executor);
    await seedSoulPointer(executor);
    const web = createWebPanelService({
      executor,
      clock,
      channelChatId: DESTINATION,
      panelEnabled: true,
      ownerTelegramId: OWNER_ID,
      adminManageEnabled: false,
      aiFlags: {
        aiEnabled: true,
        geminiEnabled: true,
        imageEnabled: false,
        failoverEnabled: false,
        geminiRewriteEnabled: true,
        eventRelationEnabled: false,
      },
      buildInfo: { version: '1.61.0-test', commit: 'test', schema: 15 },
      logger,
    });
    const outcome = await web.approveDraft({
      telegramUserId: OWNER_ID,
      role: 'owner',
      draftId: DRAFT_ID,
    });
    expect(outcome).toEqual({ kind: 'rewrite_pending' });
    expect((await findDraftById(executor, DRAFT_ID))?.status).toBe('approved');
    expect(await findPublicationById(executor, PUBLICATION_ID)).toBeNull();
  });

  it('end-to-end: approve → Soul rewrite → tick sweep + READY preview → publishOne sends the Soul text → rich report', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    await seedStoryAndDraft(executor);
    await seedSoulPointer(executor);
    await seedModeAuto(executor);
    const botApi = createCapturingBotApi();
    const panel = buildPanel(executor, clock, botApi.client);

    // 1. Approve defers (the gate).
    expect((await tapApprove(panel, executor)).callbackText).toBe(
      ADMIN_PANEL_STRINGS.en.callbackRewritePending,
    );

    // 2. The rewrite handler rewrites the APPROVED draft.
    expect((await runRewriteHandler(executor, clock)).kind).toBe('success');
    const rewritten = await findDraftById(executor, DRAFT_ID);
    expect(rewritten?.status).toBe('approved');
    const rewrittenDoc = JSON.parse(rewritten?.document_json ?? '{}') as Record<string, unknown>;
    expect((rewrittenDoc['rewrite'] as Record<string, unknown>)['status']).toBe('rewritten');
    expect(rewrittenDoc['headlineFa']).toBe('تیتر بازنویسی‌شده');

    // 3. The bridge tick sweeps the rewritten draft into pub:human,
    //    previews it (READY), and the scan defers it on P1 latency.
    const tick = await runBridgeTick({
      executor,
      destination: DESTINATION,
      rewriteEnabled: true,
      panelEnabled: true,
      ownerTelegramId: OWNER_ID,
      botApi: botApi.client as never,
      clock,
      logger,
      source: 'bot-panel',
    });
    expect(tick.readySent).toBe(1);
    const publication = await findPublicationById(executor, PUBLICATION_ID);
    expect(publication?.status).toBe('pending');
    const preview = botApi.richTexts.find((send) => send.chatId === OWNER_ID);
    expect(preview?.text).toContain('تیتر بازنویسی‌شده');
    expect(preview?.text).not.toContain('تیتر خام');

    // 4. publishOne (the Send Now / scheduler path) sends the SOUL text.
    // The tick's scan deferred the row on P1 latency (30–90 min from
    // enqueue), so the clock moves past the latest due time first —
    // exactly what the next tick would see.
    clock.advance(91 * 60_000);
    const transport = createCapturingTransport();
    const scheduler = createPublicationScheduler({
      executor,
      destination: DESTINATION,
      transport,
      rewriteRequired: true,
      sendGate: { enabled: true },
      contextProvider: createStoriesPolicyContextProvider(executor),
      clock,
      logger,
      scanLimit: 10,
    });
    const sent = await scheduler.publishOne({ publicationId: PUBLICATION_ID });
    expect(sent.detail.outcome).toBe('sent');
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.text).toContain('تیتر بازنویسی‌شده');
    expect(transport.calls[0]?.text).not.toContain('تیتر خام');
    expect((await findPublicationById(executor, PUBLICATION_ID))?.status).toBe('published');

    // 5. The rich report: headline, post link, practical details.
    await executor.run({
      sql: `INSERT INTO media_assets (id, type, rights_status, status, created_at, updated_at)
            VALUES ('ma-p64', 'photo', 'official', 'uploaded', ?, ?)`,
      params: [NOW, NOW],
    });
    await executor.run({
      sql: `INSERT INTO media_usages (media_asset_id, publication_id, ordinal, created_at)
            VALUES ('ma-p64', ?, 0, ?)`,
      params: [PUBLICATION_ID, NOW],
    });
    const readyPost = createReadyPostService({
      executor,
      ownerChatId: OWNER_ID,
      ownerTelegramId: OWNER_ID,
      botApi: botApi.client as never,
      logger,
      mintToken: (input) => mintPanelToken(executor, OWNER_ID, input),
    });
    const report = await readyPost.sendPublishedReport({
      publicationId: PUBLICATION_ID,
      destination: DESTINATION,
      strings: ADMIN_PANEL_STRINGS.en,
      nowMs: clock.now(),
    });
    expect(report).toEqual({ kind: 'sent', messageId: 2001, rich: true });
    expect(botApi.richBlocks).toHaveLength(1);
    const blocks = botApi.richBlocks[0]?.blocks ?? [];
    const flat = JSON.stringify(blocks);
    expect(blocks[0]).toEqual({ type: 'heading', text: '✅ Published', size: 1 });
    expect(flat).toContain('تیتر بازنویسی‌شده');
    expect(flat).toContain('https://t.me/pixellores/42');
    expect(flat).toContain('t.me/pixellores/42');
    expect(flat).toContain('IGN');
    expect(flat).toContain('Main post');
    expect(flat).toContain('Yes');
    // ADR-0097 §5: the default cap record is AUTO (unlimited), so the
    // report shows ∞, not the old default 15.
    expect(flat).toContain('1 / ∞');
    expect(flat).toContain('Human approval — approved by the owner');
    expect(flat).toContain('2026-02-02 07:41');
  });

  it('the send guard defers a raw publication and converges once the rewrite lands', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    await seedStoryAndDraft(executor, { status: 'approved' });
    await seedSoulPointer(executor);
    const created = await enqueuePublication(executor, {
      publicationId: PUBLICATION_ID,
      draftId: DRAFT_ID,
      destination: DESTINATION,
      priorityScore: 80,
      approvalMode: 'auto',
      nowMs: NOW,
    });
    expect(created.kind).toBe('created');

    const transport = createCapturingTransport();
    const scheduler = createPublicationScheduler({
      executor,
      destination: DESTINATION,
      transport,
      rewriteRequired: true,
      sendGate: { enabled: true },
      contextProvider: createStoriesPolicyContextProvider(executor),
      clock,
      logger,
      scanLimit: 10,
    });

    // Raw draft + flag on: no send, the claim releases to retry_wait.
    const deferred = await scheduler.publishOne({ publicationId: PUBLICATION_ID });
    expect(deferred.detail.outcome).not.toBe('sent');
    expect(transport.calls).toHaveLength(0);
    expect((await findPublicationById(executor, PUBLICATION_ID))?.status).toBe('retry_wait');

    // The rewrite lands; past the 10-minute retry window the same
    // publication sends — with the Soul text.
    expect((await runRewriteHandler(executor, clock)).kind).toBe('success');
    clock.advance(11 * 60_000);
    const sent = await scheduler.publishOne({ publicationId: PUBLICATION_ID });
    expect(sent.detail.outcome).toBe('sent');
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.text).toContain('تیتر بازنویسی‌شده');
  });

  it('the rich report falls back to one plain envelope when the rich method is absent', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    await seedStoryAndDraft(executor, {
      status: 'approved',
      documentJson: rawDocumentJson({ rewriteStatus: 'rewritten' }),
    });
    await seedSoulPointer(executor);
    const created = await enqueuePublication(executor, {
      publicationId: PUBLICATION_ID,
      draftId: DRAFT_ID,
      destination: DESTINATION,
      priorityScore: 80,
      approvalMode: 'auto',
      nowMs: NOW,
    });
    expect(created.kind).toBe('created');
    const transport = createCapturingTransport();
    const scheduler = createPublicationScheduler({
      executor,
      destination: DESTINATION,
      transport,
      rewriteRequired: true,
      sendGate: { enabled: true },
      contextProvider: createStoriesPolicyContextProvider(executor),
      clock,
      logger,
      scanLimit: 10,
    });
    expect((await scheduler.publishOne({ publicationId: PUBLICATION_ID })).detail.outcome).toBe(
      'sent',
    );

    const plainApi = createCapturingBotApi({ richBlocks: false });
    const readyPost = createReadyPostService({
      executor,
      ownerChatId: OWNER_ID,
      ownerTelegramId: OWNER_ID,
      botApi: plainApi.client as never,
      logger,
      mintToken: (input) => mintPanelToken(executor, OWNER_ID, input),
    });
    const report = await readyPost.sendPublishedReport({
      publicationId: PUBLICATION_ID,
      destination: DESTINATION,
      strings: ADMIN_PANEL_STRINGS.en,
      nowMs: NOW,
    });
    expect(report).toEqual({ kind: 'sent', messageId: 1001, rich: false });
    expect(plainApi.richBlocks).toHaveLength(0);
    expect(plainApi.richTexts).toHaveLength(1);
    expect(plainApi.richTexts[0]?.text).toContain('تیتر خام');
    expect(plainApi.richTexts[0]?.text).toContain('https://t.me/pixellores/42');
  });
});

describe('Phase 64 — /start is three lines with ONE 👾 (ADR-0094)', () => {
  it('EN: title, tagline, menu line — no version, providers, cap or command list', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    const { client } = createCapturingBotApi();
    const panel = buildPanel(executor, clock, client);
    const started = await panel.start({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
    });
    expect(started.kind).toBe('reply');
    if (started.kind !== 'reply') return;
    const lines = started.text.split('\n');
    expect(lines).toHaveLength(3);
    // The title renders in bold Unicode (the panel's font), so compare
    // against the same conversion the renderer uses.
    expect(lines[0]).toBe(toBoldUnicode('👾 Welcome to Pixel!'));
    expect(lines[1]).toBe('Soul-voiced gaming news for @pixellores');
    expect(lines[2]).toBe('Open the dashboard with /menu — everything lives there.');
    expect(started.text).not.toContain('v1.61.0');
    expect(started.text).not.toContain('providers');
    expect(started.text).not.toContain('Daily cap');
    expect(started.text).not.toContain('/providers');
    expect(started.text).not.toContain('/health');
    expect((started.text.match(/👾/g) ?? []).length).toBe(1);
    expect(started.buttons).toHaveLength(2);
  });

  it('FA: the same three lines in Persian', async () => {
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    const { client } = createCapturingBotApi();
    const panel = buildPanel(executor, clock, client);
    const started = await panel.start({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'fa',
    });
    expect(started.kind).toBe('reply');
    if (started.kind !== 'reply') return;
    const lines = started.text.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(toBoldUnicode('👾 به پیکسل خوش آمدید!'));
    expect(lines[1]).toBe('اخبار بازی با صدای سول برای @pixellores');
    expect(lines[2]).toBe('داشبورد را با /menu باز کن — همه‌چیز آنجاست.');
    expect((started.text.match(/👾/g) ?? []).length).toBe(1);
  });
});
