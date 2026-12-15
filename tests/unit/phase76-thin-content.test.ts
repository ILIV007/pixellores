import { describe, expect, it } from 'vitest';
import { createExaClient, type ExaHttpTransport } from '../../src/adapters/ai/exa-client';
import {
  createExaEnrichmentService,
  EXA_DIRECT_FETCH_BYTE_CAP,
} from '../../src/application/editorial/exa-enrichment';
import type { KvCacheStore } from '../../src/adapters/kv/cache-store';
import { evaluateAutoPublishGate } from '../../src/domain/publishing/auto-gate';
import { classifyEditorial } from '../../src/domain/publishing/topic-filter';
import { buildFactGuardReport } from '../../src/domain/editorial/fact-guard';
import { isVerbatimCredibleQuote } from '../../src/domain/editorial/quote-credibility';
import { renderEditorialPostText } from '../../src/domain/admin-post/editorial-post-render';
import { buildNewsDraftSystemPrompt } from '../../src/domain/ai/prompt';

/**
 * Phase 76 thin-content regressions, synthetic fixtures shaped like the
 * live posts: msg 96 (Xbox, incomplete, 479 chars), 98 (Daredevil minor
 * interview, 198), 99 (Community Awards, winners missing, 109), 100
 * (Gaga/Witcher, 251) and the queued PlayStation composer item whose
 * name was missing. One sentence became two claims because enrichment
 * was optional and no floor existed.
 */
function padTo(text: string, chars: number): string {
  const padded = (text + ' ' + 'detail '.repeat(200)).slice(0, chars);
  return padded.endsWith(' ') ? `${padded.slice(0, -1)}l` : padded;
}
const THIN_SHAPES: readonly [string, string, number][] = [
  ['msg96 Xbox incomplete', 'Xbox shared an update about its plans for players this year.', 479],
  ['msg98 Daredevil interview', 'The Marvel star talks Daredevil in a new interview.', 198],
  ['msg99 Community Awards', 'The Community Awards winners were announced tonight.', 109],
  ['msg100 Gaga/Witcher', 'Lady Gaga films her Witcher debut in a behind-the-scenes video.', 251],
  ['queued PlayStation composer', 'PlayStation has named the composer for its next game.', 164],
];

const SUMMARY =
  'این خبر جزئیات تازه و مهمی برای بازیکنان دارد و استودیو آن را رسماً تأیید کرده است. '.repeat(9);
function cleanReport(claimCount: number): unknown {
  const draftClaims = Array.from({ length: claimCount }, (_u, i) => ({
    text: `ادعای آزمون ${i} بر پایهٔ شواهد ثبت‌شده ارائه شد.`,
    evidenceIds: ['item-1'],
  }));
  return buildFactGuardReport({
    snapshot: { sourceItemId: 'item-1', contentHash: 'a'.repeat(64) },
    evidence: {
      evidenceId: 'item-1',
      excerptText: draftClaims.map((c) => c.text).join(' '),
      excerptTruncated: false,
    },
    draftClaims,
    draftHeadlineFa: 'تیتر آزمون',
    draftSummaryFa: 'خلاصهٔ آزمون.',
    draftSourceItemId: 'item-1',
  });
}
function doc(excerptText: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    headlineFa: 'برنده‌های جایزهٔ کامیونیتی اعلام شدند',
    summaryFa: SUMMARY,
    verdict: 'برداشت پایانی: این فهرست ارزش دنبال‌کردن دارد.',
    modelClaims: [
      { text: 'بازی الف جایزهٔ بهترین روایت را گرفت.', evidenceIds: ['item-1'] },
      { text: 'استودیوی ب در دستهٔ هنری برنده شد.', evidenceIds: ['item-1'] },
      { text: 'مراسم با حضور سازندگان مستقل برگزار شد.', evidenceIds: ['item-1'] },
    ],
    sourceReport: { sourceItemId: 'item-1', sourceName: 'Fixture', excerptText },
    factGuard: cleanReport(3),
    ...overrides,
  });
}
const ENRICHED =
  'The Community Awards winners were announced tonight. Game A won Best Narrative, ' +
  'Studio B won the Art category and Composer C won Best Score, the organisers confirmed. ' +
  'Each category was voted on by players over three weeks, with the full list published ' +
  'alongside the runners-up and the jury notes for every award. '.repeat(12);

