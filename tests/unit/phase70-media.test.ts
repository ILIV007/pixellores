import { describe, expect, it } from 'vitest';
import { dedupeImageUrls, isDirectMp4Url } from '../../src/domain/media/image-url';
import { parseFeedDocument } from '../../src/connectors/xml/feed-reader';
import { extractOgImages, extractOgVideo } from '../../src/connectors/rss';
import { classifyEditorial } from '../../src/domain/publishing/topic-filter';
import { normalizeRawItem } from '../../src/connectors/normalize';
import { parseContentsBody } from '../../src/adapters/ai/exa-client';

describe('phase70 media', () => {
  it('dedup ?w=640, CDN file name, keeps distinct', () => {
    expect(
      dedupeImageUrls([
        'https://c.com/hero-shot-2026.jpg',
        'https://c.com/hero-shot-2026.jpg?w=640',
        'https://x.com/hero-shot-2026.jpg',
        'https://c.com/other-shot-2026.jpg',
      ]),
    ).toHaveLength(2);
  });
  it('direct mp4 only, never YouTube/player', () => {
    expect(isDirectMp4Url('https://cdn.com/t.mp4?x=1')).toBe(true);
    for (const u of [
      'https://www.youtube.com/watch?v=1',
      'https://www.youtube.com/t.mp4',
      'https://player.com/embed/1',
      'http://c.com/t.mp4',
      'https://c.com/t.webm',
    ])
      expect(isDirectMp4Url(u)).toBe(false);
  });
  it('feed video enclosure is video not photo; oversized refused', () => {
    const xml = (len: number) =>
      `<?xml version="1.0"?><rss><channel><title>F</title><item><guid>1</guid><link>https://e.com/a</link><title>Game trailer</title><description>x</description><enclosure url="https://cdn.com/t.mp4" type="video/mp4" length="${len}"/><media:thumbnail xmlns:media="http://search.yahoo.com/mrss/" url="https://cdn.com/a.jpg"/></item></channel></rss>`;
    const a = parseFeedDocument(xml(1000));
    expect(a.ok && a.feed.items[0]).toMatchObject({
      videoUrl: 'https://cdn.com/t.mp4',
      imageUrl: 'https://cdn.com/a.jpg',
    });
    const b = parseFeedDocument(xml(99_000_000));
    expect(b.ok && b.feed.items[0]?.videoUrl).toBeUndefined();
  });
  it('og:video mp4 + JSON-LD gallery', () => {
    const h = `<meta property="og:video" content="https://cdn.com/t.mp4"/><meta property="og:image" content="https://c.com/hero-shot-2026.jpg"/><script type="application/ld+json">{"image":["https://c.com/hero-shot-2026.jpg?w=640",{"url":"https://c.com/second-shot-2026.jpg"}]}</script>`;
    expect(extractOgVideo(h)).toBe('https://cdn.com/t.mp4');
    expect(extractOgImages(h)).toHaveLength(2);
    expect(
      extractOgVideo('<meta property="og:video" content="https://www.youtube.com/embed/1"/>'),
    ).toBeNull();
  });
  it('passing trailer mention does not require video; persisted verdict', async () => {
    expect(
      classifyEditorial({
        title: 'Game delayed to 2027',
        excerpt: 'A trailer was shown last year.',
      }).requiresVideo,
    ).toBe(false);
    const n = await normalizeRawItem({
      connector: 'rss',
      sourceId: 's',
      originLabel: 'https://e.com/f',
      stripDownloads: false,
      nowMs: 1,
      raw: {
        id: '1',
        link: 'https://e.com/game-trailer',
        title: 'Game trailer revealed',
        bodyText: 'x',
        author: null,
        publishedRaw: null,
        videoUrl: 'https://cdn.com/t.mp4',
      },
    });
    expect(n.ok && n.item.rawJson).toMatchObject({
      requiresVideo: true,
      videoUrl: 'https://cdn.com/t.mp4',
    });
  });
  it('Exa contents image survives parsing', () => {
    expect(
      parseContentsBody(
        JSON.stringify({
          results: [{ url: 'https://e.com/a', text: 't', image: 'https://c.com/a.jpg' }],
        }),
      )?.[0]?.image,
    ).toBe('https://c.com/a.jpg');
  });
});
