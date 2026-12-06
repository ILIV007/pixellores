import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from '../helpers/migrations';
import { createDbExecutor } from '../../src/adapters/db/db-executor';
import { fixedClock } from '../../src/shared/time/clock';
import { createLogger } from '../../src/observability/logger';
import { ADMIN_PANEL_STRINGS } from '../../src/admin/panel-strings';
import { createAdminPanelService } from '../../src/application/admin-panel/admin-panel-service';
import { createReadyPostService } from '../../src/application/admin-panel/ready-post-service';
import { renderEditorialPostText } from '../../src/domain/admin-post/editorial-post-render';
import {
  mintPanelToken,
  ADMIN_PANEL_TOKEN_ACTIONS,
} from '../../src/application/admin-panel/panel-tokens';
import { enqueuePublication } from '../../src/adapters/db/publication-outbox-store';
import type {
  TelegramBotApiClient,
  TelegramRichTextClient,
} from '../../src/adapters/telegram/bot-api-client';

/**
 * ADR-0085 §19 — the READY-post sender, the READY Send Now / Cancel ops,
 * and the Providers screen, over REAL workerd D1. The ONLY artificial
 * pieces are the fake rich Bot API (it captures the preview send) and the
 * stub publisher behind the panel's ready_send_now op.
 */

const db: D1Database = env.DB;
const NOW = 1_770_000_000_000;
const OWNER_ID = 126679582;
const DESTINATION = '@pixellores';

function silentLogger() {
  return createLogger({ level: 'error', sink: () => {} });
}

async function insertStory(id: string): Promise<void> {
  const executor = createDbExecutor(db);
  await executor.run({
    sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type, priority,
            confidence, working_headline, first_seen_at, last_evidence_at, version,
            created_at, updated_at)
          VALUES (?, ?, 'draftable', 'official', 'official_news', 62, 80, NULL, ?, ?, 1, ?, ?)`,
    params: [id, `key-${id}`, NOW, NOW, NOW, NOW],
  });
}

async function insertDraft(id: string, storyId: string): Promise<void> {
  const executor = createDbExecutor(db);
  const document = {
    schemaVersion: 1,
    headlineFa: 'تیتر خبر گیمینگ',
    summaryFa: 'خلاصهٔ خبر برای خوانندهٔ فارسی‌زبان',
    modelClaims: [],
  };
  await executor.run({
    sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
            facts_json, warnings_json, version, created_by, created_at, updated_at)
          VALUES (?, ?, 'approved', 'fa', 'standard', ?, ?, '[]', '[]', 1, 'test', ?, ?)`,
    params: [id, storyId, 'تیتر خبر گیمینگ', JSON.stringify(document), NOW, NOW],
  });
}

async function seedPublication(publicationId: string, draftId: string): Promise<void> {
  const executor = createDbExecutor(db);
  const created = await enqueuePublication(executor, {
    publicationId,
    draftId,
    destination: DESTINATION,
    priorityScore: 62,
    approvalMode: 'auto',
    nowMs: NOW,
  });
  expect(created.kind).toBe('created');
}

async function seedSource(input: {
  readonly id: string;
  readonly name: string;
  readonly lane?: string;
  readonly enabled?: boolean;
}): Promise<void> {
  const executor = createDbExecutor(db);
  await executor.run({
    sql: `INSERT INTO sources (id, name, connector, lane, trust_tier, enabled, interval_seconds,
            priority, daily_request_budget, approval_policy, config_json, created_at, updated_at)
          VALUES (?, ?, 'rss', ?, 30, ?, 3600, 50, 100, 'threshold', '{}', ?, ?)`,
    params: [
      input.id,
      input.name,
      input.lane ?? 'official',
      (input.enabled ?? true) ? 1 : 0,
      NOW,
      NOW,
    ],
  });
}

interface RichSend {
  readonly chatId: number | string;
  readonly text: string;
  readonly buttons: readonly (readonly {
    readonly text: string;
    readonly callbackData: string;
  }[])[];
}

function createCapturingRichApi(options: { readonly failSend?: boolean } = {}): {
  client: TelegramRichTextClient & Pick<TelegramBotApiClient, 'editMessageText'>;
  sends: RichSend[];
} {
  const sends: RichSend[] = [];
  const client = {
    async sendMessageRich(input: {
      chatId: number | string;
      content: { text: string };
      replyMarkup?: {
        inline_keyboard: readonly (readonly {
          text: string;
          callbackData: string;
        }[])[];
      };
    }) {
      if (options.failSend) throw new Error('send failed');
      sends.push({
        chatId: input.chatId,
        text: input.content.text,
        buttons: input.replyMarkup?.inline_keyboard ?? [],
      });
      return { messageId: 1000 + sends.length };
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
  } as unknown as TelegramRichTextClient & Pick<TelegramBotApiClient, 'editMessageText'>;
  return { client, sends };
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
});

