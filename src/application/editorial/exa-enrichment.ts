/**
 * Exa enrichment service (Phase 66 — ADR-0096): full-article fetch for
 * THIN drafts + targeted /search fact-check, behind the independent
 * fail-closed `EDITORIAL_EXA_ENRICHMENT_ENABLED` gate.
 *
 * Cost discipline (owner order, Dec 7 ~08:29):
 * 1. `/contents` ONLY for excerpts that would otherwise fail the
 *    substance bar (thin: < EXA_ENRICHMENT_THIN_CHARS) — never for
 *    every item.
 * 2. `/search` ONLY on drafts with a verifiable claim (the fact guard
 *    reported missing number/date tokens) — ONE search per draft, never
 *    blanket.
 * 3. `/contents` is a BATCH API (up to 100 URLs/call); the client
 *    exposes it as such — this service passes the single URL its job
 *    owns, and any future multi-URL caller reuses the same method.
 * 4. Highlights are preferred where full text is not needed (the
 *    fact-check search asks for highlights only); enrichment needs full
 *    text (the RSS excerpt was too thin), so it asks for bounded text.
 * 5. Cache per URL/query in KV — the same article is NEVER fetched
 *    twice (30-day TTL; a DLQ resurrection or a retry hits the cache).
 *    Cache is fail-SOFT: without the binding the service still works,
 *    it just re-fetches per attempt.
 * 6. Expected volume: thin drafts are a minority of ~10–15 drafts/day
 *    (Gematsu/VGC excerpts are ~55–100 chars, IGN ~600) — a few hundred
 *    /contents pages/month at most ($1/1,000 pages ≈ $0.30/mo) and a
 *    few dozen Lite searches/month, far inside the free tier ($10/mo +
 *    $10 onboarding bonus, ~2,500 Lite searches/mo).
 *
 * Phase 76: enrichment is no longer optional decoration. The live
 * failure was Exa-first with zero accepted results and every reason
 * discarded, so 82-479 char items reached AI on a headline. Now the
 * DIRECT article fetch runs first (free, the article itself), then
 * the KV-cached Exa extraction, then Exa; a result is accepted only
 * at the shared evidence floor, and every failure reports a stable
 * reason code (never a URL, content or secret) through `logReason`.
 * Null means no sufficient evidence — the caller makes ZERO AI calls.
 * Direct fetch: guarded safe-fetch, HTTPS-only, the article's OWN
 * host and its www twin as the whole allowlist, validated redirects,
 * 10s deadline, 2 MiB body cap (512 KiB cut real article pages off).
 * Direct results are NOT cached; Exa results keep the 30-day cache.
 *
 * Phase 78 (owner: use Exa even when uncertain): the UNCERTAIN band —
 * evidence at/above the 800 floor but under 2,000 chars — also gets a
 * second look. Direct fetch still runs first; Exa (cache, then network)
 * runs when direct failed, was short/marginal, or itself landed still
 * uncertain, and the longest genuinely-better text wins. Rich evidence
 * (≥2,000) is never fetched. There is NO spend counter in this codebase
 * (KV has no compare-and-swap and is cache-only by AGENTS.md), so the
 * free-tier cap is by construction: at most ONE /contents page and
 * three Lite searches per draft, each KV-cached per URL/query for 30
 * days (a retry re-runs only the free direct fetch), at the documented
 * ~10-15 drafts/day ⇒ worst case ≈ $0.20/day, typically far less:
 * direct fetch usually settles thin items and rich items skip entirely).
 * The direct fetch also captures allowlisted store hrefs from the
 * article block (Phase 78 #52), reported via `captureGamePageUrls`
 * even when the fetched text does not replace the excerpt.
 */

