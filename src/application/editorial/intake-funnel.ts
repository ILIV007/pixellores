/**
 * The shared deterministic intake funnel (ADR-0088 §2, extended Phase
 * 66 order 6): stages 1–3 of the funnel — topic filter, then
 * within-set near-dup, then the per-provider filter — over ALREADY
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
 * is skipped THIS pass only — never rejected, never drafted. A
 * provider-filtered row is HELD the same way (coverage can arrive
 * later as other outlets publish).
 */
import type { DbExecutor } from '../../adapters/db/db-executor';
import { findEntityMentionMatches } from '../../adapters/db/editorial-store';
import {
  classifyEditorial,
  type EditorialClassification,
} from '../../domain/publishing/topic-filter';
import {
  classifyNearDupScore,
  sameStoryEvent,
  scoreNearDup,
  STORY_EVENT_WINDOW_MS,
} from '../../domain/editorial/near-dup';
import { buildEntityMentionPhrases } from '../../domain/editorial/entity-mentions';
import { compareSelectionRank } from '../../domain/editorial/selection';
import {
  evaluateProviderFilter,
  parseProviderFilterConfig,
} from '../../domain/publishing/provider-filter';
import type { IntakeDisposition, IntakeVerdict } from '../../domain/editorial/intake-verdict';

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
  /**
   * A source photo exists for the item (og:image / media_assets).
   * Optional — absent reads as false (no photo known).
   */
  readonly hasPhoto?: boolean;
  /** The source's raw config_json (the providerFilter lives under it). */
  readonly configJson?: string | null;
  readonly canonicalUrl?: string | null;
  readonly categories?: readonly string[];
  readonly editorial?: EditorialClassification;
}

export interface IntakeFunnelResult {
  /** Rows that survived stages 1–3 (original order preserved). */
  readonly kept: readonly FunnelInputRow[];
  readonly droppedDeal: number;
  readonly droppedEntertainment: number;
  /** Keys of the stage-1 drops (the drain terminally rejects these). */
  readonly droppedDealKeys: readonly string[];
  readonly droppedEntertainmentKeys: readonly string[];
  /** Within-set near-dup: loser dropped / newer held this pass. */
  readonly dedupedNearDup: number;
  readonly heldNearDup: number;
  /** Stage 3 — per-provider filter: held this pass (never rejected). */
  readonly filteredProvider: number;
  /** Keys of the stage-3 holds. */
  readonly filteredProviderKeys: readonly string[];
  /** The entity lookup hit the phrase cap (dedup ran title-only). */
  readonly entityLookupTruncated: boolean;
  /** Phase 79 (#58): the verdict this pass ACTUALLY reached, per candidate
   * key (every candidate, drops included) — the caller stamps it into
   * raw_json so provenance is read, never re-derived. */
  readonly verdicts: readonly { readonly key: string; readonly verdict: IntakeVerdict }[];
}

