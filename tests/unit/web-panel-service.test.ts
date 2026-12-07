import { describe, expect, it } from 'vitest';
import type { DbExecutor, DbQueryMeta, DbRows } from '../../src/adapters/db/db-executor';
import {
  createWebPanelService,
  type WebPanelService,
} from '../../src/application/web-panel/web-panel-service';
import type { PublicationScheduler } from '../../src/application/publishing/scheduler';
import type { BridgeTickReport } from '../../src/application/publishing/bridge-tick';
import { createLogger } from '../../src/observability/logger';
import { fixedClock } from '../../src/shared/time/clock';
import type { AdminRole } from '../../src/admin/roles';

/**
 * ADR-0089 — the web-panel engine actions over injected fakes: Send
 * Now through the (fake) publisher, the Manual trigger's full
 * approve → enqueue → publishOne → PM-report composition, Force tick
 * through the (fake) shared bridge tick, and Test AI through the
 * (fake) probe. Fully offline; no Bot API, no Workers AI, no real D1.
 * The honest-failure paths against the real handler live in
 * tests/integration/web-panel.test.ts.
 */

const NOW = 1_700_000_000_000;
const OWNER_ID = 2000000001;
const silentLogger = createLogger({ level: 'error', sink: () => undefined });

const DRAFT_DOCUMENT = JSON.stringify({
  headlineFa: 'Test headline',
  summaryFa: 'Test summary.',
  sourceReport: {
    sourceItemId: 'item-1',
    sourceName: 'Gematsu',
    stance: 'mentions',
    excerptText: 'The excerpt.',
    truncated: false,
  },
  modelClaims: [{ text: 'A test claim.', evidenceIds: [], status: 'unverified' }],
});

const DRAFT_ROW = {
  id: 'draft-1',
  story_id: 'story-1',
  document_json: DRAFT_DOCUMENT,
  created_at: NOW,
};

function publicationRow(status: string, id = 'pub-1'): Record<string, unknown> {
  return {
    id,
    story_id: 'story-1',
    draft_id: 'draft-1',
    status,
    priority: 80,
    approval_mode: 'auto',
    scheduled_at: null,
    run_after: NOW,
    claimed_at: null,
    lease_until: null,
    published_at: null,
    attempts: 0,
    max_attempts: 3,
    idempotency_key: 'key-1',
    created_at: NOW,
    updated_at: NOW,
  };
}

/**
 * Fragment-matching fake executor: the service's store calls are
 * distinguished by their stable SQL fragments (the same technique
 * the AI unit tests use). Unmatched reads return empty/null; every
 * write reports one changed row (the approve fence fires, the audit
 * and outbox inserts land).
 */
interface FakeExecutor extends DbExecutor {
  readonly publication: Record<string, unknown> | null;
  readonly draft: typeof DRAFT_ROW | null;
  readonly draftStatus: string;
  readonly runs: string[];
}

