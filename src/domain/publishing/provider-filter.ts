/**
 * Per-provider intake filter (Phase 66, owner order Dec 7).
 *
 * Each source gets a filter: only news that passes counts as eligible
 * for drafting. The owner's four conditions were: high views, high
 * views + comments, only with photos, or from a credible source.
 *
 * HONEST CONSTRAINT — RSS feeds carry NO view counts and NO comment
 * counts, so the "high views" and "high views + comments" signals are
 * NOT obtainable from any provider we ingest. The filter uses only
 * real signals, all already in hand:
 *   - trustTier — the source credibility tier (the "credible source"
 *     condition; official sources pass on trust alone);
 *   - hasPhoto — an og:image / media_assets row exists (the "only
 *     with photos" condition);
 *   - coverageSources — distinct OTHER outlets carrying the same story
 *     (the popularity proxy: a story several outlets carry is a story
 *     readers care about; computed from the funnel's own near-dup
 *     pairs, no new data);
 *   - evidenceChars — title + excerpt length (the "complete news"
 *     condition; thin excerpts are the incompleteness the owner
 *     complained about).
 *
 * DEFAULT RULE (no config): trustTier >= 90 passes (official sources
 * are the authority); below that, an item passes iff it has a photo
 * OR is covered by >= 2 other outlets OR carries >= 200 chars of
 * evidence. A filtered item is HELD (stays `new`), never terminally
 * rejected — coverage can arrive later as other outlets publish, and
 * the 47h freshness gate ages it out meanwhile.
 *
 * PER-SOURCE CONFIG (sources.config_json, key `providerFilter`):
 *   { "rule": "off" } — the filter is disabled for this source.
 *   { "minTrustTier": 84 } — the trust floor for this source.
 *   { "requirePhoto": true } — a photo is REQUIRED (hard requirement).
 *   { "minCoverage": 3 } — coverage by >= 3 outlets is REQUIRED.
 * The config fields are HARD requirements that bind below the trust
 * floor; the default OR rule is the fallback when they are met or
 * unset. An invalid config parses to null (defaults apply) — a bad
 * config_json never starves the channel.
 */

/** The trust floor for the default rule: official sources pass on trust. */
export const PROVIDER_FILTER_TRUST_FLOOR = 90;

/** The coverage that passes the default rule (distinct other outlets). */
export const PROVIDER_FILTER_COVERAGE_MIN = 2;

/** The evidence length that passes the default rule (title + excerpt chars). */
export const PROVIDER_FILTER_EVIDENCE_MIN_CHARS = 200;

/** Per-source filter config, as stored in sources.config_json under `providerFilter`. */
export interface ProviderFilterConfig {
  /** 'default' (or absent) = the default rule; 'off' = the filter is disabled for this source. */
  readonly rule?: 'default' | 'off';
  /** The trust floor for this source (0–100). Overrides the default 90. */
  readonly minTrustTier?: number;
  /** When true, a source photo is REQUIRED (hard requirement, below the trust floor). */
  readonly requirePhoto?: boolean;
  /** When set, coverage by at least this many distinct outlets is REQUIRED. */
  readonly minCoverage?: number;
}

/**
 * Parse a source's config_json into a provider-filter config. Defensive:
 * unparsable JSON, a non-object, unknown fields, or out-of-range values
 * yield null (the default rule applies) — never a throw, never a starve.
 */
export function parseProviderFilterConfig(
  configJson: string | null | undefined,
): ProviderFilterConfig | null {
  if (configJson === null || configJson === undefined || configJson.trim().length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(configJson) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const raw = (parsed as Record<string, unknown>)['providerFilter'];
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const config: {
    rule?: 'default' | 'off';
    minTrustTier?: number;
    requirePhoto?: boolean;
    minCoverage?: number;
  } = {};
  if (record['rule'] === 'default' || record['rule'] === 'off') {
    config.rule = record['rule'];
  } else if (record['rule'] !== undefined) {
    return null;
  }
  if (typeof record['minTrustTier'] === 'number' && Number.isInteger(record['minTrustTier'])) {
    if (record['minTrustTier'] < 0 || record['minTrustTier'] > 100) {
      return null;
    }
    config.minTrustTier = record['minTrustTier'];
  } else if (record['minTrustTier'] !== undefined) {
    return null;
  }
  if (typeof record['requirePhoto'] === 'boolean') {
    config.requirePhoto = record['requirePhoto'];
  } else if (record['requirePhoto'] !== undefined) {
    return null;
  }
  if (typeof record['minCoverage'] === 'number' && Number.isInteger(record['minCoverage'])) {
    if (record['minCoverage'] < 0) {
      return null;
    }
    config.minCoverage = record['minCoverage'];
  } else if (record['minCoverage'] !== undefined) {
    return null;
  }
  return config;
}

export type ProviderFilterVerdict =
  | { readonly pass: true }
  | {
      readonly pass: false;
      readonly reason: 'photo_required' | 'below_coverage' | 'low_quality_signals';
    };

/**
 * Evaluate one item against its source's provider filter. Pure, no I/O.
 * `coverageSources` counts DISTINCT other outlets covering the same
 * story (the funnel's near-dup pairs); `evidenceChars` is the title +
 * excerpt length.
 */
export function evaluateProviderFilter(input: {
  readonly trustTier: number;
  readonly hasPhoto: boolean;
  readonly coverageSources: number;
  readonly evidenceChars: number;
  readonly config?: ProviderFilterConfig | null;
}): ProviderFilterVerdict {
  const config = input.config ?? null;
  if (config?.rule === 'off') {
    return { pass: true };
  }
  const trustFloor = config?.minTrustTier ?? PROVIDER_FILTER_TRUST_FLOOR;
  if (input.trustTier >= trustFloor) {
    return { pass: true };
  }
  if (config?.requirePhoto === true && !input.hasPhoto) {
    return { pass: false, reason: 'photo_required' };
  }
  if (config?.minCoverage !== undefined && input.coverageSources < config.minCoverage) {
    return { pass: false, reason: 'below_coverage' };
  }
  if (
    input.hasPhoto ||
    input.coverageSources >= PROVIDER_FILTER_COVERAGE_MIN ||
    input.evidenceChars >= PROVIDER_FILTER_EVIDENCE_MIN_CHARS
  ) {
    return { pass: true };
  }
  return { pass: false, reason: 'low_quality_signals' };
}
