import { describe, expect, it } from 'vitest';
import { interpretRunResult } from '../../src/adapters/ai/workers-ai-adapter';
import { createAiDraftService } from '../../src/application/ai/draft-service';
import { AI_MODEL_ALLOWLIST_V2 } from '../../src/domain/ai/policy';
import type { AiCallOutcome } from '../../src/domain/ai/types';
import { htmlToText } from '../../src/application/editorial/exa-enrichment';
import { createLogger } from '../../src/observability/logger';

/** ADR-0106 — deprecated 8B ID burned 0 tokens but kept its pre-charge. */
const VALID = JSON.stringify({
  headlineFa: 'تیتر',
  summaryFa: 'خلاصه',
  claims: [{ text: 'ادعا', evidenceIds: ['ev-1'] }],
});

async function run(outcomes: AiCallOutcome[]) {
  const deltas: number[] = [];
  const queue = [...outcomes];
  const executor = {
    query: async () => ({ rows: [], meta: { durationMs: 0, changes: 0 } }),
    first: async () => null,
    run: async (q: { sql: string; params: unknown[] }) => {
      if (q.sql.includes('input_tokens = MAX(0, input_tokens + ?)')) {
        deltas.push(q.params[0] as number);
      }
      return { durationMs: 0, changes: 1 };
    },
    batch: async (s: readonly unknown[]) => s.map(() => ({ durationMs: 0, changes: 1 })),
  } as never;
  const service = createAiDraftService({
    executor,
    ports: {
      'workers-ai': {
        provider: 'workers-ai',
        complete: async () => queue.shift()!,
      } as never,
    },
    clock: { now: () => 1_797_000_000_000 },
    logger: createLogger({ level: 'error', sink: () => undefined }),
    config: {
      aiEnabled: true,
      geminiEnabled: false,
      workersAiBindingPresent: true,
      geminiApiKeyPresent: false,
    },
  });
  const outcome = await service.generateNewsDraft({
    taskType: 'news_draft',
    locale: 'fa',
    evidence: [{ id: 'ev-1', text: 'متن شاهد' }],
  });
  return { outcome, deltas };
}

describe('phase75 neuron settlement', () => {
  it('active -fast 8B ID, never the deprecated one', () => {
    const ids = AI_MODEL_ALLOWLIST_V2.map((m) => m.modelId);
    expect(ids).toContain('@cf/meta/llama-3.1-8b-instruct-fast');
    expect(ids).not.toContain('@cf/meta/llama-3.1-8b-instruct');
  });
  it('model_unavailable releases the whole pre-charge exactly once', async () => {
    const { outcome, deltas } = await run([
      { kind: 'model_unavailable' },
      { kind: 'ok', rawText: VALID },
    ]);
    expect(outcome.kind).toBe('draft');
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toBeLessThan(0);
  });
  it('deadline keeps the conservative charge (call may have computed)', async () => {
    const { deltas } = await run([{ kind: 'deadline_exceeded' }, { kind: 'ok', rawText: VALID }]);
    expect(deltas).toEqual([]);
  });
  it('empty answer carries reported use; transient settles to actual', async () => {
    const empty = interpretRunResult({
      choices: [{ message: { content: '' } }],
      usage: { prompt_tokens: 100, completion_tokens: 50, neurons: 7 },
    });
    expect(empty).toMatchObject({ kind: 'transient', usage: { neurons: 7 } });
    const { deltas } = await run([empty, { kind: 'ok', rawText: VALID }]);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toBeLessThan(0);
  });
  it('direct fetch keeps article body, drops sidebar rumour boilerplate', () => {
    const text = htmlToText(
      '<nav>Home</nav><aside>Fortnite rumour headline</aside><article><h1>Patch</h1><p>Real update facts.</p></article><footer>rumour</footer>',
    );
    expect(text).toContain('Real update facts');
    expect(text).not.toContain('rumour');
  });
});