import { sha256Hex } from '../../shared/ids/idempotency-key';
import type { KvCacheStore } from '../../adapters/kv/cache-store';
import { createSafeFetch, type SafeFetchExecutor } from '../../shared/http/safe-http';
import type { ExaClient } from '../../adapters/ai/exa-client';
import {
  EDITORIAL_EVIDENCE_MIN_CHARS,
  EDITORIAL_EVIDENCE_RICH_CHARS,
  EDITORIAL_EXCERPT_MAX_CHARS,
  hasSufficientEvidence,
} from '../../domain/editorial/mapper';
import { foldDigitsForNumberMatch } from '../../domain/editorial/fact-guard';
import { VIDEO_URL_MAX_BYTES, isDirectMp4Url, isHttpImageUrl } from '../../domain/media/image-url';
import { extractArticleImages, isArticleAlbumUrl } from '../../domain/media/article-images';
import { extractArticleVideo, type ArticleVideo } from '../../domain/media/article-video';
import { extractAllowlistedGamePageHrefs } from '../../domain/game-links/game-page-links';
import type {
  ExaEnrichmentRecord,
  ExternalCorroborationHit,
  ExternalCorroborationRecord,
} from '../../domain/editorial/exa-records';

/** Below this excerpt length a draft is "thin" (matches the provider-filter evidence floor). */
export const EXA_ENRICHMENT_THIN_CHARS = EDITORIAL_EVIDENCE_MIN_CHARS;

/** Phase 78: at/above this the evidence is rich — no second look. The
 * uncertain band is [800, 2000): enough to draft, often missing the
 * payoff a full article carries (excerpt cap is 4,000). */
export const EXA_ENRICHMENT_UNCERTAIN_MAX_CHARS = EDITORIAL_EVIDENCE_RICH_CHARS;

/** Phase 78: an uncertain excerpt is replaced only by text at least
 * this much longer — a marginal re-extraction can lose RSS detail for
 * no real gain. Thin items keep the Phase 76 rule (first sufficient). */
export const EXA_ENRICHMENT_MIN_GAIN_CHARS = 200;

/** Wall budget for one /contents call (Exa live-crawl default is 10s). */
export const EXA_CONTENTS_DEADLINE_MS = 15_000;

/** Wall budget for one Lite /search call (~200ms typical). */
export const EXA_SEARCH_DEADLINE_MS = 10_000;

/** KV TTL for cached Exa extractions (30 days — the KV maximum). */
export const EXA_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Direct-fetch fallback bounds (safe-fetch transport). */
export const EXA_DIRECT_FETCH_BYTE_CAP = 2 * 1024 * 1024;
export const EXA_DIRECT_FETCH_TIMEOUT_MS = 10_000;
export const EXA_DIRECT_FETCH_MAX_REDIRECTS = 3;

/** Search fact-check bounds. */
export const EXA_SEARCH_MAX_RESULTS = 3;
export const EXA_SEARCH_QUERY_MAX_CHARS = 500;
export const EXA_SEARCH_SNIPPET_MAX_CHARS = 300;

export interface ExaEnrichmentDeps {
  /** Null when no Exa key: direct fetch still runs, Exa stays gated. */
  readonly client: ExaClient | null;
  /** KV cache — null when the binding is absent (fail-soft, no cache). */
  readonly cache: KvCacheStore | null;
  /** Direct-fetch transport (safe-fetch executor; defaults to the platform fetch). */
  readonly safeFetch?: SafeFetchExecutor;
  readonly nowMs: () => number;
}

export interface EnrichThinExcerptOutcome {
  /** Bounded enriched excerpt text (≤ EDITORIAL_EXCERPT_MAX_CHARS). */
  readonly text: string;
  readonly record: ExaEnrichmentRecord;
  /** Phase 70: Exa's article image, when provided and valid. */
  readonly imageUrl?: string;
}

export interface EnrichThinExcerptInput {
  readonly canonicalUrl: string;
  readonly excerptText: string;
  /** Stable reason codes only (direct_thin, exa_transient, ...). */
  readonly logReason?: (code: string) => void;
  /** Phase 78: allowlisted store hrefs from the direct article fetch. */
  readonly captureGamePageUrls?: (urls: readonly string[]) => void;
  /** Phase 83: the draft-selected item has under 2 images. The direct
   * fetch also captures article-body album images; rich evidence then
   * gets ONE direct fetch only (never Exa) on album hosts. */
  readonly wantMedia?: boolean;
  /** Phase 83: headline, for the extractor's listicle guard. */
  readonly title?: string;
  readonly captureArticleImages?: (urls: readonly string[]) => void;
  /** Phase 84: the item needs article video (trailer without a direct
   * MP4/link, or a PlayStation loop) — one direct fetch runs even for
   * rich evidence, never Exa, and the probed result rides captureVideo. */
  readonly wantVideo?: boolean;
  readonly captureVideo?: (video: ArticleVideo) => void;
}

