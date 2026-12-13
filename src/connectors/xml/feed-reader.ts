/**
 * RSS 2.0 + Atom feed reader over the bounded XML scanner (Phase 4 —
 * ADR-0039 §3). Deterministic field selection, bounded item count,
 * malformed structures fail safe.
 *
 * Field order (documented contract, ADR-0039 §3):
 * - RSS item:   guid → link → title → pubDate/dc:date → description /
 *               content:encoded → author/dc:creator
 * - Atom entry: id → link[rel=alternate, else first link] → title →
 *               published else updated → summary/content → author/name
 *
 * IMAGE (ADR-0068, ADR-0079): the first https image URL wins, in
 * document order:
 * - RSS item: `enclosure` / `media:content` / `media:thumbnail` `url`
 *   attribute (the local names are `enclosure`, `content`,
 *   `thumbnail` — the scanner strips the prefix);
 * - Atom entry: `link rel="enclosure"` href (never the article link).
 * - Fallback (ADR-0079): the first `<img src>` inside the item's
 *   `content:encoded` (RSS) or `content` (Atom) body HTML — applied
 *   only when no enclosure/media image was found, so the media fields
 *   keep strict priority regardless of document order.
 * A non-https or over-long URL is not an image URL. The reader only
 * selects the field; it never fetches anything.
 */
import { scanXmlDocument } from './safe-xml';
import {
  dedupeImageUrls,
  isDirectMp4Url,
  isHttpImageUrl,
  VIDEO_URL_MAX_BYTES,
} from '../../domain/media/image-url';

/** Hard item bound per feed document (ADR-0039 §1). Newer-first order
 * means the cap retains the freshest items; excess entries are ignored
 * (bounded, never an error — a prolific feed must not fail forever). */
export const MAX_ITEMS_PER_FEED = 100;

export interface ParsedFeedItem {
  readonly id: string | null;
  /** Selected best link (RSS link text, Atom alternate href). */
  readonly link: string | null;
  /** RSS guid with isPermaLink="true" that looks like an https URL. */
  readonly guidPermalink: string | null;
  readonly title: string | null;
  readonly bodyText: string | null;
  readonly author: string | null;
  readonly publishedRaw: string | null;
  /** First https image URL (feed enclosure / media:content /
   * media:thumbnail, Atom enclosure link), else null. */
  readonly imageUrl: string | null;
  /** Order 6 — every usable article-page image URL for this item
   * (og:image + twitter:image, distinct, at most 4), set by the RSS
   * connector's article fetch; absent when the item carries at most
   * one image. `imageUrl` is always the first entry. */
  readonly imageUrls?: readonly string[];
  readonly categories?: readonly string[];
  /** Phase 70: direct .mp4 the feed provides (enclosure/media/body). */
  readonly videoUrl?: string;
}

export interface ParsedFeed {
  readonly kind: 'rss' | 'atom';
  readonly title: string | null;
  readonly items: readonly ParsedFeedItem[];
}

export type FeedParseResult =
  | { readonly ok: true; readonly feed: ParsedFeed }
  | { readonly ok: false; readonly reason: 'feed_malformed' };

interface ItemDraft {
  id: string | null;
  links: Array<{ rel: string | null; href: string | null }>;
  guid: string | null;
  guidIsPermalink: boolean;
  title: string | null;
  shortText: string | null;
  longText: string | null;
  author: string | null;
  publishedRaw: string | null;
  mediaImages: string[];
  bodyImages: string[];
  categories: string[];
  videoUrl: string | null;
}

function freshDraft(): ItemDraft {
  return {
    id: null,
    links: [],
    guid: null,
    guidIsPermalink: false,
    title: null,
    shortText: null,
    longText: null,
    author: null,
    publishedRaw: null,
    mediaImages: [],
    bodyImages: [],
    categories: [],
    videoUrl: null,
  };
}