function createFakeExecutor(seed: {
  publication?: Record<string, unknown> | null;
  draft?: typeof DRAFT_ROW | null;
  draftStatus?: string;
  mode?: string;
}): FakeExecutor {
  const state: FakeExecutor = {
    publication: seed.publication ?? null,
    draft: seed.draft ?? null,
    draftStatus: seed.draftStatus ?? 'approved',
    runs: [],
    async query<T>(statement: { sql: string }): Promise<DbRows<T>> {
      const sql = statement.sql;
      if (sql.includes('FROM settings')) {
        return {
          rows: [
            { key: 'publishing.mode', value_json: JSON.stringify({ mode: seed.mode ?? 'auto' }) },
            { key: 'publishing.daily_cap', value_json: JSON.stringify({ cap: 6 }) },
          ] as T[],
          meta: { durationMs: 0, changes: 0 },
        };
      }
      if (sql.includes('FROM publication_messages')) {
        return {
          rows: [{ message_id: 99 }] as T[],
          meta: { durationMs: 0, changes: 0 },
        };
      }
      if (sql.includes('FROM drafts') && sql.includes("status = 'ready'")) {
        return {
          rows: (state.draft === null ? [] : [state.draft]) as T[],
          meta: { durationMs: 0, changes: 0 },
        };
      }
      return { rows: [] as T[], meta: { durationMs: 0, changes: 0 } };
    },
    async first<T>(statement: { sql: string }): Promise<T | null> {
      const sql = statement.sql;
      if (sql.includes('FROM publications WHERE id = ?')) {
        return (state.publication ?? null) as T | null;
      }
      if (sql.includes('FROM drafts d')) {
        return (state.draft ?? null) as T | null;
      }
      if (sql.includes('SELECT id, story_id, status FROM drafts WHERE id = ?')) {
        return state.draft === null
          ? null
          : ({
              id: state.draft.id,
              story_id: state.draft.story_id,
              status: state.draftStatus,
            } as T);
      }
      if (sql.includes('SELECT status FROM drafts WHERE id = ?')) {
        return state.draft === null ? null : ({ status: 'ready' } as T);
      }
      // ADR-0094 — findDraftById (the rich report's draft read) selects
      // the full row; after the narrower draft lookups above.
      if (sql.includes('FROM drafts WHERE id = ?')) {
        return (state.draft ?? null) as T | null;
      }
      return null;
    },
    async run(statement: { sql: string }): Promise<DbQueryMeta> {
      state.runs.push(statement.sql);
      return { durationMs: 0, changes: 1 };
    },
    async batch(statements: readonly { sql: string }[]): Promise<readonly DbQueryMeta[]> {
      return statements.map(() => ({ durationMs: 0, changes: 0 }));
    },
  };
  return state;
}

function createFakePublisher(outcome: string, channelMessageId?: number): PublicationScheduler {
  return {
    publishOne: async () => ({
      detail: { publicationId: 'pub-1', draftId: 'draft-1', outcome },
      channelMessageId,
    }),
  } as unknown as PublicationScheduler;
}

function baseService(input: {
  executor: DbExecutor;
  publisher?: PublicationScheduler;
  bridgeTick?: (deps: unknown) => Promise<BridgeTickReport>;
  testAi?: (
    deps: unknown,
  ) => Promise<
    | { kind: 'test_ok'; provider: 'workers-ai'; modelId: string; latencyMs: number }
    | { kind: 'test_failed'; reason: 'transient' }
  >;
  botApi?: unknown;
}): WebPanelService {
  return createWebPanelService({
    executor: input.executor,
    clock: fixedClock(NOW),
    channelChatId: '@pixellores',
    transport: {} as never,
    ownerTelegramId: OWNER_ID,
    adminManageEnabled: false,
    aiFlags: {
      aiEnabled: true,
      geminiEnabled: false,
      imageEnabled: false,
      failoverEnabled: false,
      geminiRewriteEnabled: false,
      eventRelationEnabled: false,
    },
    buildInfo: { version: '1.61.0-test', commit: 'test', schema: 14 },
    logger: silentLogger,
    panelEnabled: true,
    publisher: input.publisher,
    bridgeTick: input.bridgeTick as never,
    testAi: input.testAi as never,
    botApi: input.botApi as never,
  });
}

