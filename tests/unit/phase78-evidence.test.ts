import { describe, expect, it } from 'vitest';
import { createExaClient } from '../../src/adapters/ai/exa-client';
import {
  createExaEnrichmentService,
  type ExaEnrichmentDeps,
} from '../../src/application/editorial/exa-enrichment';
import type { KvCacheStore } from '../../src/adapters/kv/cache-store';
import { factCheckCandidates } from '../../src/application/editorial/prepare-draft-handler';
import { buildFactGuardReport } from '../../src/domain/editorial/fact-guard';
import {
  evaluateAutoPublishGate,
  HEAVY_CORROBORATION_MISS_LABEL,
} from '../../src/domain/publishing/auto-gate';
import {
  classifyEditorial,
  hasPiracyDownloadLanguage,
  isCompleteCrackReport,
  isCrackSubject,
} from '../../src/domain/publishing/topic-filter';
import { extractAllowlistedGamePageHrefs } from '../../src/domain/game-links/game-page-links';

/**
 * Phase 78 evidence: uncertain-band Exa second look (#38), up to three
 * fact-check claims with a gate-visible heavy-miss warning (#39), crack
 * deferred to post-enrichment judging (#5), store href capture (#52).
 * Offline fakes only.
 */
const URL = 'https://example.com/news/game';
const text = (chars: number, seed = 'article detail ') =>
  seed
    .repeat(Math.ceil(chars / seed.length))
    .slice(0, chars)
    .trimEnd()
    .padEnd(chars, 'x');

function memoryCache(): KvCacheStore {
  const map = new Map<string, string>();
  return {
    async get(key) {
      const value = map.get(key);
      return value === undefined ? { ok: true, found: false } : { ok: true, found: true, value };
    },
    async put(key, value) {
      map.set(key, value);
      return { ok: true };
    },
    async delete(key) {
      map.delete(key);
      return { ok: true };
    },
  };
}

function service(opts: {
  directHtml?: string | null;
  exaText?: string | null;
  cache?: KvCacheStore;
}): { svc: ReturnType<typeof createExaEnrichmentService>; exaCalls: () => number } {
  let calls = 0;
  const safeFetch: ExaEnrichmentDeps['safeFetch'] =
    opts.directHtml == null
      ? async () => ({ ok: false as const, reason: 'network_error' as const, requestCount: 0 })
      : async () => ({
          ok: true as const,
          status: 200,
          headers: new Headers(),
          bodyText: opts.directHtml!,
          requestCount: 1,
          finalUrl: URL,
        });
  const svc = createExaEnrichmentService({
    client: createExaClient(async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          results: opts.exaText == null ? [] : [{ url: URL, text: opts.exaText }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }, 'test-key'),
    cache: opts.cache ?? memoryCache(),
    safeFetch,
    nowMs: () => Date.now(),
  });
  return { svc, exaCalls: () => calls };
}

