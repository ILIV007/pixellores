import { describe, expect, it } from 'vitest';
import { createRssConnector, extractOgImage, extractOgImages } from '../../src/connectors/rss';
import { createFetchMock, connectorEffects } from '../helpers/fetch-mock';

/**
 * RSS/Atom connector contract (Phase 4 — ADR-0039 §1; blueprint §24
 * contract tests): conditional GET headers, 200/304/429 paths, malformed
 * XML, bounded items, content-type enforcement, multi-feed templates.
 */

const ENDPOINT = 'https://blog.playstation.com/feed/';
const CONFIG = { endpoint: ENDPOINT };
const SOURCE_ID = 'playstation_blog';

const VALID_FEED = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>PS Blog</title>
<item>
  <title>New Game Announced</title>
  <link>https://blog.playstation.com/article/new-game</link>
  <guid isPermaLink="false">ps-news-1</guid>
  <pubDate>Mon, 06 Oct 2025 10:00:00 +0000</pubDate>
  <description><![CDATA[<p>A big announcement</p>]]></description>
</item>
</channel></rss>`;

function rssConnector() {
  return createRssConnector();
}

describe('rss connector — preflight and planning', () => {
  it('passes preflight with a concrete endpoint and plans one request', () => {
    const connector = rssConnector();
    expect(connector.preflight(CONFIG, () => undefined)).toEqual({ ok: true });
    expect(connector.plannedRequestCount(CONFIG)).toBe(1);
    expect(connector.allowedHosts(CONFIG)).toEqual(['blog.playstation.com']);
  });

  it('blocks an empty configuration with a stable reason', () => {
    const connector = rssConnector();
    expect(connector.preflight({}, () => undefined)).toMatchObject({
      ok: false,
      reason: 'watchlist_empty',
    });
  });

  it('supports bounded endpointTemplates lists', () => {
    const connector = rssConnector();
    const config = {
      endpointTemplates: ['https://a.example/feed.xml', 'https://b.example/feed.xml'],
    };
    expect(connector.preflight(config, () => undefined)).toEqual({ ok: true });
    expect(connector.plannedRequestCount(config)).toBe(2);
  });
});

describe('rss connector — fetch contract', () => {
  it('sends BOTH conditional validators when the cursor holds them', async () => {
    const mock = createFetchMock([
      { status: 200, headers: { 'content-type': 'application/rss+xml' }, bodyText: VALID_FEED },
    ]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: {
        etag: '"etag-1"',
        lastModified: 'Mon, 06 Oct 2025 09:00:00 GMT',
        cursor: JSON.stringify({
          [ENDPOINT]: { etag: '"etag-1"', lastModified: 'Mon, 06 Oct 2025 09:00:00 GMT' },
        }),
      },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    expect(mock.calls[0]?.headers['if-none-match']).toBe('"etag-1"');
    expect(mock.calls[0]?.headers['if-modified-since']).toBe('Mon, 06 Oct 2025 09:00:00 GMT');
  });

  it('stores per-feed validators in the cursor for the next poll', async () => {
    const mock = createFetchMock([
      {
        status: 200,
        headers: {
          'content-type': 'application/rss+xml',
          etag: '"e2"',
          'last-modified': 'Tue, 07 Oct 2025 09:00:00 GMT',
        },
        bodyText: VALID_FEED,
      },
    ]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    expect(result.cursor).not.toBeNull();
    const cursor = JSON.parse(result.cursor ?? '{}') as Record<string, { etag: string | null }>;
    expect(cursor[ENDPOINT]?.etag).toBe('"e2"');
  });

  it('reports not_modified on 304 without items', async () => {
    const mock = createFetchMock([{ status: 304 }]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: '"e"', lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('not_modified');
    expect(result.items).toHaveLength(0);
  });

  it('normalizes changed feed items through the shared module', async () => {
    const mock = createFetchMock([
      { status: 200, headers: { 'content-type': 'text/xml' }, bodyText: VALID_FEED },
    ]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.externalId).toBe('rss:ps-news-1');
    expect(result.items[0]?.canonicalUrl).toBe('https://blog.playstation.com/article/new-game');
    expect(result.items[0]?.excerpt).toBe('A big announcement');
  });

  it('caps items per feed at the bounded limit (keeps newest)', async () => {
    const items = Array.from(
      { length: 150 },
      (_, i) => `<item><title>t${i}</title><guid>g${i}</guid></item>`,
    ).join('');
    const feed = `<rss><channel>${items}</channel></rss>`;
    const mock = createFetchMock([
      { status: 200, headers: { 'content-type': 'application/xml' }, bodyText: feed },
    ]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    expect(result.items.length).toBe(100); // newest-first cap
    expect(result.items[0]?.externalId).toBe('rss:g0');
  });

  it('fails safe on malformed XML with a stable reason', async () => {
    const mock = createFetchMock([
      {
        status: 200,
        headers: { 'content-type': 'application/xml' },
        bodyText: '<rss><channel><item>',
      },
    ]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('failed');
    expect(result.failureReason).toBe('response_malformed');
  });

  it('rejects unexpected content types', async () => {
    const mock = createFetchMock([
      { status: 200, headers: { 'content-type': 'text/html' }, bodyText: '<html></html>' },
    ]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('failed');
    expect(result.failureReason).toBe('unexpected_content_type');
  });

  it('maps 429 to rate_limited with the parsed Retry-After', async () => {
    const mock = createFetchMock([{ status: 429, headers: { 'retry-after': '120' } }]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('rate_limited');
    expect(result.retryAfterSeconds).toBe(120);
  });

  it('maps HTTP status errors to a failed poll', async () => {
    const mock = createFetchMock([{ status: 500 }]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('failed');
    expect(result.failureReason).toBe('http_status_error');
  });

  it('keeps other feeds’ items when one feed of a template list fails', async () => {
    const config = {
      endpointTemplates: ['https://a.example/feed.xml', 'https://b.example/feed.xml'],
    };
    const mock = createFetchMock([
      { status: 200, headers: { 'content-type': 'application/xml' }, bodyText: VALID_FEED },
      // ADR-0068: the healthy feed's one imageless item triggers its
      // og:image article fetch BEFORE the next feed is fetched — the
      // article has no og:image, so the item commits imageless.
      { status: 200, bodyText: '<html><head></head><body>no og image</body></html>' },
      { failReason: 'timeout' },
    ]);
    const connector = rssConnector();
    const result = await connector.fetch({
      sourceId: SOURCE_ID,
      config,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('failed');
    expect(result.failureReason).toBe('http_timeout');
    expect(result.items).toHaveLength(1); // durable items from the healthy feed
  });

  it('never sends credentials for RSS (no secret interaction)', async () => {
    const mock = createFetchMock([
      { status: 200, headers: { 'content-type': 'application/xml' }, bodyText: VALID_FEED },
    ]);
    const connector = rssConnector();
    await connector.fetch({
      sourceId: SOURCE_ID,
      config: CONFIG,
      state: { etag: null, lastModified: null, cursor: null },
      effects: connectorEffects(mock.fetchFn, { YOUTUBE_API_KEY: 'should-not-appear' }),
    });
    const headers = JSON.stringify(mock.calls[0]?.headers ?? {});
    expect(headers).not.toContain('should-not-appear');
  });
});

/**
 * ADR-0068 — og:image (media by hotlink, no R2): imageless feed items
 * get one article fetch each (max 8 per feed, NEWEST-first — ADR-0095
 * amends ADR-0086 §5: the arrival poll is the only chance an item gets
 * an image, so the freshest items must win the cap; feeds return
 * 10–20 items) to read og:image; every failure is fail-soft — the
 * items commit with or without an image, and a budget denial stops
 * og:image for the poll.
 */
describe('rss connector — og:image (ADR-0068)', () => {
  const feedTwoImageless = `<?xml version="1.0"?><rss version="2.0"><channel><title>PS Blog</title>
