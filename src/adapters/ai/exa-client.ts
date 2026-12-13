/**
 * Exa API client (Phase 66 — ADR-0096): the typed port over
 * https://api.exa.ai for full-article extraction (`/contents`) and
 * targeted fact-check search (`/search`).
 *
 * Security/robustness contract (same discipline as the Gemini adapter):
 * - The key travels ONLY in the `x-api-key` request header — NEVER in
 *   a URL/query string, never in any log, error, or outcome.
 * - Strict HTTPS to the fixed official origin `https://api.exa.ai` —
 *   the origin is a code constant, never caller- or model-controlled.
 * - `redirect: 'manual'` — a redirect is NEVER followed (workerd does
 *   NOT implement `redirect: 'error'` — it throws a synchronous
 *   TypeError; ADR-0070 §1). A 3xx response maps to `transient`.
 * - The response body is read with the shared bounded reader (strict
 *   byte cap + early Content-Length rejection + strict UTF-8), so a
 *   hostile or broken peer cannot force unbounded allocation.
 * - The wall deadline covers HEADERS *AND* BODY: the timer stays armed
 *   across the whole transport+body work, really aborts the request
 *   signal, and an independent race returns the typed deadline outcome
 *   even when the transport/stream ignores the signal.
 * - Native failures map to stable outcomes. Raw response bodies,
 *   headers, URLs and the key NEVER cross this boundary.
 *
 * Cost discipline (owner order, Dec 7 ~08:29): `/contents` is billed
 * per PAGE ($1/1,000) regardless of text vs highlights, so enrichment
 * asks for `text` with a bounded `maxCharacters` — full text IS needed
 * there (the RSS excerpt was too thin to draft from). `/search` uses
 * `type: 'lite'` ($4/1,000 — the free tier's ~2,500 Lite searches/mo)
 * with `contents.highlights` only — a snippet is all a fact-check
 * needs, and highlights ride the base price (≤10 results).
 */

import {
  BoundedReadError,
  decodeUtf8Strict,
  parseContentLengthHeader,
  readStreamBounded,
} from '../../shared/http/bounded-reader';

/** Fixed official Exa API origin — never caller-controlled. */
export const EXA_API_ORIGIN = 'https://api.exa.ai';

/** Strict response byte cap for Exa JSON bodies. */
const EXA_MAX_RESPONSE_BYTES = 1024 * 1024;

/** Maximum URLs per /contents call (Exa API limit). */
export const EXA_CONTENTS_MAX_URLS = 100;

/** Minimal fetch-compatible transport (injected; faked in tests). */
export type ExaHttpTransport = (url: string, init: RequestInit) => Promise<Response>;

/** One extracted page from /contents (per-URL status survives). */
export interface ExaContentResult {
  readonly url: string;
  readonly title?: string;
  readonly text?: string;
  readonly highlights?: readonly string[];
  /** Per-URL status as reported by Exa (e.g. 'success' / an error tag). */
  readonly status?: string;
  readonly image?: string;
}

/** One ranked hit from /search (highlights only — no full text). */
export interface ExaSearchResult {
  readonly url: string;
  readonly title?: string;
  readonly highlights?: readonly string[];
}

export type ExaOutcome<T> =
  | { readonly kind: 'ok'; readonly results: readonly T[] }
  | { readonly kind: 'auth_failed' }
  | { readonly kind: 'quota_denied'; readonly retryAfterMs?: number }
  | { readonly kind: 'transient'; readonly retryAfterMs?: number }
  | { readonly kind: 'deadline_exceeded' };

export type ExaContentsOutcome = ExaOutcome<ExaContentResult>;
export type ExaSearchOutcome = ExaOutcome<ExaSearchResult>;

export class ExaClient {
  constructor(
    private readonly transport: ExaHttpTransport,
    private readonly apiKey: string,
  ) {}

  /**
   * Extract clean text for KNOWN urls (batch 1–100 in ONE call — the
   * owner order: batch instead of one-by-one). `maxCharacters` bounds
   * the text Exa returns per URL. Throws a stable, value-free error
   * for an empty or over-limit batch (a programming error, never a
   * provider outcome) — the service guarantees the invariant.
   */
  async fetchContents(
    urls: readonly string[],
    opts: { readonly maxCharacters: number; readonly deadlineAtMs: number },
  ): Promise<ExaContentsOutcome> {
    if (urls.length === 0 || urls.length > EXA_CONTENTS_MAX_URLS) {
      throw new Error('invalid_exa_contents_request');
    }
    const body = JSON.stringify({
      urls: [...urls],
      text: { maxCharacters: opts.maxCharacters },
    });
    const outcome = await this.post<ExaContentResult>(
      '/contents',
      body,
      opts.deadlineAtMs,
      parseContentsBody,
    );
    return outcome;
  }

