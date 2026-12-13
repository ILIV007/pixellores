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
 * Failure is ALWAYS fail-soft: any Exa/cache/fetch failure returns
 * null and the draft proceeds on its original (thin) excerpt exactly
 * as before — enrichment can never break a draft. The direct-fetch
 * fallback runs ONLY when Exa itself was attempted and failed, through
 * the guarded safe-fetch transport (HTTPS-only, the article's OWN host
 * as the allowlist — no other host is ever touched — validated
 * redirects, 10s deadline, 512 KiB body cap). Direct-fetch results are
 * NOT cached (a transient Exa outage must not lock the fallback text
 * in for 30 days); the next attempt retries Exa first.
 */

import { sha256Hex } from '../../shared/ids/idempotency-key';
import type { KvCacheStore } from '../../adapters/kv/cache-store';
import { createSafeFetch, type SafeFetchExecutor } from '../../shared/http/safe-http';
import type { ExaClient } from '../../adapters/ai/exa-client';
import { EDITORIAL_EXCERPT_MAX_CHARS } from '../../domain/editorial/mapper';
import { foldDigitsForNumberMatch } from '../../domain/editorial/fact-guard';
import { isDirectMp4Url, isHttpImageUrl } from '../../domain/media/image-url';
import type {
  ExaEnrichmentRecord,
  ExternalCorroborationHit,
  ExternalCorroborationRecord,
} from '../../domain/editorial/exa-records';

/** Below this excerpt length a draft is "thin" (matches the provider-filter evidence floor). */
export const EXA_ENRICHMENT_THIN_CHARS = 800; // Phase 68: enrich even when uncertain, before AI/substance gate; KV-cached

/** Wall budget for one /contents call (Exa live-crawl default is 10s). */
export const EXA_CONTENTS_DEADLINE_MS = 15_000;

/** Wall budget for one Lite /search call (~200ms typical). */
export const EXA_SEARCH_DEADLINE_MS = 10_000;

/** KV TTL for cached Exa extractions (30 days — the KV maximum). */
export const EXA_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Direct-fetch fallback bounds (safe-fetch transport). */
export const EXA_DIRECT_FETCH_BYTE_CAP = 512 * 1024;
export const EXA_DIRECT_FETCH_TIMEOUT_MS = 10_000;
export const EXA_DIRECT_FETCH_MAX_REDIRECTS = 3;

/** Search fact-check bounds. */
export const EXA_SEARCH_MAX_RESULTS = 3;
export const EXA_SEARCH_QUERY_MAX_CHARS = 500;
export const EXA_SEARCH_SNIPPET_MAX_CHARS = 300;

export interface ExaEnrichmentDeps {
  readonly client: ExaClient;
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

export interface ExaEnrichmentService {
  enrichThinExcerpt(input: {
    readonly canonicalUrl: string;
    readonly excerptText: string;
  }): Promise<EnrichThinExcerptOutcome | null>;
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

  async function enrichThinExcerpt(input: {
    readonly canonicalUrl: string;
    readonly excerptText: string;
  }): Promise<EnrichThinExcerptOutcome | null> {
    const originalChars = input.excerptText.length;
    if (originalChars >= EXA_ENRICHMENT_THIN_CHARS) {
      return null;
    }
    let host: string;
    try {
      const parsed = new URL(input.canonicalUrl);
      if (parsed.protocol !== 'https:' || parsed.hostname === '') {
        return null;
      }
      host = parsed.hostname;
    } catch {
      return null;
    }
    const fetchedAtMs = nowMs();

    // ---- 1. KV cache: the same article is NEVER fetched twice.
    const cacheKey = await contentsCacheKey(input.canonicalUrl);
    const cached = await cacheGet(cacheKey);
    if (cached !== null) {
      const hit = parseCachedContents(cached);
      const text = hit?.text ?? null;
      if (text !== null && text.length > originalChars) {
        return {
          ...(hit?.imageUrl ? { imageUrl: hit.imageUrl } : {}),
          text,
          record: { source: 'exa_cache', fetchedAtMs, chars: text.length, originalChars },
        };
      }
    }

    // ---- 2. Exa /contents (batch API, one URL for this job).
    const outcome = await deps.client.fetchContents([input.canonicalUrl], {
      maxCharacters: EDITORIAL_EXCERPT_MAX_CHARS,
      deadlineAtMs: fetchedAtMs + EXA_CONTENTS_DEADLINE_MS,
    });
    if (outcome.kind === 'ok') {
      const text = pickContentsText(outcome.results[0]);
      const img = outcome.results[0]?.image;
      const imageUrl = isHttpImageUrl(img) && !isDirectMp4Url(img) ? img : undefined;
      if (text !== null && text.length > originalChars) {
        await cachePut(cacheKey, JSON.stringify({ text, ...(imageUrl ? { imageUrl } : {}) }));
        return {
          ...(imageUrl ? { imageUrl } : {}),
          text,
          record: { source: 'exa_contents', fetchedAtMs, chars: text.length, originalChars },
        };
      }
      // Exa answered but the page yielded nothing usable — fall through
      // to the direct fetch (the article may still be readable directly).
    }

    // ---- 3. Direct-fetch fallback (Exa attempted and failed, or empty).
    const direct = await directFetchArticle(safeFetch, input.canonicalUrl, host);
    if (direct !== null && direct.length > originalChars) {
      return {
        text: direct,
        record: { source: 'direct_fetch', fetchedAtMs, chars: direct.length, originalChars },
      };
    }
    return null;
  }

  async function factCheck(input: {
    readonly query: string;
    readonly missingTokens: readonly string[];
  }): Promise<ExternalCorroborationRecord | null> {
    const query = input.query.trim().slice(0, EXA_SEARCH_QUERY_MAX_CHARS);
    if (query.length === 0 || input.missingTokens.length === 0) {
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
 * article's OWN host is the allowlist (no other host is ever touched),
 * redirects re-validated per hop, 10s deadline, 512 KiB body cap.
 * Returns crude tag-stripped text, bounded to the excerpt max.
 */
async function directFetchArticle(
  safeFetch: SafeFetchExecutor,
  url: string,
  host: string,
): Promise<string | null> {
  const result = await safeFetch({
    url,
    headers: { accept: 'text/html,application/xhtml+xml' },
    byteCap: EXA_DIRECT_FETCH_BYTE_CAP,
    timeoutMs: EXA_DIRECT_FETCH_TIMEOUT_MS,
    maxRedirects: EXA_DIRECT_FETCH_MAX_REDIRECTS,
    allowedHosts: [host],
  });
  if (!result.ok || result.status !== 200 || result.bodyText.trim().length === 0) {
    return null;
  }
  const text = htmlToText(result.bodyText);
  return text.length > 0 ? text.slice(0, EDITORIAL_EXCERPT_MAX_CHARS) : null;
}

/** Crude HTML→text: drop script/style/noscript blocks, strip tags, decode common entities. */
export function htmlToText(html: string): string {
  // ADR-0106: article/main only when present — nav/sidebar boilerplate
  // (a sidebar 'rumour' headline) false-flagged 6/6 fact guards live.
  const blocks = (tag: string) =>
    [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi'))].map((m) => m[1]!);
  const body =
    blocks('article').sort((a, b) => b.length - a.length)[0] ?? blocks('main')[0] ?? html;
  return body
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ')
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
