import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';

import { applyMigrations } from '../helpers/migrations';
import { seedAdmin } from '../helpers/review-test-fixtures';
import { createDbExecutor } from '../../src/adapters/db/db-executor';
import { fixedClock } from '../../src/shared/time/clock';
import { createLogger } from '../../src/observability/logger';
import { createAdminPanelService } from '../../src/application/admin-panel/admin-panel-service';
import {
  ADMIN_PANEL_TOKEN_ACTIONS,
  mintPanelToken,
} from '../../src/application/admin-panel/panel-tokens';
import { ADMIN_PANEL_STRINGS } from '../../src/admin/panel-strings';
import type {
  BridgeTickDeps,
  BridgeTickReport,
} from '../../src/application/publishing/bridge-tick';
import type { TestAiProbeDeps, TestAiProbeResult } from '../../src/application/ai/test-ai-probe';
import type { AdminRole } from '../../src/admin/roles';

/**
 * ADR-0090 — the bot panel's Force tick / Test AI over the PR #59
 * seams, through the real dispatch (minted token → handleCallback)
 * over REAL workerd D1. The ONLY artificial pieces are the injected
 * mock seams (no Bot API call, no Workers AI call, no real tick).
 */

const db: D1Database = env.DB;
const NOW = 1_770_000_000_000;
const OWNER_ID = 126679582;
const REVIEWER_ID = 126679599;
const DESTINATION = '@pixellores';

function silentLogger() {
  return createLogger({ level: 'error', sink: () => {} });
}

const TICK_REPORT: BridgeTickReport = {
  skippedDestination: false,
  bridged: 3,
  enqueued: 2,
  readySent: 1,
  gateEnabled: true,
  decisionOnly: false,
  misconfigured: false,
  dueCount: 2,
  processed: 2,
  published: 1,
};

function buildPanel(input: {
  readonly tick?: (deps: BridgeTickDeps) => Promise<BridgeTickReport>;
  readonly probe?: (deps: TestAiProbeDeps) => Promise<TestAiProbeResult>;
  readonly botApi?: unknown;
  readonly aiBinding?: unknown;
  /** null = omit the destination entirely (the no-destination path). */
  readonly destination?: string | null;
}) {
  const executor = createDbExecutor(db);
  return createAdminPanelService({
    executor,
    clock: fixedClock(NOW),
    ownerTelegramId: OWNER_ID,
    publishDestination: input.destination === null ? undefined : (input.destination ?? DESTINATION),
    logger: silentLogger(),
    botApi: input.botApi as never,
    aiBinding: input.aiBinding as never,
    rewriteEnabled: false,
    bridgeTick: input.tick as never,
    testAi: input.probe as never,
  });
}

async function tap(
  panel: ReturnType<typeof buildPanel>,
  input: {
    readonly telegramUserId: number;
    readonly role: AdminRole;
    readonly action: string;
    readonly op: string;
  },
) {
  const executor = createDbExecutor(db);
  const token = await mintPanelToken(executor, OWNER_ID, {
    telegramUserId: input.telegramUserId,
    action: input.action,
    payload: { op: input.op },
    targetId: input.op,
    nowMs: NOW,
  });
  return panel.handleCallback({
    telegramUserId: input.telegramUserId,
    role: input.role,
    uiLanguage: 'en',
    token,
  });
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
  // The token mint FK-targets the admins table; the owner row is
  // created by mintPanelToken itself (ensureOwnerRow), the reviewer
  // row must be seeded here.
  await seedAdmin(REVIEWER_ID, 'reviewer');
});

describe('bot Force tick (ADR-0090)', () => {
  it('runs the injected tick with source bot-panel and re-renders Schedule with the counts toast', async () => {
    let calls = 0;
    let seenSource: string | undefined;
    const panel = buildPanel({
      botApi: {},
      tick: async (deps) => {
        calls += 1;
        seenSource = deps.source;
        return TICK_REPORT;
      },
    });
    const result = await tap(panel, {
      telegramUserId: OWNER_ID,
      role: 'owner',
      action: ADMIN_PANEL_TOKEN_ACTIONS.forceTick,
      op: 'force_tick',
    });
    expect(calls).toBe(1);
    expect(seenSource).toBe('bot-panel');
    expect(result.kind).toBe('reply');
    if (result.kind !== 'reply') return;
    expect(result.toast).toBe('✅ Tick done · 3 bridged · 2 queued · 1 published');
    expect(result.text).toContain('📅 𝐒𝐜𝐡𝐞𝐝𝐮𝐥𝐞');
  });

  it('refuses a reviewer without calling the tick', async () => {
    let calls = 0;
    const panel = buildPanel({
      botApi: {},
      tick: async () => {
        calls += 1;
        return TICK_REPORT;
      },
    });
    const result = await tap(panel, {
      telegramUserId: REVIEWER_ID,
      role: 'reviewer',
      action: ADMIN_PANEL_TOKEN_ACTIONS.forceTick,
      op: 'force_tick',
    });
    expect(calls).toBe(0);
    expect(result).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackPermissionDenied,
    });
  });

  it('answers honestly unavailable without a Bot API client (no tick call)', async () => {
    let calls = 0;
    const panel = buildPanel({
      tick: async () => {
        calls += 1;
        return TICK_REPORT;
      },
    });
    const result = await tap(panel, {
      telegramUserId: OWNER_ID,
      role: 'owner',
      action: ADMIN_PANEL_TOKEN_ACTIONS.forceTick,
      op: 'force_tick',
    });
    expect(calls).toBe(0);
    expect(result).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackForceTickUnavailable,
    });
  });

  it('answers no-destination without a publish destination (no tick call)', async () => {
    let calls = 0;
    const panel = buildPanel({
      botApi: {},
      destination: null,
      tick: async () => {
        calls += 1;
        return TICK_REPORT;
      },
    });
    const result = await tap(panel, {
      telegramUserId: OWNER_ID,
      role: 'owner',
      action: ADMIN_PANEL_TOKEN_ACTIONS.forceTick,
      op: 'force_tick',
    });
    expect(calls).toBe(0);
    expect(result).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackNoDestination,
    });
  });
});

