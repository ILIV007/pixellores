import { describe, expect, it } from 'vitest';
import { parseFeedDocument } from '../../src/connectors/xml/feed-reader';
import { classifyEditorial } from '../../src/domain/publishing/topic-filter';
import { dedupeImageUrls } from '../../src/domain/media/image-url';
import { parseEpicFreeGamesResponse } from '../../src/connectors/epic-free-games';
import { normalizeRawItem } from '../../src/connectors/normalize';

describe('phase68 providers', () => {
  it('prefers encoded body, keeps categories and distinct images up to 4', async () => {
    const long = 'Full article detail. '.repeat(20);
    const xml = `<rss xmlns:content="x" xmlns:media="y"><channel><title>T</title><item><title>Game</title><link>https://e.com/a</link><category>Games</category><category>PS5</category><description><![CDATA[short <img src="https://c.com/1.jpg?width=300">]]></description><content:encoded><![CDATA[${long}<img src="https://c.com/1.jpg?width=1200"><img src="https://c.com/2.jpg"><img src="https://c.com/3.jpg"><img src="https://c.com/4.jpg"><img src="https://c.com/5.jpg">]]></content:encoded></item></channel></rss>`;
    const p = parseFeedDocument(xml);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const i = p.feed.items[0]!;
    expect(i.bodyText).toContain('Full article');
    expect(i.categories).toEqual(['Games', 'PS5']);
    expect(i.imageUrls).toHaveLength(4);
    expect(i.imageUrls?.[0]).toContain('1.jpg');
    const n = await normalizeRawItem({
      connector: 'rss',
      sourceId: 's',
      originLabel: 'x',
      raw: {
        id: '1',
        link: i.link,
        title: i.title,
        bodyText: i.bodyText,
        author: null,
        publishedRaw: null,
        imageUrl: i.imageUrl,
        imageUrls: i.imageUrls,
        categories: i.categories,
      },
      stripDownloads: false,
      nowMs: 1000,
    });
    expect(n.ok && n.item.rawJson.categories).toEqual(['Games', 'PS5']);
  });
  it('itch imageurl', () => {
    const p = parseFeedDocument(
      `<rss><channel><title>T</title><item><title>G</title><imageurl>https://c.com/i.png</imageurl></item></channel></rss>`,
    );
    expect(p.ok && p.feed.items[0]?.imageUrl).toBe('https://c.com/i.png');
  });
  it('URL-only deal/e-bike and categories filtered; sales figures ok', () => {
    expect(
      classifyEditorial({
        title: 'A great ride',
        canonicalUrl: 'https://ign.com/deals/best-e-bike-deal',
      }).lane,
    ).toBe('reject');
    expect(classifyEditorial({ title: 'New thing', categories: ['Deals'] }).lane).toBe('reject');
    expect(classifyEditorial({ title: 'Season finale', categories: ['TV'] }).lane).toBe('reject');
    expect(
      classifyEditorial({
        title: 'Game sales hit 5 million',
        canonicalUrl: 'https://e.com/news/game-sales-record',
        categories: ['Games'],
      }).lane,
    ).toBe('industry');
  });
  it('IGN interesting screen lane without losing game subjects', () => {
    const ign = (title: string, slug: string, excerpt = '') =>
      classifyEditorial({ title, excerpt, canonicalUrl: `https://www.ign.com/articles/${slug}` })
        .lane;
    // Live 2026-12-12 shapes: no categories, no URL section.
    expect(
      ign(
        'Avengers: Doomsday Fans Stunned After Marvel Actually Uses MF DOOM Song in Official Teaser',
        'avengers-doomsday-fans-stunned-after-marvel-actually-uses-mf-doom-song-in-official-teaser',
        'Marvel has released a new Avengers: Doomsday teaser with the cast and release date.',
      ),
    ).toBe('geek_culture');
    expect(ign('Bad Day Review', 'bad-day-review-netflix-cameron-diaz')).toBe('reject');
    expect(
      ign(
        'Invincible Season 5 Images Show First Look Before 2027 Premiere',
        'invincible-season-5',
        'The animated series returns with a new arc, returning cast and a confirmed premiere window.',
      ),
    ).toBe('geek_culture');
    expect(
      ign(
        'Sonic Movie Trailer Reveals a New Villain',
        'sonic-movie-trailer',
        'Paramount released the trailer, confirmed the release date and showed the returning cast.',
      ),
    ).toBe('geek_culture');
    expect(
      ign(
        'Get a 36V Adult Electric Bike for $212 Shipped',
        '5th-wheel-electric-bike-deal-december-2026',
      ),
    ).toBe('reject');
    expect(ign('Professor Layton Review So Far', 'professor-layton-review')).toBe('core_gaming');
    expect(ign('Game Sales Hit 5 Million', 'game-sales-record')).toBe('industry');
    expect(ign('Injustice 3 Trailer: Every Hero in the DC Game', 'injustice-3-trailer')).toBe(
      'core_gaming',
    );
    expect(
      ign('Fallout Game Update Adds Armor From the TV Series', 'fallout-game-update-tv-series'),
    ).toBe('core_gaming');
    expect(
      ign(
        'Lady Gaga Films Her Witcher 4 Debut in Behind-the-Scenes Video',
        'lady-gaga-witcher-4',
        'CD Projekt Red officially cast Lady Gaga in The Witcher 4.',
      ),
    ).toBe('core_gaming');
  });
  it('image dedup size params only', () => {
    expect(
      dedupeImageUrls([
        'https://c.com/a.jpg?w=300',
        'https://c.com/a.jpg?width=1200&q=80',
        'https://c.com/a.jpg?id=2',
        'https://c.com/a.jpg?id=3',
      ]),
    ).toHaveLength(3);
  });
  it('epic productHome slug, key image, description', () => {
    const body = {
      data: {
        Catalog: {
          searchStore: {
            elements: [
              {
                title: 'G',
                id: '1',
                description: 'Desc',
                catalogNs: {
                  mappings: [
                    { pageSlug: 'bundle', pageType: 'bundle' },
                    { pageSlug: 'game', pageType: 'productHome' },
                  ],
                },
                keyImages: [{ type: 'OfferImageWide', url: 'https://c.com/g.jpg' }],
                promotions: {
                  promotionalOffers: [
                    {
                      promotionalOffers: [
                        {
                          startDate: '2026-01-01',
                          endDate: '2026-01-08',
                          discountSetting: { discountPercentage: 0 },
                        },
                      ],
                    },
                  ],
                  upcomingPromotionalOffers: [],
                },
              },
            ],
          },
        },
      },
    };
    const o = parseEpicFreeGamesResponse(body).offers[0]!;
    expect(o.pageSlug).toBe('game');
    expect(o.imageUrl).toBe('https://c.com/g.jpg');
    expect(o.description).toBe('Desc');
  });
});