describe('Phase 76 evidence floor', () => {
  it.each(THIN_SHAPES)('%s (%i chars) is refused by the auto gate', (_name, text, chars) => {
    const excerpt = padTo(text, chars);
    expect(excerpt.trim().length).toBe(chars);
    expect(evaluateAutoPublishGate(doc(excerpt))).toMatchObject({
      kind: 'refused',
      reason: 'thin_evidence',
    });
  });
  it('a missing excerpt is thin, an enriched awards article is eligible', () => {
    expect(evaluateAutoPublishGate(doc(''))).toMatchObject({ reason: 'thin_evidence' });
    expect(ENRICHED.length).toBeGreaterThanOrEqual(800);
    expect(
      evaluateAutoPublishGate(doc(ENRICHED), {
        title: 'Community Awards winners announced for games',
        excerpt: 'The winners were announced.',
        canonicalUrl: 'https://example.com/news/awards',
      }).kind,
    ).toBe('eligible_auto');
  });
  it('an old auto-approved minor interview re-classifies as reject at the gate', () => {
    expect(
      evaluateAutoPublishGate(doc(ENRICHED), {
        title: 'Marvel star talks Daredevil series in new interview',
        excerpt: 'He hints at what comes next for the Disney+ series and its cast.',
        canonicalUrl: 'https://www.ign.com/articles/daredevil-interview',
      }),
    ).toMatchObject({ kind: 'refused', reason: 'off_topic_source', detail: 'minor_screen_talk' });
  });
});

describe('Phase 76 geek filter', () => {
  const long = ' The report names the people involved and what was actually said in public.';
  const lane = (title: string, excerpt = '') =>
    classifyEditorial({
      title,
      excerpt: excerpt + long,
      canonicalUrl: 'https://www.ign.com/articles/x',
    });
  it('interview/leak/tease/hint/reacts/talks without a strong event are rejected', () => {
    for (const title of [
      'Marvel star talks Daredevil series in new interview',
      'Batman film leak hints at the villain',
      'Star Wars actor teases a return in the new film',
      'Superman star reacts to a fan theory about the film',
      'Dune actor hints at a bigger role in the film',
    ]) {
      expect(lane(title), title).toMatchObject({ lane: 'reject', reason: 'minor_screen_talk' });
    }
  });
  it('reveals or a director alone are not a major event', () => {
    expect(lane('Batman film director reveals his favourite scene').lane).toBe('reject');
    expect(lane('Marvel reveals a new poster for the film').lane).toBe('reject');
  });
  it('trailer, release date, explicit casting, renewal and record stay geek culture', () => {
    for (const title of [
      'Marvel star talks Daredevil series as the trailer arrives',
      'Batman film interview confirms the release date',
      'Star Wars actor hints at the film, cast as the new villain',
      'Invincible animated series renewed after the cast interview',
      'Demon Slayer film interview after a box office record',
    ]) {
      expect(lane(title).lane, title).toBe('geek_culture');
    }
  });
  it('games and updates are untouched, interviews included', () => {
    expect(lane('Witcher 4 game developer talks update in interview').lane).toBe('core_gaming');
    expect(lane('Fallout game update: developer hints at the next patch').lane).toBe('core_gaming');
    expect(lane('PlayStation game composer interview about the score').lane).toBe('core_gaming');
  });
});

describe('Phase 76 quote validator', () => {
  const evidence =
    'The Witcher 4 score is by Composer C. Composer C said, "The Witcher themes return in a new form." ' +
    'The page continued with unrelated sections and listings. '.repeat(20) +
    'Elsewhere, a football coach, Dana Reed, said, "Our striker is fit for Saturday."';
  it('verbatim + story-related passes; a neighbouring-story quote does not', () => {
    const story = 'The Witcher 4\nآهنگساز بازی مشخص شد';
    expect(
      isVerbatimCredibleQuote(
        { text: 'The Witcher themes return in a new form.', attribution: 'Composer C' },
        evidence,
        story,
      ),
    ).toBe(true);
    expect(
      isVerbatimCredibleQuote(
        { text: 'Our striker is fit for Saturday.', attribution: 'Dana Reed' },
        evidence,
        story,
      ),
    ).toBe(false);
    expect(
      isVerbatimCredibleQuote(
        { text: 'The themes will return somehow.', attribution: 'Composer C' },
        evidence,
        story,
      ),
    ).toBe(false);
  });
  it('the renderer drops the unrelated quote and keeps the related one', () => {
    const base = { gameName: 'The Witcher 4' };
    const unrelated = renderEditorialPostText(
      doc(evidence + ' ' + ENRICHED, {
        ...base,
        quote: { text: 'Our striker is fit for Saturday.', attribution: 'Dana Reed' },
      }),
    );
    expect(unrelated.ok && unrelated.text).not.toContain('striker');
    const related = renderEditorialPostText(
      doc(evidence + ' ' + ENRICHED, {
        ...base,
        quote: { text: 'The Witcher themes return in a new form.', attribution: 'Composer C' },
      }),
    );
    expect(related.ok && related.text).toContain('Witcher themes');
  });
});

