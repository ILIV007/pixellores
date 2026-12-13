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
    // The stage 1–2 fixtures are ordinary IGN items, which carry a
    // photo (34/36 live) — stage-3 tests set hasPhoto explicitly.
    hasPhoto: true,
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
    expect(result.kept.map((r) => r.key)).toEqual(['b']); // ADR-0100 freshest wins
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

describe('intake funnel stage 3 — per-provider filter (Phase 66, order 6)', () => {
  it('filters a lone thin, photo-less, single-outlet editorial item (the live Gematsu shape)', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'gematsu-thin',
          sourceId: 'gematsu',
          trustTier: 86,
          title: 'بازی تازه‌ای در ژاپن عرضه شد',
          excerpt: 'خلاصهٔ کوتاه خبر.',
          hasPhoto: false,
        }),
      ],
    });
    expect(result.kept).toEqual([]);
    expect(result.filteredProvider).toBe(1);
    expect(result.filteredProviderKeys).toEqual(['gematsu-thin']);
  });

  it('the oldest survivor of a three-outlet story passes via coverage from its held siblings', async () => {
    // A vs B and A vs C score ~0.63 (hold band) — B and C are held at
    // stage 2 as the newer items, but they still count as coverage for
    // A at stage 3. B vs C score ~0.45 (distinct).
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'a',
          sourceId: 'ign_games',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow',
          excerpt: null,
          publishedAtMs: 1000,
          hasPhoto: false,
        }),
        row({
          key: 'b',
          sourceId: 'vgc',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow with new details',
          excerpt: null,
          publishedAtMs: 2000,
          hasPhoto: false,
        }),
        row({
          key: 'c',
          sourceId: 'eurogamer',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow, watch it here',
          excerpt: null,
          publishedAtMs: 3000,
          hasPhoto: false,
        }),
      ],
    });
    expect(result.heldNearDup).toBe(2);
    expect(result.filteredProvider).toBe(0);
    expect(result.kept.map((r) => r.key)).toEqual(['a']);
  });

  it('an official source passes on trust alone, thin and photo-less', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'psblog',
          sourceId: 'playstation_blog',
          trustTier: 96,
          title: 'بازی تازه‌ای معرفی شد',
          excerpt: 'خلاصهٔ کوتاه.',
          hasPhoto: false,
        }),
      ],
    });
    expect(result.kept.map((r) => r.key)).toEqual(['psblog']);
    expect(result.filteredProvider).toBe(0);
  });

  it('a photo item passes, and a substantive excerpt passes without a photo', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'photo',
          sourceId: 'gematsu',
          trustTier: 86,
          title: 'بازی تازه‌ای در ژاپن عرضه شد',
          excerpt: 'خلاصهٔ کوتاه.',
          hasPhoto: true,
        }),
        row({
          key: 'long',
          sourceId: 'gematsu',
          trustTier: 86,
          title: 'تریلر تازهٔ Elden Ring منتشر شد',
          excerpt:
            'متن بلند خبر که بیش از دویست کاراکتر طول دارد و جزئیات زیادی از گیم‌پلی و تاریخ انتشار و پلتفرم‌ها می‌گوید. '.repeat(
              3,
            ),
          hasPhoto: false,
        }),
      ],
    });
    expect(result.kept.map((r) => r.key)).toEqual(['photo', 'long']);
    expect(result.filteredProvider).toBe(0);
  });

  it("a source config of rule 'off' disables the filter for that source", async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'thin-off',
          sourceId: 'gematsu',
          trustTier: 86,
          title: 'بازی تازه‌ای در ژاپن عرضه شد',
          excerpt: 'خلاصهٔ کوتاه.',
          hasPhoto: false,
          configJson: JSON.stringify({ providerFilter: { rule: 'off' } }),
        }),
      ],
    });
    expect(result.kept.map((r) => r.key)).toEqual(['thin-off']);
    expect(result.filteredProvider).toBe(0);
  });

  it('a requirePhoto config filters a covered thin item without a photo', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'a',
          sourceId: 'ign_games',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow',
          excerpt: null,
          publishedAtMs: 1000,
          hasPhoto: false,
          configJson: JSON.stringify({ providerFilter: { requirePhoto: true } }),
        }),
        row({
          key: 'b',
          sourceId: 'vgc',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow with new details',
          excerpt: null,
          publishedAtMs: 2000,
          hasPhoto: false,
        }),
        row({
          key: 'c',
          sourceId: 'eurogamer',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow, watch it here',
          excerpt: null,
          publishedAtMs: 3000,
          hasPhoto: false,
        }),
      ],
    });
    // A has coverage 2 but no photo, and its source requires one.
    expect(result.kept).toEqual([]);
    expect(result.filteredProvider).toBe(1);
    expect(result.filteredProviderKeys).toEqual(['a']);
  });

  it('same-source siblings do not count as coverage', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalogExecutor(),
      candidates: [
        row({
          key: 'a',
          sourceId: 'gematsu',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow',
          excerpt: null,
          publishedAtMs: 1000,
          hasPhoto: false,
        }),
        row({
          key: 'b',
          sourceId: 'gematsu',
          trustTier: 86,
          title: 'GTA VI trailer drops tomorrow with new details',
          excerpt: null,
          publishedAtMs: 2000,
          hasPhoto: false,
        }),
      ],
    });
    // B is held at stage 2; A reaches stage 3 with coverage 0 (B is
    // the same feed, not another outlet) and is filtered.
    expect(result.heldNearDup).toBe(1);
    expect(result.filteredProvider).toBe(1);
    expect(result.kept).toEqual([]);
  });
});
