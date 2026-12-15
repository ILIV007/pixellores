import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';

import {
  NOW,
  OWNER_ID,
  buildReviewHarness,
  captureLogger,
  freshDb,
  privateMessage,
  seedAdmin,
} from '../helpers/review-test-fixtures';
import { parseAdminReviewConfig } from '../../src/shared/config/phase9';
import { ADMIN_PANEL_STRINGS } from '../../src/admin/panel-strings';
import { parseMenuArgument } from '../../src/admin/panel-command';
import { createAdminPanelService } from '../../src/application/admin-panel/admin-panel-service';
import {
  checkPublishGate,
  readAutoPostEnabled,
  readPublishingSettings,
  readTodayCounts,
  recordOwnerPublication,
  recordPublication,
  refreshAutoCap,
  setDailyCap,
  setPublishMode,
  triggerEventOnP0,
} from '../../src/adapters/db/publishing-settings-store';
import {
  AUTO_CAP_FLOOR,
  DEFAULT_DAILY_CAP,
  canChangePublishingSettings,
  canSetDailyCap,
  computeAutoCap,
  dailyPublishSlots,
  effectiveDailyCap,
  evaluatePublishGate,
  minGapMinutes,
  nextDailyCapRecord,
  nextTehranDate,
  publishWindowStartMs,
  resolveEventState,
  resolvePacingSlot,
  tehranDateOf,
  type DailyCapRecord,
} from '../../src/domain/publishing/publishing-settings';
import { createAdminPostService } from '../../src/application/admin-post/admin-post-service';
import { findOpenCaptureSession } from '../../src/adapters/db/admin-post-store';
import { createDbExecutor } from '../../src/adapters/db/db-executor';
import { fixedClock } from '../../src/shared/time/clock';
import type { TelegramBotApiClient } from '../../src/adapters/telegram/bot-api-client';
import type { ParsedUpdate } from '../../src/adapters/telegram/update-parser';

/**
 * Slice 3 — the /menu admin panel (mode toggle + adjustable daily cap +
 * event mode) over REAL workerd D1: the flag family, the router
 * grammar/RBAC family, the four screens, the single-use button flows
 * (apply + audit + the fenced race honesty), the Tehran-midnight budget
 * reset, the next-day cap rule, the P0 bypass, the mandatory event end,
 * and the paused inbound rejection. The ONLY artificial pieces are the
 * fake Bot API and the mutable test clock.
 */

const CHIEF_EDITOR_ID = 2000000001;
const EDITOR_ID = 2000000002;
const VIEWER_ID = 2000000004;
const UNKNOWN_ID = 2000000006;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** NOW is 2025-10-09 12:23 Tehran — the tests pin that date. */
const TODAY_TEHRAN = '2025-10-09';
const TOMORROW_TEHRAN = '2025-10-10';

/** A fake Bot API that ALSO captures reply_markup, edits, and callback answers. */
function createCapturingBotApi(): {
  client: TelegramBotApiClient;
  sends: { chatId: number | string; text: string; keyboardTokens: string[] }[];
  edits: { chatId: number | string; messageId: number; text: string; keyboardTokens: string[] }[];
  answers: string[];
} {
  const sends: { chatId: number | string; text: string; keyboardTokens: string[] }[] = [];
  const edits: {
    chatId: number | string;
    messageId: number;
    text: string;
    keyboardTokens: string[];
  }[] = [];
  const answers: string[] = [];
  const client: TelegramBotApiClient = {
    async getMe() {
      return { id: 42, username: 'pixel_admin_bot' };
    },
    async sendMessage(input) {
      const keyboardTokens =
        input.replyMarkup?.inline_keyboard
          .flat()
          .map((button) => ('callbackData' in button ? button.callbackData : undefined))
          .filter((data): data is string => typeof data === 'string') ?? [];
      sends.push({ chatId: input.chatId, text: input.text, keyboardTokens });
      return { messageId: sends.length };
    },
    async editMessageText(input) {
      const keyboardTokens =
        input.replyMarkup?.inline_keyboard
          .flat()
          .map((button) => ('callbackData' in button ? button.callbackData : undefined))
          .filter((data): data is string => typeof data === 'string') ?? [];
      edits.push({
        chatId: input.chatId,
        messageId: input.messageId,
        text: input.text,
        keyboardTokens,
      });
      return true;
    },
    async answerCallbackQuery(input) {
      answers.push(input.text ?? '');
    },
    async setChatMenuButton() {
      return true;
    },
    async getChatMenuButton() {
      return null;
    },
  };
  return { client, sends, edits, answers };
}

function callbackUpdate(updateId: number, fromId: number, token: string): ParsedUpdate {
  return {
    kind: 'callback_query',
    updateId,
    callbackQueryId: `cbq-${updateId}`,
    fromUserId: fromId,
    callbackData: `a:${token}`,
    callbackChatId: fromId,
    callbackMessageId: 9,
  };
}

async function auditRows(): Promise<
  readonly { action: string; actor_id: string | null; metadata_json: string }[]
> {
  const { results } = await env.DB.prepare(
    'SELECT action, actor_id, metadata_json FROM audit_events ORDER BY created_at ASC',
  ).all<{ action: string; actor_id: string | null; metadata_json: string }>();
  return results;
}

async function settingsRow(key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value_json FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value_json: string }>();
  return row?.value_json ?? null;
}

async function tokenConsumed(token: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT consumed_at FROM admin_action_tokens WHERE id = ?')
    .bind(token)
    .first<{ consumed_at: number | null }>();
  if (row === null) return false;
  return row.consumed_at !== null;
}

async function sessionCountFor(telegramUserId: number): Promise<number> {
  // Capture sessions live in the settings table (admin_post_capture:<id>),
  // not in admin_sessions — count the open session through the store.
  const session = await findOpenCaptureSession(createDbExecutor(env.DB), telegramUserId);
  return session === null ? 0 : 1;
}

