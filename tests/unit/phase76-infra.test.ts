import { describe, expect, it } from 'vitest';
import { pollLastError } from '../../src/application/ingestion/poll-handler';
import { createAiDraftService } from '../../src/application/ai/draft-service';
import { createRssConnector } from '../../src/connectors/rss';
import { parseAiSemanticDraftJson } from '../../src/domain/ai/schema';
import type { AiCallOutcome } from '../../src/domain/ai/types';
import { ADDITIONAL_REGISTRY_SOURCES } from '../../src/domain/source/additional-sources';
import { createLogger } from '../../src/observability/logger';
import { pacedBudgetCeiling } from '../../src/application/ai/ai-budget-pressure';
import { connectorEffects, createFetchMock } from '../helpers/fetch-mock';

/** Phase 76 (provider/model half): Nintendo Life status honesty + 8B repair. */

const FAILED = {
  status: 'failed' as const,
  items: [],
  cursor: null,
  etag: null,
  lastModified: null,
  retryAfterSeconds: null,
  requestCount: 1,
  malformedCount: 0,
  failureReason: 'http_status_error' as const,
};

async function rss(responses: Parameters<typeof createFetchMock>[0], config = {}) {
  const mock = createFetchMock(responses);
  return createRssConnector().fetch({
    sourceId: 'nintendo_life_news',
    config: { endpoint: 'https://www.nintendolife.com/feeds/news', ...config },
    state: { etag: null, lastModified: null, cursor: null },
    effects: connectorEffects(mock.fetchFn),
  });
}

describe('phase76 poll failure detail', () => {
  it('registry uses the official Nintendo Life news feed', () => {
    expect(ADDITIONAL_REGISTRY_SOURCES.find((s) => s.id === 'nintendo_life_news')?.endpoint).toBe(
      'https://www.nintendolife.com/feeds/news',
    );
  });

  it('RSS keeps the numeric status, transport reason, and 429', async () => {
    expect(await rss([{ status: 403 }])).toMatchObject({
      failureReason: 'http_status_error',
      failureHttpStatus: 403,
    });
    expect(await rss([{ failReason: 'network_error' }])).toMatchObject({
      failureReason: 'http_status_error',
      failureTransportReason: 'network_error',
    });
    expect(await rss([{ status: 429, headers: { 'retry-after': '60' } }])).toMatchObject({
      status: 'rate_limited',
      failureHttpStatus: 429,
    });
  });

  it('a later failure never inherits an earlier status', async () => {
    const result = await rss(
      [{ status: 403 }, { status: 200, headers: { 'content-type': 'text/html' } }],
      { endpoint: undefined, endpointTemplates: ['https://a.example/f', 'https://b.example/f'] },
    );
    expect(result.failureReason).toBe('unexpected_content_type');
    expect(result.failureHttpStatus).toBeUndefined();
  });

  it('pollLastError bounds the suffix and drops anything unsafe', () => {
    expect(pollLastError({ ...FAILED, failureHttpStatus: 403 })).toBe('http_status_error:403');
    expect(pollLastError({ ...FAILED, failureTransportReason: 'network_error' })).toBe(
      'http_status_error:network_error',
    );
    expect(
      pollLastError({
        ...FAILED,
        failureHttpStatus: 306,
        failureTransportReason: 'redirect_status_not_followable',
      }),
    ).toBe('http_status_error:306:redirect_status_not_followable');
    expect(
      pollLastError({
        ...FAILED,
        status: 'rate_limited',
        failureReason: null,
        failureHttpStatus: 429,
      }),
    ).toBe('http_status_error:429');
    // Out-of-range / provider-shaped values never reach D1.
    expect(
      pollLastError({
        ...FAILED,
        failureHttpStatus: 9999,
        failureTransportReason: 'https://evil.example x' as never,
      }),
    ).toBe('http_status_error');
    expect(
      pollLastError({ ...FAILED, failureReason: 'http_timeout', failureHttpStatus: 403 }),
    ).toBe('http_timeout');
    expect(pollLastError({ ...FAILED, status: 'changed', failureReason: null })).toBeNull();
  });
});

const VALID = {
  headlineFa: 'تیتر',
  summaryFa: 'خلاصه',
  claims: [{ text: 'ادعا', evidenceIds: ['ev-1'] }],
};

describe('phase76 zero-neuron normalization', () => {
  it('strips one code fence and drops null optionals only', () => {
    const fenced =
      '```json\n' +
      JSON.stringify({ ...VALID, quote: null, verdict: null, gameName: null, figures: null }) +
      '\n```';
    expect(parseAiSemanticDraftJson(fenced)).toMatchObject({ ok: true });
    const nested = JSON.stringify({
      ...VALID,
      figures: [{ label: 'فروش', value: '2M', significance: null, main: null }],
      quote: { text: 'گفت', attribution: null },
    });
    const parsed = parseAiSemanticDraftJson(nested);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.draft.figures).toEqual([{ label: 'فروش', value: '2M' }]);
      expect(parsed.draft.quote).toEqual({ text: 'گفت' });
    }
  });

  it('extracts prose-wrapped JSON (Phase 92), still rejects unknown/null fields', () => {
    expect(parseAiSemanticDraftJson('Here is it: ' + JSON.stringify(VALID)).ok).toBe(true);
    expect(parseAiSemanticDraftJson(JSON.stringify({ ...VALID, extra: null }))).toEqual({
      ok: false,
      code: 'schema_mismatch',
    });
    expect(parseAiSemanticDraftJson(JSON.stringify({ ...VALID, headlineFa: null }))).toEqual({
      ok: false,
      code: 'schema_mismatch',
    });
  });
});