describe('Phase 76 enrichment order and reasons', () => {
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
  const url = 'https://example.com/news/awards';
  it('direct first: host/www only, 2 MiB cap, failed Phase 87 Exa look keeps direct', async () => {
    let exaCalls = 0;
    let seen: { allowedHosts: readonly string[]; byteCap: number } | undefined;
    const service = createExaEnrichmentService({
      client: createExaClient(async () => {
        exaCalls += 1;
        return new Response('{}', { status: 500 });
      }, 'test-key'),
      cache: memoryCache(),
      safeFetch: async (input) => {
        seen = input;
        return {
          ok: true as const,
          status: 200,
          headers: new Headers(),
          bodyText: `<article><p>${ENRICHED}</p></article>`,
          requestCount: 1,
          finalUrl: url,
        };
      },
      nowMs: () => Date.now(),
    });
    const outcome = await service.enrichThinExcerpt({ canonicalUrl: url, excerptText: 'thin' });
    expect(outcome?.record.source).toBe('direct_fetch');
    expect(exaCalls).toBe(1);
    expect(seen?.allowedHosts).toEqual(['example.com', 'www.example.com']);
    expect(seen?.byteCap).toBe(2 * 1024 * 1024);
    expect(EXA_DIRECT_FETCH_BYTE_CAP).toBe(2 * 1024 * 1024);
  });
  it('failures carry stable reason codes; thin Exa text is not accepted', async () => {
    const reasons: string[] = [];
    const transport: ExaHttpTransport = async () =>
      new Response(JSON.stringify({ results: [{ url, text: 'still thin' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const service = createExaEnrichmentService({
      client: createExaClient(transport, 'test-key'),
      cache: memoryCache(),
      safeFetch: async () => ({
        ok: true as const,
        status: 403,
        headers: new Headers(),
        bodyText: 'blocked',
        requestCount: 1,
        finalUrl: url,
      }),
      nowMs: () => Date.now(),
    });
    expect(
      await service.enrichThinExcerpt({
        canonicalUrl: url,
        excerptText: 'thin',
        logReason: (code) => reasons.push(code),
      }),
    ).toBeNull();
    expect(reasons).toEqual(['direct_http_403', 'exa_thin']);
  });
  it('cached Exa serves the second attempt after a direct failure', async () => {
    let exaCalls = 0;
    const service = createExaEnrichmentService({
      client: createExaClient(async () => {
        exaCalls += 1;
        return new Response(JSON.stringify({ results: [{ url, text: ENRICHED }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }, 'test-key'),
      cache: memoryCache(),
      safeFetch: async () => ({ ok: false as const, reason: 'timeout' as const, requestCount: 0 }),
      nowMs: () => Date.now(),
    });
    expect(
      (await service.enrichThinExcerpt({ canonicalUrl: url, excerptText: 'thin' }))?.record.source,
    ).toBe('exa_contents');
    expect(
      (await service.enrichThinExcerpt({ canonicalUrl: url, excerptText: 'thin' }))?.record.source,
    ).toBe('exa_cache');
    expect(exaCalls).toBe(1);
  });
});

describe('Phase 76 headline payoff prompt', () => {
  it('demands winners/categories and composer/actor+role, evidence only', () => {
    const prompt = buildNewsDraftSystemPrompt();
    expect(prompt).toContain('اسم برنده‌ها و دستهٔ هرکدام');
    expect(prompt).toContain('آهنگساز/بازیگر');
    expect(prompt).toContain('فقط و فقط از روی شواهد');
    expect(prompt).toContain('آن را نساز');
  });
});
