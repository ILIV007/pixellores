import { describe, expect, it } from 'vitest';
import { interpretRunResult } from '../../src/adapters/ai/workers-ai-adapter';
import { settleAutonomousAiNeurons } from '../../src/application/ai/ai-budget-pressure';
import { createRssConnector } from '../../src/connectors/rss';
import { actualWorkersAiNeurons, estimateWorkersAiNeurons } from '../../src/domain/ai/policy';
import {
  DRAFT_MAX_AGE_MS,
  FRESHNESS_MAX_AGE_MS,
  isDraftStale,
} from '../../src/domain/publishing/draft-freshness';
import { msUntilNextBudgetResume, tehranTimeHHMM } from '../../src/shared/time/tehran-day';
import { connectorEffects, createFetchMock } from '../helpers/fetch-mock';

/** ADR-0100 — Dec 13 low output: stale spend, neuron estimate, parking, og re-fetch. */
const MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';
describe('phase69 low-output fix', () => {
  it('draft gate: 47h+ and undated are stale before spend, fresh passes', () => {
    const now = 1_800_000_000_000;
    const gate = (at: number | null) =>
      isDraftStale({
        sourcePublishedAtMs: at,
        claimDatePhrases: [],
        nowMs: now,
        maxAgeMs: DRAFT_MAX_AGE_MS,
      }).stale;
    expect(DRAFT_MAX_AGE_MS).toBe(FRESHNESS_MAX_AGE_MS - 3600e3);
    expect(gate(now - 47.5 * 3600e3)).toBe(true);
    expect(gate(null)).toBe(true);
    expect(gate(now - 3600e3)).toBe(false);
  });
  it('neurons: reported wins, tokens fall back, nothing reported keeps estimate', () => {
    expect(actualWorkersAiNeurons({ modelId: MODEL, usage: { neurons: 10.77 } })).toBe(11);
    expect(
      actualWorkersAiNeurons({ modelId: MODEL, usage: { inputTokens: 1000, outputTokens: 100 } }),
    ).toBe(Math.ceil((1000 * 25608 + 100 * 75147) / 1e6));
    expect(actualWorkersAiNeurons({ modelId: MODEL, usage: {} })).toBeNull();
    const ok = interpretRunResult({
      response: 'x',
      usage: { prompt_tokens: 5, completion_tokens: 3, neurons: 10.77 },
    });
    expect(ok.kind === 'ok' && ok.usage?.neurons).toBe(10.77);
    expect(
      estimateWorkersAiNeurons({ modelId: MODEL, inputChars: 6000, maxOutputTokens: 1024 }),
    ).toBeGreaterThan(100);
  });
  it('settlement writes actual-estimate delta only when usage reported', async () => {
    const runs: unknown[][] = [];
    const executor = {
      run: async (q: { params: unknown[] }) => (runs.push(q.params), { changes: 1 }),
    } as never;
    const base = {
      provider: 'workers-ai' as const,
      modelId: MODEL,
      bucketDate: '2026-12-13',
      neuronEstimate: 150,
      nowMs: 1,
    };
    await settleAutonomousAiNeurons(executor, { ...base, usage: { neurons: 50 } });
    await settleAutonomousAiNeurons(executor, { ...base, usage: undefined });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.[0]).toBe(-100);
  });
  it('budget park resumes 07:00 Tehran next budget day, never 00:05', () => {
    for (const iso of ['2026-12-13T04:30:00Z', '2026-12-13T21:00:00Z', '2026-12-13T20:00:00Z']) {
      const now = Date.parse(iso);
      expect(tehranTimeHHMM(now + msUntilNextBudgetResume(now))).toBe('07:00');
      expect(msUntilNextBudgetResume(now)).toBeGreaterThan(7 * 3600e3 - 1);
    }
  });
  it('rss: second poll of same feed fetches no article pages again', async () => {
    const endpoint = 'https://example.com/feed/';
    const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>x</title><item><title>A</title><link>https://example.com/a</link><guid isPermaLink="false">a</guid><pubDate>Mon, 06 Oct 2025 10:00:00 +0000</pubDate></item></channel></rss>`;
    const feedRes = {
      status: 200,
      headers: { 'content-type': 'application/rss+xml' },
      bodyText: feed,
    };
    const mock = createFetchMock([
      feedRes,
      {
        status: 200,
        bodyText: '<meta property="og:image" content="https://cdn.example.com/a.jpg"/>',
      },
      feedRes,
    ]);
    const input = {
      sourceId: 's',
      config: { endpoint },
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    };
    const first = await createRssConnector().fetch(input as never);
    expect(mock.calls).toHaveLength(2);
    const second = await createRssConnector().fetch({
      ...input,
      state: { etag: null, lastModified: null, cursor: first.cursor },
    } as never);
    expect(second.requestCount).toBe(1);
    expect(mock.calls).toHaveLength(3);
  });
});
