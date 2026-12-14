import { describe, expect, it } from 'vitest';
import { extractArticleVideo, type ArticleVideo } from '../../src/domain/media/article-video';
import { createExaEnrichmentService } from '../../src/application/editorial/exa-enrichment';
import {
  renderEditorialPostCaption,
  renderEditorialPostText,
} from '../../src/domain/admin-post/editorial-post-render';
import {
  applyRewriteToDocument,
  type StoredDraftDocument,
} from '../../src/domain/editorial/mapper';

const LINK = 'https://www.youtube.com/watch?v=abcDEF123_-';
const page = (head: string, body: string) =>
  `<html><head>${head}</head><body><article>${body}</article><aside><a href="https://youtu.be/zzzzzzzzzzz">related</a></aside></body></html>`;
const block = (body: string) => body;

describe('Phase 84 article video extraction', () => {
  it('direct unsigned MP4 first; signed/HLS/age-gated yield no video', () => {
    const body = '<video src="https://cdn.example.com/trailer.mp4"></video>';
    expect(extractArticleVideo(page('', body), block(body), 'https://example.com/a')).toEqual({
      videoUrl: 'https://cdn.example.com/trailer.mp4',
    });
    for (const bad of [
      '<video src="https://cdn.example.com/t.mp4?token=abc&expires=9"></video>',
      '<video src="https://cdn.example.com/t.m3u8"></video>',
      '<video src="https://cdn.example.com/t.mp4?X-Amz-Signature=x"></video>',
    ])
      expect(
        extractArticleVideo(page('', bad), block(bad), 'https://example.com/a').videoUrl,
      ).toBeUndefined();
    const gated = '<div class="age-gate"></div>' + body;
    expect(
      extractArticleVideo(page('', gated), block(gated), 'https://example.com/a').videoUrl,
    ).toBeUndefined();
  });

  it('YouTube embed/watch/shorts/youtu.be from the article itself, cleaned; embed wins', () => {
    for (const u of [
      'https://www.youtube-nocookie.com/embed/abcDEF123_-?rel=0',
      'https://www.youtube.com/watch?v=abcDEF123_-&t=30s',
      'https://www.youtube.com/shorts/abcDEF123_-',
      'https://youtu.be/abcDEF123_-?si=xyz',
    ]) {
      const body = `<iframe src="${u}"></iframe>`;
      expect(extractArticleVideo(page('', body), block(body), 'https://example.com/a')).toEqual({
        trailerLinkUrl: LINK,
      });
    }
    const both =
      '<a href="https://youtu.be/aaaaaaaaaaa">old</a><iframe src="https://www.youtube.com/embed/abcDEF123_-"></iframe>';
    expect(
      extractArticleVideo(page('', both), block(both), 'https://example.com/a').trailerLinkUrl,
    ).toBe(LINK);
    // og:video embed in the head is the article's own too.
    expect(
      extractArticleVideo(
        page(
          '<meta property="og:video" content="https://www.youtube.com/embed/abcDEF123_-"/>',
          'x',
        ),
        'x',
        'https://example.com/a',
      ).trailerLinkUrl,
    ).toBe(LINK);
  });

  it('invalid/foreign ids and non-video YouTube URLs rejected', () => {
    for (const u of [
      'https://www.youtube.com/embed/short',
      'https://www.youtube.com/embed/abcDEF123_-extra',
      'https://youtube.com.evil.example/embed/abcDEF123_-',
      'https://evil-youtube.com/embed/abcDEF123_-',
      'https://www.youtube.com/playlist?list=abcDEF123_-',
      'https://www.youtube.com/@channel',
      'https://vimeo.com/12345678901',
    ]) {
      const body = `<a href="${u}">v</a>`;
      expect(
        extractArticleVideo(page('', body), block(body), 'https://example.com/a').trailerLinkUrl,
        u,
      ).toBeUndefined();
    }
  });

  it('PlayStation og:video is a loop, never the trailer; its embed is the link', () => {
    const body = '<iframe src="https://www.youtube.com/embed/abcDEF123_-"></iframe>';
    const html = page(
      '<meta property="og:video" content="https://cdn.example.com/loop.mp4"/>',
      body,
    );
    expect(extractArticleVideo(html, block(body), 'https://blog.playstation.com/2026/x')).toEqual({
      animationUrl: 'https://cdn.example.com/loop.mp4',
      trailerLinkUrl: LINK,
    });
  });
});

function service(html: string, probe: { type: string; total: number }) {
  const calls: string[] = [];
  const svc = createExaEnrichmentService({
    client: null,
    cache: null,
    nowMs: () => Date.now(),
    safeFetch: async (input) => {
      calls.push(input.url);
      const isProbe = input.headers['range'] !== undefined;
      return {
        ok: true as const,
        status: isProbe ? 206 : 200,
        headers: new Headers(
          isProbe
            ? { 'content-type': probe.type, 'content-range': `bytes 0-0/${probe.total}` }
            : { 'content-type': 'text/html' },
        ),
        bodyText: isProbe ? '\0' : html,
        requestCount: 1,
        finalUrl: input.url,
      };
    },
  });
  return { svc, calls };
}