export async function applyIntakeFunnel(input: {
  readonly executor: DbExecutor;
  readonly candidates: readonly FunnelInputRow[];
  readonly nowMs?: number;
}): Promise<IntakeFunnelResult> {
  const result: {
    kept: FunnelInputRow[];
    droppedDeal: number;
    droppedEntertainment: number;
    droppedDealKeys: string[];
    droppedEntertainmentKeys: string[];
    dedupedNearDup: number;
    heldNearDup: number;
    filteredProvider: number;
    filteredProviderKeys: string[];
    entityLookupTruncated: boolean;
    verdicts: { key: string; verdict: IntakeVerdict }[];
  } = {
    kept: [],
    droppedDeal: 0,
    droppedEntertainment: 0,
    droppedDealKeys: [],
    droppedEntertainmentKeys: [],
    dedupedNearDup: 0,
    heldNearDup: 0,
    filteredProvider: 0,
    filteredProviderKeys: [],
    entityLookupTruncated: false,
    verdicts: [],
  };
  const verdictOf = (
    key: string,
    c: EditorialClassification,
    disposition: IntakeDisposition,
    coverageSources: number | null = null,
    providerFilter = 'not_evaluated',
  ) =>
    result.verdicts.push({
      key,
      verdict: { ...c, coverageSources, providerFilter, disposition },
    });

  // ---- Stage 1 — topic filter (deal + entertainment), over the stored
  // title + excerpt. The verdict is deterministic on stored bytes.
  const stage1: FunnelInputRow[] = [];
  for (const row of input.candidates) {
    const topic = classifyEditorial({
      title: row.title,
      excerpt: row.excerpt ?? undefined,
      canonicalUrl: row.canonicalUrl,
      categories: row.categories,
      trustTier: row.trustTier,
      hasPhoto: row.hasPhoto,
      publishedAtMs: row.publishedAtMs,
      nowMs: input.nowMs,
    });
    if (topic.lane === 'reject' && topic.commerce) {
      result.droppedDeal += 1;
      result.droppedDealKeys.push(row.key);
      verdictOf(row.key, topic, 'dropped_deal');
      continue;
    }
    if (topic.lane === 'reject') {
      result.droppedEntertainment += 1;
      result.droppedEntertainmentKeys.push(row.key);
      verdictOf(row.key, topic, 'dropped_entertainment');
      continue;
    }
    stage1.push({ ...row, editorial: topic });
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
  const nearDupDisposition = new Map<string, IntakeDisposition>();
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
      const disposition =
        Math.abs(a.row.publishedAtMs - b.row.publishedAtMs) <= STORY_EVENT_WINDOW_MS &&
        sameStoryEvent(a.row.title, b.row.title)
          ? 'merged_as_update'
          : classifyNearDupScore(score);
      if (disposition === 'merged_as_update') {
        dropped.add(b.row.key);
        nearDupDisposition.set(b.row.key, 'deduped_near_dup');
        result.dedupedNearDup += 1;
      } else if (disposition === 'needs_review') {
        const newer = a.row.publishedAtMs >= b.row.publishedAtMs ? a.row : b.row;
        dropped.add(newer.key);
        nearDupDisposition.set(newer.key, 'held_near_dup');
        result.heldNearDup += 1;
      }
    }
  }
  result.kept = stage1.filter((row) => !dropped.has(row.key));

  // ---- Stage 3 — per-provider filter (Phase 66, order 6). Coverage is
  // the count of DISTINCT other sources carrying the same story: for
  // every ranked pair whose near-dup disposition is merge or hold
  // (the pipeline's own "same story" judgment), each side gains the
  // other's source. A merged/deduped sibling still counts — the story
  // IS covered by another outlet. The pass is separate from the drop
  // loop above on purpose: drop state never hides coverage evidence.
  // Filtered rows are HELD this pass only (the caller leaves them
  // `new`/`queued`): coverage can arrive later as other outlets
  // publish, and the 47h freshness gate ages them out meanwhile.
  const coverageByKey = new Map<string, Set<string>>();
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const a = ranked[i]!;
      const b = ranked[j]!;
      const score = scoreNearDup({
        incomingTitle: a.row.title,
        incomingEntityIds: a.entityIds,
        candidateTitle: b.row.title,
        candidateEntityIds: b.entityIds,
      });
      if (classifyNearDupScore(score) === 'distinct') {
        continue;
      }
      // Only OTHER outlets count as coverage — a same-source sibling
      // is the same feed repeating itself, not popularity.
      if (b.row.sourceId !== a.row.sourceId) {
        const aSources = coverageByKey.get(a.row.key) ?? new Set<string>();
        aSources.add(b.row.sourceId);
        coverageByKey.set(a.row.key, aSources);
        const bSources = coverageByKey.get(b.row.key) ?? new Set<string>();
        bSources.add(a.row.sourceId);
        coverageByKey.set(b.row.key, bSources);
      }
    }
  }
  for (const row of stage1) {
    const disposition = nearDupDisposition.get(row.key);
    if (disposition !== undefined && row.editorial !== undefined) {
      verdictOf(row.key, row.editorial, disposition, coverageByKey.get(row.key)?.size ?? 0);
    }
  }
  const stage3: FunnelInputRow[] = [];
  for (const row of result.kept) {
    const verdict = evaluateProviderFilter({
      trustTier: row.trustTier,
      hasPhoto: row.hasPhoto ?? false,
      coverageSources: coverageByKey.get(row.key)?.size ?? 0,
      evidenceChars: row.title.length + (row.excerpt ?? '').length,
      config: parseProviderFilterConfig(row.configJson),
    });
    if (!verdict.pass) {
      result.filteredProvider += 1;
      result.filteredProviderKeys.push(row.key);
      if (row.editorial !== undefined) {
        verdictOf(
          row.key,
          row.editorial,
          'filtered_provider',
          coverageByKey.get(row.key)?.size ?? 0,
          verdict.reason,
        );
      }
      continue;
    }
    const editorial = classifyEditorial({
      title: row.title,
      excerpt: row.excerpt ?? undefined,
      canonicalUrl: row.canonicalUrl,
      categories: row.categories,
      trustTier: row.trustTier,
      hasPhoto: row.hasPhoto,
      coverageSources: coverageByKey.get(row.key)?.size ?? 0,
      publishedAtMs: row.publishedAtMs,
      nowMs: input.nowMs,
    });
    verdictOf(row.key, editorial, 'kept', coverageByKey.get(row.key)?.size ?? 0, 'pass');
    stage3.push({ ...row, editorial });
  }
  result.kept = stage3;
  return result;
}