<item><title>One</title><link>https://blog.playstation.com/article/one</link><guid isPermaLink="false">ps-1</guid><pubDate>Mon, 06 Oct 2025 10:00:00 +0000</pubDate></item>
<item><title>Two</title><link>https://blog.playstation.com/article/two</link><guid isPermaLink="false">ps-2</guid><pubDate>Mon, 06 Oct 2025 09:00:00 +0000</pubDate></item>
</channel></rss>`;
  const articleWithOg = (img: string) =>
    `<html><head><meta property="og:image" content="${img}"/></head><body>x</body></html>`;
  const fetchInput = {
    sourceId: SOURCE_ID,
    config: CONFIG,
    state: { etag: null, lastModified: null, cursor: null },
  } as const;

  it('extractOgImage reads the meta tag in either quote style or order', () => {
    expect(
      extractOgImage('<meta property="og:image" content="https://cdn.example.com/a.jpg"/>'),
    ).toBe('https://cdn.example.com/a.jpg');
    expect(
      extractOgImage("<meta content='https://cdn.example.com/b.jpg' property='og:image'/>"),
    ).toBe('https://cdn.example.com/b.jpg');
    expect(extractOgImage('<meta property="og:image" content="/relative.jpg"/>')).toBeNull();
    expect(extractOgImage('<meta property="og:image" content="http://x/y.jpg"/>')).toBeNull();
    expect(extractOgImage('<html><head></head></html>')).toBeNull();
  });

  it('extractOgImage reads real Gematsu article HTML (live 2026-11-28)', () => {
    // Verbatim meta lines from a live Gematsu article page, fetched with
    // the worker UA (PixelEditorialAgent/1.4): og:image:width/height
    // siblings carry the og:image prefix but a non-URL content, so the
    // extractor must skip them and take the real og:image.
    const head = `<meta property="og:image" content="https://www.gematsu.com/wp-content/uploads/2026/11/Sea-of-Sorrow-Date_11-27-26.jpg" />