async function adminPostDraftCountFor(telegramUserId: number): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM admin_post_drafts WHERE created_by_user_id = ?',
  )
    .bind(telegramUserId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

beforeEach(async () => {
  await freshDb();
});

describe('the ADMIN_PANEL_ENABLED flag family (fail-closed, independent)', () => {
  it('enables ONLY on the exact "true" value', () => {
    expect(parseAdminReviewConfig({ ADMIN_PANEL_ENABLED: 'true' }).config.panelEnabled).toBe(true);
  });

  it.each([
    ['absent', {}],
    ['false', { ADMIN_PANEL_ENABLED: 'false' }],
    ['TRUE', { ADMIN_PANEL_ENABLED: 'TRUE' }],
    ['1', { ADMIN_PANEL_ENABLED: '1' }],
  ])('stays disabled for %s', (_label, envVars) => {
    expect(parseAdminReviewConfig(envVars).config.panelEnabled).toBe(false);
  });

  it('leaves the slice-2 ADMIN_MANAGE_ENABLED flag untouched (still off)', () => {
    expect(parseAdminReviewConfig({}).config.adminManageEnabled).toBe(false);
    expect(
      parseAdminReviewConfig({ ADMIN_MANAGE_ENABLED: 'false' }).config.adminManageEnabled,
    ).toBe(false);
  });
});

describe('the /menu argument grammar (pure)', () => {
  it('parses the main form and the three screens, rejects everything else', () => {
    expect(parseMenuArgument(undefined)).toEqual({ kind: 'main' });
    expect(parseMenuArgument('')).toEqual({ kind: 'main' });
    expect(parseMenuArgument('mode')).toEqual({ kind: 'screen', screen: 'mode' });
    expect(parseMenuArgument('cap')).toEqual({ kind: 'screen', screen: 'cap' });
    expect(parseMenuArgument('event')).toEqual({ kind: 'screen', screen: 'event' });
    expect(parseMenuArgument('bogus')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('mode cap')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('mode\ncap')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('MODE')).toEqual({ kind: 'invalid' });
  });

  it('ADR-0097 §5 — /menu cap <n|auto> sets a free-form cap or clears back to AUTO', () => {
    expect(parseMenuArgument('cap 10')).toEqual({ kind: 'set_cap', cap: 10 });
    expect(parseMenuArgument('cap 1')).toEqual({ kind: 'set_cap', cap: 1 });
    expect(parseMenuArgument('cap 100')).toEqual({ kind: 'set_cap', cap: 100 });
    expect(parseMenuArgument('cap auto')).toEqual({ kind: 'set_cap_auto' });
    expect(parseMenuArgument('cap 0')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('cap -1')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('cap 1.5')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('cap abc')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('cap 10 extra')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('cap AUTO')).toEqual({ kind: 'invalid' });
  });
});

describe('the publishing-settings domain (pure)', () => {
  it('pins the Tehran dates of the fixed test clock', () => {
    expect(tehranDateOf(NOW)).toBe(TODAY_TEHRAN);
    expect(tehranDateOf(NOW + DAY_MS)).toBe(TOMORROW_TEHRAN);
    expect(nextTehranDate(TODAY_TEHRAN)).toBe(TOMORROW_TEHRAN);
    expect(nextTehranDate('2025-12-31')).toBe('2026-01-01');
  });

  it('keeps today’s cap on the day of the change, applies the new one tomorrow', () => {
    const record: DailyCapRecord = {
      cap: 15,
      previousCap: 15,
      changedTehranDate: '',
      auto: false,
      autoCap: AUTO_CAP_FLOOR,
      autoCapDate: '',
    };
    expect(effectiveDailyCap(record, TODAY_TEHRAN)).toBe(15);
    const changed = {
      cap: 12,
      previousCap: effectiveDailyCap(record, TODAY_TEHRAN),
      changedTehranDate: TODAY_TEHRAN,
      auto: false,
      autoCap: AUTO_CAP_FLOOR,
      autoCapDate: '',
    };
    expect(effectiveDailyCap(changed, TODAY_TEHRAN)).toBe(15);
    expect(effectiveDailyCap(changed, TOMORROW_TEHRAN)).toBe(12);
  });

  it('ADR-0097 §5 — AUTO is NO LIMIT: effectiveDailyCap is Infinity whenever auto is on', () => {
    const autoToday: DailyCapRecord = {
      cap: 6,
      previousCap: 6,
      changedTehranDate: '',
      auto: true,
      autoCap: 10,
      autoCapDate: TODAY_TEHRAN,
    };
    // The stored autoCap is vestigial — AUTO never binds a count.
    expect(effectiveDailyCap(autoToday, TODAY_TEHRAN)).toBe(Number.POSITIVE_INFINITY);
    expect(effectiveDailyCap(autoToday, TOMORROW_TEHRAN)).toBe(Number.POSITIVE_INFINITY);
    const autoNotYetComputed: DailyCapRecord = {
      cap: 6,
      previousCap: 6,
      changedTehranDate: '',
      auto: true,
      autoCap: AUTO_CAP_FLOOR,
      autoCapDate: '',
    };
    expect(effectiveDailyCap(autoNotYetComputed, TODAY_TEHRAN)).toBe(Number.POSITIVE_INFINITY);
  });

  it('ADR-0097 §5 — switching from AUTO to a fixed cap never stores Infinity as previousCap', () => {
    const autoRecord: DailyCapRecord = {
      cap: 6,
      previousCap: 6,
      changedTehranDate: '',
      auto: true,
      autoCap: 10,
      autoCapDate: TODAY_TEHRAN,
    };
    const fixed = nextDailyCapRecord(autoRecord, 9, TODAY_TEHRAN);
    expect(fixed.previousCap).toBe(6);
    expect(fixed.auto).toBe(false);
    expect(effectiveDailyCap(fixed, TODAY_TEHRAN)).toBe(6);
    expect(effectiveDailyCap(fixed, TOMORROW_TEHRAN)).toBe(9);
  });

  it('ADR-0097 §5 — the cap number is an admin action: every role except viewer may set it', () => {
    expect(canSetDailyCap('owner')).toBe(true);
    expect(canSetDailyCap('chief_editor')).toBe(true);
    expect(canSetDailyCap('editor')).toBe(true);
    expect(canSetDailyCap('reviewer')).toBe(true);
    expect(canSetDailyCap('source_manager')).toBe(true);
    expect(canSetDailyCap('viewer')).toBe(false);
    // Mode/event stay owner/chief_editor-only.
    expect(canChangePublishingSettings('editor')).toBe(false);
    expect(canChangePublishingSettings('viewer')).toBe(false);
  });

  it('ADR-0097 §6 — the pacing window starts at the latest 07:00 Tehran at or before now', () => {
    // 2025-10-09 Tehran (UTC+3:30): 07:00 = 03:30 UTC, 01:00 = 21:30 UTC (prev day).
    const day0700 = Date.UTC(2025, 9, 9, 3, 30);
    const day0800 = Date.UTC(2025, 9, 9, 4, 30);
    const day0100 = Date.UTC(2025, 9, 8, 21, 30);
    const day0500 = Date.UTC(2025, 9, 9, 1, 30);
    expect(publishWindowStartMs(day0800)).toBe(day0700);
    expect(publishWindowStartMs(day0700)).toBe(day0700);
    expect(publishWindowStartMs(day0100)).toBe(Date.UTC(2025, 9, 8, 3, 30));
    expect(publishWindowStartMs(day0500)).toBe(Date.UTC(2025, 9, 8, 3, 30));
  });

  it('ADR-0097 §6 — daily slots are deterministic, sorted, inside the 19h window, bounded at 256', () => {
    const start = Date.UTC(2025, 9, 9, 3, 30);
    const slots = dailyPublishSlots(6, start);
    expect(slots).toHaveLength(6);
    expect([...slots].sort((a, b) => a - b)).toEqual(slots);
    for (const slot of slots) {
      expect(slot).toBeGreaterThanOrEqual(start);
      expect(slot).toBeLessThan(start + 19 * 60 * 60 * 1000);
    }
    expect(dailyPublishSlots(6, start)).toEqual(slots);
    expect(dailyPublishSlots(7, start)).not.toEqual(slots);
    expect(dailyPublishSlots(1000, start)).toHaveLength(256);
  });

  it('ADR-0097 §6 — pacing waits for the next slot; unlimited AUTO and a spent quota are always due', () => {
    const start = Date.UTC(2025, 9, 9, 3, 30);
    const slots = dailyPublishSlots(6, start);
    const first = slots[0]!;
    expect(resolvePacingSlot({ cap: 6, nowMs: first - 1, publishedInWindow: 0 })).toEqual({
      due: false,
      slotMs: first,
    });
    expect(resolvePacingSlot({ cap: 6, nowMs: first, publishedInWindow: 0 })).toEqual({
      due: true,
      slotMs: first,
    });
    expect(resolvePacingSlot({ cap: 6, nowMs: start, publishedInWindow: 6 })).toEqual({
      due: true,
      slotMs: null,
    });
    expect(
      resolvePacingSlot({ cap: Number.POSITIVE_INFINITY, nowMs: start, publishedInWindow: 0 }),
    ).toEqual({ due: true, slotMs: null });
  });

  it('ADR-0092 §3 — computeAutoCap clamps the fresh-news count to [6, 12]', () => {
    expect(computeAutoCap(0)).toBe(6);
    expect(computeAutoCap(3)).toBe(6);
    expect(computeAutoCap(6)).toBe(6);
    expect(computeAutoCap(9)).toBe(9);
    expect(computeAutoCap(12)).toBe(12);
    expect(computeAutoCap(50)).toBe(12);
  });

  it('only owner and chief_editor may change publishing settings', () => {
    expect(canChangePublishingSettings('owner')).toBe(true);
    expect(canChangePublishingSettings('chief_editor')).toBe(true);
    for (const role of ['editor', 'reviewer', 'source_manager', 'viewer'] as const) {
      expect(canChangePublishingSettings(role)).toBe(false);
    }
  });

  it('paused denies everything, P0 bypasses the cap, the cap binds the rest', () => {
    const base = { eventActive: false, todayCounted: 0, cap: 15, priority: 'normal' as const };
    expect(evaluatePublishGate({ ...base, mode: 'paused' }).allowed).toBe(false);
    expect(evaluatePublishGate({ ...base, mode: 'paused', priority: 'p0' })).toEqual({
      allowed: false,
      reason: 'paused',
    });
    expect(evaluatePublishGate({ ...base, mode: 'auto' })).toEqual({
      allowed: true,
      bypass: false,
      p0: false,
    });
    expect(evaluatePublishGate({ ...base, mode: 'auto', priority: 'p0' })).toEqual({
      allowed: true,
      bypass: true,
      p0: true,
    });
    expect(evaluatePublishGate({ ...base, mode: 'auto', todayCounted: 15 })).toEqual({
      allowed: false,
      reason: 'cap_reached',
    });
    expect(
      evaluatePublishGate({ ...base, mode: 'auto', todayCounted: 15, priority: 'p0' }),
    ).toEqual({
      allowed: true,
      bypass: true,
      p0: true,
    });
    expect(
      evaluatePublishGate({ ...base, mode: 'auto', eventActive: true, todayCounted: 99 }),
    ).toEqual({ allowed: true, bypass: false, p0: false });
  });

  it('resolves the mandatory event end: 6h timeout beats the 2h idle rule', () => {
    const record = {
      active: true,
      startedAtMs: NOW,
      startedBy: OWNER_ID,
      trigger: 'manual' as const,
      lastP0AtMs: NOW,
    };
    expect(resolveEventState(record, NOW + HOUR_MS)).toEqual({ active: true });
    expect(resolveEventState(record, NOW + 2 * HOUR_MS)).toEqual({ active: false, ended: 'idle' });
    const freshP0 = { ...record, lastP0AtMs: NOW + 5 * HOUR_MS };
    expect(resolveEventState(freshP0, NOW + 6 * HOUR_MS)).toEqual({
      active: false,
      ended: 'timeout',
    });
    expect(resolveEventState(null, NOW)).toEqual({ active: false, ended: 'off' });
    expect(resolveEventState({ ...record, active: false }, NOW)).toEqual({
      active: false,
      ended: 'off',
    });
  });

  it('shortens the min gap in an event (8–15 min) and keeps 25 min otherwise', () => {
    expect(minGapMinutes({ eventActive: false, priority: 'normal' })).toBe(25);
    expect(minGapMinutes({ eventActive: true, priority: 'normal' })).toBe(15);
    expect(minGapMinutes({ eventActive: false, priority: 'p1' })).toBe(8);
    expect(minGapMinutes({ eventActive: true, priority: 'p1' })).toBe(8);
  });
});

describe('the /menu router (flag-off and RBAC)', () => {
  it('keeps the exact unknown-command noop while the flag is OFF', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: false, botApi: bot.client });
    const outcome = await harness.ingress.processUpdate(privateMessage(101, OWNER_ID, '/menu'));
    expect(outcome).toBe('processed');
    expect(bot.sends).toHaveLength(0);
    const help = await harness.ingress.processUpdate(privateMessage(102, OWNER_ID, '/help'));
    expect(help).toBe('processed');
    expect(bot.sends).toHaveLength(1);
    expect(bot.sends[0]?.text).not.toContain('/menu');
  });

  it('denies unauthorized senders with the fixed minimal text', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(111, UNKNOWN_ID, '/menu'));
    expect(bot.sends).toHaveLength(1);
    expect(bot.sends[0]?.text).toBe('Access denied.');
  });

  it('ignores /menu in groups and on edited messages (stable noop, no feedback)', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(
      privateMessage(121, OWNER_ID, '/menu', { chatType: 'group', chatId: -100 }),
    );
    await harness.ingress.processUpdate(
      privateMessage(122, OWNER_ID, '/menu', { kind: 'edited_message' }),
    );
    expect(bot.sends).toHaveLength(0);
  });

  it('answers invalid arguments with the honest usage text, before any read', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(131, OWNER_ID, '/menu bogus'));
    expect(bot.sends).toHaveLength(1);
    expect(bot.sends[0]?.text).toContain('/menu mode');
  });

  it('advertises /menu in /help while the flag is ON', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(141, OWNER_ID, '/help'));
    expect(bot.sends).toHaveLength(1);
    expect(bot.sends[0]?.text).toContain('/menu');
  });

  it('a missing panel service is a retryable wiring failure — never a silent skip', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({
      panelEnabled: true,
      omitAdminPanelService: true,
      botApi: bot.client,
    });
    const outcome = await harness.ingress
      .processUpdate(privateMessage(151, OWNER_ID, '/menu'))
      .catch((error: unknown) => {
        expect((error as { code?: string }).code).toBe('service_unavailable');
        return 'failed' as const;
      });
    expect(outcome).toBe('failed');
    expect(bot.sends).toHaveLength(0);
  });
});