export interface ExaEnrichmentService {
  enrichThinExcerpt(input: EnrichThinExcerptInput): Promise<EnrichThinExcerptOutcome | null>;
  factCheck(input: {
    readonly query: string;
    readonly missingTokens: readonly string[];
  }): Promise<ExternalCorroborationRecord | null>;
}

export function createExaEnrichmentService(deps: ExaEnrichmentDeps): ExaEnrichmentService {
  const safeFetch = deps.safeFetch ?? createSafeFetch(fetch);
  const nowMs = deps.nowMs;

  async function cacheGet(key: string): Promise<string | null> {
    if (deps.cache === null) {
      return null;
    }
    const outcome = await deps.cache.get(key);
    return outcome.ok && outcome.found ? outcome.value : null;
  }

  async function cachePut(key: string, value: string): Promise<void> {
    if (deps.cache === null) {
      return;
    }
    await deps.cache.put(key, value, EXA_CACHE_TTL_SECONDS);
  }

  function contentsCacheKey(url: string): Promise<string> {
    return sha256Hex(url).then((hash) => `exa:contents:${hash}`);
  }

  function searchCacheKey(query: string): Promise<string> {
    return sha256Hex(query).then((hash) => `exa:search:${hash}`);
  }

  async function enrichThinExcerpt(
    input: EnrichThinExcerptInput,
  ): Promise<EnrichThinExcerptOutcome | null> {
    const reason = input.logReason ?? (() => undefined);
    const originalChars = input.excerptText.length;
    const originalTrimmed = input.excerptText.trim().length;
    const rich = originalTrimmed >= EXA_ENRICHMENT_UNCERTAIN_MAX_CHARS;
    if (
      rich &&
      !(input.wantMedia === true && isArticleAlbumUrl(input.canonicalUrl)) &&
      input.wantVideo !== true
    ) {
      return null; // rich evidence: no fetch, no Exa, no waste
    }
    const thin = !hasSufficientEvidence(input.excerptText);
    // Thin: Phase 76 acceptance (sufficient). Uncertain: sufficient AND
    // genuinely longer, or the stored excerpt stays.
    const accepts = (text: string) =>
      hasSufficientEvidence(text) &&
      (thin || text.trim().length >= originalTrimmed + EXA_ENRICHMENT_MIN_GAIN_CHARS);
    let host: string;
    try {
      const parsed = new URL(input.canonicalUrl);
      if (parsed.protocol !== 'https:' || parsed.hostname === '') {
        reason('enrichment_invalid_url');
        return null;
      }
      host = parsed.hostname;
    } catch {
      reason('enrichment_invalid_url');
      return null;
    }
    const fetchedAtMs = nowMs();

    // ---- 1. Direct article fetch first: free, and the article itself.
    const direct = await directFetchArticle(safeFetch, input.canonicalUrl, host, input);
    if (direct.gamePageUrls.length > 0) input.captureGamePageUrls?.(direct.gamePageUrls);
    if (direct.articleImages.length > 0) input.captureArticleImages?.(direct.articleImages);
    if (direct.video !== null) input.captureVideo?.(direct.video);
    // Phase 83/84 media-only: rich text is never replaced and Exa never runs.
    if (rich) return null;
    let fallback: EnrichThinExcerptOutcome | null = null;
    if (direct.text !== null && accepts(direct.text)) {
      fallback = {
        text: direct.text,
        record: { source: 'direct_fetch', fetchedAtMs, chars: direct.text.length, originalChars },
      };
      // Settled only by rich text. Phase 87: a thin original whose
      // direct fetch landed in [800, 2000) gets the same Exa second
      // look as an uncertain original (it used to return at once);
      // the direct text stays the fallback, the longer text wins.
      if (direct.text.trim().length >= EXA_ENRICHMENT_UNCERTAIN_MAX_CHARS) return fallback;
    } else {
      reason(
        direct.text === null
          ? direct.reason
          : hasSufficientEvidence(direct.text)
            ? 'direct_marginal'
            : 'direct_thin',
      );
    }

    // ---- 2. KV-cached Exa: the same article is never paid for twice.
    // A cached extraction is final for this URL (it was sufficient when
    // stored) — marginal for THIS excerpt never re-buys the same page.
    const cacheKey = await contentsCacheKey(input.canonicalUrl);
    const cached = await cacheGet(cacheKey);
    if (cached !== null) {
      const hit = parseCachedContents(cached);
      if (hit !== null && hasSufficientEvidence(hit.text)) {
        if (!accepts(hit.text)) {
          reason('exa_cache_marginal');
          return fallback;
        }
        const outcome: EnrichThinExcerptOutcome = {
          ...(hit.imageUrl ? { imageUrl: hit.imageUrl } : {}),
          text: hit.text,
          record: { source: 'exa_cache', fetchedAtMs, chars: hit.text.length, originalChars },
        };
        return fallback !== null && fallback.text.length >= hit.text.length ? fallback : outcome;
      }
      reason('exa_cache_thin');
    }

    // ---- 3. Exa /contents (batch API, one URL for this job).
    if (deps.client === null) {
      reason('exa_unavailable');
      return fallback;
    }
    const outcome = await deps.client.fetchContents([input.canonicalUrl], {
      maxCharacters: EDITORIAL_EXCERPT_MAX_CHARS,
      deadlineAtMs: fetchedAtMs + EXA_CONTENTS_DEADLINE_MS,
    });
    if (outcome.kind !== 'ok') {
      reason(`exa_${outcome.kind}`);
      return fallback;
    }
    const text = pickContentsText(outcome.results[0]);
    if (text === null) {
      reason(outcome.results.length === 0 ? 'exa_no_result' : 'exa_empty');
      return fallback;
    }
    if (!hasSufficientEvidence(text)) {
      reason('exa_thin');
      return fallback;
    }
    const img = outcome.results[0]?.image;
    const imageUrl = isHttpImageUrl(img) && !isDirectMp4Url(img) ? img : undefined;
    // Sufficient text is cached even when marginal/not chosen, so a
    // retry of this URL never pays for the same page again.
    await cachePut(cacheKey, JSON.stringify({ text, ...(imageUrl ? { imageUrl } : {}) }));
    if (!accepts(text)) {
      reason('exa_marginal');
      return fallback;
    }
    const exa: EnrichThinExcerptOutcome = {
      ...(imageUrl ? { imageUrl } : {}),
      text,
      record: { source: 'exa_contents', fetchedAtMs, chars: text.length, originalChars },
    };
    return fallback !== null && fallback.text.length >= text.length ? fallback : exa;
  }

  async function factCheck(input: {
    readonly query: string;
    readonly missingTokens: readonly string[];
  }): Promise<ExternalCorroborationRecord | null> {
    const query = input.query.trim().slice(0, EXA_SEARCH_QUERY_MAX_CHARS);
    if (query.length === 0 || input.missingTokens.length === 0 || deps.client === null) {
      return null;
    }
    const searchedAtMs = nowMs();
    const cacheKey = await searchCacheKey(query);

    const cached = await cacheGet(cacheKey);
    if (cached !== null) {
      const hits = parseCachedSearch(cached);
      if (hits !== null) {
        return {
          query,
          searchedAtMs,
          results: hits,
          matchedTokens: matchTokens(input.missingTokens, hits),
          source: 'exa_search_cache',
        };
      }
    }

    const outcome = await deps.client.search(query, {
      numResults: EXA_SEARCH_MAX_RESULTS,
      deadlineAtMs: searchedAtMs + EXA_SEARCH_DEADLINE_MS,
    });
    if (outcome.kind !== 'ok') {
      return null;
    }
    const hits = outcome.results.map((result) => toHit(result)).slice(0, EXA_SEARCH_MAX_RESULTS);
    await cachePut(cacheKey, JSON.stringify({ results: hits }));
    return {
      query,
      searchedAtMs,
      results: hits,
      matchedTokens: matchTokens(input.missingTokens, hits),
      source: 'exa_search',
    };
  }

  return { enrichThinExcerpt, factCheck };
}

