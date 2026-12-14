/**
 * Phase 83 — article-body album images, PURE.
 *
 * One extractor over the article/main block the enrichment fetch already
 * isolated, for the four providers whose article bodies reliably carry
 * several story screenshots (Xbox Wire, PlayStation Blog, Gematsu, VGC;
 * 2026-12-14 live sample). Other hosts return nothing — their feed/og
 * photo path is unchanged. No fetch, no AI, no new send path: the caller
 * merges these URLs into the item's stored `imageUrls` before AI and the
 * existing scheduler album (cap 4, caption on first, 1024 trim) sends it.
 *
 * Hero (og:image) first, then body order, cap 4. A listicle/roundup/
 * winners story keeps its single hero only: its body images are other
 * games. Chrome (logos, avatars, emoji, ads, box art, placeholders,
 * store badges, YouTube thumbnails, SVG/GIF, known width under 800,
 * clearly portrait) never enters. Dedup is the shared normalized-URL +
 * file-name key; URL photos carry no visual_key (media_assets rows for
 * URL assets are minted without one), so a renamed duplicate can still
 * slip through — named limit, not hidden.
 */
import { dedupeImageUrls, isHttpImageUrl } from './image-url';

/** Content-scope classes per host (www stripped). A present scope wins;
 * an absent/renamed theme falls back to the whole isolated block. */
const SCOPES: Readonly<Record<string, readonly string[]>> = {
  'news.xbox.com': ['entry-content', 'post-content', 'article-content'],
  'blog.playstation.com': ['post-single__content', 'entry-content', 'post-content'],
  'gematsu.com': ['post-content', 'entry-content', 'article-content'],
  'videogameschronicle.com': ['entry-content', 'article-body', 'post-content'],
};

const ALBUM_MAX = 4;
const MIN_WIDTH = 800;
const SRCSET_MAX_WIDTH = 1920;
/** Bounded scan: a pathological page cannot loop forever. */
const MAX_IMAGES_SCANNED = 60;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** True only for the four Phase 83 album providers. */
export function isArticleAlbumUrl(url: string): boolean {
  const host = hostOf(url);
  return host !== null && SCOPES[host] !== undefined;
}

/** Listicle/roundup/winners: body images are other games — hero only. */
function isListicle(title: string, articleUrl: string): boolean {
  let slug = '';
  try {
    slug = decodeURIComponent(new URL(articleUrl).pathname).replaceAll('-', ' ');
  } catch {
    /* title alone still judges */
  }
  const text = `${title} ${slug}`.toLowerCase();
  return (
    /\b(top|best)\s+\d+\b/.test(text) ||
    /\b\d+\s+(best|greatest|worst|games|titles|things|reasons|moments|announcements)\b/.test(
      text,
    ) ||
    /\bbest\b[^.]{0,40}\bgames\b/.test(text) ||
    /\b(roundup|round up|winners|nominees|buying guide|gift guide|deals|discounts)\b/.test(text) ||
    /\beverything (announced|revealed|shown|we saw)\b/.test(text) ||
    /\ball the (announcements|trailers|games|reveals)\b/.test(text) ||
    /\b(games coming|releases this|coming this (week|month)|this (week|month) in)\b/.test(text)
  );
}

const CHROME_HOSTS =
  /(^|\.)(ytimg\.com|youtube\.com|gravatar\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com)$/;
const CHROME_PATH =
  /(^|[/_-])(logo|avatar|emoji|icon|sprite|placeholder|spacer|blank|favicon|box-?art|packshot|cover-?art|pegi|esrb|badge|watermark|loading|no-?image|default-?image|headshot|advert|sponsored|affiliate|app-?store|google-?play|store-?badge)([/_.-]|$)|\/(ads|adverts|banners)\//;

function usableImageUrl(url: string): boolean {
  if (!isHttpImageUrl(url)) return false;
  try {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).toLowerCase();
    return (
      !CHROME_HOSTS.test(u.hostname.toLowerCase()) &&
      !CHROME_PATH.test(path) &&
      !/\.(svg|gif|ico|bmp|tiff?)$/.test(path)
    );
  } catch {
    return false;
  }
}

/** Class/id words that mark a non-story region or a chrome image. */
const CHROME_WORDS = new Set(
  (
    'related recommended sidebar share sharing social newsletter advert adverts promo author byline ' +
    'comments comment footer header nav navigation menu breadcrumb pagination widget signup subscribe ' +
    'cookie modal popup affiliate sponsored avatar logo emoji icon trending popular tags deals'
  ).split(' '),
);

function hasChromeWord(value: string): boolean {
  return value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((word) => CHROME_WORDS.has(word));
}

function attrsOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
    out[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? '').replaceAll('&amp;', '&');
  return out;
}