describe('the /menu screens over the real ingress', () => {
  it('shows the defaults on the main panel: auto, no-limit cap, 0 of ∞, channel-edit line', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(201, OWNER_ID, '/menu'));
    expect(bot.sends).toHaveLength(1);
    const main = bot.sends[0]!;
    expect(main.text).toContain('auto');
    expect(main.text).toContain('0 of ∞');
    // v2: no event line while the event is off (the line appears only
    // when active); Channel Edit is a status line, not a toggle.
    expect(main.text).not.toContain('Event is ON');
    expect(main.text).toContain('Channel Edit: always on — edits update the channel in place');
    // ADR-0092 §6 — the main menu is DAILY OPERATIONS: Auto-post
    // toggle + Approve/Manual + Cap/Force tick + Test AI/Site +
    // Approval switch + Settings/Refresh = 9 callback buttons for the owner (the Site
    // Web App button carries no callback token).
    expect(main.keyboardTokens).toHaveLength(9);
  });

  it('the main screen carries rich blocks (heading + status blockquote + channel-edit line)', async () => {
    const harness = buildReviewHarness({ panelEnabled: true });
    const panel = createAdminPanelService({
      executor: harness.executor,
      clock: fixedClock(NOW),
      ownerTelegramId: OWNER_ID,
    });
    const main = await panel.main({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
    });
    expect(main.richBlocks).toBeDefined();
    const blocks = main.richBlocks!;
    expect(blocks[0]).toMatchObject({ type: 'heading', text: '👾 Pixel — Dashboard' });
    expect(blocks[1]).toMatchObject({ type: 'blockquote' });
    const quote = blocks[1]!;
    if (quote.type === 'blockquote') {
      expect(quote.blocks[0]).toMatchObject({ type: 'paragraph' });
    }
    expect(blocks.some((block) => block.type === 'paragraph')).toBe(true);
  });

  it('the ingress sends the main menu via sendRichMessage when the client supports it', async () => {
    const bot = createCapturingBotApi();
    const richSends: { chatId: number | string; blockTypes: string[] }[] = [];
    const richClient = {
      ...bot.client,
      // requireRichApi gates on sendMessageRich; the blocks method is
      // the one the panel actually uses. This stub is never called.
      async sendMessageRich() {
        return { messageId: -1 };
      },
      async sendRichMessageBlocks(input: {
        chatId: number | string;
        blocks: readonly { type: string }[];
      }) {
        richSends.push({
          chatId: input.chatId,
          blockTypes: input.blocks.map((block) => block.type),
        });
        return { messageId: richSends.length };
      },
    };
    const harness = buildReviewHarness({
      panelEnabled: true,
      botApi: richClient as typeof bot.client,
    });
    await harness.ingress.processUpdate(privateMessage(202, OWNER_ID, '/menu'));
    expect(richSends).toHaveLength(1);
    expect(richSends[0]!.blockTypes[0]).toBe('heading');
    expect(richSends[0]!.blockTypes).toContain('blockquote');
    // The HTML fallback is NOT used when rich succeeds.
    expect(bot.sends).toHaveLength(0);
  });

  it('opens the mode screen with four modes and the current one marked', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(211, OWNER_ID, '/menu mode'));
    expect(bot.sends).toHaveLength(1);
    const screen = bot.sends[0]!;
    // v2: terse mode lines, no descriptions — the current mode carries ●.
    expect(screen.text).toContain('🟢 auto ●');
    expect(screen.text).toContain('⏸️ paused');
    expect(screen.keyboardTokens).toHaveLength(5);
  });

  it('a viewer may view the panel but may not change the mode', async () => {
    await seedAdmin(VIEWER_ID, 'viewer');
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(221, VIEWER_ID, '/menu mode'));
    expect(bot.sends).toHaveLength(1);
    const modeToken = bot.sends[0]!.keyboardTokens[3]!;
    await harness.ingress.processUpdate(callbackUpdate(222, VIEWER_ID, modeToken.slice(2)));
    expect(bot.answers).toEqual([ADMIN_PANEL_STRINGS.en.callbackPermissionDenied]);
    expect(await tokenConsumed(modeToken.slice(2))).toBe(true);
    const settings = await readPublishingSettings(createDbExecutor(env.DB));
    expect(settings.mode).toBe('auto');
    expect((await auditRows()).length).toBe(0);
  });

  it('the owner sets paused from the mode screen: D1 write + audit + single-use token', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(231, OWNER_ID, '/menu mode'));
    const pausedToken = bot.sends[0]!.keyboardTokens[3]!;
    const outcome = await harness.ingress.processUpdate(
      callbackUpdate(232, OWNER_ID, pausedToken.slice(2)),
    );
    expect(outcome).toBe('processed');
    // v2: a mutation re-renders the mode screen in place (edit) with the
    // ✅ Saved toast — no fresh message, no mode-specific toast.
    expect(bot.answers).toEqual([ADMIN_PANEL_STRINGS.en.callbackSaved]);
    expect(bot.edits).toHaveLength(1);
    expect(bot.edits[0]?.text).toContain('🟢 auto');
    expect(await tokenConsumed(pausedToken.slice(2))).toBe(true);
    const modeJson = await settingsRow('publishing.mode');
    expect(modeJson).not.toBeNull();
    expect(JSON.parse(modeJson!).mode).toBe('paused');
    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('settings.mode_changed');
    expect(audits[0]?.actor_id).toBe(String(OWNER_ID));
    expect(JSON.parse(audits[0]!.metadata_json).mode).toBe('paused');
    // A replayed click answers invalid and writes nothing more.
    await harness.ingress.processUpdate(callbackUpdate(233, OWNER_ID, pausedToken.slice(2)));
    expect(bot.answers).toEqual([
      ADMIN_PANEL_STRINGS.en.callbackSaved,
      ADMIN_PANEL_STRINGS.en.callbackInvalidToken,
    ]);
    expect((await auditRows()).length).toBe(1);
  });

  it('a Mode button edits the panel message in place (show callbacks re-render)', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    await harness.ingress.processUpdate(privateMessage(241, OWNER_ID, '/menu'));
    // ADR-0092 §6 — daily-operations hub: [Auto-post] [Approve
    // Manual] [Cap Force tick] [Test AI Site] [Settings Refresh] —
    // Settings is the 8th callback button (Phase 90 Approval row); Mode lives on the Settings screen.
    const settingsToken = bot.sends[0]!.keyboardTokens[7]!;
    await harness.ingress.processUpdate(callbackUpdate(242, OWNER_ID, settingsToken.slice(2)));
    expect(bot.sends).toHaveLength(1);
    expect(bot.edits).toHaveLength(1);
    expect(bot.edits[0]?.text).toContain('⚙️ 𝐒𝐞𝐭𝐭𝐢𝐧𝐠𝐬');
    const modeToken = bot.edits[0]!.keyboardTokens[0]!;
    await harness.ingress.processUpdate(callbackUpdate(243, OWNER_ID, modeToken.slice(2)));
    // v2 (ADR-0085): navigation edits the SAME message — no second send.
    expect(bot.sends).toHaveLength(1);
    expect(bot.edits).toHaveLength(2);
    expect(bot.edits[1]?.text).toContain('𝐏𝐮𝐛𝐥𝐢𝐬𝐡𝐢𝐧𝐠 𝐦𝐨𝐝𝐞');
    expect(bot.edits[1]?.keyboardTokens).toHaveLength(5);
  });

  it('ADR-0097 §5 — the chief editor AND an editor may change the cap; a viewer may not', async () => {
    await seedAdmin(CHIEF_EDITOR_ID, 'chief_editor');
    await seedAdmin(EDITOR_ID, 'editor');
    await seedAdmin(VIEWER_ID, 'viewer');
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    // Chief editor sets 6 via the /menu cap command (no presets anymore).
    await harness.ingress.processUpdate(privateMessage(251, CHIEF_EDITOR_ID, '/menu cap 6'));
    expect(bot.sends[0]?.text).toContain('New cap from tomorrow: 6');
    expect(JSON.parse((await settingsRow('publishing.daily_cap'))!).cap).toBe(6);
    // An editor may change it too — the cap number is an admin action,
    // not owner-only.
    await harness.ingress.processUpdate(privateMessage(252, EDITOR_ID, '/menu cap 9'));
    expect(JSON.parse((await settingsRow('publishing.daily_cap'))!).cap).toBe(9);
    // The viewer is denied and nothing moves.
    await harness.ingress.processUpdate(privateMessage(253, VIEWER_ID, '/menu cap 7'));
    expect(bot.sends[2]?.text).toContain(ADMIN_PANEL_STRINGS.en.capPermissionDenied);
    expect(JSON.parse((await settingsRow('publishing.daily_cap'))!).cap).toBe(9);
    expect((await auditRows()).filter((row) => row.action === 'settings.cap_changed')).toHaveLength(
      2,
    );
  });

  it('ADR-0092 §3 — the AUTO button switches the cap back to AUTO (from a fixed cap)', async () => {
    await seedAdmin(CHIEF_EDITOR_ID, 'chief_editor');
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    // Start from a fixed cap (6, via the /menu cap command): the AUTO
    // button is the first token of the cap screen.
    await harness.ingress.processUpdate(privateMessage(261, CHIEF_EDITOR_ID, '/menu cap 6'));
    expect(JSON.parse((await settingsRow('publishing.daily_cap'))!).auto).toBe(false);
    await harness.ingress.processUpdate(privateMessage(263, CHIEF_EDITOR_ID, '/menu cap'));
    const autoToken = bot.sends[1]!.keyboardTokens[0]!;
    await harness.ingress.processUpdate(callbackUpdate(264, CHIEF_EDITOR_ID, autoToken.slice(2)));
    expect(bot.answers).toContain(ADMIN_PANEL_STRINGS.en.callbackCapAuto);
    const capJson = await settingsRow('publishing.daily_cap');
    expect(JSON.parse(capJson!).auto).toBe(true);
    // The stored row uses snake_case keys (auto_cap), like the rest of
    // the cap record.
    expect(JSON.parse(capJson!).auto_cap).toBe(AUTO_CAP_FLOOR);
    expect((await auditRows()).filter((row) => row.action === 'settings.cap_changed')).toHaveLength(
      2,
    );
  });

  it('ADR-0092 §7 — the Auto-post toggle flips only auto-posting, never the mode', async () => {
    const bot = createCapturingBotApi();
    const harness = buildReviewHarness({ panelEnabled: true, botApi: bot.client });
    const executor = createDbExecutor(env.DB);
    expect(await readAutoPostEnabled(executor)).toBe(true);
    await harness.ingress.processUpdate(privateMessage(271, OWNER_ID, '/menu'));
    // The Auto-post toggle is the first callback button.
    const toggleToken = bot.sends[0]!.keyboardTokens[0]!;
    await harness.ingress.processUpdate(callbackUpdate(272, OWNER_ID, toggleToken.slice(2)));
    expect(bot.answers).toEqual([ADMIN_PANEL_STRINGS.en.callbackAutoPostOff]);
    expect(await readAutoPostEnabled(executor)).toBe(false);
    // The mode is untouched — the bot stays ON (AI-admin work continues).
    expect((await readPublishingSettings(executor)).mode).toBe('auto');
    // Toggle back on.
    const toggleBack = bot.edits[0]!.keyboardTokens[0]!;
    await harness.ingress.processUpdate(callbackUpdate(273, OWNER_ID, toggleBack.slice(2)));
    expect(bot.answers).toEqual([
      ADMIN_PANEL_STRINGS.en.callbackAutoPostOff,
      ADMIN_PANEL_STRINGS.en.callbackAutoPostOn,
    ]);
    expect(await readAutoPostEnabled(executor)).toBe(true);
    expect((await readPublishingSettings(executor)).mode).toBe('auto');
  });
});

