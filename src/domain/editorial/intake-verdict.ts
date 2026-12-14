/**
 * Phase 79 (#58) — the persisted intake verdict: the deterministic
 * classifier + provider-filter decision the intake funnel ACTUALLY made,
 * stamped into `source_items.raw_json` under `intakeVerdict` so the panel
 * stops re-deriving it later with assumed coverage. No migration: raw_json
 * is already the item's provenance bag (imageUrl/categories/requiresVideo),
 * and identity lives in the `content_hash` column, never in raw_json.
 *
 * Honesty: a stage-1 reject never reached the coverage pairs or the
 * provider filter (`coverageSources: null`, `providerFilter:
 * 'not_evaluated'`); a near-dup drop/hold has real coverage but the filter
 * was not applied to it. Only kept/filtered rows carry a filter verdict.
 * Rows that predate the stamp parse to null and readers label them derived.
 */
import type { EditorialLane } from '../publishing/topic-filter';

export type IntakeDisposition =
  | 'kept'
  | 'dropped_deal'
  | 'dropped_entertainment'
  | 'deduped_near_dup'
  | 'held_near_dup'
  | 'filtered_provider';

export interface IntakeVerdict {
  readonly lane: EditorialLane;
  readonly reason: string;
  readonly score: number;
  readonly hardReject: boolean;
  readonly commerce: boolean;
  readonly requiresVideo: boolean;
  /** Distinct OTHER outlets on the same story; null = pairs never ran. */
  readonly coverageSources: number | null;
  /** 'pass', the filter's reject reason, or 'not_evaluated'. */
  readonly providerFilter: string;
  readonly disposition: IntakeDisposition;
}

/** The stamp as stored: the verdict plus when it last CHANGED. */
export interface IntakeVerdictStamp extends IntakeVerdict {
  readonly atMs: number;
}

const LANES = new Set(['core_gaming', 'industry', 'geek_culture', 'reject']);
const DISPOSITIONS = new Set([
  'kept',
  'dropped_deal',
  'dropped_entertainment',
  'deduped_near_dup',
  'held_near_dup',
  'filtered_provider',
]);

/** Parse the stamp out of raw_json; null = absent, malformed or pre-Phase-79. */
export function intakeVerdictFromRawJson(
  rawJson: string | null | undefined,
): IntakeVerdictStamp | null {
  if (!rawJson || rawJson.length > 16384) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const v = (parsed as Record<string, unknown>)['intakeVerdict'];
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (
    !LANES.has(r['lane'] as string) ||
    !DISPOSITIONS.has(r['disposition'] as string) ||
    typeof r['reason'] !== 'string' ||
    typeof r['providerFilter'] !== 'string' ||
    typeof r['score'] !== 'number' ||
    typeof r['atMs'] !== 'number' ||
    typeof r['hardReject'] !== 'boolean' ||
    typeof r['commerce'] !== 'boolean' ||
    typeof r['requiresVideo'] !== 'boolean' ||
    !(r['coverageSources'] === null || typeof r['coverageSources'] === 'number')
  ) {
    return null;
  }
  return r as unknown as IntakeVerdictStamp;
}

/** Same decision, ignoring the stamp time (a re-scan must not rewrite). */
export function sameIntakeVerdict(a: IntakeVerdict, b: IntakeVerdict): boolean {
  return (
    a.lane === b.lane &&
    a.reason === b.reason &&
    a.score === b.score &&
    a.hardReject === b.hardReject &&
    a.commerce === b.commerce &&
    a.requiresVideo === b.requiresVideo &&
    a.coverageSources === b.coverageSources &&
    a.providerFilter === b.providerFilter &&
    a.disposition === b.disposition
  );
}
