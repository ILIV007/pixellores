import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { fullArticleBody } from '../helpers/full-article';
import { createDbExecutor, type DbExecutor } from '../../src/adapters/db/db-executor';
import { fixedClock } from '../../src/shared/time/clock';
import { createLogger, type LogSink } from '../../src/observability/logger';
import { runBridgeTick } from '../../src/application/publishing/bridge-tick';
import { buildFactGuardReport } from '../../src/domain/editorial/fact-guard';
import { findPublicationById } from '../../src/adapters/db/publication-outbox-store';
import type { TelegramRichBlock } from '../../src/adapters/telegram/bot-api-client';

/**
 * Phase 65, ORDER 4 — the approval-preview bug (owner order, Dec 6
 * ~22:33): with review OFF the bot previewed auto-bridged posts "for
 * approval" (rendered draft + Send Now / Cancel + a 'Ready to publish'
 * / 'Next bridge tick' header) even though approval mode is OFF.
 *
 * Pinned here over REAL workerd D1, with the ONLY artificial piece the
 * capturing Bot API (it records the preview sends instead of calling
 * Telegram):
 *  - review OFF + auto mode → ZERO READY previews for auto-bridged
 *    publications (the post still bridges and publishes on schedule);
 *  - review ON + auto mode → the auto publication IS previewed;
 *  - a swept human-approved publication is previewed EVEN with review
 *    OFF — it is the human-approval path, not the auto path;
 *  - every preview that IS sent is the rendered post alone — no
 *    '📅 Ready to publish' / '⏰ Next bridge tick' header lines.
 */

const db: D1Database = env.DB;
/** Tehran 10:00:00 on 2023-11-15 (the bridge freshness fixtures' NOW). */
const NOW = 1_700_029_800_000;
const OWNER_ID = 126679582;
const DESTINATION = '@pixellores';
const EXCERPT = 'استودیو بازی تازه را معرفی کرد؛ بازی دوم هم معرفی شد؛ و بازی سوم نیز معرفی شد.';
const CLAIM_TEXTS = [
  'استودیو بازی تازه را معرفی کرد',
  'بازی دوم هم معرفی شد',
  'بازی سوم نیز معرفی شد',
];

const logger = createLogger({ level: 'error', sink: (() => {}) as unknown as LogSink });

const LONG_SUMMARY =
  'خبر تازه از دنیای بازی‌ها می‌آید و چند نکتهٔ مهم دارد که برای بازیکنان اهمیت دارد. ' +
  'نخست اینکه استودیو بازی تازه را معرفی کرده و جزئیات تازه‌ای از گیم‌پلی را نشان داده است که پیش‌تر دیده نشده بود. ' +
  'دوم اینکه بازی دوم هم معرفی شد و سازندگان می‌گویند تجربهٔ بازی روان‌تر و کامل‌تر شده است. ' +
  'سوم اینکه بازی سوم نیز معرفی شد و منتقدان نخستین برداشت‌های خود را منتشر کرده‌اند و بیشتر آن‌ها از طراحی جهان بازی تعریف کرده‌اند. ' +
  'در پایان باید گفت که این خبر نشان می‌دهد استودیو به بازخورد بازیکنان گوش داده و نسخهٔ تازه را با دقت بیشتری ساخته است و بازیکنان می‌توانند منتظر تجربه‌ای بهتر باشند.';

const REWRITTEN_BLOCK = {
  status: 'rewritten',
  model: 'gemini',
  promptVersion: 'pixel-news-rewrite-v5',
  soulVersion: 'v1',
  attempts: 1,
  rewrittenAtMs: NOW,
};

function eligibleDocument(
  itemId: string,
  contentHash: string,
  headlineFa: string,
  categoryEmoji?: string,
): string {
  const report = buildFactGuardReport({
    snapshot: { sourceItemId: itemId, contentHash },
    evidence: { evidenceId: itemId, excerptText: EXCERPT, excerptTruncated: false },
    draftClaims: CLAIM_TEXTS.map((text) => ({ text, evidenceIds: [itemId] })),
    draftHeadlineFa: headlineFa,
    draftSummaryFa: 'خلاصهٔ خبر',
    draftSourceItemId: itemId,
  });
  return JSON.stringify({
    schemaVersion: 1,
    headlineFa,
    summaryFa: LONG_SUMMARY,
    verdict: 'برداشت پایانی: خبر ارزش دنبال‌کردن دارد.',
    modelClaims: CLAIM_TEXTS.map((text) => ({ text, status: 'unverified' })),
    // Phase 76 floor: stored evidence is a full article.
    sourceReport: { sourceItemId: itemId, excerptText: fullArticleBody(EXCERPT) },
    factGuard: report,
    rewrite: REWRITTEN_BLOCK,
    ...(categoryEmoji !== undefined
      ? { soulForm: { categoryEmoji, trustLabel: '#گزارش‌شده' } }
      : {}),
  });
}

