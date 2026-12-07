/**
 * Exa observation records (Phase 66 — ADR-0096): the provenance the
 * enrichment/fact-check steps ride INSIDE `document_json` of the same
 * fenced draft commit. Observations ONLY — they never rewrite a claim's
 * stored `unverified` status and never carry a truth verdict (the same
 * honesty boundary as the fact guard). Absent = the step never ran
 * (gate off, key absent, or the excerpt was not thin).
 */

/** How the enriched excerpt text was obtained (one source, honest). */
export type ExaEnrichmentSource = 'exa_contents' | 'exa_cache' | 'direct_fetch';

/** Provenance for a thin excerpt enriched from the full article. */
export interface ExaEnrichmentRecord {
  /** Where the enriched text came from. */
  readonly source: ExaEnrichmentSource;
  /** Epoch ms of the fetch (cache hits: the ORIGINAL fetch time is not
   * known — this is the cache-hit time; the distinction is recorded by
   * `source: 'exa_cache'` itself). */
  readonly fetchedAtMs: number;
  /** Chars of enriched text stored in the excerpt. */
  readonly chars: number;
  /** Chars of the original (thin) excerpt, for the before/after audit. */
  readonly originalChars: number;
}

/** One corroboration hit: a ranked Exa result with its snippet. */
export interface ExternalCorroborationHit {
  readonly url: string;
  readonly title?: string;
  /** First highlight (or title when no highlight), bounded 300 chars. */
  readonly snippet: string;
}

/** Provenance for a targeted /search fact-check (observations only). */
export interface ExternalCorroborationRecord {
  /** The claim text that was searched (bounded 500 chars). */
  readonly query: string;
  readonly searchedAtMs: number;
  /** At most 3 ranked hits. */
  readonly results: readonly ExternalCorroborationHit[];
  /**
   * Missing number/date tokens the fact guard reported that appear
   * LEXICALLY (digit-folded) in some hit's snippet/title — an
   * observation, never a truth verdict.
   */
  readonly matchedTokens: readonly string[];
  readonly source: 'exa_search' | 'exa_search_cache';
}
