/**
 * The shared deterministic intake funnel (ADR-0088 §2): stages 1–2 of
 * the funnel — topic filter, then within-set near-dup — over ALREADY
 * STORED fields only. Used by BOTH entry points (the DLQ resurrection
 * pass and the fresh-item drain) so an item is judged the same way
 * whichever way it enters the pipeline.
 *
 * PURE except for ONE batched entity lookup (the whole set's phrases in
 * a single `entity_aliases` IN query — never per-item). No AI, no
 * provider calls, no clock. Drops are COUNTS, not verdicts: a dropped
 * row stays exactly where it was (the caller decides the terminal
 * disposition — the drain terminally rejects deal/entertainment items,
 * the resurrection leaves them `queued` to age out). A held/deduped row
 * is skipped THIS pass only — never rejected, never drafted.
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import { findEntityMentionMatches } from '../../adapters/db/editorial-store';
import { classifyTopicText } from '../../domain/publishing/topic-filter';
import { classifyNearDupScore, scoreNearDup } from '../../domain/editorial/near-dup';
import { buildEntityMentionPhrases } from '../../domain/editorial/entity-mentions';
import { compareSelectionRank } from '../../domain/editorial/selection';

/**
 * Entity-phrase union cap for one funnel run (ADR-0088 §2 stage 2):
 * the `entity_aliases` IN-list stays well inside the D1
 * bound-parameter limit and the store's 91-row page. The catalog is
 * EMPTY live (0 aliases, Dec 5) so the lookup resolves nothing today
 * and the near-dup degrades honestly to title-only; the cap is
 * future-proofing for a populated catalog.
 */
export const FUNNEL_ENTITY_PHRASE_CAP = 90;

/** One candidate row: the stored fields the funnel reads. */
export interface FunnelInputRow {
  /** The caller's stable key (job id for resurrection, item id for the drain). */
  readonly key: string;
  readonly sourceId: string;
  readonly trustTier: number;
  readonly title: string;
  readonly excerpt: string | null;
  /** Publication instant, epoch ms (older = closer to expiry). */
  readonly publishedAtMs: number;
}

export interface IntakeFunnelResult {
  /** Rows that survived stages 1–2 (original order preserved). */
  readonly kept: readonly FunnelInputRow[];
  readonly droppedDeal: number;
  readonly droppedEntertainment: number;
  /** Keys of the stage-1 drops (the drain terminally rejects these). */
  readonly droppedDealKeys: readonly string[];
  readonly droppedEntertainmentKeys: readonly string[];
  /** Within-set near-dup: loser dropped / newer held this pass. */
  readonly dedupedNearDup: number;
  readonly heldNearDup: number;
  /** The entity lookup hit the phrase cap (dedup ran title-only). */
  readonly entityLookupTruncated: boolean;
}

export async function applyIntakeFunnel(input: {
  readonly executor: DbExecutor;
  readonly candidates: readonly FunnelInputRow[];
}): Promise<IntakeFunnelResult> {
  const result: {
    kept: FunnelInputRow[];
    droppedDeal: number;
    droppedEntertainment: number;
    droppedDealKeys: string[];
    droppedEntertainmentKeys: string[];
    dedupedNearDup: number;
    heldNearDup: number;
    entityLookupTruncated: boolean;
  } = {
    kept: [],
    droppedDeal: 0,
    droppedEntertainment: 0,
    droppedDealKeys: [],
    droppedEntertainmentKeys: [],
    dedupedNearDup: 0,
    heldNearDup: 0,
    entityLookupTruncated: false,
  };

  // ---- Stage 1 — topic filter (deal + entertainment), over the stored
  // title + excerpt. The verdict is deterministic on stored bytes.
  const stage1: FunnelInputRow[] = [];
  for (const row of input.candidates) {
    const topic = classifyTopicText({
      title: row.title,
      excerpt: row.excerpt ?? undefined,
    });
    if (topic.kind === 'off_topic_discount') {
      result.droppedDeal += 1;
      result.droppedDealKeys.push(row.key);
      continue;
    }
    if (topic.kind === 'off_topic_entertainment') {
      result.droppedEntertainment += 1;
      result.droppedEntertainmentKeys.push(row.key);
      continue;
    }
    stage1.push(row);
  }
  if (stage1.length === 0) {
    return result;
  }

  // ---- Stage 2 — within-set near-dup. ONE batched entity lookup for
  // the whole set: phrases from titles, union capped, matches mapped
  // back through the phrase text. With an empty catalog (live: 0
  // aliases) every candidate is entity-empty and the title-only rule
  // (ADR-0088 §4) applies — merge bar 0.90, hold band 0.60–0.90.
  const phraseToCandidates = new Map<string, number[]>();
  stage1.forEach((row, index) => {
    const scan = buildEntityMentionPhrases(row.title);
    for (const phrase of scan.phrases) {
      const holders = phraseToCandidates.get(phrase) ?? [];
      holders.push(index);
      phraseToCandidates.set(phrase, holders);
    }
  });
  const unionPhrases = [...phraseToCandidates.keys()].sort().slice(0, FUNNEL_ENTITY_PHRASE_CAP);
  result.entityLookupTruncated = phraseToCandidates.size > FUNNEL_ENTITY_PHRASE_CAP;
  const entityIdsByCandidate: string[][] = stage1.map(() => []);
  if (unionPhrases.length > 0) {
    const { rows: matches } = await findEntityMentionMatches(input.executor, unionPhrases);
    for (const match of matches) {
      for (const index of phraseToCandidates.get(match.normalized_alias) ?? []) {
        const ids = entityIdsByCandidate[index]!;
        if (!ids.includes(match.entity_id)) {
          ids.push(match.entity_id);
        }
      }
    }
  }
  const withEntities = stage1.map((row, index) => ({
    row,
    entityIds: [...new Set(entityIdsByCandidate[index] ?? [])].sort(),
  }));

  // Pairwise dedup in rank order (the selection's comparator — same
  // "keep the better one" order): a merge-band pair keeps the
  // higher-ranked item; a hold-band pair holds the NEWER item this pass.
  const ranked = [...withEntities].sort((a, b) =>
    compareSelectionRank(
      { id: a.row.key, trustTier: a.row.trustTier, publishedAtMs: a.row.publishedAtMs },
      { id: b.row.key, trustTier: b.row.trustTier, publishedAtMs: b.row.publishedAtMs },
    ),
  );
  const dropped = new Set<string>();
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const a = ranked[i]!;
      const b = ranked[j]!;
      if (dropped.has(a.row.key) || dropped.has(b.row.key)) {
        continue;
      }
      const score = scoreNearDup({
        incomingTitle: a.row.title,
        incomingEntityIds: a.entityIds,
        candidateTitle: b.row.title,
        candidateEntityIds: b.entityIds,
      });
      const disposition = classifyNearDupScore(score);
      if (disposition === 'merged_as_update') {
        dropped.add(b.row.key);
        result.dedupedNearDup += 1;
      } else if (disposition === 'needs_review') {
        const newer = a.row.publishedAtMs >= b.row.publishedAtMs ? a.row : b.row;
        dropped.add(newer.key);
        result.heldNearDup += 1;
      }
    }
  }
  result.kept = stage1.filter((row) => !dropped.has(row.key));
  return result;
}
