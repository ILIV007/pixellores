import { describe, expect, it } from 'vitest';
import { createExaClient, type ExaHttpTransport } from '../../src/adapters/ai/exa-client';
import {
  createExaEnrichmentService,
  EXA_ENRICHMENT_UNCERTAIN_MAX_CHARS,
  htmlToText,
  type ExaEnrichmentDeps,
} from '../../src/application/editorial/exa-enrichment';
import type { KvCacheStore } from '../../src/adapters/kv/cache-store';

/**
 * Exa enrichment service tests (Phase 66, ADR-0096) over injected fakes —
 * no network, no key. The cost rules under test: thin-only, cache-first
 * (the same URL is never fetched twice), direct-fetch fallback only when
 * Exa was attempted and failed, one Lite search per fact-check with a
 * lexical (digit-folded) match observation.
 */

const URL = 'https://example.com/news/gta-6';
const THIN = 'GTA 6 walkthrough guide.';
// Phase 78: rich = at/above the uncertain-band ceiling (2,000).
const RICH = 'x'.repeat(EXA_ENRICHMENT_UNCERTAIN_MAX_CHARS);

function jsonRes(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function memoryCache(): { store: KvCacheStore; puts: { key: string; value: string }[] } {
  const map = new Map<string, string>();
  const puts: { key: string; value: string }[] = [];
  const store: KvCacheStore = {
    async get(key) {
      const value = map.get(key);
      return value === undefined ? { ok: true, found: false } : { ok: true, found: true, value };
    },
    async put(key, value) {
      map.set(key, value);
      puts.push({ key, value });
      return { ok: true };
    },
    async delete(key) {
      map.delete(key);
      return { ok: true };
    },
  };
  return { store, puts };
}

function serviceWith(
  transport: ExaHttpTransport,
  cache: KvCacheStore | null,
  safeFetch?: ExaEnrichmentDeps['safeFetch'],
): { service: ReturnType<typeof createExaEnrichmentService>; calls: string[] } {
  const calls: string[] = [];
  const wrapped: ExaHttpTransport = async (url, init) => {
    calls.push(url);
    return transport(url, init);
  };
  const service = createExaEnrichmentService({
    client: createExaClient(wrapped, 'test-key'),
    cache,
    // Phase 76: direct fetch runs first — default it to an offline
    // failure so Exa tests never touch the network.
    safeFetch:
      safeFetch ??
      (async () => ({ ok: false as const, reason: 'network_error' as const, requestCount: 0 })),
    // Real clock: the client's wall deadline is measured against
    // Date.now(), so a fixed fake clock would expire it instantly.
    nowMs: () => Date.now(),
  });
  return { service, calls };
}

describe('exa enrichment — thin-only + cache', () => {
  it('returns null for a non-thin excerpt without touching the network', async () => {
    const { service, calls } = serviceWith(
      async () => jsonRes(200, { results: [] }),
      memoryCache().store,
    );
    expect(await service.enrichThinExcerpt({ canonicalUrl: URL, excerptText: RICH })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('returns null for a non-https url without touching the network', async () => {
    const { service, calls } = serviceWith(
      async () => jsonRes(200, { results: [] }),
      memoryCache().store,
    );
    expect(
      await service.enrichThinExcerpt({ canonicalUrl: 'http://example.com/x', excerptText: THIN }),
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('enriches a thin excerpt from /contents and caches it per URL', async () => {
    const fullText = `Full article text about the mission. `.repeat(30);
    const { store, puts } = memoryCache();
    const { service, calls } = serviceWith(
      async () => jsonRes(200, { results: [{ url: URL, text: fullText }] }),
      store,
    );
    const first = await service.enrichThinExcerpt({ canonicalUrl: URL, excerptText: THIN });
    expect(first?.record.source).toBe('exa_contents');
    expect(first?.text).toBe(fullText.trim().slice(0, 4000));
    expect(first?.record.originalChars).toBe(THIN.length);
    expect(calls).toHaveLength(1);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.key).toMatch(/^exa:contents:[0-9a-f]{64}$/);

    // Second call for the same URL: cache hit, zero network.
    const second = await service.enrichThinExcerpt({ canonicalUrl: URL, excerptText: THIN });
    expect(second?.record.source).toBe('exa_cache');
    expect(second?.text).toBe(first?.text);
    expect(calls).toHaveLength(1);
  });

  it('returns null when Exa returns text no longer than the thin excerpt', async () => {
    const { service, calls } = serviceWith(
      async () => jsonRes(200, { results: [{ url: URL, text: 'tiny' }] }),
      memoryCache().store,
      async () => ({ ok: false, reason: 'network_error', requestCount: 0 }),
    );
    expect(await service.enrichThinExcerpt({ canonicalUrl: URL, excerptText: THIN })).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('direct fetch runs FIRST and is not cached; a failed Phase 87 Exa look keeps it', async () => {
    const { store, puts } = memoryCache();
    const directHtml =
      '<html><head><style>.x{}</style></head><body><h1>Guide</h1><p>' +
      'Direct article body with all the mission steps. '.repeat(25) +
      '</p><script>evil()</script></body></html>';
    const { service, calls } = serviceWith(
      async () => jsonRes(500, { error: 'exa down' }),
      store,
      async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        bodyText: directHtml,
        requestCount: 1,
        finalUrl: URL,
      }),
    );
    const outcome = await service.enrichThinExcerpt({ canonicalUrl: URL, excerptText: THIN });
    expect(outcome?.record.source).toBe('direct_fetch');
    expect(outcome?.text).toContain('Direct article body');
    expect(outcome?.text).not.toContain('evil()');
    expect(outcome?.text).not.toContain('<p>');
    expect(calls).toHaveLength(1); // Phase 87 second look; Exa down, direct fallback
    expect(puts).toHaveLength(0);
  });

  it('returns null when Exa fails AND the direct fetch fails', async () => {
    const { service } = serviceWith(
      async () => jsonRes(401, { error: 'bad key' }),
      memoryCache().store,
      async () => ({ ok: false, reason: 'network_error', requestCount: 0 }),
    );
    expect(await service.enrichThinExcerpt({ canonicalUrl: URL, excerptText: THIN })).toBeNull();
  });
});

describe('exa enrichment — fact-check search', () => {
  it('runs ONE Lite search and reports the digit-folded match as an observation', async () => {
    const { service, calls } = serviceWith(async (_url, init) => {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      expect(body['type']).toBe('lite');
      return jsonRes(200, {
        results: [
          {
            url: 'https://example.com/news',
            title: 'Sales report',
            highlights: ['the game sold ۲ میلیون copies in week one'],
          },
        ],
      });
    }, memoryCache().store);
    const record = await service.factCheck({
      query: 'the game sold 2 million copies',
      missingTokens: ['2', 'million'],
    });
    expect(calls).toHaveLength(1);
    expect(record?.source).toBe('exa_search');
    expect(record?.results).toHaveLength(1);
    expect(record?.results[0]!.snippet).toContain('۲ میلیون');
    // '2' matches via the digit fold (۲ → 2); 'million' is not in the snippet.
    expect(record?.matchedTokens).toEqual(['2']);
  });

  it('returns null without a query or without missing tokens (no blanket search)', async () => {
    const { service, calls } = serviceWith(
      async () => jsonRes(200, { results: [] }),
      memoryCache().store,
    );
    expect(await service.factCheck({ query: '', missingTokens: ['2'] })).toBeNull();
    expect(await service.factCheck({ query: 'a claim', missingTokens: [] })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('caches the search per query: the second identical fact-check hits the cache', async () => {
    const { store } = memoryCache();
    const { service, calls } = serviceWith(
      async () =>
        jsonRes(200, {
          results: [{ url: 'https://example.com/a', highlights: ['sold 5 copies'] }],
        }),
      store,
    );
    const first = await service.factCheck({ query: 'sold 5 copies', missingTokens: ['5'] });
    expect(first?.source).toBe('exa_search');
    const second = await service.factCheck({ query: 'sold 5 copies', missingTokens: ['5'] });
    expect(second?.source).toBe('exa_search_cache');
    expect(second?.matchedTokens).toEqual(['5']);
    expect(calls).toHaveLength(1);
  });

  it('returns null when the search fails (fail-soft)', async () => {
    const { service } = serviceWith(
      async () => jsonRes(429, { error: 'slow down' }),
      memoryCache().store,
    );
    expect(
      await service.factCheck({ query: 'a claim with 7 items', missingTokens: ['7'] }),
    ).toBeNull();
  });
});

describe('htmlToText', () => {
  it('strips script/style/tags and decodes entities', () => {
    expect(
      htmlToText(
        '<p>Hello&nbsp;&amp;&nbsp;<b>world</b></p><script>x()</script><style>.a{}</style>',
      ),
    ).toBe('Hello & world');
  });
});
