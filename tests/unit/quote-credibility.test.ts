import { describe, expect, it } from 'vitest';
import { hasCredibleAttribution } from '../../src/domain/editorial/quote-credibility';

/**
 * ADR-0086 §6 (owner binding 2026-11-28 17:56) — a quote goes in ONLY
 * from a credible NAMED source. An anonymous attribution is not a
 * quote: with no credible quote the post goes out with none.
 */

describe('quote credibility — the named-source rule', () => {
  it('accepts a named person, studio or outlet', () => {
    for (const attribution of [
      'Sam Houser',
      'Hideo Kojima',
      'Rockstar Games',
      'IGN',
      'Jason Schreier, Bloomberg',
    ]) {
      expect(hasCredibleAttribution(attribution)).toBe(true);
    }
  });

  it('rejects the toaster fixture: «the most-upvoted review» is not a quote', () => {
    expect(hasCredibleAttribution('the most-upvoted review')).toBe(false);
    expect(hasCredibleAttribution('The Most-Upvoted Review')).toBe(false);
  });

  it('rejects anonymous substrings: top review/comment, anonymous', () => {
    for (const attribution of [
      'top review',
      'the top comment',
      'an anonymous source',
      'anonymous developer',
    ]) {
      expect(hasCredibleAttribution(attribution)).toBe(false);
    }
  });

  it('rejects a bare generic noun as the whole attribution', () => {
    for (const attribution of [
      'a user',
      'users',
      'a reviewer',
      'reviewers',
      'a customer',
      'customers',
      'players',
      'fans',
      'someone',
    ]) {
      expect(hasCredibleAttribution(attribution)).toBe(false);
    }
  });

  it('rejects missing, empty and whitespace-only attributions', () => {
    expect(hasCredibleAttribution(undefined)).toBe(false);
    expect(hasCredibleAttribution('')).toBe(false);
    expect(hasCredibleAttribution('   ')).toBe(false);
  });

  it('does not reject a named source that merely mentions a generic word', () => {
    // The generic-noun rule is whole-attribution only: «IGN reviewer»
    // names the outlet, so the quote stands.
    expect(hasCredibleAttribution('IGN reviewer')).toBe(true);
    expect(hasCredibleAttribution('a Rockstar developer')).toBe(true);
  });
});