/** Pick the usable text from one /contents result: full text first, highlights joined otherwise. */
function pickContentsText(
  result: { readonly text?: string; readonly highlights?: readonly string[] } | undefined,
): string | null {
  if (result === undefined) {
    return null;
  }
  const text = result.text?.trim();
  if (text !== undefined && text.length > 0) {
    return text.slice(0, EDITORIAL_EXCERPT_MAX_CHARS);
  }
  if (result.highlights !== undefined && result.highlights.length > 0) {
    const joined = result.highlights
      .map((highlight) => highlight.trim())
      .filter((highlight) => highlight.length > 0)
      .join('\n');
    if (joined.length > 0) {
      return joined.slice(0, EDITORIAL_EXCERPT_MAX_CHARS);
    }
  }
  return null;
}

/** Parse a cached /contents value; shape-checked, null on anything unexpected. */
function parseCachedContents(value: string): { text: string; imageUrl?: string } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object') {
      return null;
    }
    const text = (parsed as Record<string, unknown>)['text'];
    if (typeof text !== 'string' || text.length === 0) {
      return null;
    }
    const img = (parsed as Record<string, unknown>)['imageUrl'];
    return {
      text: text.slice(0, EDITORIAL_EXCERPT_MAX_CHARS),
      ...(isHttpImageUrl(img) ? { imageUrl: img } : {}),
    };
  } catch {
    return null;
  }
}