<meta property="og:image:width" content="1280" />
<meta property="og:image:height" content="720" />`;
    expect(extractOgImage(`<html><head>${head}</head></html>`)).toBe(
      'https://www.gematsu.com/wp-content/uploads/2026/11/Sea-of-Sorrow-Date_11-27-26.jpg',
    );
    // Width/height first: still skips them (non-URL content) and finds og:image.
    const reordered = `<meta property="og:image:width" content="1280" />
<meta property="og:image" content="https://www.gematsu.com/wp-content/uploads/2026/11/Sea-of-Sorrow-Date_11-27-26.jpg" />`;
    expect(extractOgImage(`<html><head>${reordered}</head></html>`)).toBe(
      'https://www.gematsu.com/wp-content/uploads/2026/11/Sea-of-Sorrow-Date_11-27-26.jpg',
    );
  });

  it('extractOgImages returns every og:image + twitter:image, distinct, in document order (Order 6)', () => {
    const head = `<meta property="og:image" content="https://cdn.example.com/a.jpg" />
<meta property="og:image" content="https://cdn.example.com/b.jpg" />
<meta name="twitter:image" content="https://cdn.example.com/c.jpg" />
<meta property="og:image" content="https://cdn.example.com/a.jpg" />
<meta property="og:image:width" content="1280" />
<meta property="og:image:height" content="720" />
<meta property="og:image" content="/relative.jpg" />
<meta name="twitter:image" content="http://x/y.jpg" />`;
    expect(extractOgImages(`<html><head>${head}</head></html>`)).toEqual([
      'https://cdn.example.com/a.jpg',
      'https://cdn.example.com/b.jpg',
      'https://cdn.example.com/c.jpg',
    ]);
    // A twitter:image duplicating og:image is one photo, not two.
    expect(
      extractOgImages(
        `<meta property="og:image" content="https://cdn.example.com/a.jpg" />` +
          `<meta name="twitter:image" content="https://cdn.example.com/a.jpg" />`,
      ),
    ).toEqual(['https://cdn.example.com/a.jpg']);
    // extractOgImage still returns the first only (the legacy carrier).
    expect(
      extractOgImage(
        `<meta property="og:image" content="https://cdn.example.com/a.jpg" />` +
          `<meta property="og:image" content="https://cdn.example.com/b.jpg" />`,
      ),
    ).toBe('https://cdn.example.com/a.jpg');
    expect(extractOgImages('<html><head></head></html>')).toEqual([]);
  });

  it('extractOgImages caps at four images per item (Order 6)', () => {
    const tags = Array.from(
      { length: 6 },
      (_, i) => `<meta property="og:image" content="https://cdn.example.com/${i}.jpg" />`,
    ).join('\n');
    expect(extractOgImages(`<html><head>${tags}</head></html>`)).toEqual([
      'https://cdn.example.com/0.jpg',
      'https://cdn.example.com/1.jpg',
      'https://cdn.example.com/2.jpg',
      'https://cdn.example.com/3.jpg',
    ]);
  });

  it('resolves og:image for imageless items and counts requests honestly', async () => {
    // ADR-0095 — NEWEST-first: the mock serves the freshest article
    // ('one') first, then 'two'; the returned item ORDER is unchanged.
    const mock = createFetchMock([
      {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
        bodyText: feedTwoImageless,
      },
      { status: 200, bodyText: articleWithOg('https://cdn.example.com/one.jpg') },
      { status: 200, bodyText: articleWithOg('https://cdn.example.com/two.jpg') },
    ]);
    const result = await rssConnector().fetch({
      ...fetchInput,
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    if (result.status === 'changed') {
      expect(result.items).toHaveLength(2);
      expect(result.items[0]?.imageUrl).toBe('https://cdn.example.com/one.jpg');
      expect(result.items[1]?.imageUrl).toBe('https://cdn.example.com/two.jpg');
      expect(result.requestCount).toBe(3);
    }
    expect(mock.calls).toHaveLength(3);
    expect(mock.calls[1]?.url).toBe('https://blog.playstation.com/article/one');
  });

  it('fetches at most eight article pages per feed (ADR-0079)', async () => {
    const items = Array.from({ length: 9 }, (_, i) => {
      const n = i + 1;
      return `<item><title>Item ${n}</title><link>https://blog.playstation.com/article/${n}</link><guid isPermaLink="false">ps-${n}</guid><pubDate>Mon, 06 Oct 2025 0${9 - i}:00:00 +0000</pubDate></item>`;
    }).join('\n');
    const feedNineImageless = `<?xml version="1.0"?><rss version="2.0"><channel><title>PS Blog</title>\n${items}\n</channel></rss>`;
    const responses = [
      {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
        bodyText: feedNineImageless,
      },
      ...Array.from({ length: 8 }, (_, i) => ({
        status: 200,
        bodyText: articleWithOg(`https://cdn.example.com/${i + 1}.jpg`),
      })),
    ];
    const mock = createFetchMock(responses);
    const result = await rssConnector().fetch({
      ...fetchInput,
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    if (result.status === 'changed') {
      expect(result.items).toHaveLength(9);
      // ADR-0095 — NEWEST-first: the cap-8 budget goes to the eight
      // NEWEST items (Item 1 … Item 8); the OLDEST item (Item 9) gets
      // no fetch this poll. The mock serves 1.jpg … 8.jpg in fetch
      // order, so Item 1 gets 1.jpg and Item 8 gets 8.jpg.
      for (let i = 0; i < 8; i += 1) {
        expect(result.items[i]?.imageUrl).toBe(`https://cdn.example.com/${i + 1}.jpg`);
      }
      expect(result.items[8]?.imageUrl).toBeNull();
    }
    expect(mock.calls).toHaveLength(9);
  });

  it('the freshest item gets its og:image on the arrival poll (Phase 65 — Fareidolia starvation)', async () => {
    // ADR-0095 amends ADR-0086 §9: OLDEST-first starved fresh items —
    // the Gematsu feed carries 20 imageless items and only the 8 oldest
    // won an article fetch per poll, so the freshest item (which the
    // drain drafts within hours) never got an image and its publication
    // died photo_missing 3×. NEWEST-first: the 8 freshest items win.
    const items = Array.from({ length: 20 }, (_, i) => {
      const n = i + 1;
      const hour = String(21 - n).padStart(2, '0');
      return `<item><title>Item ${n}</title><link>https://blog.playstation.com/article/${n}</link><guid isPermaLink="false">ps-${n}</guid><pubDate>Mon, 06 Oct 2025 ${hour}:00:00 +0000</pubDate></item>`;
    }).join('\n');
    const feedTwentyImageless = `<?xml version="1.0"?><rss version="2.0"><channel><title>PS Blog</title>\n${items}\n</channel></rss>`;
    const responses = [
      {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
        bodyText: feedTwentyImageless,
      },
      ...Array.from({ length: 8 }, (_, i) => ({
        status: 200,
        bodyText: articleWithOg(`https://cdn.example.com/${i + 1}.jpg`),
      })),
    ];
    const mock = createFetchMock(responses);
    const result = await rssConnector().fetch({
      ...fetchInput,
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    if (result.status === 'changed') {
      expect(result.items).toHaveLength(20);
      // The 8 FRESHEST items (Item 1 … Item 8) win the cap-8 budget;
      // the 12 oldest get no fetch this poll. The mock serves 1.jpg …
      // 8.jpg in fetch order, so Item 1 gets 1.jpg and Item 8 gets 8.jpg.
      for (let i = 0; i < 8; i += 1) {
        expect(result.items[i]?.imageUrl).toBe(`https://cdn.example.com/${i + 1}.jpg`);
      }
      for (let i = 8; i < 20; i += 1) {
        expect(result.items[i]?.imageUrl).toBeNull();
      }
    }
    expect(mock.calls).toHaveLength(9);
    expect(mock.calls[1]?.url).toBe('https://blog.playstation.com/article/1');
  });

  it('newest by DATE wins even when the feed order is shuffled (ADR-0105)', async () => {
    // 10 imageless items, oldest first in the XML: feed-order fetching
    // would spend the cap-8 on the 8 oldest; date order must not.
    const items = Array.from({ length: 10 }, (_, i) => {
      const hour = String(i).padStart(2, '0');
      return `<item><title>Item ${i}</title><link>https://blog.playstation.com/article/${i}</link><guid isPermaLink="false">ps-${i}</guid><pubDate>Mon, 06 Oct 2025 ${hour}:00:00 +0000</pubDate></item>`;
    }).join('\n');
    const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>PS Blog</title>\n${items}\n</channel></rss>`;
    const mock = createFetchMock([
      { status: 200, headers: { 'content-type': 'application/rss+xml' }, bodyText: feed },
      ...Array.from({ length: 8 }, (_, i) => ({
        status: 200,
        bodyText: articleWithOg(`https://cdn.example.com/${i}.jpg`),
      })),
    ]);
    const result = await rssConnector().fetch({
      ...fetchInput,
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    if (result.status === 'changed') {
      expect(result.items[0]?.imageUrl).toBeNull(); // oldest two lose
      expect(result.items[1]?.imageUrl).toBeNull();
      expect(result.items[9]?.imageUrl).toBe('https://cdn.example.com/0.jpg'); // freshest fetched first
      expect(result.items[2]?.imageUrl).toBe('https://cdn.example.com/7.jpg');
    }
    expect(mock.calls[1]?.url).toBe('https://blog.playstation.com/article/9');
  });

  it('carries ALL of one article page images on the item (Order 6)', async () => {
    // One article fetch, three usable images: the item keeps all
    // three (imageUrls) with the first as the legacy imageUrl — and
    // a single-image article stores exactly as before (no imageUrls).
    const multiPage =
      `<html><head>` +
      `<meta property="og:image" content="https://cdn.example.com/a.jpg" />` +
      `<meta property="og:image" content="https://cdn.example.com/b.jpg" />` +
      `<meta name="twitter:image" content="https://cdn.example.com/c.jpg" />` +
      `</head><body>x</body></html>`;
    const mock = createFetchMock([
      {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
        bodyText: feedTwoImageless,
      },
      { status: 200, bodyText: multiPage },
      { status: 200, bodyText: articleWithOg('https://cdn.example.com/two.jpg') },
    ]);
    const result = await rssConnector().fetch({
      ...fetchInput,
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    if (result.status === 'changed') {
      expect(result.items).toHaveLength(2);
      expect(result.items[0]?.imageUrl).toBe('https://cdn.example.com/a.jpg');
      expect(result.items[0]?.imageUrls).toEqual([
        'https://cdn.example.com/a.jpg',
        'https://cdn.example.com/b.jpg',
        'https://cdn.example.com/c.jpg',
      ]);
      expect(result.items[1]?.imageUrl).toBe('https://cdn.example.com/two.jpg');
      // The normalized output always carries the full list (even one
      // entry); only the raw_json `imageUrls` KEY is omitted for a
      // single image — see the normalization test.
      expect(result.items[1]?.imageUrls).toEqual(['https://cdn.example.com/two.jpg']);
    }
    // Still one article fetch per imageless item — the extra images
    // ride the same fetch, never extra requests.
    expect(mock.calls).toHaveLength(3);
  });

  it('a budget denial stops og:image for the poll, items still commit', async () => {
    const mock = createFetchMock([
      {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
        bodyText: feedTwoImageless,
      },
      { failReason: 'budget_denied' },
    ]);
    const result = await rssConnector().fetch({
      ...fetchInput,
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    if (result.status === 'changed') {
      expect(result.items).toHaveLength(2);
      expect(result.items[0]?.imageUrl).toBeNull();
      expect(result.items[1]?.imageUrl).toBeNull();
    }
    expect(mock.calls).toHaveLength(2);
  });

  it('an article without og:image leaves the item imageless but committed', async () => {
    // ADR-0095 — NEWEST-first: 'one' is fetched first (no og:image),
    // 'two' second (it gets the og:image) — the item ORDER is
    // unchanged, only the FETCH order moved.
    const mock = createFetchMock([
      {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
        bodyText: feedTwoImageless,
      },
      { status: 200, bodyText: '<html><head><title>No og</title></head></html>' },
      { status: 200, bodyText: articleWithOg('https://cdn.example.com/two.jpg') },
    ]);
    const result = await rssConnector().fetch({
      ...fetchInput,
      effects: connectorEffects(mock.fetchFn),
    });
    expect(result.status).toBe('changed');
    if (result.status === 'changed') {
      expect(result.items[0]?.imageUrl).toBeNull();
      expect(result.items[1]?.imageUrl).toBe('https://cdn.example.com/two.jpg');
    }
  });
});