async function seedModeAuto(executor: DbExecutor): Promise<void> {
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

/** An eligible `ready` draft the auto bridge enqueues (fresh source, Soul rewrite landed). */
async function seedReadyDraft(input: {
  readonly storyId: string;
  readonly draftId: string;
  readonly itemId: string;
  readonly headlineFa: string;
  readonly categoryEmoji?: string;
}): Promise<void> {
  const executor = createDbExecutor(db);
  const contentHash = `hash-${input.itemId}`;
  await executor.run({
    sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type, priority,
            confidence, working_headline, first_seen_at, last_evidence_at, version,
            created_at, updated_at)
          VALUES (?, ?, 'draftable', 'official', 'industry', 62, 80, NULL, ?, ?, 1, ?, ?)`,
    params: [input.storyId, `key-${input.storyId}`, NOW, NOW, NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO source_items (id, source_id, external_id, canonical_url, title, body_excerpt,
            author, published_at, fetched_at, content_hash, raw_json, processing_status)
          VALUES (?, 'src-bridge', ?, ?, 'Bridge item', ?, NULL, ?, ?, ?, '{}', 'processed')`,
    params: [
      input.itemId,
      `ext-${input.itemId}`,
      'https://example.com/news/',
      EXCERPT,
      NOW - 3_600_000,
      NOW,
      contentHash,
    ],
  });
  await executor.run({
    sql: `INSERT INTO claims (id, story_id, claim_type, subject, predicate, object_text,
            normalized_value, confidence, status, created_at, updated_at)
          VALUES (?, ?, 'source_report', 'game', 'announced', 'a game', NULL, 80, 'supported', ?, ?)`,
    params: [`claim-${input.itemId}`, input.storyId, NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO evidence (id, claim_id, source_item_id, stance, confidence, excerpt, created_at)
          VALUES (?, ?, ?, 'supports', 80, NULL, ?)`,
    params: [`ev-${input.itemId}`, `claim-${input.itemId}`, input.itemId, NOW],
  });
  await executor.run({
    sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
            facts_json, warnings_json, version, created_by, created_at, updated_at)
          VALUES (?, ?, 'ready', 'fa', 'standard', ?, ?, '[]', '[]', 1, 'test', ?, ?)`,
    params: [
      input.draftId,
      input.storyId,
      input.headlineFa,
      eligibleDocument(input.itemId, contentHash, input.headlineFa, input.categoryEmoji),
      NOW,
      NOW,
    ],
  });
}

/** An `approved` draft with its Soul rewrite landed — the human-approval sweep enqueues it. */
async function seedApprovedDraft(input: {
  readonly storyId: string;
  readonly draftId: string;
  readonly headlineFa: string;
}): Promise<void> {
  const executor = createDbExecutor(db);
  await executor.run({
    sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type, priority,
            confidence, working_headline, first_seen_at, last_evidence_at, version,
            created_at, updated_at)
          VALUES (?, ?, 'draftable', 'official', 'industry', 62, 80, NULL, ?, ?, 1, ?, ?)`,
    params: [input.storyId, `key-${input.storyId}`, NOW, NOW, NOW, NOW],
  });
  await executor.run({
    sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
            facts_json, warnings_json, version, created_by, created_at, updated_at)
          VALUES (?, ?, 'approved', 'fa', 'standard', ?, ?, '[]', '[]', 1, 'test', ?, ?)`,
    params: [
      input.draftId,
      input.storyId,
      input.headlineFa,
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: input.headlineFa,
        summaryFa: 'خلاصهٔ خبر تاییدشده برای خوانندهٔ فارسی‌زبان',
        modelClaims: [],
        rewrite: REWRITTEN_BLOCK,
      }),
      NOW,
      NOW,
    ],
  });
}

