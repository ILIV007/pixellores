import { describe, expect, it } from 'vitest';
import {
  applyIntakeFunnel,
  type FunnelInputRow,
} from '../../src/application/editorial/intake-funnel';
import type { DbExecutor } from '../../src/adapters/db/db-executor';

/**
 * ADR-0088 §2 stages 1–2 — the shared deterministic intake funnel.
 * The entity catalog is EMPTY live (0 aliases), so the stub executor
 * below returns zero matches — exactly the production condition — and
 * the near-dup runs title-only (merge bar 0.90, hold band 0.60–0.90).
 */

function emptyCatalogExecutor(): DbExecutor {
  return {
    query: async () => ({ rows: [] }),
    first: async () => null,
    run: async () => ({ changes: 0 }),
    batch: async () => [],
  } as unknown as DbExecutor;
}

function row(overrides: Partial<FunnelInputRow> & { key: string }): FunnelInputRow {
  return {
    sourceId: 'ign_games',
    trustTier: 84,
    title: 'GTA VI trailer drops tomorrow',
    excerpt: null,
    publishedAtMs: 1_000,
    ...overrides,
  };
}

describe('intake funnel (ADR-0088)', () => {
  it('drops deal items at stage 1 (existing filter, unchanged)', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({ key: 'deal', title: 'Black Friday deal: 50% off this toaster' }),
        row({ key: 'good', title: 'GTA VI trailer drops tomorrow' }),
      ],
    });
    expect(result.droppedDeal).toBe(1);
    expect(result.kept.map((r) => r.key)).toEqual(['good']);
  });

  it('drops a TV recap and a red-carpet story, keeps a game Season 2', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'recap',
          title: 'Percy Jackson and the Olympians Season 3, Episodes 5 & 6 Recap and Review',
        }),
        row({
          key: 'carpet',
          title: 'Infamous Red Carpet Gate Crasher Rushes Thor Actor at Avengers Event',
        }),
        row({ key: 'dispatch', title: 'Dispatch Season 2 announced' }),
        row({ key: 'podcast', title: 'Official PlayStation Podcast Episode 554: Hard Mode' }),
      ],
    });
    expect(result.droppedEntertainment).toBe(2);
    expect(result.droppedEntertainmentKeys).toEqual(['recap', 'carpet']);
    expect(result.kept.map((r) => r.key)).toEqual(['dispatch', 'podcast']);
  });

  it('holds template twins instead of merging different games (Frostrail/Shadowstone)', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'frost',
          title: 'Frostrail launches in Early Access on January 21, 2027',
          publishedAtMs: 100,
        }),
        row({
          key: 'shadow',
          title: 'Shadowstone launches in Early Access on January 21, 2027',
          publishedAtMs: 200,
        }),
      ],
    });
    // Title Jaccard 0.80: the old rule would MERGE the second game into
    // the first. The title-only rule holds the NEWER one instead.
    expect(result.heldNearDup).toBe(1);
    expect(result.dedupedNearDup).toBe(0);
    expect(result.kept.map((r) => r.key)).toEqual(['frost']);
  });

  it('dedups near-identical titles (merge band, title-only 0.90+)', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({ key: 'a', title: 'Marvel’s Wolverine update now available', publishedAtMs: 100 }),
        row({ key: 'b', title: 'Marvel’s Wolverine update now available', publishedAtMs: 200 }),
      ],
    });
    expect(result.dedupedNearDup).toBe(1);
    expect(result.kept.map((r) => r.key)).toEqual(['a']);
  });

  it('keeps distinct stories and reports an untruncated entity lookup', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({ key: 'a', title: 'Elden Ring DLC announced for next month' }),
        row({ key: 'b', title: 'GTA VI trailer drops tomorrow' }),
      ],
    });
    expect(result.kept.map((r) => r.key)).toEqual(['a', 'b']);
    expect(result.entityLookupTruncated).toBe(false);
  });
});
