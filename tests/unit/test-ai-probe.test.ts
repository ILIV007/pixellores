import { beforeEach, describe, expect, it } from 'vitest';
import type { DbExecutor, DbQueryMeta, DbRows } from '../../src/adapters/db/db-executor';
import { AI_MODEL_ALLOWLIST_V2 } from '../../src/domain/ai/policy';
import { aiCircuitBreakerSettingsKey } from '../../src/application/ai/ai-circuit-breaker';
import { runTestAiProbe } from '../../src/application/ai/test-ai-probe';
import { createLogger } from '../../src/observability/logger';
import { systemClock } from '../../src/shared/time/clock';

/**
 * ADR-0089 — the Test AI probe over injected fakes: no binding, the
 * ladder walk (primary fails, alternate succeeds), all-fail, and the
 * open breaker (reported WITHOUT calling — the probe never bypasses
 * the guard the pipeline obeys). Fully offline; no native binding,
 * no network, no real D1.
 */

const silentLogger = createLogger({ level: 'error', sink: () => undefined });

/** Minimal fake executor: a `settings` map, nothing else. */
function createFakeExecutor(): DbExecutor & { readonly settings: Map<string, string> } {
  const settings = new Map<string, string>();
  return {
    settings,
    async query<T>(): Promise<DbRows<T>> {
      return { rows: [] as T[], meta: { durationMs: 0, changes: 0 } };
    },
    async first<T>(statement: { sql: string; params?: readonly unknown[] }): Promise<T | null> {
      if (statement.sql.includes('FROM settings')) {
        const valueJson = settings.get(statement.params?.[0] as string);
        return (valueJson === undefined ? null : { value_json: valueJson }) as T | null;
      }
      return null;
    },
    async run(): Promise<DbQueryMeta> {
      return { durationMs: 0, changes: 0 };
    },
    async batch(statements: readonly { sql: string }[]): Promise<readonly DbQueryMeta[]> {
      // Phase 92: the probe pays the neuron ceiling — grant budget batches.
      return statements.map((st) => ({
        durationMs: 0,
        changes: st.sql.includes('budgets') ? 1 : 0,
      }));
    },
  };
}

const WORKERS_AI_MODELS = AI_MODEL_ALLOWLIST_V2.filter((model) => model.provider === 'workers-ai');

describe('Test AI probe', () => {
  let executor: ReturnType<typeof createFakeExecutor>;

  beforeEach(() => {
    executor = createFakeExecutor();
  });

  it('reports no_provider without an AI binding', async () => {
    const result = await runTestAiProbe({
      executor,
      clock: systemClock,
      logger: silentLogger,
    });
    expect(result).toEqual({ kind: 'test_failed', reason: 'no_provider' });
  });

  it('succeeds on the first Workers AI candidate', async () => {
    const seen: string[] = [];
    const binding = {
      run: async (model: string) => {
        seen.push(model);
        return { response: 'OK', usage: { prompt_tokens: 5, completion_tokens: 1 } };
      },
    } as unknown as Ai;
    const result = await runTestAiProbe({
      executor,
      aiBinding: binding,
      clock: systemClock,
      logger: silentLogger,
    });
    expect(result).toMatchObject({
      kind: 'test_ok',
      provider: 'workers-ai',
      modelId: WORKERS_AI_MODELS[0]?.modelId,
    });
    expect(seen).toEqual([WORKERS_AI_MODELS[0]?.modelId]);
  });

  it('walks the ladder when the primary fails', async () => {
    const seen: string[] = [];
    const binding = {
      run: async (model: string) => {
        seen.push(model);
        if (seen.length === 1) {
          throw new Error('model not found');
        }
        return { response: 'OK' };
      },
    } as unknown as Ai;
    const result = await runTestAiProbe({
      executor,
      aiBinding: binding,
      clock: systemClock,
      logger: silentLogger,
    });
    expect(result).toMatchObject({
      kind: 'test_ok',
      provider: 'workers-ai',
      modelId: WORKERS_AI_MODELS[1]?.modelId,
    });
    expect(seen).toHaveLength(2);
  });

  it('reports the last failure reason when every candidate fails', async () => {
    const binding = {
      run: async () => {
        throw new Error('model not found');
      },
    } as unknown as Ai;
    const result = await runTestAiProbe({
      executor,
      aiBinding: binding,
      clock: systemClock,
      logger: silentLogger,
    });
    expect(result).toEqual({ kind: 'test_failed', reason: 'model_unavailable' });
  });

  it('reports breaker_open without calling when the breaker is open', async () => {
    let calls = 0;
    const binding = {
      run: async () => {
        calls += 1;
        return { response: 'OK' };
      },
    } as unknown as Ai;
    // Opened just now: the 15-minute cooldown has not elapsed, so
    // the breaker still denies.
    const openedAtMs = Date.now();
    executor.settings.set(
      aiCircuitBreakerSettingsKey('workers-ai'),
      JSON.stringify({
        state: 'open',
        consecutive_failures: 5,
        opened_at_ms: openedAtMs,
        updated_at_ms: openedAtMs,
      }),
    );
    const result = await runTestAiProbe({
      executor,
      aiBinding: binding,
      clock: systemClock,
      logger: silentLogger,
    });
    expect(result).toEqual({ kind: 'test_failed', reason: 'breaker_open' });
    expect(calls).toBe(0);
  });
});