describe('Phase 84 enrichment rescue + probe', () => {
  const article = (body: string) =>
    `<article><p>${'Full trailer article text with real detail. '.repeat(30)}</p>${body}</article>`;

  it('rich evidence still gets one direct fetch for video, no Exa, text untouched', async () => {
    const { svc, calls } = service(article('<video src="https://cdn.example.com/t.mp4"></video>'), {
      type: 'video/mp4',
      total: 5_000_000,
    });
    let got: ArticleVideo | null = null;
    const out = await svc.enrichThinExcerpt({
      canonicalUrl: 'https://example.com/trailer',
      excerptText: 'x'.repeat(2500),
      wantVideo: true,
      captureVideo: (v) => (got = v),
    });
    expect(out).toBeNull();
    expect(got).toEqual({ videoUrl: 'https://cdn.example.com/t.mp4' });
    expect(calls).toEqual(['https://example.com/trailer', 'https://cdn.example.com/t.mp4']);
  });

  it.each([
    ['oversize', { type: 'video/mp4', total: 21 * 1024 * 1024 }],
    ['wrong type', { type: 'text/html', total: 1000 }],
  ])('%s MP4 dropped, article YouTube link kept', async (_n, probe) => {
    const { svc } = service(
      article(
        '<video src="https://cdn.example.com/t.mp4"></video><iframe src="https://www.youtube.com/embed/abcDEF123_-"></iframe>',
      ),
      probe,
    );
    let got: ArticleVideo | null = null;
    await svc.enrichThinExcerpt({
      canonicalUrl: 'https://example.com/trailer',
      excerptText: 'thin',
      wantVideo: true,
      captureVideo: (v) => (got = v),
    });
    expect(got).toEqual({ trailerLinkUrl: LINK });
  });

  it('no wantVideo: rich evidence fetches nothing', async () => {
    const { svc, calls } = service(article(''), { type: 'video/mp4', total: 1 });
    expect(
      await svc.enrichThinExcerpt({
        canonicalUrl: 'https://example.com/a',
        excerptText: 'x'.repeat(2500),
      }),
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

const doc = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    headlineFa: 'تریلر تازه بازی منتشر شد',
    summaryFa: 'جزئیات تریلر و تاریخ انتشار بازی مشخص شده است.\nپ.ن: یک نکته آخر.',
    verdict: 'حرف آخر درباره بازی است.',
    modelClaims: [{ text: 'فکت' }],
    sourceReport: { sourceName: 'IGN', excerptText: 'a trailer' },
    trailerLinkUrl: LINK,
    ...o,
  });

describe('Phase 84 deterministic trailer link render', () => {
  it('Persian text_link, no URL/source in text, پ.ن still last before footer', () => {
    const r = renderEditorialPostText(doc());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text).not.toContain('youtube');
    expect(r.text).not.toContain('IGN');
    const link = r.envelope.entities.find((e) => e.type === 'text_link');
    expect(link?.url).toBe(LINK);
    expect(r.text.slice(link!.offset, link!.offset + link!.length)).toBe('🎬 تماشای ویدیو');
    expect(r.text.indexOf('تماشای ویدیو')).toBeLessThan(r.text.indexOf('پ.ن:'));
    expect(r.text.trimEnd().endsWith('@pixellores')).toBe(true);
  });

  it('caption trim (album-safe 1024) never drops the link; invalid stored link never renders', () => {
    const r = renderEditorialPostCaption(
      doc({ summaryFa: 'جزئیات طولانی تریلر بازی و گیم‌پلی آن '.repeat(60) }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text.length).toBeLessThanOrEqual(1024);
    expect(r.envelope.entities.find((e) => e.type === 'text_link')?.url).toBe(LINK);
    const bad = renderEditorialPostText(doc({ trailerLinkUrl: 'https://youtu.be/abcDEF123_-' }));
    expect(bad.ok && bad.envelope.entities.some((e) => e.type === 'text_link')).toBe(false);
  });

  it('Gemini rewrite can neither drop nor invent the stored link', () => {
    const stored = JSON.parse(doc()) as StoredDraftDocument;
    const rewritten = applyRewriteToDocument(stored, {
      headlineFa: 'تیتر بازنویسی‌شده',
      summaryFa: 'متن بازنویسی‌شده بدون هیچ لینکی.',
      verdict: 'حکم تازه',
      categoryEmoji: '🎮',
      trustLabel: 'رسمی',
      model: 'gemini',
      promptVersion: 'v1',
      soulVersion: 'v1',
      attempts: 1,
      rewrittenAtMs: 1,
    });
    expect(rewritten['trailerLinkUrl']).toBe(LINK);
    const r = renderEditorialPostText(JSON.stringify(rewritten));
    expect(r.ok && r.envelope.entities.find((e) => e.type === 'text_link')?.url).toBe(LINK);
  });
});
