import { describe, expect, it } from 'vitest';
import {
  createExaClient,
  EXA_API_ORIGIN,
  EXA_CONTENTS_MAX_URLS,
  parseContentsBody,
  parseSearchBody,
  type ExaHttpTransport,
} from '../../src/adapters/ai/exa-client';

/**
 * Exa client tests (Phase 66, ADR-0096) over injected fakes — no network,
 * no key. The key travels in the `x-api-key` header only, never in a URL
 * or a log; /contents batches up to 100 URLs in one call; /search uses
 * `type: 'lite'` with highlights only.
 */

const OK_DEADLINE = Date.now() + 10_000;

function jsonRes(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

interface CapturedCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: Record<string, unknown>;
}

function capturingTransport(res: Response): { transport: ExaHttpTransport; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const transport: ExaHttpTransport = async (url, init) => {
    calls.push({
      url,
      init,
      body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
    });
    return res;
  };
  return { transport, calls };
}

describe('Exa client — /contents', () => {
  it('posts one batched call to the fixed origin with the key in the header only', async () => {
    const { transport, calls } = capturingTransport(
      jsonRes(200, {
        results: [
          { url: 'https://example.com/a', title: 'A', text: 'full article text' },
          { url: 'https://example.com/b', status: 'error' },
        ],
      }),
    );
    const client = createExaClient(transport, 'test-key-never-logged');
    const outcome = await client.fetchContents(['https://example.com/a', 'https://example.com/b'], {
      maxCharacters: 4000,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${EXA_API_ORIGIN}/contents`);
    expect(calls[0]!.init.method).toBe('POST');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('test-key-never-logged');
    expect(calls[0]!.url).not.toContain('test-key-never-logged');
    expect(calls[0]!.body['urls']).toEqual(['https://example.com/a', 'https://example.com/b']);
    expect(calls[0]!.body['text']).toEqual({ maxCharacters: 4000 });
    expect(outcome).toEqual({
      kind: 'ok',
      results: [
        { url: 'https://example.com/a', title: 'A', text: 'full article text' },
        { url: 'https://example.com/b', status: 'error' },
      ],
    });
  });

  it('rejects an empty batch and an over-limit batch before any network', async () => {
    const { transport, calls } = capturingTransport(jsonRes(200, { results: [] }));
    const client = createExaClient(transport, 'k');
    await expect(
      client.fetchContents([], { maxCharacters: 4000, deadlineAtMs: OK_DEADLINE }),
    ).rejects.toThrow('invalid_exa_contents_request');
    await expect(
      client.fetchContents(
        Array.from({ length: EXA_CONTENTS_MAX_URLS + 1 }, (_, i) => `https://example.com/${i}`),
        { maxCharacters: 4000, deadlineAtMs: OK_DEADLINE },
      ),
    ).rejects.toThrow('invalid_exa_contents_request');
    expect(calls).toHaveLength(0);
  });

  it('maps 401 to auth_failed, 429 to quota_denied with Retry-After, 500 to transient', async () => {
    const client401 = createExaClient(async () => jsonRes(401, { error: 'bad key' }), 'k');
    expect(
      await client401.fetchContents(['https://example.com/a'], {
        maxCharacters: 4000,
        deadlineAtMs: OK_DEADLINE,
      }),
    ).toEqual({ kind: 'auth_failed' });

    const client429 = createExaClient(
      async () => jsonRes(429, { error: 'slow down' }, { 'retry-after': '30' }),
      'k',
    );
    expect(
      await client429.fetchContents(['https://example.com/a'], {
        maxCharacters: 4000,
        deadlineAtMs: OK_DEADLINE,
      }),
    ).toEqual({ kind: 'quota_denied', retryAfterMs: 30_000 });

    const client500 = createExaClient(async () => jsonRes(500, { error: 'boom' }), 'k');
    expect(
      await client500.fetchContents(['https://example.com/a'], {
        maxCharacters: 4000,
        deadlineAtMs: OK_DEADLINE,
      }),
    ).toEqual({ kind: 'transient' });
  });

  it('never follows a redirect: 302 maps to transient', async () => {
    const client = createExaClient(
      async () => jsonRes(302, '', { location: 'https://evil.example/' }),
      'k',
    );
    const outcome = await client.fetchContents(['https://example.com/a'], {
      maxCharacters: 4000,
      deadlineAtMs: OK_DEADLINE,
    });
    expect(outcome).toEqual({ kind: 'transient' });
  });

  it('returns deadline_exceeded when the deadline already passed', async () => {
    const client = createExaClient(async () => jsonRes(200, { results: [] }), 'k');
    const outcome = await client.fetchContents(['https://example.com/a'], {
      maxCharacters: 4000,
      deadlineAtMs: Date.now() - 1,
    });
    expect(outcome).toEqual({ kind: 'deadline_exceeded' });
  });

  it('maps invalid JSON to transient and skips entries without a url', () => {
    expect(parseContentsBody('not json')).toBeNull();
    expect(parseContentsBody('{"results": "nope"}')).toBeNull();
    expect(
      parseContentsBody(
        '{"results": [{"title": "no url"}, {"url": "https://example.com/a", "text": "t", "highlights": ["h1", 7]}]}',
      ),
    ).toEqual([{ url: 'https://example.com/a', text: 't', highlights: ['h1'] }]);
  });
});

describe('Exa client — /search', () => {
  it('posts a Lite search with highlights only and parses hits', async () => {
    const { transport, calls } = capturingTransport(
      jsonRes(200, {
        results: [
          {
            url: 'https://example.com/news',
            title: 'News',
            highlights: ['the game sold 2 million copies'],
          },
        ],
      }),
    );
    const client = createExaClient(transport, 'k');
    const outcome = await client.search('game sold 2 million copies', {
      deadlineAtMs: OK_DEADLINE,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${EXA_API_ORIGIN}/search`);
    expect(calls[0]!.body['type']).toBe('lite');
    expect(calls[0]!.body['numResults']).toBe(3);
    expect(calls[0]!.body['contents']).toEqual({ highlights: true });
    expect(outcome).toEqual({
      kind: 'ok',
      results: [
        {
          url: 'https://example.com/news',
          title: 'News',
          highlights: ['the game sold 2 million copies'],
        },
      ],
    });
  });

  it('maps invalid JSON to transient and skips entries without a url', () => {
    expect(parseSearchBody('{"nope": true}')).toBeNull();
    expect(parseSearchBody('{"results": [{"url": "https://example.com/a"}]}')).toEqual([
      { url: 'https://example.com/a' },
    ]);
  });
});