describe('Phase 78 #38 uncertain band', () => {
  it('rich evidence (>=2000) is never fetched', async () => {
    const { svc, exaCalls } = service({ directHtml: `<article>${text(3000)}</article>` });
    expect(await svc.enrichThinExcerpt({ canonicalUrl: URL, excerptText: text(2000) })).toBeNull();
    expect(exaCalls()).toBe(0);
  });
  it('uncertain + direct failed: Exa second look replaces only on genuine gain', async () => {
    const { svc, exaCalls } = service({ exaText: text(1600, 'full article ') });
    const outcome = await svc.enrichThinExcerpt({ canonicalUrl: URL, excerptText: text(900) });
    expect(outcome?.record.source).toBe('exa_contents');
    expect(outcome?.text.length).toBe(1600);
    expect(exaCalls()).toBe(1);
  });
  it('marginal Exa text does not replace, is cached, and is never re-bought', async () => {
    const cache = memoryCache();
    const reasons: string[] = [];
    const { svc, exaCalls } = service({ exaText: text(1000, 'same story '), cache });
    expect(
      await svc.enrichThinExcerpt({
        canonicalUrl: URL,
        excerptText: text(900),
        logReason: (c) => reasons.push(c),
      }),
    ).toBeNull();
    expect(reasons).toContain('exa_marginal');
    // Retry: cache answers, zero new Exa calls.
    expect(
      await svc.enrichThinExcerpt({
        canonicalUrl: URL,
        excerptText: text(900),
        logReason: (c) => reasons.push(c),
      }),
    ).toBeNull();
    expect(reasons).toContain('exa_cache_marginal');
    expect(exaCalls()).toBe(1);
  });
  it('direct still-uncertain gets the Exa look; the longer text wins', async () => {
    const { svc, exaCalls } = service({
      directHtml: `<article><p>${text(1400, 'direct body ')}</p></article>`,
      exaText: text(1900, 'exa fuller '),
    });
    const outcome = await svc.enrichThinExcerpt({ canonicalUrl: URL, excerptText: text(900) });
    expect(exaCalls()).toBe(1);
    expect(outcome?.record.source).toBe('exa_contents');
    expect(outcome?.text.length).toBe(1900);
  });
  it('direct rich settles an uncertain excerpt with zero Exa calls', async () => {
    const { svc, exaCalls } = service({
      directHtml: `<article><p>${text(2600, 'direct rich ')}</p></article>`,
      exaText: text(3000),
    });
    const outcome = await svc.enrichThinExcerpt({ canonicalUrl: URL, excerptText: text(900) });
    expect(outcome?.record.source).toBe('direct_fetch');
    expect(exaCalls()).toBe(0);
  });
  it('Phase 87: thin direct in [800,2000) gets the Exa look, direct stays fallback', async () => {
    const fuller = service({
      directHtml: `<article><p>${text(820, 'just enough ')}</p></article>`,
      exaText: text(1500, 'exa fuller '),
    });
    const won = await fuller.svc.enrichThinExcerpt({ canonicalUrl: URL, excerptText: text(790) });
    expect(fuller.exaCalls()).toBe(1);
    expect(won?.record.source).toBe('exa_contents');
    expect(won?.text.length).toBe(1500);
    const empty = service({
      directHtml: `<article><p>${text(820, 'just enough ')}</p></article>`,
    });
    const kept = await empty.svc.enrichThinExcerpt({ canonicalUrl: URL, excerptText: text(790) });
    expect(empty.exaCalls()).toBe(1);
    expect(kept?.record.source).toBe('direct_fetch');
  });
});

describe('Phase 78 #52 store href capture', () => {
  it('allowlist only, root skipped, deduped, capped', () => {
    const html = [
      '<a href="https://store.steampowered.com/app/123/Game/">Steam</a>',
      '<a href="https://store.steampowered.com/app/123/Game/">again</a>',
      '<a href="https://store.steampowered.com/">home</a>',
      '<a href="https://evil.example/app/1">no</a>',
      '<a href="http://store.steampowered.com/app/2">http</a>',
      '<a href="https://www.gog.com/en/game/x?a=1&amp;b=2">GOG</a>',
      '<a href="https://store.playstation.com/en-us/product/1">PS</a>',
      '<a href="https://www.xbox.com/en-us/games/x">Xbox</a>',
      '<a href="https://store.epicgames.com/en-US/p/x">Epic</a>',
    ].join(' ');
    expect(extractAllowlistedGamePageHrefs(html)).toEqual([
      'https://store.steampowered.com/app/123/Game/',
      'https://www.gog.com/en/game/x?a=1&b=2',
      'https://store.playstation.com/en-us/product/1',
      'https://www.xbox.com/en-us/games/x',
    ]);
  });
  it('direct fetch reports article-block hrefs only, even when text is marginal', async () => {
    const captured: string[][] = [];
    const { svc } = service({
      directHtml:
        '<nav><a href="https://store.steampowered.com/app/999/Other/">nav</a></nav>' +
        `<article><p>${text(950, 'short body ')}</p>` +
        '<a href="https://store.steampowered.com/app/123/Game/">Steam</a></article>',
      exaText: null,
    });
    const outcome = await svc.enrichThinExcerpt({
      canonicalUrl: URL,
      excerptText: text(900),
      captureGamePageUrls: (urls) => captured.push([...urls]),
    });
    expect(outcome).toBeNull(); // marginal text, original kept
    expect(captured).toEqual([['https://store.steampowered.com/app/123/Game/']]);
  });
});