interface CapturedBotApi {
  readonly richTexts: { chatId: number | string; text: string }[];
  readonly richBlocks: { chatId: number | string; blocks: readonly TelegramRichBlock[] }[];
  readonly client: unknown;
}

function createCapturingBotApi(): CapturedBotApi {
  const richTexts: CapturedBotApi['richTexts'] = [];
  const richBlocks: CapturedBotApi['richBlocks'] = [];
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
    async sendRichMessageBlocks(input: {
      chatId: number | string;
      blocks: readonly TelegramRichBlock[];
    }) {
      richBlocks.push({ chatId: input.chatId, blocks: input.blocks });
      return { messageId: 2000 + richBlocks.length };
    },
  };
  return { richTexts, richBlocks, client };
}

beforeEach(async () => {
  await applyMigrations(db);
  for (const table of [
    'publication_messages',
    'publications',
    'audit_events',
    'draft_gate_evaluations',
    'drafts',
    'evidence',
    'claims',
    'stories',
    'source_items',
    'sources',
    'settings',
    'quality_rejections',
    'jobs',
    'admin_action_tokens',
    'media_usages',
    'media_assets',
    'budgets',
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  const executor = createDbExecutor(db);
  await executor.run({
    sql: `INSERT INTO sources (id, name, connector, lane, trust_tier, enabled, interval_seconds,
            priority, daily_request_budget, approval_policy, config_json, created_at, updated_at)
          VALUES ('src-bridge', 'Bridge Source', 'rss', 'editorial', 30, 1, 3600, 50, 100, 'threshold', '{}', ?, ?)`,
    params: [NOW, NOW],
  });
  await seedSoulPointer(executor);
  await seedModeAuto(executor);
});

describe('Phase 65 ORDER 4 — the approval-preview bug', () => {
  it('review OFF + auto mode → ZERO READY previews for auto-bridged publications', async () => {
    await seedReadyDraft({
      storyId: 's-p65-auto-off',
      draftId: 'd-p65-auto-off',
      itemId: 'item-p65-auto-off',
      headlineFa: 'تیتر خبر خودکار',
    });
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    const botApi = createCapturingBotApi();

    // reviewEnabled ABSENT — the fail-closed default: no auto preview.
    const tick = await runBridgeTick({
      executor,
      destination: DESTINATION,
      rewriteEnabled: true,
      panelEnabled: true,
      ownerTelegramId: OWNER_ID,
      botApi: botApi.client as never,
      clock,
      logger,
      source: 'cron',
    });
    expect(tick.enqueued).toBe(1);
    expect(tick.readySent).toBe(0);
    // The bridge still enqueued the publication — it publishes on
    // schedule; only the approval-framed preview is gone.
    expect(await findPublicationById(executor, 'pub:auto:d-p65-auto-off')).not.toBeNull();
    expect(botApi.richTexts.filter((send) => send.chatId === OWNER_ID)).toHaveLength(0);
  });

  it('review ON + auto mode → the auto publication IS previewed', async () => {
    await seedReadyDraft({
      storyId: 's-p65-auto-on',
      draftId: 'd-p65-auto-on',
      itemId: 'item-p65-auto-on',
      headlineFa: 'تیتر خبر خودکار',
    });
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    const botApi = createCapturingBotApi();

    const tick = await runBridgeTick({
      executor,
      destination: DESTINATION,
      rewriteEnabled: true,
      panelEnabled: true,
      reviewEnabled: true,
      ownerTelegramId: OWNER_ID,
      botApi: botApi.client as never,
      clock,
      logger,
      source: 'cron',
    });
    expect(tick.enqueued).toBe(1);
    expect(tick.readySent).toBe(1);
    const previews = botApi.richTexts.filter((send) => send.chatId === OWNER_ID);
    expect(previews).toHaveLength(1);
    expect(previews[0]?.text).toContain('تیتر خبر خودکار');
    expect(previews[0]?.text).not.toContain('Ready to publish');
    expect(previews[0]?.text).not.toContain('Next bridge tick');
  });

  it('a swept human-approved publication is previewed EVEN with review OFF', async () => {
    await seedApprovedDraft({
      storyId: 's-p65-human',
      draftId: 'd-p65-human',
      headlineFa: 'تیتر خبر تاییدشده',
    });
    const executor = createDbExecutor(db);
    const clock = fixedClock(NOW);
    const botApi = createCapturingBotApi();

    const tick = await runBridgeTick({
      executor,
      destination: DESTINATION,
      rewriteEnabled: true,
      panelEnabled: true,
      reviewEnabled: false,
      ownerTelegramId: OWNER_ID,
      botApi: botApi.client as never,
      clock,
      logger,
      source: 'cron',
    });
    // NB: BridgeTickReport.enqueued counts the AUTO bridge only (the
    // sweep's enqueue is not folded into it — pre-existing semantics);
    // the swept publication is proven by the row + the preview below.
    expect(tick.readySent).toBe(1);
    const publication = await findPublicationById(executor, 'pub:human:d-p65-human');
    expect(publication?.status).toBe('pending');
    const previews = botApi.richTexts.filter((send) => send.chatId === OWNER_ID);
    expect(previews).toHaveLength(1);
    expect(previews[0]?.text).toContain('تیتر خبر تاییدشده');
    expect(previews[0]?.text).not.toContain('Ready to publish');
    expect(previews[0]?.text).not.toContain('Next bridge tick');
  });
});

describe('Phase 66 order 3e — category-based auto priority (the overnight flood)', () => {
  // Tehran 03:00 on 2023-11-16 — inside the quiet hours (01:00–08:30)
  // and outside the posting window (07:00–02:00). A P2 post must stay
  // pending; a P1 post still publishes (the blueprint pin).
  const NIGHT = NOW + 17 * 3_600_000;

  it('a routine 🎮 draft enqueues at P2 (60) and stays pending overnight', async () => {
    await seedReadyDraft({
      storyId: 's-p66-p2',
      draftId: 'd-p66-p2',
      itemId: 'item-p66-p2',
      headlineFa: 'تیتر خبر معمولی',
      categoryEmoji: '🎮',
    });
    const executor = createDbExecutor(db);
    const clock = fixedClock(NIGHT);
    const botApi = createCapturingBotApi();

    const tick = await runBridgeTick({
      executor,
      destination: DESTINATION,
      rewriteEnabled: true,
      panelEnabled: true,
      ownerTelegramId: OWNER_ID,
      botApi: botApi.client as never,
      clock,
      logger,
      source: 'cron',
    });
    expect(tick.enqueued).toBe(1);
    const publication = await findPublicationById(executor, 'pub:auto:d-p66-p2');
    // P2 (55–60): the quiet gate holds it until the morning window
    // instead of publishing through the night.
    expect(publication?.priority).toBe(60);
    expect(publication?.status).toBe('pending');
    // Deferred to the morning window (07:00), not merely past now.
    expect(publication?.run_after).toBeGreaterThanOrEqual(NIGHT + 4 * 3_600_000);
  });

  it('a genuinely breaking 🚨 draft still enqueues at P1 (80) but ADR-0098 window holds it to morning', async () => {
    await seedReadyDraft({
      storyId: 's-p66-p1',
      draftId: 'd-p66-p1',
      itemId: 'item-p66-p1',
      headlineFa: 'تیتر خبر فوری',
      categoryEmoji: '🚨',
    });
    const executor = createDbExecutor(db);
    const clock = fixedClock(NIGHT);
    const botApi = createCapturingBotApi();

    const tick = await runBridgeTick({
      executor,
      destination: DESTINATION,
      rewriteEnabled: true,
      panelEnabled: true,
      ownerTelegramId: OWNER_ID,
      botApi: botApi.client as never,
      clock,
      logger,
      source: 'cron',
    });
    expect(tick.enqueued).toBe(1);
    const publication = await findPublicationById(executor, 'pub:auto:d-p66-p1');
    expect(publication?.priority).toBe(80);
    // P1 latency is 30–90 min from the enqueue anchor (ADR-0079 §3.6),
    // so it is not due inside this same tick — but its run_after is
    // still through the night (03:30–04:30), never the morning window:
    // the P1 exemption from the quiet gate is what the Japan post
    // proved live at 05:00 on Dec 7.
    expect(publication?.status).toBe('pending');
    expect(publication?.run_after).toBeGreaterThan(NIGHT);
    expect(publication?.run_after).toBeGreaterThanOrEqual(NIGHT + 4 * 3_600_000);
  });
});