describe('web panel engine actions (ADR-0089)', () => {
  it('Send Now publishes through the scheduler and reports the message id', async () => {
    const executor = createFakeExecutor({ publication: publicationRow('pending') });
    const publisher = createFakePublisher('sent', 99);
    const service = baseService({ executor, publisher });
    const result = await service.sendNow({
      telegramUserId: OWNER_ID,
      role: 'owner' as AdminRole,
      publicationId: 'pub-1',
    });
    expect(result).toEqual({ kind: 'published', channelMessageId: 99 });
  });

  it('Send Now maps a deferred-policy outcome to cap_reached', async () => {
    const executor = createFakeExecutor({ publication: publicationRow('pending') });
    const service = baseService({
      executor,
      publisher: createFakePublisher('deferred_policy'),
    });
    const result = await service.sendNow({
      telegramUserId: OWNER_ID,
      role: 'owner' as AdminRole,
      publicationId: 'pub-1',
    });
    expect(result).toEqual({ kind: 'cap_reached' });
  });

  it('Send Now refuses an already-processed publication without calling the publisher', async () => {
    const executor = createFakeExecutor({ publication: publicationRow('published') });
    let calls = 0;
    const publisher = {
      publishOne: async () => {
        calls += 1;
        return { detail: { publicationId: 'pub-1', draftId: 'draft-1', outcome: 'sent' } };
      },
    } as unknown as PublicationScheduler;
    const service = baseService({ executor, publisher });
    const result = await service.sendNow({
      telegramUserId: OWNER_ID,
      role: 'owner' as AdminRole,
      publicationId: 'pub-1',
    });
    expect(result).toEqual({ kind: 'already_processed' });
    expect(calls).toBe(0);
  });

  it('Send Now answers not_found and transport_unavailable honestly', async () => {
    const missing = baseService({
      executor: createFakeExecutor({}),
      publisher: createFakePublisher('sent', 1),
    });
    expect(
      await missing.sendNow({
        telegramUserId: OWNER_ID,
        role: 'owner' as AdminRole,
        publicationId: 'pub-1',
      }),
    ).toEqual({ kind: 'not_found' });

    const noTransport = baseService({
      executor: createFakeExecutor({ publication: publicationRow('pending') }),
    });
    expect(
      await noTransport.sendNow({
        telegramUserId: OWNER_ID,
        role: 'owner' as AdminRole,
        publicationId: 'pub-1',
      }),
    ).toEqual({ kind: 'transport_unavailable' });
  });

  it('Send Now denies a role without publication.publish', async () => {
    const service = baseService({
      executor: createFakeExecutor({ publication: publicationRow('pending') }),
      publisher: createFakePublisher('sent', 1),
    });
    expect(
      await service.sendNow({
        telegramUserId: 2000000004,
        role: 'reviewer' as AdminRole,
        publicationId: 'pub-1',
      }),
    ).toEqual({ kind: 'denied' });
  });

  it('Manual trigger (By Provider) approves, enqueues, publishes, and reports to the owner PV', async () => {
    const executor = createFakeExecutor({
      draft: DRAFT_ROW,
      // The fake publisher never writes the row, so the report's
      // source of truth (the published publication row) is seeded
      // directly — exactly what a real publishOne leaves behind.
      publication: publicationRow('published', 'pub:manual:draft-1'),
    });
    const richBlocks: unknown[] = [];
    const botApi = {
      sendRichMessageBlocks: async (input: unknown) => {
        richBlocks.push(input);
        return { messageId: 7 };
      },
      sendMessageRich: async (input: unknown) => {
        richBlocks.push(input);
        return { messageId: 7 };
      },
    };
    const service = baseService({
      executor,
      publisher: createFakePublisher('sent', 99),
      botApi,
    });
    const result = await service.manualProvider({
      telegramUserId: OWNER_ID,
      role: 'owner' as AdminRole,
      sourceId: 'gematsu_news',
    });
    expect(result).toEqual({
      kind: 'published',
      channelMessageId: 99,
      publicationId: 'pub:manual:draft-1',
      // No provider row and no attributed source: the bot's own
      // fallback — the report still names the publish, never a lie.
      sourceName: '—',
    });
    // ADR-0094 — the manual report is the SAME rich `✅ Published`
    // report the tick sends (headline + post link + details), not the
    // old plain `MANUAL PUBLISH` line.
    expect(richBlocks).toHaveLength(1);
    const flat = JSON.stringify(richBlocks[0]);
    expect(flat).toContain('✅ Published');
    expect(flat).toContain('Test headline');
    expect(flat).toContain('https://t.me/pixellores/99');
    expect(flat).toContain('Manual');
    // The fake's partial cap row parses as the default cap record:
    // AUTO is now unlimited, so the report shows ∞, not the bare 6
    // the row carries.
    expect(flat).toContain('0 / ∞');
  });

  it('Manual trigger answers no-items / no-drafts honestly', async () => {
    const empty = baseService({ executor: createFakeExecutor({}) });
    expect(
      await empty.manualProvider({
        telegramUserId: OWNER_ID,
        role: 'owner' as AdminRole,
        sourceId: 'gematsu_news',
      }),
    ).toEqual({ kind: 'manual_no_items' });
    expect(
      await empty.manualCategory({
        telegramUserId: OWNER_ID,
        role: 'owner' as AdminRole,
        category: 'news',
      }),
    ).toEqual({ kind: 'manual_no_drafts' });
    expect(
      await empty.manualDryRun({ telegramUserId: OWNER_ID, role: 'owner' as AdminRole }),
    ).toEqual({ kind: 'manual_no_drafts' });
  });

  it('Force tick returns the shared bridge-tick report and maps a throw to tick_failed', async () => {
    const report: BridgeTickReport = {
      skippedDestination: false,
      bridged: 1,
      enqueued: 1,
      readySent: 1,
      gateEnabled: true,
      decisionOnly: false,
      misconfigured: false,
      dueCount: 1,
      processed: 1,
      published: 1,
    };
    const seen: unknown[] = [];
    const ok = baseService({
      executor: createFakeExecutor({}),
      bridgeTick: async (deps: unknown) => {
        seen.push(deps);
        return report;
      },
    });
    expect(await ok.forceTick({ telegramUserId: OWNER_ID, role: 'owner' as AdminRole })).toEqual({
      kind: 'tick_done',
      bridged: 1,
      enqueued: 1,
      readySent: 1,
      published: 1,
      gateEnabled: true,
    });
    expect((seen[0] as { source: string }).source).toBe('web-panel');

    const failing = baseService({
      executor: createFakeExecutor({}),
      bridgeTick: async () => {
        throw new Error('tick down');
      },
    });
    expect(
      await failing.forceTick({ telegramUserId: OWNER_ID, role: 'owner' as AdminRole }),
    ).toEqual({ kind: 'tick_failed' });
  });

  it('Test AI returns the injected probe outcome unmapped', async () => {
    const service = baseService({
      executor: createFakeExecutor({}),
      testAi: async () => ({
        kind: 'test_ok' as const,
        provider: 'workers-ai' as const,
        modelId: '@cf/google/gemma-4-26b-a4b-it',
        latencyMs: 42,
      }),
    });
    expect(await service.testAi({ telegramUserId: OWNER_ID, role: 'owner' as AdminRole })).toEqual({
      kind: 'test_ok',
      provider: 'workers-ai',
      modelId: '@cf/google/gemma-4-26b-a4b-it',
      latencyMs: 42,
    });
  });

  it('Test AI denies a role without publication.publish', async () => {
    const service = baseService({
      executor: createFakeExecutor({}),
      testAi: async () => ({
        kind: 'test_ok' as const,
        provider: 'workers-ai' as const,
        modelId: '@cf/google/gemma-4-26b-a4b-it',
        latencyMs: 42,
      }),
    });
    expect(
      await service.testAi({ telegramUserId: 2000000004, role: 'reviewer' as AdminRole }),
    ).toEqual({ kind: 'denied' });
  });
});

describe('web approveDraft paused alignment (ADR-0090)', () => {
  it('refuses in paused mode without transitioning the draft or enqueueing', async () => {
    const executor = createFakeExecutor({ draft: DRAFT_ROW, draftStatus: 'ready', mode: 'paused' });
    const service = baseService({ executor });
    const result = await service.approveDraft({
      telegramUserId: OWNER_ID,
      role: 'owner' as AdminRole,
      draftId: 'draft-1',
    });
    expect(result).toEqual({ kind: 'paused' });
    // No write ran at all — the transition and the enqueue never started.
    expect(executor.runs).toEqual([]);
  });
});
