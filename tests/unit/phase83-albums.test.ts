import { describe, expect, it } from 'vitest';
import { extractArticleImages } from '../../src/domain/media/article-images';
import {
  dedupeImageUrls,
  extractImageUrlsFromRawJson,
  isHttpImageUrl,
} from '../../src/domain/media/image-url';
import { assemblePostAlbum } from '../../src/domain/media/post-album';
import {
  EDITORIAL_POST_LABELS,
  renderEditorialPostCaption,
} from '../../src/domain/admin-post/editorial-post-render';
import { createExaEnrichmentService } from '../../src/application/editorial/exa-enrichment';
import { createExaClient } from '../../src/adapters/ai/exa-client';
import { parseFeedDocument } from '../../src/connectors/xml/feed-reader';

/**
 * Phase 83 albums. Fixtures are the providers' real WordPress shapes
 * (entry-content figures + size srcsets, PS tachyon resize URLs,
 * Gematsu gallery thumbs linking fulls, VGC lazy data-srcset), written
 * offline — not live-captured pages. No network anywhere.
 */
const page = (hero: string, body: string) => ({
  html: `<head><meta property="og:image" content="${hero}"></head><body>${body}</body>`,
  bodyHtml: body,
});

describe('Phase 83 article-body extractor, per theme', () => {
  it('Xbox Wire: hero first, srcset capped 1920, relative URL, chrome/related out', () => {
    const body = `<div class="entry-content">
      <figure class="wp-block-image"><img src="https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-campaign-1024x576.jpg" width="1024" height="576"></figure>
      <figure><img src="https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-multiplayer-300x169.jpg"
        srcset="https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-multiplayer-300x169.jpg 300w, https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-multiplayer-1024x576.jpg 1024w, https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-multiplayer.jpg 1920w, https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-multiplayer-2560x1440.jpg 2560w" width="1024" height="576"></figure>
      <img class="xbox-logo" src="https://news.xbox.com/assets/xbox-logo.png" width="1200" height="400">
      <img src="/en-us/wp-content/uploads/sites/2/2026/12/halo-forge.jpg" width="1600" height="900">
      <div class="related-posts"><img src="https://news.xbox.com/en-us/wp-content/uploads/other-game-shot.jpg" width="1200" height="675"></div>
    </div>
    <aside><img src="https://news.xbox.com/en-us/wp-content/uploads/sidebar-shot.jpg" width="1200" height="675"></aside>`;
    expect(
      extractArticleImages({
        ...page(
          'https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-campaign.jpg',
          body,
        ),
        articleUrl: 'https://news.xbox.com/en-us/2026/12/14/halo-campaign-evolved/',
        title: 'Halo Campaign Evolved gets new gameplay',
      }),
    ).toEqual([
      'https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-campaign.jpg',
      'https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-multiplayer.jpg',
      'https://news.xbox.com/en-us/wp-content/uploads/sites/2/2026/12/halo-forge.jpg',
    ]);
  });

  it('PlayStation Blog: tachyon resize, data-src; box art, YouTube thumb, SVG out', () => {
    const body = `<div class="post-single__content">
      <img src="https://blog.playstation.com/tachyon/2026/12/wolverine-combat.jpg?resize=1280%2C720" width="1280" height="720">
      <img data-src="https://blog.playstation.com/tachyon/2026/12/wolverine-city.jpg?resize=1280%2C720" src="data:image/gif;base64,R0" width="1280" height="720">
      <img src="https://blog.playstation.com/tachyon/2026/12/wolverine-box-art.jpg" width="1000" height="1400">
      <img src="https://i.ytimg.com/vi/abc123/maxresdefault.jpg" width="1280" height="720">
      <img src="https://blog.playstation.com/assets/ps-shapes.svg" width="1280" height="720">
      <div class="author-box"><img src="https://blog.playstation.com/tachyon/author-headshot.jpg" width="900" height="900"></div>
    </div>`;
    expect(
      extractArticleImages({
        ...page(
          'https://blog.playstation.com/tachyon/2026/12/wolverine-key.jpg?resize=1280%2C720',
          body,
        ),
        articleUrl: 'https://blog.playstation.com/2026/12/14/wolverine-gameplay/',
        title: 'Marvel Wolverine gameplay deep dive',
      }),
    ).toHaveLength(3);
  });

  it('Gematsu: gallery thumbs resolve to linked fulls, emoji/avatar out, cap 4', () => {
    const shot = (n: number) =>
      `<a href="https://www.gematsu.com/wp-content/uploads/2026/12/persona-shot-${n}.jpg"><img src="https://www.gematsu.com/wp-content/uploads/2026/12/persona-shot-${n}-150x84.jpg" width="150" height="84"></a>`;
    const body = `<div class="post-content">
      <img class="emoji" src="https://s.w.org/images/core/emoji/15.1.0/svg/1f525.svg">
      ${shot(1)}${shot(2)}${shot(3)}${shot(4)}${shot(5)}
      <img src="https://secure.gravatar.com/avatar/abc?s=96" width="900" height="900">
    </div>`;
    const urls = extractArticleImages({
      ...page('https://www.gematsu.com/wp-content/uploads/2026/12/persona-hero.jpg', body),
      articleUrl: 'https://www.gematsu.com/2026/12/persona-6-announced',
      title: 'Persona 6 announced for PS5',
    });
    expect(urls).toHaveLength(4);
    expect(urls[1]).toBe('https://www.gematsu.com/wp-content/uploads/2026/12/persona-shot-1.jpg');
    expect(urls.join()).not.toContain('150x84');
  });

  it('VGC: lazy data-srcset; ads, placeholder, GIF, sub-800, store badge out', () => {
    const body = `<div class="entry-content">
      <img data-srcset="https://www.videogameschronicle.com/files/2026/12/gta-city-770x433.jpg 770w, https://www.videogameschronicle.com/files/2026/12/gta-city.jpg 1920w" src="https://www.videogameschronicle.com/assets/placeholder.jpg" width="770" height="433">
      <img src="https://www.videogameschronicle.com/files/2026/12/gta-beach.jpg" width="1200" height="675">
      <div class="advert"><img src="https://www.videogameschronicle.com/files/ads/casino-banner.jpg" width="1200" height="300"></div>
      <img src="https://www.videogameschronicle.com/files/2026/12/gta-loop.gif" width="1200" height="675">
      <img src="https://www.videogameschronicle.com/files/2026/12/gta-small.jpg" width="640" height="360">
      <img src="https://www.videogameschronicle.com/assets/app-store-badge.png" width="1000" height="300">
    </div>`;
    expect(
      extractArticleImages({
        ...page('https://www.videogameschronicle.com/files/2026/12/gta-hero.jpg', body),
        articleUrl: 'https://www.videogameschronicle.com/news/gta-6-new-screenshots/',
        title: 'GTA 6 gets new screenshots',
      }),
    ).toEqual([
      'https://www.videogameschronicle.com/files/2026/12/gta-hero.jpg',
      'https://www.videogameschronicle.com/files/2026/12/gta-city.jpg',
      'https://www.videogameschronicle.com/files/2026/12/gta-beach.jpg',
    ]);
  });

  it('listicle/roundup/winners keep the hero only; non-album hosts get nothing', () => {
    const body = `<div class="entry-content"><img src="https://news.xbox.com/a/other-game-one.jpg" width="1200" height="675"><img src="https://news.xbox.com/a/other-game-two.jpg" width="1200" height="675"></div>`;
    for (const title of [
      'The 10 best Xbox games of 2026',
      'Game Awards 2026: all the winners',
      'Everything announced at the showcase',
      'Games coming this week',
    ])
      expect(
        extractArticleImages({
          ...page('https://news.xbox.com/a/hero-shot.jpg', body),
          articleUrl: 'https://news.xbox.com/en-us/2026/12/14/post/',
          title,
        }),
      ).toEqual(['https://news.xbox.com/a/hero-shot.jpg']);
    expect(
      extractArticleImages({
        ...page('https://www.ign.com/a/hero.jpg', body),
        articleUrl: 'https://www.ign.com/articles/game',
        title: 'Game revealed',
      }),
    ).toEqual([]);
  });

  it('dedup: WP size variants, resize params and CDN renames of one file', () => {
    expect(
      dedupeImageUrls([
        'https://c.com/halo-campaign-shot.jpg',
        'https://c.com/halo-campaign-shot-1024x576.jpg',
        'https://c.com/halo-campaign-shot.jpg?resize=1280%2C720',
        'https://x.com/halo-campaign-shot-scaled.jpg',
        'https://c.com/halo-forge-shot.jpg',
      ]),
    ).toHaveLength(2);
  });
});