describe('bot Test AI (ADR-0090)', () => {
  it('re-renders the AI screen with the model + latency toast on probe ok', async () => {
    let calls = 0;
    const panel = buildPanel({
      aiBinding: {},
      probe: async () => {
        calls += 1;
        return {
          kind: 'test_ok',
          provider: 'workers-ai',
          modelId: '@cf/meta/llama-3.1-8b-instruct-fast',
          latencyMs: 123,
        };
      },
    });
    const result = await tap(panel, {
      telegramUserId: OWNER_ID,
      role: 'owner',
      action: ADMIN_PANEL_TOKEN_ACTIONS.testAi,
      op: 'test_ai',
    });
    expect(calls).toBe(1);
    expect(result.kind).toBe('reply');
    if (result.kind !== 'reply') return;
    expect(result.toast).toBe('✅ AI OK — @cf/meta/llama-3.1-8b-instruct-fast (123ms)');
    expect(result.text).toContain('Soul');
  });

  it('re-renders the AI screen with the reason toast on probe failure', async () => {
    const panel = buildPanel({
      aiBinding: {},
      probe: async () => ({ kind: 'test_failed', reason: 'breaker_open' }),
    });
    const result = await tap(panel, {
      telegramUserId: OWNER_ID,
      role: 'owner',
      action: ADMIN_PANEL_TOKEN_ACTIONS.testAi,
      op: 'test_ai',
    });
    expect(result.kind).toBe('reply');
    if (result.kind !== 'reply') return;
    expect(result.toast).toBe('⚠️ AI failed — AI breaker open');
  });

  it('refuses a reviewer without calling the probe', async () => {
    let calls = 0;
    const panel = buildPanel({
      aiBinding: {},
      probe: async () => {
        calls += 1;
        return { kind: 'test_failed', reason: 'transient' };
      },
    });
    const result = await tap(panel, {
      telegramUserId: REVIEWER_ID,
      role: 'reviewer',
      action: ADMIN_PANEL_TOKEN_ACTIONS.testAi,
      op: 'test_ai',
    });
    expect(calls).toBe(0);
    expect(result).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackPermissionDenied,
    });
  });

  it('answers honestly unavailable without an AI binding (no probe call)', async () => {
    let calls = 0;
    const panel = buildPanel({
      probe: async () => {
        calls += 1;
        return { kind: 'test_failed', reason: 'transient' };
      },
    });
    const result = await tap(panel, {
      telegramUserId: OWNER_ID,
      role: 'owner',
      action: ADMIN_PANEL_TOKEN_ACTIONS.testAi,
      op: 'test_ai',
    });
    expect(calls).toBe(0);
    expect(result).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackTestAiUnavailable,
    });
  });
});

describe('test_all_sources stays disabled (ADR-0090 out of scope)', () => {
  it('still answers not available', async () => {
    const panel = buildPanel({ botApi: {}, aiBinding: {} });
    const executor = createDbExecutor(db);
    const token = await mintPanelToken(executor, OWNER_ID, {
      telegramUserId: OWNER_ID,
      action: ADMIN_PANEL_TOKEN_ACTIONS.testAllSources,
      payload: { op: 'test_all_sources' },
      targetId: 'test_all_sources',
      nowMs: NOW,
    });
    const result = await panel.handleCallback({
      telegramUserId: OWNER_ID,
      role: 'owner',
      uiLanguage: 'en',
      token,
    });
    expect(result).toEqual({
      kind: 'answer',
      callbackText: ADMIN_PANEL_STRINGS.en.callbackForceTickUnavailable,
    });
  });
});