describe('the daily cap: next-day rule, D1 counter, Tehran-midnight reset, P0 bypass', () => {
  it('rejects non-caps at the store boundary (ADR-0097 §5: any positive integer is a cap)', async () => {
    const executor = createDbExecutor(env.DB);
    // Free-form: 5 and 19 are valid caps now — only 0 / negative /
    // fractional values are invalid, and nothing is stored for them.
    expect(await setDailyCap(executor, { cap: 0, actorId: OWNER_ID, nowMs: NOW })).toEqual({
      kind: 'invalid',
    });
    expect(await setDailyCap(executor, { cap: 1.5, actorId: OWNER_ID, nowMs: NOW })).toEqual({
      kind: 'invalid',
    });
    expect(await settingsRow('publishing.daily_cap')).toBeNull();
  });

  it('ADR-0097 §5 — refreshAutoCap returns Infinity in AUTO mode (no recompute, no write)', async () => {
    const executor = createDbExecutor(env.DB);
    // Default record is AUTO: unlimited, and the refresh writes nothing.
    expect(await refreshAutoCap(executor, { nowMs: NOW })).toBe(Number.POSITIVE_INFINITY);
    expect(await settingsRow('publishing.daily_cap')).toBeNull();
    // After a fixed cap is set, the refresh returns today's effective cap.
    const applied = await setDailyCap(executor, { cap: 7, actorId: OWNER_ID, nowMs: NOW });
    expect(applied.kind).toBe('applied');
    expect(await refreshAutoCap(executor, { nowMs: NOW })).toBe(15);
  });

  it('a cap change keeps today’s cap and applies from the next Tehran day', async () => {
    const clock = fixedClock(NOW);
    const harness = buildReviewHarness({ panelEnabled: true });
    const panel = createAdminPanelService({
      executor: harness.executor,
      clock,
      ownerTelegramId: OWNER_ID,
    });
    const capScreen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'cap',
    });
    // ADR-0097 §5 — the default is AUTO (NO LIMIT), so the screen
    // leads with AUTO and today's count shows ∞; the hint tells the
    // admin to type any number with /menu cap <n>.
    expect(capScreen.text).toContain('Cap in force today: AUTO');
    expect(capScreen.text).toContain('Published today: 0 of ∞');
    expect(capScreen.text).toContain('/menu cap 10');
    // ADR-0097 §5 — set the cap through the /menu cap path (no presets
    // anymore): panel.setCap applies 6 from tomorrow.
    const changed = await panel.setCap({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      cap: 6,
    });
    // v2: a mutation re-renders the cap screen in place with the ✅ Saved
    // toast (no cap-specific toast, no bare answer).
    expect(changed.kind).toBe('reply');
    if (changed.kind === 'reply') {
      expect(changed.toast).toBe(ADMIN_PANEL_STRINGS.en.callbackSaved);
      expect(changed.text).toContain('Cap in force today: 15');
      expect(changed.text).toContain('New cap from tomorrow: 6 (2025-10-10)');
    }
    const mainToday = await panel.main({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
    });
    expect(mainToday.text).toContain('Today: 0 of 15');
    expect(mainToday.text).toContain('New cap from tomorrow: 6 (2025-10-10)');
    clock.advance(DAY_MS);
    const mainTomorrow = await panel.main({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
    });
    expect(mainTomorrow.text).toContain('Today: 0 of 6');
    expect(mainTomorrow.text).not.toContain('New cap from tomorrow');
  });

  it('counts publications on D1 and resets at 00:00 Tehran', async () => {
    const executor = createDbExecutor(env.DB);
    expect(await readTodayCounts(executor, { nowMs: NOW })).toEqual({
      tehranDate: TODAY_TEHRAN,
      counted: 0,
      p0Bypass: 0,
      owner: 0,
      published: 0,
    });
    await recordPublication(executor, { isP0: false, nowMs: NOW });
    await recordPublication(executor, { isP0: false, nowMs: NOW });
    await recordPublication(executor, { isP0: true, nowMs: NOW });
    expect(await readTodayCounts(executor, { nowMs: NOW })).toEqual({
      tehranDate: TODAY_TEHRAN,
      counted: 2,
      p0Bypass: 1,
      owner: 0,
      published: 3,
    });
    expect(await readTodayCounts(executor, { nowMs: NOW + DAY_MS })).toEqual({
      tehranDate: TOMORROW_TEHRAN,
      counted: 0,
      p0Bypass: 0,
      owner: 0,
      published: 0,
    });
  });

  it('counts owner-sent inbound posts separately: visible in stats, never consuming the cap', async () => {
    const executor = createDbExecutor(env.DB);
    await recordOwnerPublication(executor, { nowMs: NOW });
    await recordOwnerPublication(executor, { nowMs: NOW });
    const counts = await readTodayCounts(executor, { nowMs: NOW });
    expect(counts).toEqual({
      tehranDate: TODAY_TEHRAN,
      counted: 0,
      p0Bypass: 0,
      owner: 2,
      published: 2,
    });
    // The gate still sees an empty cap: owner posts never consume it.
    const gate = await checkPublishGate(executor, { priority: 'normal', nowMs: NOW });
    expect(gate.decision).toEqual({ allowed: true, bypass: false, p0: false });
    expect(gate.counted).toBe(0);
  });

  it('a FIXED cap binds at 15, a P0 still publishes past it and is marked (AUTO itself never binds)', async () => {
    const executor = createDbExecutor(env.DB);
    // ADR-0097 §5: the default is AUTO (unlimited) — the gate only
    // binds once a fixed cap is set. 15 applies from tomorrow, but
    // today keeps the default fixed fallback (15), so it binds today.
    const applied = await setDailyCap(executor, { cap: 15, actorId: OWNER_ID, nowMs: NOW });
    expect(applied.kind).toBe('applied');
    for (let i = 0; i < DEFAULT_DAILY_CAP; i++) {
      await recordPublication(executor, { isP0: false, nowMs: NOW });
    }
    const atCap = await checkPublishGate(executor, { priority: 'normal', nowMs: NOW });
    expect(atCap.decision).toEqual({ allowed: false, reason: 'cap_reached' });
    expect(atCap.counted).toBe(15);
    expect(atCap.published).toBe(15);
    const p0 = await checkPublishGate(executor, { priority: 'p0', nowMs: NOW });
    expect(p0.decision).toEqual({ allowed: true, bypass: true, p0: true });
    await recordPublication(executor, { isP0: true, nowMs: NOW });
    const after = await readTodayCounts(executor, { nowMs: NOW });
    expect(after).toEqual({
      tehranDate: TODAY_TEHRAN,
      counted: 15,
      p0Bypass: 1,
      owner: 0,
      published: 16,
    });
  });
});