/** Parse a cached /search value; shape-checked, null on anything unexpected. */
function parseCachedSearch(value: string): readonly ExternalCorroborationHit[] | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object') {
      return null;
    }
    const results = (parsed as Record<string, unknown>)['results'];
    if (!Array.isArray(results)) {
      return null;
    }
    const hits: ExternalCorroborationHit[] = [];
    for (const entry of results as unknown[]) {
      if (entry === null || typeof entry !== 'object') {
        continue;
      }
      const record = entry as Record<string, unknown>;
      if (typeof record['url'] !== 'string' || typeof record['snippet'] !== 'string') {
        continue;
      }
      hits.push({
        url: record['url'],
        ...(typeof record['title'] === 'string' ? { title: record['title'] } : {}),
        snippet: (record['snippet'] as string).slice(0, EXA_SEARCH_SNIPPET_MAX_CHARS),
      });
    }
    return hits;
  } catch {
    return null;
  }
}

/** One search result → one bounded hit (first highlight, else the title). */
function toHit(result: {
  readonly url: string;
  readonly title?: string;
  readonly highlights?: readonly string[];
}): ExternalCorroborationHit {
  const firstHighlight =
    result.highlights !== undefined && result.highlights.length > 0
      ? result.highlights[0]
      : undefined;
  const snippet = firstHighlight !== undefined ? firstHighlight : (result.title ?? '');
  return {
    url: result.url,
    ...(result.title !== undefined ? { title: result.title } : {}),
    snippet: snippet.slice(0, EXA_SEARCH_SNIPPET_MAX_CHARS),
  };
}

/**
 * Lexical match (digit-folded, same fold as the fact guard): which of
 * the missing tokens appear in some hit's snippet or title. An
 * OBSERVATION, never a truth verdict.
 */
function matchTokens(
  missingTokens: readonly string[],
  hits: readonly ExternalCorroborationHit[],
): readonly string[] {
  if (hits.length === 0) {
    return [];
  }
  const haystack = foldDigitsForNumberMatch(
    hits.map((hit) => `${hit.title ?? ''}\n${hit.snippet}`).join('\n'),
  );
  const matched: string[] = [];
  for (const token of missingTokens) {
    if (haystack.includes(foldDigitsForNumberMatch(token)) && !matched.includes(token)) {
      matched.push(token);
    }
  }
  return matched;
}

/**
 * Direct article fetch through the guarded safe-fetch transport: the
 * allowlist is the article's OWN host and its www twin ONLY (a site
 * redirecting apex<->www works; no other host is ever touched),
 * redirects re-validated per hop, 10s deadline, 2 MiB body cap.
 * Returns crude tag-stripped text bounded to the excerpt max, or a
 * stable reason code.
 */
