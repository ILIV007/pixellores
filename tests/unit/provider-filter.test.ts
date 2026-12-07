import { describe, expect, it } from 'vitest';
import {
  PROVIDER_FILTER_COVERAGE_MIN,
  PROVIDER_FILTER_EVIDENCE_MIN_CHARS,
  PROVIDER_FILTER_TRUST_FLOOR,
  evaluateProviderFilter,
  parseProviderFilterConfig,
} from '../../src/domain/publishing/provider-filter';

/**
 * Phase 66, order 6 — per-provider filters. The honest constraint:
 * RSS carries no view/comment counts, so the filter uses only real
 * signals (trust tier, hasPhoto, cross-outlet coverage, evidence
 * length). Defaults are grounded in the live Dec 7 source table:
 * official sources are 96, editorial 84–86, Gematsu excerpts avg
 * 102 chars (all thin), VGC avg 55 (all thin), IGN avg 605.
 */
describe('provider filter — default rule', () => {
  it('an official source passes on trust alone, with no photo and no evidence', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 96,
        hasPhoto: false,
        coverageSources: 0,
        evidenceChars: 0,
      }),
    ).toEqual({ pass: true });
    expect(PROVIDER_FILTER_TRUST_FLOOR).toBe(90);
  });

  it('an editorial item with a photo passes', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: true,
        coverageSources: 0,
        evidenceChars: 55,
      }),
    ).toEqual({ pass: true });
  });

  it('an editorial item covered by 2+ other outlets passes without a photo', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: false,
        coverageSources: 2,
        evidenceChars: 55,
      }),
    ).toEqual({ pass: true });
    expect(PROVIDER_FILTER_COVERAGE_MIN).toBe(2);
  });

  it('an editorial item with a substantive excerpt passes without a photo or coverage', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: false,
        coverageSources: 0,
        evidenceChars: 200,
      }),
    ).toEqual({ pass: true });
    expect(PROVIDER_FILTER_EVIDENCE_MIN_CHARS).toBe(200);
  });

  it('a thin, photo-less, single-outlet editorial item is filtered (the live Gematsu shape)', () => {
    // Gematsu Dec 7: avg excerpt 102 chars, 11/13 items photo-less.
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: false,
        coverageSources: 0,
        evidenceChars: 102 + 60,
      }),
    ).toEqual({ pass: false, reason: 'low_quality_signals' });
  });

  it('one covering outlet is not enough', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: false,
        coverageSources: 1,
        evidenceChars: 100,
      }),
    ).toEqual({ pass: false, reason: 'low_quality_signals' });
  });
});

describe('provider filter — per-source config', () => {
  it("'off' disables the filter for the source", () => {
    expect(
      evaluateProviderFilter({
        trustTier: 30,
        hasPhoto: false,
        coverageSources: 0,
        evidenceChars: 0,
        config: { rule: 'off' },
      }),
    ).toEqual({ pass: true });
  });

  it('minTrustTier overrides the floor', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 84,
        hasPhoto: false,
        coverageSources: 0,
        evidenceChars: 0,
        config: { minTrustTier: 84 },
      }),
    ).toEqual({ pass: true });
    expect(
      evaluateProviderFilter({
        trustTier: 83,
        hasPhoto: false,
        coverageSources: 0,
        evidenceChars: 0,
        config: { minTrustTier: 84 },
      }),
    ).toEqual({ pass: false, reason: 'low_quality_signals' });
  });

  it('requirePhoto is a hard requirement below the trust floor', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: false,
        coverageSources: 3,
        evidenceChars: 500,
        config: { requirePhoto: true },
      }),
    ).toEqual({ pass: false, reason: 'photo_required' });
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: true,
        coverageSources: 0,
        evidenceChars: 50,
        config: { requirePhoto: true },
      }),
    ).toEqual({ pass: true });
  });

  it('minCoverage is a hard requirement below the trust floor', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 86,
        hasPhoto: true,
        coverageSources: 2,
        evidenceChars: 500,
        config: { minCoverage: 3 },
      }),
    ).toEqual({ pass: false, reason: 'below_coverage' });
  });

  it('the trust floor short-circuits the hard requirements (official sources are the authority)', () => {
    expect(
      evaluateProviderFilter({
        trustTier: 96,
        hasPhoto: false,
        coverageSources: 0,
        evidenceChars: 0,
        config: { requirePhoto: true, minCoverage: 5 },
      }),
    ).toEqual({ pass: true });
  });
});

describe('provider filter config parsing', () => {
  it('parses a full config from sources.config_json', () => {
    expect(
      parseProviderFilterConfig(
        JSON.stringify({ providerFilter: { requirePhoto: true, minCoverage: 2 } }),
      ),
    ).toEqual({ requirePhoto: true, minCoverage: 2 });
    expect(parseProviderFilterConfig(JSON.stringify({ providerFilter: { rule: 'off' } }))).toEqual({
      rule: 'off',
    });
  });

  it('returns null when no providerFilter key is present', () => {
    expect(parseProviderFilterConfig('{}')).toBeNull();
    expect(parseProviderFilterConfig(null)).toBeNull();
    expect(parseProviderFilterConfig('')).toBeNull();
  });

  it('returns null for invalid JSON, wrong shapes, or out-of-range values (defaults apply)', () => {
    expect(parseProviderFilterConfig('not json')).toBeNull();
    expect(parseProviderFilterConfig('[]')).toBeNull();
    expect(parseProviderFilterConfig(JSON.stringify({ providerFilter: 'strict' }))).toBeNull();
    expect(
      parseProviderFilterConfig(JSON.stringify({ providerFilter: { rule: 'strict' } })),
    ).toBeNull();
    expect(
      parseProviderFilterConfig(JSON.stringify({ providerFilter: { minTrustTier: 101 } })),
    ).toBeNull();
    expect(
      parseProviderFilterConfig(JSON.stringify({ providerFilter: { minCoverage: -1 } })),
    ).toBeNull();
    expect(
      parseProviderFilterConfig(JSON.stringify({ providerFilter: { requirePhoto: 'yes' } })),
    ).toBeNull();
  });
});