describe('the READY-post sender (ADR-0085 §19.1)', () => {
  it('previews the post to the owner PV with Cancel / Send Now (auto mode)', async () => {
    await insertStory('s-ready-1');
    await insertDraft('d-ready-1', 's-ready-1');
    await seedPublication('pub-ready-1', 'd-ready-1');
    const executor = createDbExecutor(db);
    const { client, sends } = createCapturingRichApi();
    const readyPost = createReadyPostService({
      executor,
      ownerChatId: OWNER_ID,
      ownerTelegramId: OWNER_ID,
      botApi: client,
      logger: silentLogger(),
      mintToken: (input) => mintPanelToken(executor, OWNER_ID, input),
    });
    const result = await readyPost.sendReadyPost({
      publicationId: 'pub-ready-1',
      mode: 'auto',
      strings: ADMIN_PANEL_STRINGS.en,
      nowMs: NOW,
    });
    expect(result).toEqual({ kind: 'sent', messageId: 1001 });
    expect(sends).toHaveLength(1);
    expect(sends[0]?.chatId).toBe(OWNER_ID);
    // Phase 65 — the preview IS the rendered post, nothing else: no
    // header lines at all, and the text equals exactly what the
    // scheduler sends to the channel.
    const rendered = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'تیتر خبر گیمینگ',
        summaryFa: 'خلاصهٔ خبر برای خوانندهٔ فارسی‌زبان',
        modelClaims: [],
      }),
    );
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(sends[0]?.text).toBe(rendered.envelope.text);
    }
    expect(sends[0]?.text).not.toContain('Ready to publish');
    expect(sends[0]?.text).not.toContain('Next bridge tick');
    const labels = sends[0]?.buttons.flat().map((button) => button.text) ?? [];
    expect(labels).toEqual(['❌ Cancel', '🚀 Send Now']);
    // The buttons are owner-bound panel tokens (the a: contract).
    expect(sends[0]?.buttons.flat().every((button) => button.callbackData.startsWith('a:'))).toBe(
      true,
    );
  });

  it('approval mode offers Publish / Reject instead', async () => {
    await insertStory('s-ready-2');
    await insertDraft('d-ready-2', 's-ready-2');
    await seedPublication('pub-ready-2', 'd-ready-2');
    const executor = createDbExecutor(db);
    const { client, sends } = createCapturingRichApi();
    const readyPost = createReadyPostService({
      executor,
      ownerChatId: OWNER_ID,
      ownerTelegramId: OWNER_ID,
      botApi: client,
      logger: silentLogger(),
      mintToken: (input) => mintPanelToken(executor, OWNER_ID, input),
    });
    const result = await readyPost.sendReadyPost({
      publicationId: 'pub-ready-2',
      mode: 'approval',
      strings: ADMIN_PANEL_STRINGS.en,
      nowMs: NOW,
    });
    expect(result.kind).toBe('sent');
    const labels = sends[0]?.buttons.flat().map((button) => button.text) ?? [];
    expect(labels).toEqual(['✅ Publish', '❌ Reject']);
  });

  it('an unknown publication is skipped, never sent', async () => {
    const executor = createDbExecutor(db);
    const { client, sends } = createCapturingRichApi();
    const readyPost = createReadyPostService({
      executor,
      ownerChatId: OWNER_ID,
      ownerTelegramId: OWNER_ID,
      botApi: client,
      logger: silentLogger(),
      mintToken: (input) => mintPanelToken(executor, OWNER_ID, input),
    });
    const result = await readyPost.sendReadyPost({
      publicationId: 'pub-nope',
      mode: 'auto',
      strings: ADMIN_PANEL_STRINGS.en,
      nowMs: NOW,
    });
    expect(result).toEqual({ kind: 'skipped', reason: 'not_pending' });
    expect(sends).toHaveLength(0);
  });

  it('a send failure is a failed result — the publication still publishes on the tick', async () => {
    await insertStory('s-ready-3');
    await insertDraft('d-ready-3', 's-ready-3');
    await seedPublication('pub-ready-3', 'd-ready-3');
    const executor = createDbExecutor(db);
    const { client } = createCapturingRichApi({ failSend: true });
    const readyPost = createReadyPostService({
      executor,
      ownerChatId: OWNER_ID,
      ownerTelegramId: OWNER_ID,
      botApi: client,
      logger: silentLogger(),
      mintToken: (input) => mintPanelToken(executor, OWNER_ID, input),
    });
    const result = await readyPost.sendReadyPost({
      publicationId: 'pub-ready-3',
      mode: 'auto',
      strings: ADMIN_PANEL_STRINGS.en,
      nowMs: NOW,
    });
    expect(result).toEqual({ kind: 'failed', reason: 'send_failed' });
    const row = await db
      .prepare('SELECT status FROM publications WHERE id = ?')
      .bind('pub-ready-3')
      .first<{ status: string }>();
    expect(row?.status).toBe('pending');
  });

  it('Dry run previews the queue head with no buttons and no queue write', async () => {
    await insertStory('s-ready-4');
    await insertDraft('d-ready-4', 's-ready-4');
    const executor = createDbExecutor(db);
    const { client, sends } = createCapturingRichApi();
    const readyPost = createReadyPostService({
      executor,
      ownerChatId: OWNER_ID,
      ownerTelegramId: OWNER_ID,
      botApi: client,
      logger: silentLogger(),
      mintToken: (input) => mintPanelToken(executor, OWNER_ID, input),
    });
    const result = await readyPost.sendDryRunPreview({
      draftId: 'd-ready-4',
      strings: ADMIN_PANEL_STRINGS.en,
      nowMs: NOW,
    });
    expect(result.kind).toBe('sent');
    expect(sends).toHaveLength(1);
    // Phase 65 — the dry-run preview is the rendered post alone, no
    // '🧪 Dry run' header, and no buttons (as before).
    const rendered = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'تیتر خبر گیمینگ',
        summaryFa: 'خلاصهٔ خبر برای خوانندهٔ فارسی‌زبان',
        modelClaims: [],
      }),
    );
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(sends[0]?.text).toBe(rendered.envelope.text);
    }
    expect(sends[0]?.text).not.toContain('Dry run');
    expect(sends[0]?.buttons).toHaveLength(0);
    const pubs = await db.prepare('SELECT COUNT(*) AS n FROM publications').first<{ n: number }>();
    expect(pubs?.n).toBe(0);
  });
});