async function directFetchArticle(
  safeFetch: SafeFetchExecutor,
  url: string,
  host: string,
  media: { readonly wantMedia?: boolean; readonly title?: string; readonly wantVideo?: boolean },
): Promise<{
  readonly text: string | null;
  readonly reason: string;
  readonly gamePageUrls: readonly string[];
  readonly articleImages: readonly string[];
  readonly video: ArticleVideo | null;
}> {
  const twin = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
  const result = await safeFetch({
    url,
    headers: { accept: 'text/html,application/xhtml+xml' },
    byteCap: EXA_DIRECT_FETCH_BYTE_CAP,
    timeoutMs: EXA_DIRECT_FETCH_TIMEOUT_MS,
    maxRedirects: EXA_DIRECT_FETCH_MAX_REDIRECTS,
    allowedHosts: [host, twin],
  });
  if (!result.ok)
    return {
      text: null,
      reason: `direct_${result.reason}`,
      gamePageUrls: [],
      articleImages: [],
      video: null,
    };
  if (result.status !== 200)
    return {
      text: null,
      reason: `direct_http_${result.status}`,
      gamePageUrls: [],
      articleImages: [],
      video: null,
    };
  const text = htmlToText(result.bodyText);
  // Phase 78: store hrefs from the SAME article block the text came
  // from — nav/sidebar links (another game) never enter.
  const block = articleHtml(result.bodyText);
  const gamePageUrls = extractAllowlistedGamePageHrefs(block);
  // Phase 83: same fetch, same isolated block — album images only when
  // the caller asked (item under 2 images); extractor gates the host.
  const articleImages =
    media.wantMedia === true
      ? extractArticleImages({
          html: result.bodyText,
          bodyHtml: block,
          articleUrl: url,
          title: media.title,
        })
      : [];
  // Phase 84: video from the SAME fetch; a direct MP4 survives only a
  // probed type/size check, the YouTube link is never fetched at all.
  let video: ArticleVideo | null = null;
  if (media.wantVideo === true) {
    const found = extractArticleVideo(result.bodyText, block, url);
    const mp4 = found.videoUrl ?? found.animationUrl;
    video =
      mp4 === undefined || (await probeMp4(safeFetch, mp4))
        ? found
        : { ...(found.trailerLinkUrl ? { trailerLinkUrl: found.trailerLinkUrl } : {}) };
  }
  return text.length > 0
    ? {
        text: text.slice(0, EDITORIAL_EXCERPT_MAX_CHARS),
        reason: 'direct_ok',
        gamePageUrls,
        articleImages,
        video,
      }
    : { text: null, reason: 'direct_empty', gamePageUrls, articleImages, video };
}

/**
 * Phase 84 tiny-range probe (safe-fetch has no HEAD): one byte of the
 * article-provided MP4, its own host only. Accepted only as video/mp4
 * whose declared total (Content-Range, else Content-Length) fits
 * Telegram's 20 MB by-URL bound. A server that ignores Range, hides
 * its size, or serves another type fails closed — the link fallback
 * or the trailer hold decides, never a guessed send.
 */
async function probeMp4(safeFetch: SafeFetchExecutor, url: string): Promise<boolean> {
  try {
    const result = await safeFetch({
      url,
      headers: { accept: 'video/mp4', range: 'bytes=0-0' },
      byteCap: 1024,
      timeoutMs: 5_000,
      maxRedirects: EXA_DIRECT_FETCH_MAX_REDIRECTS,
      allowedHosts: [new URL(url).hostname],
    });
    if (!result.ok || (result.status !== 206 && result.status !== 200)) return false;
    if (!/^video\/mp4\b/i.test(result.headers.get('content-type') ?? '')) return false;
    const total = Number(
      /\/(\d+)$/.exec(result.headers.get('content-range') ?? '')?.[1] ??
        result.headers.get('content-length'),
    );
    return Number.isFinite(total) && total > 0 && total <= VIDEO_URL_MAX_BYTES;
  } catch {
    return false;
  }
}

/** ADR-0106: article/main only when present — nav/sidebar boilerplate
 * (a sidebar 'rumour' headline) false-flagged 6/6 fact guards live. */
function articleHtml(html: string): string {
  const blocks = (tag: string) =>
    [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi'))].map((m) => m[1]!);
  const body =
    blocks('article').sort((a, b) => b.length - a.length)[0] ?? blocks('main')[0] ?? html;
  return body.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');
}

/** Crude HTML→text: drop script/style/noscript blocks, strip tags, decode common entities. */
export function htmlToText(html: string): string {
  return articleHtml(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