describe('Phase 83 emoji root fix', () => {
  it('emoji is never an image URL — feed, stored rows, dedup', () => {
    const emoji = 'https://s.w.org/images/core/emoji/15.1.0/svg/1f525.svg';
    expect(isHttpImageUrl(emoji)).toBe(false);
    expect(isHttpImageUrl('https://cdn.example.com/emoji/1f525.png')).toBe(false);
    expect(isHttpImageUrl('https://cdn.example.com/emoji-event-shot.jpg')).toBe(true);
    // Already-stored Esports Insider emoji drops on read.
    expect(extractImageUrlsFromRawJson(JSON.stringify({ imageUrl: emoji }))).toEqual([]);
    const xml = `<?xml version="1.0"?><rss><channel><title>EI</title><item><guid>1</guid><link>https://esportsinsider.com/2026/12/final</link><title>Final</title><description><![CDATA[<img class="emoji" src="${emoji}"> Big final]]></description></item></channel></rss>`;
    const parsed = parseFeedDocument(xml);
    expect(parsed.ok && parsed.feed.items[0]?.imageUrl).toBeNull();
  });
});

describe('Phase 83 wantMedia fetch + album/caption', () => {
  const ARTICLE = 'https://news.xbox.com/en-us/2026/12/14/halo/';
  const html = `<head><meta property="og:image" content="https://news.xbox.com/a/halo-hero-shot.jpg"></head>
    <article><div class="entry-content"><p>${'Gameplay detail. '.repeat(80)}</p>
    <img src="https://news.xbox.com/a/halo-combat-shot.jpg" width="1600" height="900">
    <img src="https://news.xbox.com/a/halo-forge-shot.jpg" width="1600" height="900">
    </div></article>`;

  function service() {
    let fetches = 0;
    let exaCalls = 0;
    const svc = createExaEnrichmentService({
      client: createExaClient(async () => {
        exaCalls += 1;
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }, 'test-key'),
      cache: null,
      safeFetch: async () => {
        fetches += 1;
        return {
          ok: true as const,
          status: 200,
          headers: new Headers(),
          bodyText: html,
          requestCount: 1,
          finalUrl: ARTICLE,
        };
      },
      nowMs: () => 1,
    });
    return { svc, fetches: () => fetches, exaCalls: () => exaCalls };
  }

  it('rich text + wantMedia: one direct fetch, media captured, text untouched', async () => {
    const { svc, fetches, exaCalls } = service();
    let images: readonly string[] = [];
    const outcome = await svc.enrichThinExcerpt({
      canonicalUrl: ARTICLE,
      excerptText: 'Rich evidence. '.repeat(160),
      wantMedia: true,
      title: 'Halo gameplay revealed',
      captureArticleImages: (urls) => (images = urls),
    });
    expect(outcome).toBeNull();
    expect(fetches()).toBe(1);
    expect(exaCalls()).toBe(0);
    expect(images).toHaveLength(3);
  });

  it('rich text without wantMedia, and rich non-album host: zero fetches', async () => {
    const { svc, fetches } = service();
    expect(
      await svc.enrichThinExcerpt({ canonicalUrl: ARTICLE, excerptText: 'x'.repeat(2100) }),
    ).toBeNull();
    expect(
      await svc.enrichThinExcerpt({
        canonicalUrl: 'https://www.ign.com/articles/game',
        excerptText: 'x'.repeat(2100),
        wantMedia: true,
      }),
    ).toBeNull();
    expect(fetches()).toBe(0);
  });

  it('thin text reuses the enrichment fetch for media (still one fetch)', async () => {
    const { svc, fetches } = service();
    let images: readonly string[] = [];
    const outcome = await svc.enrichThinExcerpt({
      canonicalUrl: ARTICLE,
      excerptText: 'Stub.',
      wantMedia: true,
      title: 'Halo gameplay revealed',
      captureArticleImages: (urls) => (images = urls),
    });
    expect(outcome?.record.source).toBe('direct_fetch');
    expect(fetches()).toBe(1);
    expect(images).toHaveLength(3);
  });

  it('3 body images assemble a 3-item album; Persian caption fits 1024 whole', () => {
    const urls = [
      'https://news.xbox.com/a/halo-hero-shot.jpg',
      'https://news.xbox.com/a/halo-combat-shot.jpg',
      'https://news.xbox.com/a/halo-forge-shot.jpg',
    ];
    const album = assemblePostAlbum({
      real: urls.map((media, i) => ({ media, sentByUrl: true, assetId: `mda:${i}` })),
    });
    expect(album.ok && album.items.map((i) => i.media)).toEqual(urls);
    const caption = renderEditorialPostCaption(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'گیم‌پلی تازهٔ هیلو رونمایی شد',
        summaryFa: 'متن طولانی خبر با جزئیات کامل بازی. '.repeat(60),
        verdict: 'این تازه شروعشه.',
      }),
    );
    expect(caption.ok).toBe(true);
    if (!caption.ok) return;
    expect(caption.text.length).toBeLessThanOrEqual(1024);
    expect(caption.text).toContain('گیم‌پلی تازهٔ هیلو');
    expect(caption.text.endsWith(EDITORIAL_POST_LABELS.footer)).toBe(true);
  });
});

