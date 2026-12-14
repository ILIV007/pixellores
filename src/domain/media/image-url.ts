/**
 * Source-article image URLs (ADR-0068 — media by hotlink, no R2).
 *
 * PURE, DETERMINISTIC, OFFLINE: the bounded validation + extraction of
 * the image URL a feed item carries (feed enclosure / media:content /
 * media:thumbnail, or og:image resolved by the connector) and of the
 * image URL stored in a source item's durable provenance
 * (`raw_json.imageUrl`).
 *
 * BOUNDS (pinned, never guessed): an image URL is an https URL of at
 * most 2048 chars (the `media_assets.canonical_url` reader bound) with
 * no control characters and no spaces. Anything else is not an image
 * URL — never a fetch, never a guess.
 */

/** The `media_assets.canonical_url` bound (media-usage.ts `isBoundedUrl`). */
export const IMAGE_URL_MAX_LENGTH = 2048;

/**
 * The bounded https-URL check for an image reference. Accepts ONLY
 * `https://` URLs: http is never fetched (the mrp1 https-only rule),
 * and a non-URL string is never treated as one.
 */
export function isHttpImageUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length < 9 || value.length > IMAGE_URL_MAX_LENGTH) return false;
  if (!value.startsWith('https://')) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code >= 0x7f) return false;
  }
  // Phase 83: an emoji glyph is never a photo, at this shared root —
  // Esports Insider's feed carried only WordPress emoji, which were
  // stored as validated photos. Rejecting here also drops already-
  // stored emoji URLs on read (extractImageUrlsFromRawJson).
  try {
    const u = new URL(value);
    return !(
      u.hostname === 's.w.org' ||
      /\/(emoji|twemoji)\//i.test(u.pathname) ||
      /twemoji/i.test(u.hostname)
    );
  } catch {
    return false;
  }
}

const IMAGE_SIZE_PARAMS = new Set([
  'width',
  'w',
  'height',
  'h',
  'quality',
  'q',
  'resize',
  'fit',
  'crop',
]);
/** Dedup key: same image at another size/quality is same photo (Phase 68). Only numeric size/quality params drop; content-identifying params stay. */
export function normalizedImageUrlKey(url: string): string {
  try {
    const u = new URL(url);
    for (const [k, v] of [...u.searchParams.entries()])
      if (IMAGE_SIZE_PARAMS.has(k.toLowerCase()) && /^[\d.,x%]+$/.test(v)) u.searchParams.delete(k);
    u.searchParams.sort();
    u.hash = '';
    // Phase 83: WordPress size variants (shot-1024x576.jpg, shot-scaled.jpg)
    // are the same photo as shot.jpg.
    u.pathname = u.pathname.replace(/-(?:\d{2,5}x\d{2,5}|scaled)(\.[a-z]+)$/i, '$1');
    return u.toString();
  } catch {
    return url;
  }
}
export function dedupeImageUrls(urls: readonly string[], max = 4): string[] {
  const seen = new Set<string>(),
    out: string[] = [];
  for (const url of urls) {
    if (out.length >= max) break;
    if (!isHttpImageUrl(url)) continue;
    // Phase 70 cheap identity guard: the same long file name on another
    // CDN host (og:image vs twitter:image) is one photo. Short names
    // (a.jpg, 1.jpg) and query-identified images keep URL identity only.
    let name = '';
    try {
      const u = new URL(url);
      const base = decodeURIComponent(u.pathname.split('/').pop() ?? '')
        .toLowerCase()
        .replace(/-(?:\d{2,5}x\d{2,5}|scaled)(\.[a-z]+)$/, '$1');
      if (base.length >= 16) name = `name:${base}`;
    } catch {
      /* URL key below still applies */
    }
    const keys = [normalizedImageUrlKey(url), ...(name ? [name] : [])];
    if (keys.some((k) => seen.has(k))) continue;
    keys.forEach((k) => seen.add(k));
    out.push(url);
  }
  return out;
}

/** Telegram fetches a URL video only up to 20 MB (Bot API sendVideo). */
export const VIDEO_URL_MAX_BYTES = 20 * 1024 * 1024;
/**
 * Phase 70 (ADR-0101): a lawful trailer asset is a DIRECT https .mp4 the
 * feed/article itself provides. Player pages and YouTube/googlevideo
 * hosts are never video assets (no downloading/scraping route exists).
 */
/** Signed-URL query keys: a signed/expiring player URL is never a
 * lawful direct asset (Phase 84 — unsigned source MP4s only). */
