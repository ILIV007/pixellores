/**
 * Deterministic top-selection (ADR-0088 §2 stage 3): from a funnelled
 * candidate set, pick the TOP items to draft — never everything the
 * pipeline ingested.
 *
 * PURE: no I/O, no provider calls, no clock. The ranking is total and
 * deterministic (ties break on id), so the same candidate set always
 * selects the same items in the same order:
 *
 *   1. trust_tier DESC — the best sources first (official blogs and
 *      top-tier press before aggregators);
 *   2. published_at ASC — oldest first INSIDE a tier (closest to the
 *      48h expiry first, so a good item is never starved behind a newer
 *      flood of the same tier);
 *   3. id ASC — the deterministic tie-break.
 *
 * A per-source cap (default 2) keeps one source's flood from taking the
 * whole pass: the channel's mix is a mix. The global `limit` is the
 * caller's per-pass bound (the shared daily allowance math lives in the
 * application pass, not here — this function only ranks and caps).
 */

/** One funnelled candidate: the fields the ranking reads (all stored). */
export interface SelectionCandidate {
  readonly id: string;
  /** The owning source id (the per-source cap key). */
  readonly sourceId: string;
  /** The source's trust tier (higher = better). */
  readonly trustTier: number;
  /** Publication instant, epoch ms (older = closer to expiry). */
  readonly publishedAtMs: number;
  readonly lane?: string;
  readonly score?: number;
}

/** Default per-source cap per pass (ADR-0088 §2): a mix, never a flood. */
export const SELECTION_PER_SOURCE_CAP = 2;

/**
 * The ranking comparator (ADR-0088 §2 stage 3), shared by the selection
 * and by the funnel's dedup step (same "keep the better one" order):
 * trust_tier DESC, published_at ASC (oldest = closest to expiry),
 * id ASC (deterministic tie-break).
 */
export function compareSelectionRank(
  a: { readonly id: string; readonly trustTier: number; readonly publishedAtMs: number },
  b: { readonly id: string; readonly trustTier: number; readonly publishedAtMs: number },
): number {
  if (a.trustTier !== b.trustTier) {
    return b.trustTier - a.trustTier;
  }
  if (a.publishedAtMs !== b.publishedAtMs) {
    return a.publishedAtMs - b.publishedAtMs;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Rank + cap one candidate set. Returns at most `limit` items, in rank
 * order. A limit <= 0 selects nothing (the caller skips the pass, it
 * never drafts by accident).
 */
export function selectTopCandidates<T extends SelectionCandidate>(input: {
  readonly candidates: readonly T[];
  readonly limit: number;
  readonly perSourceCap?: number;
}): readonly T[] {
  const limit = Math.floor(input.limit);
  if (limit <= 0) {
    return [];
  }
  const perSourceCap = Math.max(1, Math.floor(input.perSourceCap ?? SELECTION_PER_SOURCE_CAP));
  const byScore = (a: T, b: T) => (b.score ?? 0) - (a.score ?? 0) || compareSelectionRank(a, b);
  const roundRobin = (pool: readonly T[], take: number, scoreFirst = false): T[] => {
    // Gaming keeps ADR-0088 trust/oldest-first; score orders only geek slots.
    const ranked = [...pool].sort(scoreFirst ? byScore : compareSelectionRank);
    const out: T[] = [];
    for (let round = 0; round < perSourceCap && out.length < take; round += 1) {
      const seen = new Map<string, number>();
      for (const candidate of ranked) {
        const index = seen.get(candidate.sourceId) ?? 0;
        seen.set(candidate.sourceId, index + 1);
        if (index !== round) continue;
        if (out.length >= take) break;
        out.push(candidate);
      }
    }
    return out;
  };
  // ADR-0099 gaming-first mix, per pass only (no daily/total cap): reserve
  // at most a quarter of a normal pass for geek culture, gaming fills the
  // rest and any unused geek slot. A one-item pass stays gaming if possible.
  const geek = input.candidates.filter((c) => c.lane === 'geek_culture');
  const gaming = input.candidates.filter((c) => c.lane !== 'geek_culture');
  const geekCap = limit === 1 && gaming.length ? 0 : Math.max(1, Math.floor(limit / 4));
  const gamingRanked = roundRobin(gaming, limit);
  const geekTake = Math.min(geekCap, geek.length, limit);
  const selected = gamingRanked.slice(0, Math.max(0, limit - geekTake));
  selected.push(...roundRobin(geek, Math.min(geekTake, limit - selected.length), true));
  selected.push(
    ...gamingRanked
      .slice(selected.filter((c) => c.lane !== 'geek_culture').length, gamingRanked.length)
      .slice(0, limit - selected.length),
  );
  return selected;
}