describe('the READY Send Now / Cancel ops through the panel', () => {
  function buildPanelWithStubPublisher() {
    const executor = createDbExecutor(db);
    const publisher = {
      publishOne: async () => ({
        detail: { publicationId: 'pub-op-1', draftId: 'd-op-1', outcome: 'sent' as const },
        channelMessageId: 555,
      }),
    };
    return createAdminPanelService({
      executor,
      clock: fixedClock(NOW),
      ownerTelegramId: OWNER_ID,
      publishDestination: DESTINATION,
      // The stub stands in for the webhook scheduler's publishOne.
      publisher: publisher as never,
    });
  }

  it('Send Now publishes and edits the READY message into the compact report', async () => {
    await insertStory('s-op-1');
    await insertDraft('d-op-1', 's-op-1');
    await seedPublication('pub-op-1', 'd-op-1');
    const executor = createDbExecutor(db);
    const panel = buildPanelWithStubPublisher();
    const token = await mintPanelToken(executor, OWNER_ID, {
      telegramUserId: OWNER_ID,
      action: ADMIN_PANEL_TOKEN_ACTIONS.readySendNow,
      payload: { op: 'ready_send_now', publicationId: 'pub-op-1' },
      targetId: 'pub-op-1',
      nowMs: NOW,
    });
    const result = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token,
      callbackMeta: { messageId: 99 },
    });
    expect(result.kind).toBe('edit_message');
    if (result.kind !== 'edit_message') return;
    expect(result.messageId).toBe(99);
    expect(result.text).toContain('✅ Published');
    expect(result.text).toContain('#555');
    expect(result.text).toContain('pub-op-1');
    expect(result.toast).toBe(ADMIN_PANEL_STRINGS.en.callbackReadySent);
    expect(result.buttons?.flat().map((button) => button.text)).toEqual(['🚀 Sent']);
  });

  it('Cancel fences the publication and edits the READY message to Cancelled', async () => {
    await insertStory('s-op-2');
    await insertDraft('d-op-2', 's-op-2');
    await seedPublication('pub-op-2', 'd-op-2');
    const executor = createDbExecutor(db);
    const panel = buildPanelWithStubPublisher();
    const token = await mintPanelToken(executor, OWNER_ID, {
      telegramUserId: OWNER_ID,
      action: ADMIN_PANEL_TOKEN_ACTIONS.readyCancel,
      payload: { op: 'ready_cancel', publicationId: 'pub-op-2' },
      targetId: 'pub-op-2',
      nowMs: NOW,
    });
    const result = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token,
      callbackMeta: { messageId: 98 },
    });
    expect(result.kind).toBe('edit_message');
    if (result.kind !== 'edit_message') return;
    expect(result.messageId).toBe(98);
    expect(result.text).toContain('🚫 Cancelled');
    expect(result.toast).toBe(ADMIN_PANEL_STRINGS.en.callbackReadyCancelled);
    const row = await db
      .prepare('SELECT status FROM publications WHERE id = ?')
      .bind('pub-op-2')
      .first<{ status: string }>();
    expect(row?.status).toBe('cancelled');
  });

  it('Send Now without a wired publisher answers honestly, never pretends', async () => {
    await insertStory('s-op-3');
    await insertDraft('d-op-3', 's-op-3');
    await seedPublication('pub-op-3', 'd-op-3');
    const executor = createDbExecutor(db);
    const panel = createAdminPanelService({
      executor,
      clock: fixedClock(NOW),
      ownerTelegramId: OWNER_ID,
      publishDestination: DESTINATION,
    });
    const token = await mintPanelToken(executor, OWNER_ID, {
      telegramUserId: OWNER_ID,
      action: ADMIN_PANEL_TOKEN_ACTIONS.readySendNow,
      payload: { op: 'ready_send_now', publicationId: 'pub-op-3' },
      targetId: 'pub-op-3',
      nowMs: NOW,
    });
    const result = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token,
      callbackMeta: { messageId: 97 },
    });
    expect(result).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackReadyUnavailable,
    });
  });
});