/**
 * The RSS media element local names whose `url` attribute carries the
 * item image (ADR-0068). `content` is `media:content` here — RSS has
 * no bare `<content>` element, and `content:encoded` arrives as
 * `encoded` (already a body field).
 */
const RSS_MEDIA_FIELDS = new Set(['enclosure', 'content', 'thumbnail']);

/** First `<img src="...">` in body HTML (ADR-0079 fallback). */
const ENCODED_IMG_SRC = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

function takeImageUrl(
  draft: ItemDraft,
  url: string | null,
  attrs: Readonly<Record<string, string>> = {},
): void {
  if (url === null) return;
  const type = (attrs['type'] ?? '').toLowerCase();
  const length = Number(attrs['length'] ?? attrs['fileSize'] ?? '');
  // Phase 70: a video enclosure is a video, never a photo. Only a
  // direct .mp4 within Telegram's URL bound (when the feed declares a
  // size) and not declared another type qualifies.
  if (type.startsWith('video/') || attrs['medium'] === 'video' || isDirectMp4Url(url)) {
    if (
      draft.videoUrl === null &&
      isDirectMp4Url(url) &&
      (!type || type === 'video/mp4') &&
      !(Number.isFinite(length) && length > VIDEO_URL_MAX_BYTES)
    )
      draft.videoUrl = url;
    return;
  }
  if (isHttpImageUrl(url) && (!type || type.startsWith('image/'))) draft.mediaImages.push(url);
}

/** Record body <img> URLs (bounded candidates; deduped at finish). */
function takeEncodedImageUrl(draft: ItemDraft, bodyHtml: string): void {
  const global = new RegExp(ENCODED_IMG_SRC.source, 'gi');
  let attempts = 0;
  for (const match of bodyHtml.matchAll(global)) {
    if (attempts >= 20) return;
    attempts += 1;
    const url = (match[1] ?? match[2] ?? '').replaceAll('&amp;', '&');
    if (isHttpImageUrl(url) && !isDirectMp4Url(url)) draft.bodyImages.push(url);
  }
  if (draft.videoUrl === null) {
    const v = /<(?:video|source)\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    for (const m of bodyHtml.matchAll(v)) {
      const url = (m[1] ?? m[2] ?? '').replaceAll('&amp;', '&');
      if (isDirectMp4Url(url)) {
        draft.videoUrl = url;
        break;
      }
    }
  }
}

/** RSS leaf fields captured by local name. */
const RSS_FIELDS = new Set([
  'guid',
  'link',
  'title',
  'pubDate',
  'date', // dc:date
  'description',
  'encoded', // content:encoded
  'creator', // dc:creator
  'author',
  'category',
  'imageurl',
  'imageUrl',
]);

/** Atom leaf fields captured by local name. */
const ATOM_FIELDS = new Set([
  'id',
  'link',
  'title',
  'published',
  'updated',
  'summary',
  'content',
  'name',
  'category',
]);

/**
 * Parse an RSS 2.0 or Atom document into bounded feed items.
 */