async function run(outcomes: AiCallOutcome[]) {
  const queue = [...outcomes];
  const calls: { modelId: string; user: string }[] = [];
  const precharges: { cost: number; cap: number }[] = [];
  const deltas: number[] = [];
  const lines: string[] = [];
  const executor = {
    query: async () => ({ rows: [], meta: { durationMs: 0, changes: 0 } }),
    first: async () => null,
    run: async (q: { sql: string; params: unknown[] }) => {
      if (q.sql.includes('input_tokens = MAX(0, input_tokens + ?)'))
        deltas.push(q.params[0] as number);
      return { durationMs: 0, changes: 1 };
    },
    batch: async (s: readonly { sql: string; params: unknown[] }[]) => {
      if (s[0]?.params[2] === 'workers-ai-neurons') {
        precharges.push({ cost: s[0].params[0] as number, cap: s[0].params[6] as number });
      }
      return s.map(() => ({ durationMs: 0, changes: 1 }));
    },
  } as never;
  const service = createAiDraftService({
    executor,
    ports: {
      'workers-ai': {
        provider: 'workers-ai',
        complete: async (input: { modelId: string; messages: readonly { content: string }[] }) => {
          calls.push({ modelId: input.modelId, user: input.messages[1]!.content });
          return queue.shift()!;
        },
      } as never,
    },
    clock: { now: () => 1_797_000_000_000 },
    logger: createLogger({ level: 'info', sink: (_l, line) => lines.push(line) }),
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
  return { outcome, calls, precharges, deltas, lines };
}

const OK = (rawText: string, neurons?: number): AiCallOutcome => ({
  kind: 'ok',
  rawText,
  ...(neurons === undefined ? {} : { usage: { neurons } }),
});
const B8 = '@cf/meta/llama-3.1-8b-instruct-fast';
const B70 = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

describe('phase76 one cheap 8B repair', () => {
  it('invalid 8B output repairs on 8B before any 70B, code logged/recorded', async () => {
    const raw = '{"headlineFa": "SECRET-MARKER' + 'x'.repeat(3_000);
    const { outcome, calls, precharges, deltas, lines } = await run([
      OK(raw, 10),
      OK(JSON.stringify(VALID), 12),
    ]);
    expect(outcome.kind).toBe('draft');
    expect(calls.map((c) => c.modelId)).toEqual([B8, B8]);
    expect(calls[1]!.user).toContain('rejected (malformed_json)');
    expect(calls[1]!.user).toContain('ev-1');
    expect(outcome.attempts[0]).toMatchObject({
      outcome: 'invalid_output',
      rejectionCode: 'malformed_json',
    });
    expect(outcome.attempts[1]).toMatchObject({ outcome: 'succeeded', repair: true });
    expect(lines.join('\n')).toContain('malformed_json');
    expect(lines.join('\n')).not.toContain('SECRET-MARKER');
    // Independent pre-charge per attempt (repair input is bigger), same
    // 4,400 cap, one settlement delta each — no shared/double refund.
    expect(precharges).toHaveLength(2);
    // Phase 93: the 4,400 day cap is paced to this hour's ceiling.
    expect(
      precharges.every((p) => p.cap === pacedBudgetCeiling(4_400, 1_797_000_000_000, 'utc')),
    ).toBe(true);
    expect(precharges[1]!.cost).toBeGreaterThan(precharges[0]!.cost);
    expect(deltas).toEqual([10 - precharges[0]!.cost, 12 - precharges[1]!.cost]);
  });

  it('unknown evidence id is a repair, not a straight 70B hop', async () => {
    const forged = JSON.stringify({ ...VALID, claims: [{ text: 'ا', evidenceIds: ['ev-9'] }] });
    const { outcome, calls } = await run([OK(forged), OK(JSON.stringify(VALID))]);
    expect(outcome.kind).toBe('draft');
    expect(calls.map((c) => c.modelId)).toEqual([B8, B8]);
    expect(outcome.attempts[0]?.rejectionCode).toBe('unknown_evidence_id');
  });

  it('a failed repair falls to 70B exactly once; never a second repair', async () => {
    const { calls } = await run([OK('not json'), OK('still not json'), OK('also not json')]);
    expect(calls.map((c) => c.modelId)).toEqual([B8, B8, B70]);
  });

  it('no repair for transient primary or invalid 70B', async () => {
    expect(
      (await run([{ kind: 'transient' }, OK(JSON.stringify(VALID))])).calls.map((c) => c.modelId),
    ).toEqual([B8, B70]);
    expect(
      (await run([{ kind: 'transient' }, OK('not json')])).calls.map((c) => c.modelId),
    ).toEqual([B8, B70]);
  });

  it('repair timeout keeps its conservative charge, then 70B runs', async () => {
    const { outcome, calls, precharges, deltas } = await run([
      OK('not json', 10),
      { kind: 'deadline_exceeded' },
      OK(JSON.stringify(VALID)),
    ]);
    expect(outcome.kind).toBe('draft');
    expect(calls.map((c) => c.modelId)).toEqual([B8, B8, B70]);
    expect(precharges).toHaveLength(3);
    // Only the answered invalid attempt settles; the ambiguous repair
    // timeout and the unreported 70B keep their pre-charges.
    expect(deltas).toEqual([10 - precharges[0]!.cost]);
  });
});