describe('event mode: manual toggle, P0 trigger, mandatory end', () => {
  it('the owner turns event mode on: the cap is lifted while it is active', async () => {
    const clock = fixedClock(NOW);
    const harness = buildReviewHarness({ panelEnabled: true });
    const panel = createAdminPanelService({
      executor: harness.executor,
      clock,
      ownerTelegramId: OWNER_ID,
    });
    const eventScreen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'event',
    });
    expect(eventScreen.text).toContain('Event mode is off.');
    const onToken = (
      eventScreen.buttons![0]![0]! as { readonly callbackData: string }
    ).callbackData.slice(2);
    const turned = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token: onToken,
    });
    // v2: the event toggle re-renders the event screen in place with the
    // ✅ Saved toast.
    expect(turned.kind).toBe('reply');
    if (turned.kind === 'reply') {
      expect(turned.toast).toBe(ADMIN_PANEL_STRINGS.en.callbackSaved);
      expect(turned.text).toContain('Event mode is ON');
    }
    const main = await panel.main({ telegramUserId: OWNER_ID, role: 'owner', uiLanguage: 'en' });
    // v2: the main screen shows the event line ONLY while it is active.
    expect(main.text).toContain('Event is ON — the cap is lifted.');
    const executor = createDbExecutor(env.DB);
    for (let i = 0; i < DEFAULT_DAILY_CAP; i++) {
      await recordPublication(executor, { isP0: false, nowMs: NOW });
    }
    const gate = await checkPublishGate(executor, { priority: 'normal', nowMs: NOW });
    expect(gate.decision).toEqual({ allowed: true, bypass: false, p0: false });
    expect(gate.eventActive).toBe(true);
    expect((await auditRows()).map((row) => row.action)).toContain('settings.event_changed');
  });

  it('auto-offs after 6 hours even with a fresh P0 at hour 5', async () => {
    const clock = fixedClock(NOW);
    const harness = buildReviewHarness({ panelEnabled: true });
    const panel = createAdminPanelService({
      executor: harness.executor,
      clock,
      ownerTelegramId: OWNER_ID,
    });
    expect(await panel.noteP0({ nowMs: NOW })).toEqual({ kind: 'activated' });
    expect((await auditRows()).map((row) => row.action)).toContain('settings.event_auto_triggered');
    // Fresh P0s keep the idle clock restarted, so the event survives to
    // the 6-hour deadline instead of idling off at hour 2 (refreshes land
    // 100 minutes apart — inside the 2-hour idle window).
    clock.advance(100 * 60 * 1000);
    expect(await panel.noteP0({ nowMs: clock.now() })).toEqual({ kind: 'refreshed' });
    clock.advance(100 * 60 * 1000);
    expect(await panel.noteP0({ nowMs: clock.now() })).toEqual({ kind: 'refreshed' });
    clock.advance(100 * 60 * 1000);
    expect(await panel.noteP0({ nowMs: clock.now() })).toEqual({ kind: 'refreshed' });
    clock.advance(HOUR_MS);
    const main = await panel.main({ telegramUserId: OWNER_ID, role: 'owner', uiLanguage: 'en' });
    // v2: the main screen carries NO event line once the event is off.
    expect(main.text).not.toContain('Event is ON');
    const audits = await auditRows();
    const autoOff = audits.find((row) => row.action === 'settings.event_auto_off');
    expect(autoOff).toBeDefined();
    expect(JSON.parse(autoOff!.metadata_json).reason).toBe('timeout');
  });

  it('auto-offs after 2 hours with no fresh P0, and a fresh P0 restarts the idle clock', async () => {
    const clock = fixedClock(NOW);
    const harness = buildReviewHarness({ panelEnabled: true });
    const panel = createAdminPanelService({
      executor: harness.executor,
      clock,
      ownerTelegramId: OWNER_ID,
    });
    const eventScreen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'event',
    });
    const onToken = (
      eventScreen.buttons![0]![0]! as { readonly callbackData: string }
    ).callbackData.slice(2);
    await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token: onToken,
    });
    clock.advance(119 * 60 * 1000);
    const stillOn = await panel.main({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
    });
    expect(stillOn.text).toContain('Event is ON — the cap is lifted.');
    expect(await panel.noteP0({ nowMs: clock.now() })).toEqual({ kind: 'refreshed' });
    clock.advance(119 * 60 * 1000);
    const stillOnAgain = await panel.main({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
    });
    expect(stillOnAgain.text).toContain('Event is ON — the cap is lifted.');
    clock.advance(2 * 60 * 1000);
    const off = await panel.main({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
    });
    expect(off.text).not.toContain('Event is ON');
    const autoOff = (await auditRows()).find((row) => row.action === 'settings.event_auto_off');
    expect(autoOff).toBeDefined();
    expect(JSON.parse(autoOff!.metadata_json).reason).toBe('idle');
  });

  it('the owner turns event mode off by hand before either deadline', async () => {
    const clock = fixedClock(NOW);
    const harness = buildReviewHarness({ panelEnabled: true });
    const panel = createAdminPanelService({
      executor: harness.executor,
      clock,
      ownerTelegramId: OWNER_ID,
    });
    await panel.noteP0({ nowMs: NOW });
    const eventScreen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'event',
    });
    expect(eventScreen.text).toContain('Event mode is ON');
    const offToken = (
      eventScreen.buttons![0]![0]! as { readonly callbackData: string }
    ).callbackData.slice(2);
    const turned = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token: offToken,
    });
    expect(turned.kind).toBe('reply');
    if (turned.kind === 'reply') {
      expect(turned.toast).toBe(ADMIN_PANEL_STRINGS.en.callbackSaved);
      expect(turned.text).toContain('Event mode is off.');
    }
    const settings = await readPublishingSettings(createDbExecutor(env.DB));
    expect(settings.event?.active).toBe(false);
  });
});

