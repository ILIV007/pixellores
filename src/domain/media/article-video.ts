/**
 * Phase 84 — video the SOURCE ARTICLE itself provides, extracted from
 * the one direct article fetch enrichment already makes. Pure, offline.
 *
 * - Direct unsigned .mp4 (og:video / twitter:player:stream meta,
 *   <video>/<source> in the article block, JSON-LD contentUrl) is the
 *   trailer asset — except PlayStation Blog, whose direct MP4s are
 *   gameplay loops: those are `animationUrl`, never a trailer and
 *   never satisfying `requiresVideo`. HLS, signed and age-gated
 *   players yield nothing.
 * - Otherwise a YouTube embed/watch/shorts/youtu.be URL found in the
 *   article's own meta or article block becomes a clean watch link
 *   (owner order 2026-12-14: a link post is allowed). Embeds win over
 *   plain links (a related-story link is likelier than a second embed).
 *   Never searched, guessed, matched by title, or downloaded.
 */
import { isDirectMp4Url, isPlayStationBlogUrl } from './image-url';

export interface ArticleVideo {
  readonly videoUrl?: string;
  readonly animationUrl?: string;
  readonly trailerLinkUrl?: string;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** One candidate URL -> {id, rank} when it is a real YouTube video URL. */
function youtubeId(candidate: string): { id: string; rank: number } | null {
  let u: URL;
  try {
    u = new URL(candidate.startsWith('//') ? `https:${candidate}` : candidate);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);
  let id: string | null = null;
  let rank = 2;
  if (host === 'youtu.be' && parts.length === 1) id = parts[0]!;
  else if (
    [
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'www.youtube-nocookie.com',
      'youtube-nocookie.com',
    ].includes(host)
  ) {
    if (
      (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live') &&
      parts.length === 2
    ) {
      id = parts[1]!;
      rank = parts[0] === 'embed' ? 0 : 1;
    } else if (u.pathname === '/watch') id = u.searchParams.get('v');
  }
  return id !== null && VIDEO_ID.test(id) ? { id, rank } : null;
}

/** URL-shaped strings in bounded HTML (attributes, JSON, lazy embeds). */
function urlCandidates(html: string): string[] {
  const unescaped = html.replaceAll('\\/', '/').replaceAll('&amp;', '&').replaceAll('\\u0026', '&');
  return (unescaped.match(/(?:https?:)?\/\/[^\s"'<>\\]+/g) ?? [])
    .slice(0, 1000)
    .map((u) => u.replace(/[),.;]+$/, ''));
}

function metaVideoUrls(html: string): string[] {
  const out: string[] = [];
  for (const tag of (html.match(/<meta\b[^>]*>/gi) ?? []).slice(0, 100)) {
    const name = (
      /(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)?.slice(1).find(Boolean) ?? ''
    ).toLowerCase();
    if (
      ![
        'og:video',
        'og:video:url',
        'og:video:secure_url',
        'twitter:player',
        'twitter:player:stream',
      ].includes(name)
    )
      continue;
    const url = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)?.slice(1).find(Boolean);
    if (url) out.push(url.replaceAll('&amp;', '&'));
  }
  return out;
}

export function extractArticleVideo(
  html: string,
  articleHtml: string,
  articleUrl: string,
): ArticleVideo {
  const meta = metaVideoUrls(html);
  const bodyMp4 = [
    ...articleHtml.matchAll(/<(?:video|source)\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi),
  ].map((m) => (m[1] ?? m[2] ?? '').replaceAll('&amp;', '&'));
  const contentUrls = [...html.slice(0, 524288).matchAll(/"contentUrl"\s*:\s*"([^"]+)"/g)].map(
    (m) => m[1]!.replaceAll('\\/', '/').replaceAll('&amp;', '&'),
  );
  const mp4 = [...meta, ...bodyMp4, ...contentUrls].find(isDirectMp4Url);
  // Age-gated players are never used, loop or trailer.
  const ageGated = /age[-_ ]?gate|agegate|verify your age/i.test(html);
  const playstation = isPlayStationBlogUrl(articleUrl);

  let best: { id: string; rank: number } | null = null;
  for (const candidate of [...meta, ...urlCandidates(articleHtml)]) {
    const found = youtubeId(candidate);
    if (found !== null && (best === null || found.rank < best.rank)) best = found;
    if (best?.rank === 0) break;
  }
  return {
    ...(mp4 && !ageGated ? (playstation ? { animationUrl: mp4 } : { videoUrl: mp4 }) : {}),
    ...(best ? { trailerLinkUrl: `https://www.youtube.com/watch?v=${best.id}` } : {}),
  };
}