export function parseFeedDocument(xml: string): FeedParseResult {
  const scan = scanXmlDocument(xml);
  if (!scan.ok) {
    return { ok: false, reason: 'feed_malformed' };
  }
  const events = scan.events;

  // Root detection from the first open event.
  const firstOpen = events.find((event) => event.kind === 'open');
  if (firstOpen === undefined || firstOpen.kind !== 'open') {
    return { ok: false, reason: 'feed_malformed' };
  }
  const kind: 'rss' | 'atom' | null =
    firstOpen.name === 'rss' ? 'rss' : firstOpen.name === 'feed' ? 'atom' : null;
  if (kind === null) {
    return { ok: false, reason: 'feed_malformed' };
  }

  const items: ParsedFeedItem[] = [];
  let feedTitle: string | null = null;
  const nameStack: string[] = [];
  let inChannel = false; // inside <channel> (RSS) or directly under <feed>
  let inItem = false;
  let draft: ItemDraft | null = null;
  interface Capture {
    readonly field: string;
    readonly attrs: Readonly<Record<string, string>>;
    readonly parts: string[];
    readonly closeDepth: number;
    readonly target: 'item' | 'feed';
  }
  let capture: Capture | null = null;

  const finishCapture = (): void => {
    if (capture === null) {
      return;
    }
    if (capture.target === 'item') {
      applyItemField(draft, capture, kind);
    } else if (capture.field === 'title' && feedTitle === null) {
      const text = capture.parts.join('').trim();
      if (text !== '') {
        feedTitle = text;
      }
    }
    capture = null;
  };

  const applyItemField = (
    draftOrNull: ItemDraft | null,
    cap: Capture,
    feedKind: 'rss' | 'atom',
  ): void => {
    if (draftOrNull === null) {
      return;
    }
    const draft = draftOrNull;
    const text = cap.parts.join('').trim();
    const attrs = cap.attrs;
    switch (cap.field) {
      case 'guid':
        if (draft.guid === null) {
          draft.guid = text === '' ? null : text;
          draft.guidIsPermalink =
            attrs['isPermaLink'] !== undefined && /true/i.test(attrs['isPermaLink']);
        }
        break;
      case 'id':
        if (draft.id === null && text !== '') {
          draft.id = text;
        }
        break;
      case 'link': {
        if (feedKind === 'atom') {
          const href = attrs['href'] ?? null;
          const rel = attrs['rel'] ?? null;
          if (href !== null) {
            // An enclosure link is the item IMAGE, never the article link.
            if (rel === 'enclosure') {
              takeImageUrl(draft, href, attrs);
            } else {
              draft.links.push({ rel, href });
            }
          }
        } else if (draft.links.length === 0 && text !== '') {
          draft.links.push({ rel: null, href: text });
        }
        break;
      }
      case 'title':
        if (draft.title === null && text !== '') {
          draft.title = text;
        }
        break;
      case 'pubDate':
      case 'date':
      case 'published':
      case 'updated':
        if (draft.publishedRaw === null && text !== '') {
          draft.publishedRaw = text;
        }
        break;
      case 'description':
      case 'encoded':
      case 'summary':
      case 'content': {
        takeEncodedImageUrl(draft, text);
        const long = cap.field === 'encoded' || cap.field === 'content';
        if (text !== '' && (long ? draft.longText === null : draft.shortText === null)) {
          if (long) draft.longText = text;
          else draft.shortText = text;
        }
        break;
      }
      case 'category': {
        const c = text || attrs['term'] || attrs['label'] || '';
        if (c && draft.categories.length < 12) draft.categories.push(c.slice(0, 80));
        break;
      }
      case 'imageurl':
      case 'imageUrl':
        takeImageUrl(draft, text || null);
        break;
      case 'author':
      case 'creator': // dc:creator
        if (feedKind === 'rss' && draft.author === null && text !== '') {
          draft.author = text;
        }
        break;
      case 'name':
        // Atom author/name — only inside an <author> container.
        if (
          feedKind === 'atom' &&
          nameStack.includes('author') &&
          draft.author === null &&
          text !== ''
        ) {
          draft.author = text;
        }
        break;
    }
  };

  for (const event of events) {
    if (event.kind === 'open') {
      // Self-closing elements never receive a close event: capture their
      // attribute payload directly (Atom <link href=.../>) and keep the
      // name stack in sync by NOT pushing.
      if (event.selfClosing) {
        if (inItem && draft !== null) {
          if (kind === 'atom' && event.name === 'link') {
            const href = event.attributes['href'] ?? null;
            const rel = event.attributes['rel'] ?? null;
            if (href !== null) {
              if (rel === 'enclosure') {
                takeImageUrl(draft, href, event.attributes);
              } else {
                draft.links.push({ rel, href });
              }
            }
          } else if (event.name === 'category') {
            const c = event.attributes['term'] ?? event.attributes['label'] ?? '';
            if (c && draft.categories.length < 12) draft.categories.push(c.slice(0, 80));
          } else if (kind === 'rss' && RSS_MEDIA_FIELDS.has(event.name)) {
            takeImageUrl(draft, event.attributes['url'] ?? null, event.attributes);
          }
        }
        continue;
      }
      nameStack.push(event.name);
      const depth = nameStack.length;

      if (!inItem && depth === 2 && event.name === 'channel' && kind === 'rss') {
        inChannel = true;
        continue;
      }
      const itemParentOk =
        (kind === 'rss' && event.name === 'item' && inChannel && depth === 3) ||
        (kind === 'atom' && event.name === 'entry' && depth === 2);
      if (!inItem && itemParentOk) {
        if (items.length >= MAX_ITEMS_PER_FEED) {
          // Bounded: keep the (newer-first) cap, ignore older overflow.
          continue;
        }
        inItem = true;
        draft = freshDraft();
        continue;
      }
      // A non-self-closing RSS media element carries its image URL on
      // the OPEN event (its children, if any, are nested media fields).
      if (inItem && draft !== null && kind === 'rss' && RSS_MEDIA_FIELDS.has(event.name)) {
        takeImageUrl(draft, event.attributes['url'] ?? null, event.attributes);
      }
      const captureTarget: 'item' | 'feed' | null = inItem
        ? 'item'
        : !inItem && (inChannel || (kind === 'atom' && depth === 1))
          ? 'feed'
          : null;
      if (capture === null && captureTarget !== null) {
        const fields = kind === 'rss' ? RSS_FIELDS : ATOM_FIELDS;
        // Atom <author> is a CONTAINER (its <name> child carries the text);
        // every other captured field is a leaf.
        const isContainer = kind === 'atom' && event.name === 'author';
        if (
          fields.has(event.name) &&
          !isContainer &&
          (captureTarget === 'item' || event.name === 'title')
        ) {
          capture = {
            field: event.name,
            attrs: event.attributes,
            parts: [],
            closeDepth: depth,
            target: captureTarget,
          };
        }
      }
      continue;
    }
    if (event.kind === 'text') {
      if (capture !== null) {
        capture.parts.push(event.text);
      }
      continue;
    }
    // close event
    nameStack.pop();
    if (capture !== null && nameStack.length + 1 === capture.closeDepth) {
      finishCapture();
      continue;
    }
    const itemClose =
      (kind === 'rss' && event.name === 'item' && inChannel) ||
      (kind === 'atom' && event.name === 'entry');
    if (inItem && itemClose) {
      if (draft !== null) {
        items.push(finishItem(draft));
      }
      inItem = false;
      draft = null;
    }
  }

  return {
    ok: true,
    feed: { kind, title: feedTitle, items },
  };
}

