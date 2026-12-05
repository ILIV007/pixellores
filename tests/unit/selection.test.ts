import { describe, expect, it } from 'vitest';
import {
  selectTopCandidates,
  SELECTION_PER_SOURCE_CAP,
  type SelectionCandidate,
} from '../../src/domain/editorial/selection';

/**
 * ADR-0088 §2 stage 3 — deterministic top-selection. Pure, offline:
 * tier first, oldest first inside a tier, per-source cap, deterministic
 * ties. The same candidate set always selects the same items.
 */

function candidate(overrides: Partial<SelectionCandidate> & { id: string }): SelectionCandidate {
  return {
    sourceId: 'ign_games',
    trustTier: 84,
    publishedAtMs: 1_000,
    ...overrides,
  };
}

describe('top-selection (ADR-0088)', () => {
  it('ranks higher trust tiers first', () => {
    const selected = selectTopCandidates({
      candidates: [
        candidate({ id: 'low', trustTier: 84, publishedAtMs: 100 }),
        candidate({ id: 'high', trustTier: 96, publishedAtMs: 900 }),
      ],
      limit: 1,
    });
    expect(selected.map((c) => c.id)).toEqual(['high']);
  });

  it('ranks oldest first inside a tier (closest to expiry first)', () => {
    const selected = selectTopCandidates({
      candidates: [
        candidate({ id: 'new', trustTier: 86, publishedAtMs: 900 }),
        candidate({ id: 'old', trustTier: 86, publishedAtMs: 100 }),
      ],
      limit: 1,
    });
    expect(selected.map((c) => c.id)).toEqual(['old']);
  });

  it('caps each source per pass (a mix, never one flood)', () => {
    const selected = selectTopCandidates({
      candidates: [
        candidate({ id: 'a1', sourceId: 'ign_games', publishedAtMs: 100 }),
        candidate({ id: 'a2', sourceId: 'ign_games', publishedAtMs: 200 }),
        candidate({ id: 'a3', sourceId: 'ign_games', publishedAtMs: 300 }),
        candidate({ id: 'b1', sourceId: 'vgc_news', trustTier: 86, publishedAtMs: 400 }),
      ],
      limit: 10,
    });
    expect(selected.map((c) => c.id)).toEqual(['b1', 'a1', 'a2']);
    expect(SELECTION_PER_SOURCE_CAP).toBe(2);
  });

  it('respects the global limit', () => {
    const selected = selectTopCandidates({
      candidates: [
        candidate({ id: 'a', trustTier: 96, publishedAtMs: 100 }),
        candidate({ id: 'b', trustTier: 96, publishedAtMs: 200 }),
        candidate({ id: 'c', trustTier: 96, publishedAtMs: 300 }),
      ],
      limit: 2,
    });
    expect(selected.map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('selects nothing at limit 0 (the caller skips the pass)', () => {
    expect(selectTopCandidates({ candidates: [candidate({ id: 'a' })], limit: 0 })).toEqual([]);
  });

  it('breaks ties deterministically on id', () => {
    const first = selectTopCandidates({
      candidates: [candidate({ id: 'b' }), candidate({ id: 'a' })],
      limit: 1,
    });
    const second = selectTopCandidates({
      candidates: [candidate({ id: 'a' }), candidate({ id: 'b' })],
      limit: 1,
    });
    expect(first.map((c) => c.id)).toEqual(['a']);
    expect(second.map((c) => c.id)).toEqual(['a']);
  });
});
