/**
 * Phase 79 (#58) — stamp intake verdicts into `source_items.raw_json`.
 * Bounded by the caller's funnel set (≤25), and change-only: a row whose
 * stored verdict already equals the new decision is NOT rewritten, so a
 * held item re-scanned every tick costs zero D1 writes until its verdict
 * actually moves (coverage arriving, a photo landing, a freshness score
 * step). Each UPDATE is compare-and-swap on the raw_json bytes the caller
 * read, so a concurrent raw_json merge (Exa image, href capture) is never
 * clobbered — the stamp simply lands next pass. A stamp that would push
 * raw_json past the 16 KiB reader bound is skipped, never truncated into.
 */
import type { DbExecutor, DbStatement } from './db-executor';
import {
  intakeVerdictFromRawJson,
  sameIntakeVerdict,
  type IntakeVerdict,
} from '../../domain/editorial/intake-verdict';

export async function stampIntakeVerdicts(
  executor: DbExecutor,
  input: {
    readonly atMs: number;
    readonly rows: readonly {
      readonly sourceItemId: string;
      readonly rawJson: string | null;
      readonly verdict: IntakeVerdict;
    }[];
  },
): Promise<number> {
  const statements: DbStatement[] = [];
  for (const row of input.rows) {
    const existing = intakeVerdictFromRawJson(row.rawJson);
    if (existing !== null && sameIntakeVerdict(existing, row.verdict)) continue;
    let record: Record<string, unknown> = {};
    if (row.rawJson !== null) {
      try {
        const parsed: unknown = JSON.parse(row.rawJson);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
        record = parsed as Record<string, unknown>;
      } catch {
        continue; // malformed provenance is left exactly as found
      }
    }
    record['intakeVerdict'] = { ...row.verdict, atMs: input.atMs };
    const json = JSON.stringify(record);
    if (json.length > 16384) continue;
    statements.push({
      sql: `UPDATE source_items SET raw_json = ? WHERE id = ? AND raw_json IS ?`,
      params: [json, row.sourceItemId, row.rawJson],
    });
  }
  if (statements.length === 0) return 0;
  const metas = await executor.batch(statements);
  return metas.reduce((total, meta) => total + meta.changes, 0);
}
