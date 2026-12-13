import { describe, expect, it } from 'vitest';
import {
  buildEndpointUrl,
  createGeminiAdapter,
  GEMINI_API_DEFAULT_ORIGIN,
  GeminiAdapter,
  normalizeGeminiBaseUrl,
  parseRetryAfterMs,
  type AiHttpTransport,
} from '../../src/adapters/ai/gemini-adapter';
import {
  classifyBindingError,
  createWorkersAiAdapter,
  interpretRunResult,
  WorkersAiAdapter,
} from '../../src/adapters/ai/workers-ai-adapter';
import {
  buildWorkersAiRestUrl,
  createWorkersAiRestAdapter,
} from '../../src/adapters/ai/workers-ai-rest-adapter';

/**
 * Adapter-boundary tests (Phase 6, ADR-0041) over injected fakes — the
 * Gemini transport is a scripted fetch-like fake; the Workers AI binding
 * is a minimal fake object. No network, no native runtime.
 */

const OK_DEADLINE = Date.now() + 10_000;

function jsonRes(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('Gemini adapter — endpoint and secret hygiene', () => {
  it('builds the strict official endpoint with the model id percent-encoded', () => {
    const url = buildEndpointUrl('gemini-3.5-flash-lite');
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
    expect(buildEndpointUrl('weird/model id')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/weird%2Fmodel%20id:generateContent',
    );
  });

  it('defaults to the official origin and pins it as a constant', () => {
    expect(GEMINI_API_DEFAULT_ORIGIN).toBe('https://generativelanguage.googleapis.com');
    expect(buildEndpointUrl('gemini-3.5-flash-lite')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
  });

  it('accepts an operator relay origin and normalizes trailing slashes', () => {
    expect(buildEndpointUrl('gemini-3.5-flash-lite', 'https://relay.example.com/gemini')).toBe(
      'https://relay.example.com/gemini/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
    expect(buildEndpointUrl('gemini-3.5-flash-lite', 'https://relay.example.com/gemini/')).toBe(
      'https://relay.example.com/gemini/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
    expect(normalizeGeminiBaseUrl('https://relay.example.com:8443/')).toBe(
      'https://relay.example.com:8443',
    );
  });

  it('rejects non-https, credentialed, and query/fragment origins (fail closed)', () => {
    for (const bad of [
      'http://relay.example.com',
      'https://user:pass@relay.example.com',
      'https://relay.example.com?x=1',
      'https://relay.example.com#frag',
      'not a url',
      '',
      'https://',
    ]) {
      expect(() => normalizeGeminiBaseUrl(bad)).toThrow('invalid_gemini_base_url');
      expect(() => buildEndpointUrl('gemini-3.5-flash-lite', bad)).toThrow(
        'invalid_gemini_base_url',
      );
      expect(() => new GeminiAdapter(async () => jsonRes(200, {}), 'k', bad)).toThrow(
        'invalid_gemini_base_url',
      );
    }
  });

  it('sends a relay-origin request to the relay, key still header-only', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const transport: AiHttpTransport = async (url, init) => {
      seen.push({ url, init });
      return jsonRes(200, { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
    };
    const adapter = createGeminiAdapter(
      transport,
      'test-only-not-a-real-key',
      'https://relay.example.com/gemini',
    );
    const outcome = await adapter.complete({
      modelId: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'user text' }],
      maxOutputTokens: 768,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome.kind).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(
      'https://relay.example.com/gemini/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
    expect(seen[0]?.url.includes('test-only-not-a-real-key')).toBe(false);
  });

  it('sends the key ONLY in the x-goog-api-key header — never in the URL', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const transport: AiHttpTransport = async (url, init) => {
      seen.push({ url, init });
      return jsonRes(200, { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
    };
    const adapter = createGeminiAdapter(transport, 'test-only-not-a-real-key');
    const outcome = await adapter.complete({
      modelId: 'gemini-3.5-flash-lite',
      messages: [
        { role: 'system', content: 'system text' },
        { role: 'user', content: 'user text' },
      ],
      maxOutputTokens: 768,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome.kind).toBe('ok');
    expect(seen).toHaveLength(1);
    const request = seen[0];
    expect(request?.url.includes('test-only-not-a-real-key')).toBe(false);
    expect(request?.url.includes('key=')).toBe(false);
    const headers = request?.init.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('test-only-not-a-real-key');
    expect(request?.init.redirect).toBe('manual');
    const body = JSON.parse(request?.init.body as string) as {
      systemInstruction?: { parts: { text: string }[] };
      contents: { role: string; parts: { text: string }[] }[];
      generationConfig: { maxOutputTokens: number };
    };
    expect(body.systemInstruction?.parts[0]?.text).toBe('system text');
    expect(body.contents).toHaveLength(1);
    expect(body.generationConfig.maxOutputTokens).toBe(768);
  });

  it('never leaks the key through outcomes (only stable kinds cross the boundary)', async () => {
    const transport: AiHttpTransport = async () =>
      jsonRes(403, { error: { message: 'API key invalid. Key: test-only-not-a-real-key' } });
    const adapter = createGeminiAdapter(transport, 'test-only-not-a-real-key');
    const outcome = await adapter.complete({
      modelId: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 768,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome).toEqual({ kind: 'auth_failed' });
    expect(JSON.stringify(outcome)).not.toContain('test-only-not-a-real-key');
  });
});

describe('Gemini adapter — status and body classification', () => {
  const BASE = {
    modelId: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user' as const, content: 'x' }],
    maxOutputTokens: 768,
    deadlineAtMs: OK_DEADLINE,
  };

  function transportWith(response: () => Promise<Response>): AiHttpTransport {
    return response;
  }

  it('maps status codes to stable kinds with Retry-After parsing', async () => {
    const cases: { status: number; expected: string; retryAfter?: string }[] = [
      { status: 404, expected: 'model_unavailable' },
      { status: 429, expected: 'quota_denied', retryAfter: '30' },
      { status: 401, expected: 'auth_failed' },
      { status: 500, expected: 'transient' },
    ];
    for (const testCase of cases) {
      const adapter = new GeminiAdapter(
        transportWith(async () =>
          jsonRes(
            testCase.status,
            {},
            testCase.retryAfter ? { 'retry-after': testCase.retryAfter } : {},
          ),
        ),
        'k',
      );
      const outcome = await adapter.complete(BASE);
      expect(outcome.kind).toBe(testCase.expected);
      if (testCase.retryAfter && outcome.kind === 'quota_denied') {
        expect(outcome.retryAfterMs).toBe(30_000);
      }
    }
  });

  it('classifies safety blocks and refusals', async () => {
    const refused = new GeminiAdapter(
      transportWith(async () =>
        jsonRes(200, {
          candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: 'x' }] } }],
        }),
      ),
      'k',
    );
    expect((await refused.complete(BASE)).kind).toBe('refused');

    const blockedPrompt = new GeminiAdapter(
      transportWith(async () => jsonRes(200, { promptFeedback: { blockReason: 'SAFETY' } })),
      'k',
    );
    expect((await blockedPrompt.complete(BASE)).kind).toBe('refused');
  });

  it('joins candidate text parts and surfaces provider-reported usage', async () => {
    const adapter = new GeminiAdapter(
      transportWith(async () =>
        jsonRes(200, {
          candidates: [
            { finishReason: 'STOP', content: { parts: [{ text: 'aa' }, { text: 'bb' }] } },
          ],
          usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
        }),
      ),
      'k',
    );
    const outcome = await adapter.complete(BASE);
    expect(outcome).toMatchObject({
      kind: 'ok',
      rawText: 'aabb',
      usage: { inputTokens: 11, outputTokens: 7 },
    });
  });

  it('treats malformed, oversized, and non-UTF8-ish bodies as transient', async () => {
    const malformed = new GeminiAdapter(
      transportWith(async () => jsonRes(200, '{"candidates": [truncated')),
      'k',
    );
    expect((await malformed.complete(BASE)).kind).toBe('transient');

    const oversized = new GeminiAdapter(
      transportWith(async () => jsonRes(200, 'x', { 'content-length': `${1024 * 1024 + 1}` })),
      'k',
    );
    expect((await oversized.complete(BASE)).kind).toBe('transient');
  });

  it('maps a 3xx response to transient — redirects are never followed', async () => {
    // ADR-0070 §1: workerd does NOT implement redirect: 'error' — the
    // adapter sends 'manual' and a 3xx arrives as a response, which must
    // never be followed (its Location is never read) and maps to
    // transient like any other non-200 status.
    for (const status of [301, 302, 307]) {
      const adapter = new GeminiAdapter(
        transportWith(async () => jsonRes(status, {}, { location: 'https://evil.example.com/' })),
        'k',
      );
      expect((await adapter.complete(BASE)).kind).toBe('transient');
    }
  });

  it('maps transport rejection and aborts to transient/deadline outcomes', async () => {
    const networkError = new GeminiAdapter(
      transportWith(async () => {
        throw new TypeError('fetch failed');
      }),
      'k',
    );
    expect((await networkError.complete(BASE)).kind).toBe('transient');

    const aborted = new GeminiAdapter(
      transportWith(async () => {
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        throw abortError;
      }),
      'k',
    );
    expect((await aborted.complete(BASE)).kind).toBe('deadline_exceeded');
  });

  it('names the transport error on a transient outcome (ADR-0070 §8)', async () => {
    // The 2026-11-22 live failure was a bare `transient` in 0 ms — the
    // adapter had swallowed the TypeError from redirect: 'error'. The
    // stable error NAME only (no message, URL, or headers) now rides the
    // outcome so the attempt log can name the failure.
    const throwing = new GeminiAdapter(
      transportWith(async () => {
        throw new TypeError('Invalid redirect value');
      }),
      'k',
    );
    const outcome = await throwing.complete(BASE);
    expect(outcome).toEqual({ kind: 'transient', transportErrorName: 'TypeError' });
    const nonError = new GeminiAdapter(
      transportWith(async () => {
        throw 'string failure';
      }),
      'k',
    );
    expect(await nonError.complete(BASE)).toEqual({
      kind: 'transient',
      transportErrorName: 'UnknownError',
    });
  });

  it('skips all transport work when the wall deadline is already passed', async () => {
    let called = false;
    const adapter = new GeminiAdapter(
      transportWith(async () => {
        called = true;
        return jsonRes(200, {});
      }),
      'k',
    );
    const outcome = await adapter.complete({ ...BASE, deadlineAtMs: Date.now() - 1 });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
    expect(called).toBe(false);
  });

  it('parses numeric Retry-After conservatively', () => {
    expect(parseRetryAfterMs('30')).toBe(30_000);
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('-5')).toBeUndefined();
    expect(parseRetryAfterMs('999999')).toBeUndefined();
  });
});

describe('Workers AI adapter — binding boundary', () => {
  const BASE = {
    modelId: '@cf/google/gemma-4-26b-a4b-it',
    messages: [{ role: 'user' as const, content: 'x' }],
    maxOutputTokens: 768,
    deadlineAtMs: OK_DEADLINE,
  };

  function fakeBinding(runImpl: () => Promise<unknown>): Ai {
    return { run: runImpl } as unknown as Ai;
  }

  it('interprets the post-processed instruct shape with optional usage', () => {
    expect(interpretRunResult('plain text')).toEqual({ kind: 'ok', rawText: 'plain text' });
    expect(
      interpretRunResult({
        response: '{"a":1}',
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      }),
    ).toEqual({
      kind: 'ok',
      rawText: '{"a":1}',
      usage: { inputTokens: 9, outputTokens: 4 },
    });
    expect(interpretRunResult({ response: '' }).kind).toBe('transient');
    expect(interpretRunResult({ unrelated: true }).kind).toBe('transient');
    expect(interpretRunResult(null).kind).toBe('transient');
    // Usage is reported ONLY when actually present.
    expect(interpretRunResult({ response: 'x' })).toEqual({ kind: 'ok', rawText: 'x' });
  });

  it('parses the chat.completion shape gemma/qwen actually return (ai-policy-v2.2)', () => {
    // Fixture mirrors the REAL live probe of gemma-4-26b
    // (@cf/google/gemma-4-26b-a4b-it, { messages, max_tokens: 384 },
    // HTTP 200): choices[0].message.content is the complete Persian
    // JSON answer, reasoning_content is the model's thinking (NOT the
    // answer), usage carries neurons + completion_tokens.
    const probeResponse = {
      choices: [
        {
          message: {
            content:
              '{"headlineFa":"تیتر خبر","summaryFa":"خلاصهٔ خبر.","claims":[{"text":"ادعای اول","evidenceIds":["src-1:item-42"]}]}',
            reasoning_content: 'The user wants a Persian news draft… thinking…',
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 375, neurons: 10.77 },
    };
    const outcome = interpretRunResult(probeResponse);
    expect(outcome).toEqual({
      kind: 'ok',
      rawText:
        '{"headlineFa":"تیتر خبر","summaryFa":"خلاصهٔ خبر.","claims":[{"text":"ادعای اول","evidenceIds":["src-1:item-42"]}]}',
      usage: { inputTokens: 120, outputTokens: 375, neurons: 10.77 }, // ADR-0100
    });
    // reasoning_content is never mistaken for the answer.
    expect(JSON.stringify(outcome)).not.toContain('thinking');
  });

  it('takes the first choice with non-empty content; empty content + reasoning is NOT ok', () => {
    expect(
      interpretRunResult({
        choices: [
          { message: { content: '   ', reasoning_content: 'thinking…' }, finish_reason: 'length' },
          { message: { content: '{"ok":true}' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 384 },
      }),
    ).toEqual({
      kind: 'ok',
      rawText: '{"ok":true}',
      usage: { inputTokens: 10, outputTokens: 384 },
    });
    // The model spent the whole budget thinking and produced no answer
    // text: transient, never the thinking as the answer.
    expect(
      interpretRunResult({
        choices: [
          {
            message: { content: '', reasoning_content: 'thinking only, no answer' },
            finish_reason: 'length',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 384 },
      }).kind,
    ).toBe('transient');
    expect(interpretRunResult({ choices: [] }).kind).toBe('transient');
    expect(interpretRunResult({ choices: [{ message: {} }] }).kind).toBe('transient');
  });

  it('classifies binding errors conservatively without leaking message text', async () => {
    const quota = classifyBindingError(new Error('account has no remaining Neurons quota'));
    expect(quota.kind).toBe('quota_denied');
    const missing = classifyBindingError(new Error('model not found'));
    expect(missing.kind).toBe('model_unavailable');
    const auth = classifyBindingError(new Error('Authentication error'));
    expect(auth.kind).toBe('auth_failed');
    const unknown = classifyBindingError(new Error('something exploded internally'));
    expect(unknown.kind).toBe('transient');
    const outcomeText = JSON.stringify([quota, missing, auth, unknown]);
    expect(outcomeText).not.toContain('Neurons');
    expect(outcomeText).not.toContain('exploded');
  });

  it('passes bounded inputs to the binding and returns interpreted results', async () => {
    const seen: { model: string; inputs: unknown }[] = [];
    const adapter = new WorkersAiAdapter(
      fakeBinding(async () => {
        return { response: '{"ok":true}', usage: { prompt_tokens: 5, completion_tokens: 2 } };
      }),
    );
    // Wrap run to observe arguments.
    const binding = {
      run: async (model: string, inputs: unknown) => {
        seen.push({ model, inputs });
        return { response: '{"ok":true}', usage: { prompt_tokens: 5, completion_tokens: 2 } };
      },
    } as unknown as Ai;
    const direct = new WorkersAiAdapter(binding);
    const outcome = await direct.complete(BASE);
    expect(outcome).toMatchObject({ kind: 'ok', rawText: '{"ok":true}' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.model).toBe('@cf/google/gemma-4-26b-a4b-it');
    const inputs = seen[0]?.inputs as { messages: unknown[]; max_tokens: number };
    expect(inputs.max_tokens).toBe(768);
    expect(inputs.messages).toHaveLength(1);
    void adapter;
  });

  it('skips binding work when the wall deadline is already passed', async () => {
    let called = false;
    const binding = fakeBinding(async () => {
      called = true;
      return { response: 'x' };
    });
    const adapter = new WorkersAiAdapter(binding);
    const outcome = await adapter.complete({ ...BASE, deadlineAtMs: Date.now() - 1 });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
    expect(called).toBe(false);
  });

  it('maps a thrown binding error into a stable kind', async () => {
    const binding = fakeBinding(async () => {
      throw new Error('model not found');
    });
    const adapter = new WorkersAiAdapter(binding);
    const outcome = await adapter.complete(BASE);
    expect(outcome).toEqual({ kind: 'model_unavailable' });
  });

  it('factory returns the same provider id', () => {
    expect(createWorkersAiAdapter(fakeBinding(async () => ({}))).provider).toBe('workers-ai');
    expect(createGeminiAdapter(async () => new Response(null), 'k').provider).toBe('gemini');
  });
});

// ---------------------------------------------------------------------------
// Round 1.10.6.1 — the wall deadline must cover HEADERS *AND* BODY
// (finding B). Receiving fast 200 headers must NOT end the deadline
// protection: a stalled or slow body can never outlive the wall deadline.
// Timings are deterministic-by-margin (deadline 40ms, late events 250ms+)
// and assertions are outcome-kind-based, never wall-clock-based.
// ---------------------------------------------------------------------------

describe('Gemini adapter — wall deadline covers headers AND body (round 1.10.6.1, finding B)', () => {
  const BASE = {
    modelId: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user' as const, content: 'x' }],
    maxOutputTokens: 768,
  };
  const SHORT_DEADLINE_MS = 40;

  /** A 200 response whose body never enqueues and never closes. */
  function hangingBody(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start() {
        // intentionally inert: a stalled/hung body
      },
    });
  }

  /** A 200 body that enqueues+ closes (or errors) after `delayMs`. */
  function lateBody(delayMs: number, error?: Error): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          if (error !== undefined) {
            controller.error(error);
            return;
          }
          controller.enqueue(new TextEncoder().encode('{"late":true}'));
          controller.close();
        }, delayMs);
      },
    });
  }

  it('B1: fast 200 headers + a body that never completes => typed deadline outcome', async () => {
    const transport: AiHttpTransport = async () =>
      new Response(hangingBody(), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const adapter = createGeminiAdapter(transport, 'test-only-not-a-real-key');
    const outcome = await adapter.complete({
      ...BASE,
      deadlineAtMs: Date.now() + SHORT_DEADLINE_MS,
    });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
  });

  it('B2: a body arriving slowly across the deadline never surfaces as ok', async () => {
    const transport: AiHttpTransport = async () => new Response(lateBody(250), { status: 200 });
    const adapter = createGeminiAdapter(transport, 'test-only-not-a-real-key');
    const outcome = await adapter.complete({
      ...BASE,
      deadlineAtMs: Date.now() + SHORT_DEADLINE_MS,
    });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
    // The late data is abandoned; flush past its arrival to prove no
    // resurrection and no unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(JSON.stringify(outcome)).not.toContain('late');
  });

  it('B3: a transport that ignores AbortSignal and never settles still cannot outlive the deadline', async () => {
    const transport: AiHttpTransport = () => new Promise<Response>(() => undefined);
    const adapter = createGeminiAdapter(transport, 'test-only-not-a-real-key');
    const outcome = await adapter.complete({
      ...BASE,
      deadlineAtMs: Date.now() + SHORT_DEADLINE_MS,
    });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
  });

  it('B4: body or transport rejecting AFTER the deadline won — no unhandled rejection', async () => {
    // Case 1: the body read rejects late.
    const lateErrorBodyTransport: AiHttpTransport = async () =>
      new Response(lateBody(250, new Error('late stream boom')), { status: 200 });
    const adapter = createGeminiAdapter(lateErrorBodyTransport, 'test-only-not-a-real-key');
    const outcome = await adapter.complete({
      ...BASE,
      deadlineAtMs: Date.now() + SHORT_DEADLINE_MS,
    });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Case 2: the transport itself rejects late.
    const lateRejectingTransport: AiHttpTransport = () =>
      new Promise<Response>((_resolve, reject) => {
        setTimeout(() => reject(new Error('late transport boom')), 250);
      });
    const lateAdapter = createGeminiAdapter(lateRejectingTransport, 'test-only-not-a-real-key');
    const lateOutcome = await lateAdapter.complete({
      ...BASE,
      deadlineAtMs: Date.now() + SHORT_DEADLINE_MS,
    });
    expect(lateOutcome).toEqual({ kind: 'deadline_exceeded' });
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  it('B5: the deadline really ABORTS the in-flight request signal (best-effort real cancellation)', async () => {
    const seenSignals: AbortSignal[] = [];
    const transport: AiHttpTransport = (_url, init) =>
      new Promise<Response>(() => {
        seenSignals.push(init.signal as AbortSignal);
        // never settles; ignores the signal (the adapter must still abort it)
      });
    const adapter = createGeminiAdapter(transport, 'test-only-not-a-real-key');
    const outcome = await adapter.complete({
      ...BASE,
      deadlineAtMs: Date.now() + SHORT_DEADLINE_MS,
    });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]?.aborted).toBe(true);
  });
});

describe('Workers AI REST adapter — backup-account port (ai-policy-v2.3, ADR-0069)', () => {
  // A syntactically valid, obviously-fake 32-hex account id. The REAL
  // backup account id is operator configuration and never belongs in tests.
  const TEST_ACCOUNT = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
  const TEST_TOKEN = 'test-only-not-a-real-token';

  function chatCompletionEnvelope(rawText: string): unknown {
    return {
      result: {
        choices: [{ message: { role: 'assistant', content: rawText }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 22 },
      },
      success: true,
      errors: [],
      messages: [],
    };
  }

  it('builds the strict official REST endpoint with the account/model slots and rejects a malformed account id', () => {
    expect(buildWorkersAiRestUrl(TEST_ACCOUNT, '@cf/google/gemma-4-26b-a4b-it')).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCOUNT}/ai/run/%40cf%2Fgoogle%2Fgemma-4-26b-a4b-it`,
    );
    expect(() => buildWorkersAiRestUrl('not-hex', '@cf/qwen/qwen3.8-27b')).toThrow();
    expect(() => buildWorkersAiRestUrl(TEST_ACCOUNT.toUpperCase(), 'x')).toThrow();
    expect(() => createWorkersAiRestAdapter('short', TEST_TOKEN)).toThrow();
  });

  it('sends the token ONLY in the authorization header — never in the URL — with the binding-shaped inputs', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const transport: AiHttpTransport = async (url, init) => {
      seen.push({ url, init });
      return jsonRes(200, chatCompletionEnvelope('پاسخ'));
    };
    const adapter = createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, transport);
    const outcome = await adapter.complete({
      modelId: '@cf/google/gemma-4-26b-a4b-it',
      messages: [
        { role: 'system', content: 'system text' },
        { role: 'user', content: 'user text' },
      ],
      maxOutputTokens: 2048,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome).toEqual({
      kind: 'ok',
      rawText: 'پاسخ',
      usage: { inputTokens: 11, outputTokens: 22 },
    });
    expect(seen).toHaveLength(1);
    const request = seen[0];
    expect(request?.url.startsWith('https://api.cloudflare.com/client/v4/accounts/')).toBe(true);
    expect(request?.url.includes(TEST_ACCOUNT)).toBe(true);
    expect(request?.url.includes(TEST_TOKEN)).toBe(false);
    expect(request?.url.includes('token')).toBe(false);
    expect(request?.init.method).toBe('POST');
    expect(request?.init.redirect).toBe('manual');
    const headers = request?.init.headers as Record<string, string>;
    expect(headers['authorization']).toBe(`Bearer ${TEST_TOKEN}`);
    expect(headers['content-type']).toBe('application/json');
    const body = JSON.parse(request?.init.body as string) as {
      messages: { role: string; content: string }[];
      max_tokens: number;
    };
    expect(body.messages).toEqual([
      { role: 'system', content: 'system text' },
      { role: 'user', content: 'user text' },
    ]);
    expect(body.max_tokens).toBe(2048);
  });

  it('unwraps the REST envelope and reuses the binding chat.completion interpretation', async () => {
    const transport: AiHttpTransport = async () => jsonRes(200, chatCompletionEnvelope('پیش‌نویس'));
    const adapter = createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, transport);
    const outcome = await adapter.complete({
      modelId: '@cf/qwen/qwen3.8-27b',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 2048,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome.kind).toBe('ok');
    if (outcome.kind === 'ok') {
      expect(outcome.rawText).toBe('پیش‌نویس');
    }
  });

  it('maps a success:false envelope to transient and never surfaces envelope error strings', async () => {
    const transport: AiHttpTransport = async () =>
      jsonRes(200, { result: null, success: false, errors: [{ code: 7_001, message: 'boom' }] });
    const adapter = createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, transport);
    const outcome = await adapter.complete({
      modelId: '@cf/qwen/qwen3.8-27b',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 2048,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome.kind).toBe('transient');
    expect(JSON.stringify(outcome)).not.toContain('boom');
    const emptyEnvelope = await createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, async () =>
      jsonRes(200, { success: true }),
    ).complete({
      modelId: '@cf/qwen/qwen3.8-27b',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 2048,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(emptyEnvelope.kind).toBe('transient');
  });

  it('maps REST status codes to the stable kinds with Retry-After parsing', async () => {
    const cases: readonly { status: number; expected: string; headers?: Record<string, string> }[] =
      [
        { status: 429, expected: 'quota_denied', headers: { 'retry-after': '30' } },
        { status: 401, expected: 'auth_failed' },
        { status: 403, expected: 'auth_failed' },
        { status: 404, expected: 'model_unavailable' },
        { status: 500, expected: 'transient' },
        { status: 503, expected: 'transient' },
      ];
    for (const testCase of cases) {
      const transport: AiHttpTransport = async () =>
        jsonRes(testCase.status, { errors: [] }, testCase.headers);
      const adapter = createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, transport);
      const outcome = await adapter.complete({
        modelId: '@cf/qwen/qwen3.8-27b',
        messages: [{ role: 'user', content: 'x' }],
        maxOutputTokens: 2048,
        deadlineAtMs: OK_DEADLINE,
      });
      expect(outcome.kind).toBe(testCase.expected);
      if (testCase.expected === 'quota_denied' && outcome.kind === 'quota_denied') {
        expect(outcome.retryAfterMs).toBe(30_000);
      }
    }
  });

  it('maps a 3xx response to transient — redirects are never followed', async () => {
    // Same root cause as the Gemini transport failure (ADR-0070 §1):
    // workerd does NOT implement redirect: 'error' — the adapter sends
    // 'manual' and a 3xx arrives as a response, which must never be
    // followed (its Location is never read) and maps to transient like
    // any other non-200 status.
    for (const status of [301, 302, 307]) {
      const transport: AiHttpTransport = async () =>
        jsonRes(status, {}, { location: 'https://evil.example.com/' });
      const adapter = createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, transport);
      const outcome = await adapter.complete({
        modelId: '@cf/qwen/qwen3.8-27b',
        messages: [{ role: 'user', content: 'x' }],
        maxOutputTokens: 2048,
        deadlineAtMs: OK_DEADLINE,
      });
      expect(outcome.kind).toBe('transient');
    }
  });

  it('maps transport rejection to transient and an already-passed deadline to deadline_exceeded', async () => {
    const transport: AiHttpTransport = async () => {
      throw new Error('network down');
    };
    const adapter = createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, transport);
    const outcome = await adapter.complete({
      modelId: '@cf/qwen/qwen3.8-27b',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 2048,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome.kind).toBe('transient');
    const past = await createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, async () =>
      jsonRes(200, {}),
    ).complete({
      modelId: '@cf/qwen/qwen3.8-27b',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 2048,
      deadlineAtMs: Date.now() - 1,
    });
    expect(past).toEqual({ kind: 'deadline_exceeded' });
  });

  it('the factory returns the backup provider id', () => {
    expect(
      createWorkersAiRestAdapter(TEST_ACCOUNT, TEST_TOKEN, async () => jsonRes(200, {})).provider,
    ).toBe('workers-ai-backup');
  });
});