const SIGNED_URL_PARAMS = new Set([
  'signature',
  'sig',
  'token',
  'access_token',
  'auth',
  'hmac',
  'expires',
  'exp',
  'policy',
  'key-pair-id',
  'hdnea',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-expires',
  'x-goog-signature',
]);
export function isDirectMp4Url(value: unknown): value is string {
  if (!isHttpImageUrl(value)) return false;
  try {
    const u = new URL(value);
    return (
      u.username === '' &&
      u.password === '' &&
      u.pathname.toLowerCase().endsWith('.mp4') &&
      ![...u.searchParams.keys()].some((k) => SIGNED_URL_PARAMS.has(k.toLowerCase())) &&
      !/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|googlevideo\.com)$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}

/** Phase 84: the ONE stored trailer-link shape — a clean YouTube watch
 * URL with an 11-char video id, extracted from the source article
 * itself. Never a download route; anything else is not a trailer link. */
export function isYouTubeTrailerLink(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/.test(value)
  );
}

/** PlayStation Blog direct MP4s are gameplay loops, never trailers
 * (live sample 2026-12-14: only unsigned og:video loops, trailers are
 * YouTube embeds) — they never satisfy `requiresVideo`. */
export function isPlayStationBlogUrl(value: unknown): boolean {
  try {
    return typeof value === 'string' && new URL(value).hostname === 'blog.playstation.com';
  } catch {
    return false;
  }
}
function rawRecord(rawJson: unknown): Record<string, unknown> | null {
  let v: unknown = rawJson;
  if (typeof v === 'string') {
    if (!v || v.length > 16_384) return null;
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}
export function extractVideoUrlFromRawJson(rawJson: unknown): string | null {
  const v = rawRecord(rawJson)?.['videoUrl'];
  return isDirectMp4Url(v) ? v : null;
}
/** Phase 84: stored gameplay-loop MP4 (animation, never a trailer). */
export function extractAnimationUrlFromRawJson(rawJson: unknown): string | null {
  const v = rawRecord(rawJson)?.['animationUrl'];
  return isDirectMp4Url(v) ? v : null;
}
/** Phase 84: stored source-article YouTube trailer link, else null. */
export function extractTrailerLinkFromRawJson(rawJson: unknown): string | null {
  const v = rawRecord(rawJson)?.['trailerLinkUrl'];
  return isYouTubeTrailerLink(v) ? v : null;
}
/** Persisted classifier verdict; null = row predates Phase 70. */
export function requiresVideoFromRawJson(rawJson: unknown): boolean | null {
  const v = rawRecord(rawJson)?.['requiresVideo'];
  return typeof v === 'boolean' ? v : null;
}

/**
 * Extract the stored image URL from a source item's `raw_json` (a JSON
 * string or an already-parsed object). Anything unparseable, missing,
 * or failing the URL bound yields null — never a throw, never a guess.
 * The stored field is the flat `imageUrl` key written by the
 * normalizer (ADR-0068); a nested or differently-shaped value is not
 * one.
 */
export function extractImageUrlFromRawJson(rawJson: unknown): string | null {
  let parsed: unknown = rawJson;
  if (typeof rawJson === 'string') {
    if (rawJson.length === 0 || rawJson.length > 16_384) return null;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const imageUrl = (parsed as Record<string, unknown>)['imageUrl'];
  return isHttpImageUrl(imageUrl) ? imageUrl : null;
}

/**
 * Order 6 — ALL stored image URLs of a source item, in stored order,
 * distinct. Reads the `imageUrls` array written by the normalizer
 * (one entry per article-page image, at most 4); a row that carries
 * only the legacy flat `imageUrl` yields that single URL; anything
 * unparseable, missing, or invalid yields []. Never a throw.
 */
export function extractImageUrlsFromRawJson(rawJson: unknown): readonly string[] {
  let parsed: unknown = rawJson;
  if (typeof rawJson === 'string') {
    if (rawJson.length === 0 || rawJson.length > 16_384) return [];
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return [];
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const record = parsed as Record<string, unknown>;
  const stored = record['imageUrls'];
  if (Array.isArray(stored)) {
    const urls = dedupeImageUrls(stored.filter(isHttpImageUrl), Number.MAX_SAFE_INTEGER);
    if (urls.length > 0) return urls;
  }
  const single = extractImageUrlFromRawJson(parsed);
  return single === null ? [] : [single];
}

/**
 * The host of an image URL, for the durable attribution echo
 * (`media_assets.attribution`). Returns null for anything that is not
 * a valid image URL — the caller records no attribution then.
 */
export function imageUrlHost(imageUrl: string): string | null {
  if (!isHttpImageUrl(imageUrl)) return null;
  const afterScheme = imageUrl.slice('https://'.length);
  const hostPart = afterScheme.split('/')[0] ?? '';
  const host = hostPart.startsWith('[') ? hostPart : (hostPart.split(':')[0] ?? '');
  return host.length > 0 && host.length <= 256 ? host.toLowerCase() : null;
}