describe('paused mode rejects inbound posts (not queued)', () => {
  it('startSession answers “bot is off” and opens no session', async () => {
    const executor = createDbExecutor(env.DB);
    await setPublishMode(executor, { mode: 'paused', actorId: OWNER_ID, nowMs: NOW });
    const { logger } = captureLogger();
    const adminPost = createAdminPostService({
      executor,
      clock: fixedClock(NOW),
      logger,
      config: { livePublishEnabled: false, destination: '@pixellores' },
    });
    const result = await adminPost.startSession({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      updateId: 9001,
    });
    expect(result.kind).toBe('reply');
    if (result.kind === 'reply') {
      expect(result.text).toContain('The bot is off (paused)');
    }
    expect(await sessionCountFor(OWNER_ID)).toBe(0);
  });

  it('capture inside an open session is rejected and saves no draft', async () => {
    const executor = createDbExecutor(env.DB);
    const { logger } = captureLogger();
    const adminPost = createAdminPostService({
      executor,
      clock: fixedClock(NOW),
      logger,
      config: { livePublishEnabled: false, destination: '@pixellores' },
    });
    await adminPost.startSession({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      updateId: 9011,
    });
    expect(await sessionCountFor(OWNER_ID)).toBe(1);
    await setPublishMode(executor, { mode: 'paused', actorId: OWNER_ID, nowMs: NOW });
    const result = await adminPost.capture({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      updateId: 9012,
      kind: 'message',
      text: 'a raw post',
      hasText: true,
      richText: undefined,
      media: undefined,
      richCaption: undefined,
      inMediaGroup: false,
      hasMediaAttachment: false,
    });
    expect(result.kind).toBe('reply');
    if (result.kind === 'reply') {
      expect(result.text).toContain('The bot is off (paused)');
    }
    expect(await adminPostDraftCountFor(OWNER_ID)).toBe(0);
  });

  it('the gate denies even a P0 while paused', async () => {
    const executor = createDbExecutor(env.DB);
    await setPublishMode(executor, { mode: 'paused', actorId: OWNER_ID, nowMs: NOW });
    const gate = await checkPublishGate(executor, { priority: 'p0', nowMs: NOW });
    expect(gate.decision).toEqual({ allowed: false, reason: 'paused' });
    expect(await triggerEventOnP0(executor, { nowMs: NOW })).toEqual({ kind: 'activated' });
    const stillPaused = await checkPublishGate(executor, { priority: 'p0', nowMs: NOW });
    expect(stillPaused.decision).toEqual({ allowed: false, reason: 'paused' });
  });
});