describe('Phase 78 #5 crack deferred', () => {
  const dso = 'https://www.dsogaming.com/news/game-x-cracked/';
  it('report stub passes intake; full evidence decides; piracy always rejects', () => {
    expect(
      classifyEditorial({
        title: 'Game X has been cracked',
        excerpt: 'It happened.',
        canonicalUrl: dso,
      }).lane,
    ).not.toBe('reject');
    expect(isCrackSubject('Game X has been cracked', dso)).toBe(true);
    expect(isCompleteCrackReport('Game X cracked', 'It happened.', dso)).toBe(false);
    expect(
      isCompleteCrackReport(
        'Game X cracked',
        'The Denuvo anti-tamper DRM was cracked by the EMPRESS group after 200 days.',
        dso,
      ),
    ).toBe(true);
    // Intake hard reject unchanged, and the same lens covers enriched text.
    expect(
      classifyEditorial({
        title: 'Game X cracked',
        excerpt: 'Denuvo cracked by EMPRESS group. Free download here.',
        canonicalUrl: dso,
      }).reason,
    ).toBe('piracy_download');
    expect(hasPiracyDownloadLanguage('grab it: magnet:?xt=urn:btih:abc')).toBe(true);
    expect(hasPiracyDownloadLanguage('the DRM was removed by the group')).toBe(false);
    expect(
      classifyEditorial({
        title: 'Game X cracked',
        excerpt: 'It happened.',
        canonicalUrl: 'https://www.ign.com/articles/game-x-cracked',
      }).reason,
    ).toBe('crack_incomplete_report');
  });
});

describe('Phase 78 #39 fact-check claims', () => {
  it('unwitnessed first, then heavy, deduped, capped at 3, Persian digits', () => {
    const claims = [
      { text: 'بازی ۲ میلیون نسخه فروخت.' },
      { text: 'شکایت سهامدار با افت ۴۷٪ ثبت شد.' },
      { text: 'شایعهٔ استعفای مدیر با ۳ گزارش همراه شد.' },
      { text: 'فروش ۵ میلیون نسخه‌ای دیگر هم اعلام شد.' },
      { text: 'ادعای عادی بدون عدد.' },
    ];
    const guard = {
      claims: [
        {
          claimIndex: 0,
          reviewRequired: true,
          findings: [{ lens: 'numbers', code: 'number_not_observed_in_evidence', tokens: ['۲'] }],
        },
      ],
    } as never;
    const candidates = factCheckCandidates(guard, claims);
    expect(candidates.map((c) => [c.claimIndex, c.kind])).toEqual([
      [0, 'unwitnessed_number'],
      [1, 'heavy'],
      [2, 'heavy'],
    ]);
    expect(candidates[1]!.tokens).toContain('۴۷');
  });
  it('heavy miss is a gate-visible warning, never a verdict change', () => {
    const claimTexts = [
      'بازی الف جایزهٔ بهترین روایت را گرفت.',
      'استودیوی ب در دستهٔ هنری برنده شد.',
      'مراسم با حضور سازندگان مستقل برگزار شد.',
    ];
    const report = buildFactGuardReport({
      snapshot: { sourceItemId: 'item-1', contentHash: 'a'.repeat(64) },
      evidence: {
        evidenceId: 'item-1',
        excerptText: claimTexts.join(' '),
        excerptTruncated: false,
      },
      draftClaims: claimTexts.map((text) => ({ text, evidenceIds: ['item-1'] })),
      draftHeadlineFa: 'تیتر آزمون',
      draftSummaryFa: 'خلاصهٔ آزمون.',
      draftSourceItemId: 'item-1',
    });
    const doc = (miss: boolean) =>
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'برنده‌های جایزه اعلام شدند',
        summaryFa:
          'این خبر جزئیات تازه و مهمی برای بازیکنان دارد و استودیو آن را رسماً تأیید کرده است. '.repeat(
            9,
          ),
        verdict: 'برداشت پایانی: این فهرست ارزش دنبال‌کردن دارد.',
        modelClaims: claimTexts.map((text) => ({ text, evidenceIds: ['item-1'] })),
        sourceReport: {
          sourceItemId: 'item-1',
          sourceName: 'Fixture',
          excerptText: text(1200, 'awards article '),
        },
        factGuard: report,
        ...(miss
          ? {
              externalCorroboration: {
                query: claimTexts[0],
                searchedAtMs: 1,
                results: [],
                matchedTokens: [],
                source: 'exa_search',
                heavyCorroborationMiss: true,
              },
            }
          : {}),
      });
    const clean = evaluateAutoPublishGate(doc(false));
    const warned = evaluateAutoPublishGate(doc(true));
    expect(clean.kind).toBe('eligible_auto');
    expect(warned.kind).toBe('eligible_auto');
    if (warned.kind === 'eligible_auto' && clean.kind === 'eligible_auto') {
      expect(warned.limitationLabels).toEqual([
        ...clean.limitationLabels,
        HEAVY_CORROBORATION_MISS_LABEL,
      ]);
    }
  });
});