  /**
   * ONE targeted fact-check search. `type: 'lite'` (free-tier cheap),
   * 3 results, highlights only. The query is caller-supplied (a draft
   * claim) — never logged by this client.
   */
  async search(
    query: string,
    opts: { readonly numResults?: number; readonly deadlineAtMs: number },
  ): Promise<ExaSearchOutcome> {
    const body = JSON.stringify({
      query,
      type: 'lite',
      numResults: opts.numResults ?? 3,
      contents: { highlights: true },
    });
    return this.post<ExaSearchResult>('/search', body, opts.deadlineAtMs, parseSearchBody);
  }

  private async post<T>(
    path: '/contents' | '/search',
    body: string,
    deadlineAtMs: number,
    parse: (bodyText: string) => readonly T[] | null,
  ): Promise<ExaOutcome<T>> {
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      return { kind: 'deadline_exceeded' };
    }
    const abortController = new AbortController();
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const deadlineRace = new Promise<'deadline'>((resolve) => {
      if (remainingMs < 2_147_483_647) {
        timerId = setTimeout(() => {
          abortController.abort();
          resolve('deadline');
        }, remainingMs);
      }
    });

    const work = (async (): Promise<ExaOutcome<T>> => {
      const response = await this.transport(`${EXA_API_ORIGIN}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
        },
        body,
        redirect: 'manual',
        signal: abortController.signal,
      });
      if (response.status !== 200) {
        if (response.status >= 300 && response.status < 400) {
          return { kind: 'transient' };
        }
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        switch (response.status) {
          case 401:
          case 403:
            return { kind: 'auth_failed' };
          case 429:
            return { kind: 'quota_denied', retryAfterMs };
          default:
            return { kind: 'transient', retryAfterMs };
        }
      }
      const bodyText = await readBodyBounded(response);
      if (bodyText === null) {
        return { kind: 'transient' };
      }
      const results = parse(bodyText);
      return results === null ? { kind: 'transient' } : { kind: 'ok', results };
    })();

    try {
      const winner = await Promise.race([work, deadlineRace]);
      if (winner === 'deadline') {
        return { kind: 'deadline_exceeded' };
      }
      return winner;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { kind: 'deadline_exceeded' };
      }
      return { kind: 'transient' };
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
      void work.catch(() => undefined);
    }
  }
}

/** Factory for the production client. The key is a worker secret. */
export function createExaClient(transport: ExaHttpTransport, apiKey: string): ExaClient {
  return new ExaClient(transport, apiKey);
}

/** Parse a numeric Retry-After (seconds) into ms; absent/invalid => undefined. */
export function parseRetryAfterMs(value: string | null): number | undefined {
  if (value === null || !/^[0-9]+$/.test(value)) {
    return undefined;
  }
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 86_400) {
    return undefined;
  }
  return seconds * 1000;
}

/** Bounded body read; ANY bounded-read failure maps to a transient outcome. */
async function readBodyBounded(response: Response): Promise<string | null> {
  const declared = parseContentLengthHeader(
    response.headers.get('content-length'),
    EXA_MAX_RESPONSE_BYTES,
  );
  if (declared.kind === 'oversized' || declared.kind === 'invalid') {
    return null;
  }
  try {
    const bytes = await readStreamBounded(response.body, EXA_MAX_RESPONSE_BYTES);
    return decodeUtf8Strict(bytes);
  } catch (error) {
    if (error instanceof BoundedReadError) {
      return null;
    }
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((entry): entry is string => typeof entry === 'string');
  return items.length > 0 ? items : undefined;
}

/** Strict, shape-checked /contents interpretation — never surfaces raw payloads. */
export function parseContentsBody(bodyText: string): readonly ExaContentResult[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (record === null || !Array.isArray(record['results'])) {
    return null;
  }
  const results: ExaContentResult[] = [];
  for (const entry of record['results'] as unknown[]) {
    const item = asRecord(entry);
    if (item === null) {
      continue;
    }
    const url = asString(item['url']);
    if (url === undefined) {
      continue;
    }
    results.push({
      url,
      ...(asString(item['title']) !== undefined ? { title: asString(item['title']) } : {}),
      ...(asString(item['text']) !== undefined ? { text: asString(item['text']) } : {}),
      ...(asStringArray(item['highlights']) !== undefined
        ? { highlights: asStringArray(item['highlights']) }
        : {}),
      ...(asString(item['status']) !== undefined ? { status: asString(item['status']) } : {}),
      ...(asString(item['image']) !== undefined ? { image: asString(item['image']) } : {}),
    });
  }
  return results;
}

/** Strict, shape-checked /search interpretation — never surfaces raw payloads. */
export function parseSearchBody(bodyText: string): readonly ExaSearchResult[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (record === null || !Array.isArray(record['results'])) {
    return null;
  }
  const results: ExaSearchResult[] = [];
  for (const entry of record['results'] as unknown[]) {
    const item = asRecord(entry);
    if (item === null) {
      continue;
    }
    const url = asString(item['url']);
    if (url === undefined) {
      continue;
    }
    results.push({
      url,
      ...(asString(item['title']) !== undefined ? { title: asString(item['title']) } : {}),
      ...(asStringArray(item['highlights']) !== undefined
        ? { highlights: asStringArray(item['highlights']) }
        : {}),
    });
  }
  return results;
}