describe('the /menu argument grammar — the ai screen (presence slice)', () => {
  it('parses /menu ai and still rejects unknown screens', () => {
    expect(parseMenuArgument('ai')).toEqual({ kind: 'screen', screen: 'ai' });
    expect(parseMenuArgument('bogus')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('ai cap')).toEqual({ kind: 'invalid' });
    expect(parseMenuArgument('AI')).toEqual({ kind: 'invalid' });
  });
});

describe('the AI & Soul screen (presence + Soul — booleans ONLY)', () => {
  function buildPanel(
    aiPresence?: {
      workersAiBindingPresent: boolean;
      geminiApiKeyPresent: boolean;
      geminiEnabled: boolean;
    },
    featureFlags?: {
      adminPanelEnabled: boolean;
      aiFailoverEnabled: boolean;
      aiImageEnabled: boolean;
      aiGeminiRewriteEnabled: boolean;
      eventRelationEnabled: boolean;
      backupTokenConfigured: boolean;
      adminManageEnabled: boolean;
      inboundEnabled: boolean;
    },
  ) {
    const clock = fixedClock(NOW);
    const harness = buildReviewHarness({ panelEnabled: true });
    const panel = createAdminPanelService({
      executor: harness.executor,
      clock,
      ownerTelegramId: OWNER_ID,
      ...(aiPresence !== undefined ? { aiPresence } : {}),
      ...(featureFlags !== undefined ? { featureFlags } : {}),
    });
    return panel;
  }

  it('renders the provider presence + Soul — presence only, computed at the wiring', async () => {
    const panel = buildPanel({
      workersAiBindingPresent: true,
      geminiApiKeyPresent: true,
      geminiEnabled: false,
    });
    const screen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'ai',
    });
    expect(screen.kind).toBe('reply');
    // The bold title HTML-escapes the ampersand on the wire.
    expect(screen.text).toContain('𝐀𝐈 &amp; 𝐒𝐨𝐮𝐥');
    expect(screen.text).toContain('Workers AI (extraction): present');
    // The Gemini key-presence line is gone by design (ADR-0075 §8): the
    // screen shows the rewrite FLAG instead — and without injected flags
    // it answers "unavailable", never guesses.
    expect(screen.text).toContain('Gemini (rewrite): unavailable');
    expect(screen.text).toContain('Soul is not available in this deployment.');
    // v2 rows: [Reload, View Full] [Test AI] [Back] (ADR-0090: the
    // button is wired now; the label no longer says "not available").
    expect(screen.buttons?.[0]?.[0]?.text).toBe('🔄 Reload');
    expect(screen.buttons?.[0]?.[1]?.text).toBe('👁 View Full');
    expect(screen.buttons?.[1]?.[0]?.text).toBe('🧪 Test AI');
    expect(screen.buttons?.[2]?.[0]?.text).toBe('← Back');
  });

  it('absent pieces render absent/unavailable honestly, and the fa localization holds', async () => {
    const panel = buildPanel({
      workersAiBindingPresent: false,
      geminiApiKeyPresent: false,
      geminiEnabled: true,
    });
    const en = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'ai',
    });
    expect(en.text).toContain('Workers AI (extraction): absent');
    expect(en.text).toContain('Gemini (rewrite): unavailable');
    const fa = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'fa',
      screen: 'ai',
    });
    expect(fa.text).toContain('هوش مصنوعی و سول');
    expect(fa.text).toContain('Workers AI (استخراج): ناموجود');
    expect(fa.text).toContain('جمینای (بازنویسی): در دسترس نیست');
  });

  it('WITHOUT the injected presence the screen answers honestly — never guesses', async () => {
    const panel = buildPanel(undefined);
    const screen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'ai',
    });
    expect(screen.text).toContain('Workers AI (extraction): unavailable');
    expect(screen.text).toContain('Soul is not available in this deployment.');
    expect(screen.text).not.toContain('present');
    // The honest answer is in the lines — the screen still offers
    // Reload + View Full + Test AI + Back.
    expect(screen.buttons?.[0]?.[0]?.text).toBe('🔄 Reload');
    expect(screen.buttons?.[1]?.[0]?.text).toBe('🧪 Test AI');
    expect(screen.buttons?.[2]?.[0]?.text).toBe('← Back');
  });

  it('BOOLEANS ONLY: no secret-shaped material can ride the reply', async () => {
    const panel = buildPanel(
      {
        workersAiBindingPresent: true,
        geminiApiKeyPresent: true,
        geminiEnabled: true,
      },
      {
        adminPanelEnabled: true,
        aiFailoverEnabled: true,
        aiImageEnabled: true,
        aiGeminiRewriteEnabled: true,
        eventRelationEnabled: false,
        backupTokenConfigured: true,
        adminManageEnabled: false,
        inboundEnabled: true,
      },
    );
    const screen = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'ai',
    });
    const text = screen.text;
    // The stable boolean values and nothing else resembling state.
    expect(text).toContain('present');
    expect(text).toContain('ON');
    expect(text).toContain('Image generation: ON');
    expect(text).toContain('Failover: ON · Backup token: configured');
    // Key-material shapes are structurally absent: no assignment, no
    // quoted value, no hex/base64 blob longer than the label itself.
    expect(text).not.toMatch(/[:=]\s*["']?[A-Za-z0-9+/_-]{20,}/);
  });

  it('the back callback re-renders the main screen through a fresh single-use token', async () => {
    const panel = buildPanel({
      workersAiBindingPresent: true,
      geminiApiKeyPresent: false,
      geminiEnabled: false,
    });
    const first = await panel.screen({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      screen: 'ai',
    });
    const backButton = first.buttons?.[2]?.[0];
    const backToken =
      backButton !== undefined && 'callbackData' in backButton
        ? backButton.callbackData.slice(2)
        : '';
    const afterBack = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token: backToken,
    });
    // The Back button shows the MAIN panel (a fresh main-screen reply).
    expect(afterBack.kind).toBe('reply');
    if (afterBack.kind === 'reply') {
      // Phase 62: the dashboard title renders in the Unicode bold font.
      expect(afterBack.text).toContain('𝐏𝐢𝐱𝐞𝐥 — 𝐃𝐚𝐬𝐡𝐛𝐨𝐚𝐫𝐝');
    }
    // A used token cannot ride twice.
    const replay = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token: backToken,
    });
    expect(replay).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackInvalidToken,
    });
  });

  it('viewing stays open to every authorized admin role (dashboard.view)', async () => {
    await seedAdmin(VIEWER_ID, 'viewer');
    const panel = buildPanel({
      workersAiBindingPresent: false,
      geminiApiKeyPresent: true,
      geminiEnabled: false,
    });
    const screen = await panel.screen({
      telegramUserId: VIEWER_ID,
      role: 'viewer',
      uiLanguage: 'en',
      screen: 'ai',
    });
    expect(screen.text).toContain('Workers AI (extraction): absent');
    expect(screen.text).toContain('Soul is not available in this deployment.');
  });
});