function resolve(value: string, base: string): string | null {
  try {
    const url = new URL(value.trim(), base);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Largest srcset candidate at/under ~1920w (else the smallest above). */
function pickSrcset(value: string): { url: string; width: number } | null {
  const entries: { url: string; width: number }[] = [];
  // Split on entry boundaries only — a CDN URL may itself carry commas.
  for (const part of value.split(/,\s*(?=(?:https?:)?\/\/|\/)/)) {
    const m = /^(\S+)\s+(\d+)w$/.exec(part.trim());
    if (m) entries.push({ url: m[1]!, width: Number(m[2]) });
  }
  if (entries.length === 0) return null;
  entries.sort((a, b) => a.width - b.width);
  return entries.filter((e) => e.width <= SRCSET_MAX_WIDTH).at(-1) ?? entries[0]!;
}

function imageFromImg(attrs: Record<string, string>, base: string, linked?: string): string | null {
  if (hasChromeWord(`${attrs['class'] ?? ''} ${attrs['id'] ?? ''}`)) return null;
  const picked = pickSrcset(attrs['srcset'] || attrs['data-srcset'] || '');
  // A gallery thumbnail links its full image (Gematsu): the link wins
  // over a sub-800 thumb, a usable srcset wins over an unbounded full.
  const full = picked === null || picked.width < MIN_WIDTH ? linked : undefined;
  const srcset = full ? null : picked;
  const raw = full ?? srcset?.url ?? attrs['data-src'] ?? attrs['src'] ?? '';
  if (raw === '' || raw.startsWith('data:')) return null;
  const url = resolve(raw, base);
  if (url === null || !usableImageUrl(url)) return null;
  const file = /-(\d{2,5})x(\d{2,5})\.[a-z]+$/i.exec(new URL(url).pathname);
  const attrW = full ? undefined : Number(attrs['width']) || undefined;
  const attrH = full ? undefined : Number(attrs['height']) || undefined;
  const knownWidth = srcset?.width ?? (file ? Number(file[1]) : attrW);
  if (knownWidth !== undefined && knownWidth < MIN_WIDTH) return null;
  // Clearly portrait = box art / poster / headshot, not a screenshot.
  const dims =
    attrW && attrH ? [attrW, attrH] : file ? [Number(file[1]), Number(file[2])] : undefined;
  if (dims && dims[1]! > dims[0]! * 1.2) return null;
  return url;
}

const VOID = new Set('img br hr input meta link source area base col embed track wbr'.split(' '));
const SKIP_TAGS = new Set(
  'nav header footer aside form script style noscript iframe svg'.split(' '),
);

/**
 * Body images in document order. A tiny tag scanner (not nested-div
 * regex, which truncates at the first close): tracks the content scope
 * and chrome regions (related cards, share bars, author boxes) by depth.
 */
function bodyImages(bodyHtml: string, scopes: readonly string[], base: string): string[] {
  const tags = [...bodyHtml.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)];
  const classOf = (raw: string) => (attrsOf(raw)['class'] ?? '').split(/\s+/);
  const scoped = tags.some(
    (t) => t[1] === '' && classOf(t[3] ?? '').some((c) => scopes.includes(c)),
  );
  const stack: { tag: string; skip: boolean; scope: boolean; href?: string }[] = [];
  const out: string[] = [];
  let scanned = 0;
  for (const t of tags) {
    const tag = t[2]!.toLowerCase();
    if (t[1] === '/') {
      const at = stack.map((s) => s.tag).lastIndexOf(tag);
      if (at >= 0) stack.length = at;
      continue;
    }
    const attrs = attrsOf(t[3] ?? '');
    if (tag === 'img') {
      scanned += 1;
      if (scanned > MAX_IMAGES_SCANNED) break;
      if (stack.some((s) => s.skip)) continue;
      if (scoped && !stack.some((s) => s.scope)) continue;
      const href = [...stack].reverse().find((s) => s.tag === 'a')?.href;
      const url = imageFromImg(
        attrs,
        base,
        href && /\.(jpe?g|png|webp|avif)(\?|$)/i.test(href) ? href : undefined,
      );
      if (url !== null) out.push(url);
      continue;
    }
    if (VOID.has(tag) || /\/\s*$/.test(t[3] ?? '')) continue;
    stack.push({
      tag,
      skip: SKIP_TAGS.has(tag) || hasChromeWord(`${attrs['class'] ?? ''} ${attrs['id'] ?? ''}`),
      scope: (attrs['class'] ?? '').split(/\s+/).some((c) => scopes.includes(c)),
      ...(tag === 'a' && attrs['href'] ? { href: attrs['href'] } : {}),
    });
  }
  return out;
}

/**
 * Phase 83: hero-first album candidates for one fetched article, cap 4.
 * `html` is the full page (og:image hero), `bodyHtml` the already-isolated
 * article/main block. Non-album hosts and unusable pages yield [].
 */
export function extractArticleImages(input: {
  readonly html: string;
  readonly bodyHtml: string;
  readonly articleUrl: string;
  readonly title?: string;
}): string[] {
  const host = hostOf(input.articleUrl);
  const scopes = host === null ? undefined : SCOPES[host];
  if (scopes === undefined) return [];
  let hero: string | null = null;
  for (const tag of (input.html.match(/<meta\b[^>]*>/gi) ?? []).slice(0, 100)) {
    const attrs = attrsOf(tag);
    if ((attrs['property'] ?? attrs['name'] ?? '').toLowerCase() !== 'og:image') continue;
    const url = attrs['content'] ? resolve(attrs['content'], input.articleUrl) : null;
    if (url !== null && usableImageUrl(url)) hero = url;
    break;
  }
  if (isListicle(input.title ?? '', input.articleUrl)) return hero ? [hero] : [];
  return dedupeImageUrls(
    [...(hero ? [hero] : []), ...bodyImages(input.bodyHtml, scopes, input.articleUrl)],
    ALBUM_MAX,
  );
}