describe('Phase 83 raw_json merge', () => {
  it('stored hero stays first, body order after, deduped, cap 4', async () => {
    const { addSourceItemImages } = await import('../../src/adapters/db/editorial-store');
    let raw = JSON.stringify({ imageUrl: 'https://news.xbox.com/a/halo-hero-shot.jpg' });
    const executor = {
      query: async () => ({ rows: [], meta: { durationMs: 0, changes: 0 } }),
      first: async () => ({ raw_json: raw }),
      run: async (s: { params?: readonly unknown[] }) => {
        raw = s.params![0] as string;
        return { durationMs: 0, changes: 1 };
      },
      batch: async () => [],
    };
    await addSourceItemImages(executor as never, 'item-1', [
      'https://news.xbox.com/a/halo-hero-shot-1024x576.jpg',
      'https://news.xbox.com/a/halo-combat-shot.jpg',
      'https://news.xbox.com/a/halo-forge-shot.jpg',
      'https://news.xbox.com/a/halo-city-shot.jpg',
      'https://news.xbox.com/a/halo-extra-shot.jpg',
    ]);
    expect(JSON.parse(raw).imageUrls).toEqual([
      'https://news.xbox.com/a/halo-hero-shot.jpg',
      'https://news.xbox.com/a/halo-combat-shot.jpg',
      'https://news.xbox.com/a/halo-forge-shot.jpg',
      'https://news.xbox.com/a/halo-city-shot.jpg',
    ]);
  });
});