describe('the Providers screen (design §10)', () => {
  function buildPanel() {
    const executor = createDbExecutor(db);
    return createAdminPanelService({
      executor,
      clock: fixedClock(NOW),
      ownerTelegramId: OWNER_ID,
      publishDestination: DESTINATION,
    });
  }

  it('lists joined health: enabled rows with counts, disabled as one-liners, AI display-only', async () => {
    await seedSource({ id: 'src-gematsu', name: 'Gematsu', lane: 'official' });
    await seedSource({ id: 'src-dead', name: 'Dead Feed', enabled: false });
    const panel = buildPanel();
    const screen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'providers',
    });
    expect(screen.text).toContain('📡 𝐏𝐫𝐨𝐯𝐢𝐝𝐞𝐫𝐬');
    // Enabled, zero items, never polled: unhealthy, no-items line.
    expect(screen.text).toContain('Gematsu (src-gematsu) ❌');
    expect(screen.text).toContain('Last poll: never');
    // Disabled: a single one-liner, no toggle row of its own counts.
    expect(screen.text).toContain('⛔ Dead Feed — disabled');
    // The AI section is display-only (no provider toggles there).
    expect(screen.text).toContain('AI Providers');
    expect(screen.text).toContain('Gemini (rewrite): unavailable');
  });

  it('the toggle flips sources.enabled in D1 and re-renders with the Saved toast', async () => {
    await seedSource({ id: 'src-toggle', name: 'Toggle Me', lane: 'official' });
    const panel = buildPanel();
    const screen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'providers',
    });
    const toggleButton = screen.buttons?.flat().find((button) => button.text.includes('Toggle Me'));
    const toggleToken =
      toggleButton !== undefined && 'callbackData' in toggleButton
        ? toggleButton.callbackData.slice(2)
        : undefined;
    expect(toggleToken).toBeDefined();
    const toggled = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token: toggleToken!,
    });
    expect(toggled.kind).toBe('reply');
    if (toggled.kind !== 'reply') return;
    expect(toggled.toast).toBe(ADMIN_PANEL_STRINGS.en.callbackSaved);
    expect(toggled.text).toContain('⛔ Toggle Me — disabled');
    const row = await db
      .prepare('SELECT enabled FROM sources WHERE id = ?')
      .bind('src-toggle')
      .first<{ enabled: number }>();
    expect(row?.enabled).toBe(0);
  });

  it('no providers configured renders the honest empty line', async () => {
    const panel = buildPanel();
    const screen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'providers',
    });
    expect(screen.text).toContain('No providers configured.');
  });
});