function finishItem(draft: ItemDraft): ParsedFeedItem {
  let link: string | null = null;
  const alternate = draft.links.find((candidate) => candidate.rel === 'alternate');
  const chosen = alternate ?? draft.links[0];
  if (chosen !== undefined) {
    link = chosen.href;
  }
  const guidPermalink =
    draft.guidIsPermalink && draft.guid !== null && /^https:\/\//i.test(draft.guid)
      ? draft.guid
      : null;
  const images = dedupeImageUrls([...draft.mediaImages, ...draft.bodyImages], 4);
  // Phase 68: full encoded/content body wins when materially longer.
  const bodyText =
    draft.longText !== null &&
    (draft.shortText === null || draft.longText.length > draft.shortText.length + 80)
      ? draft.longText
      : (draft.shortText ?? draft.longText);
  return {
    id: draft.id ?? draft.guid,
    link,
    guidPermalink,
    title: draft.title,
    bodyText,
    author: draft.author,
    publishedRaw: draft.publishedRaw,
    imageUrl: images[0] ?? null,
    ...(images.length > 1 ? { imageUrls: images } : {}),
    ...(draft.categories.length ? { categories: [...new Set(draft.categories)] } : {}),
    ...(draft.videoUrl ? { videoUrl: draft.videoUrl } : {}),
  };
}
