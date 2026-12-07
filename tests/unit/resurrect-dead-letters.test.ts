import { describe, expect, it } from 'vitest';
import {
  resurrectDeadLetters,
  computeDailyDraftHeadroom,
  DAILY_DRAFT_ALLOWANCE,
  DLQ_MAX_RESURRECTIONS,
  DLQ_RESURRECT_MAX_AGE_MS,
  type DailyDraftHeadroom,
} from '../../src/application/editorial/resurrect-dead-letters';
import { FRESHNESS_MAX_AGE_MS } from '../../src/domain/publishing/draft-freshness';
import type { DbExecutor } from '../../src/adapters/db/db-executor';
import { AI_CIRCUIT_BREAKER_COOLDOWN_MS } from '../../src/application/ai/ai-circuit-breaker';

/**
 * ADR-0088 — the DLQ resurrection pass, offline. The stub executor serves
 * canned rows per SQL shape (the real SQL is covered by the
 * `dlq-resurrection` integration test on real D1) and captures the
 * guarded UPDATE batch so the stagger + fencing are pinned here.
 */

const NOW = 1_796_500_000_000;

interface CapturedBatch {
  sql: string;
  params: readonly unknown[];
}

function stubExecutor(input: {
  candidates: readonly Record<string, unknown>[];
  budgetsUsed?: number;
  createdToday?: number;
  resurrectedToday?: number;
  publishedToday?: number;
}): {
  executor: DbExecutor;
  batches: CapturedBatch[][];
  queries: string[];
  scanParams: readonly (readonly unknown[])[];
} {
  const batches: CapturedBatch[][] = [];
  const queries: string[] = [];
  const scanParams: (readonly unknown[])[] = [];
  const executor = {
    query: async (statement: { sql: string; params?: readonly unknown[] }) => {
      queries.push(statement.sql);
      if (statement.sql.includes('FROM jobs j')) {
        scanParams.push([...(statement.params ?? [])]);
        return { rows: input.candidates };
      }
      if (statement.sql.includes('entity_aliases')) {
        return { rows: [] };
      }
      if (statement.sql.includes('FROM publications p')) {
        return {
          rows: Array.from({ length: input.publishedToday ?? 0 }, (_, i) => ({
            id: `pub-${i}`,
            draft_id: `draft-${i}`,
            published_at: NOW - 1000,
            document_json: '{}',
          })),
        };
      }
      return { rows: [] };
    },
    first: async (statement: { sql: string; params?: readonly unknown[] }) => {
      queries.push(statement.sql);
      if (statement.sql.includes('FROM budgets')) {
        return (input.budgetsUsed ?? 0) === 0 ? null : { requests: input.budgetsUsed };
      }
      if (statement.sql.includes('created_at >=')) {
        return { n: input.createdToday ?? 0 };
      }
      if (statement.sql.includes('resurrected_at_ms')) {
        return { n: input.resurrectedToday ?? 0 };
      }
      return null;
    },
    run: async () => ({ changes: 0 }),
    batch: async (statements: readonly { sql: string; params?: readonly unknown[] }[]) => {
      const captured = statements.map((s) => ({
        sql: s.sql,
        params: s.params ?? [],
      }));
      batches.push(captured);
      return captured.map(() => ({ changes: 1 }));
    },
  } as unknown as DbExecutor;
  return { executor, batches, queries, scanParams };
}

function candidate(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    job_id: 'job-1',
    item_id: 'item-1',
    source_id: 'playstation_blog',
    trust_tier: 96,
    title: 'PlayStation Partner Awards 2026 Japan Asia winners announced',
    body_excerpt: null,
    published_at_ms: NOW - 60 * 60 * 1000,
    resurrect_count: 0,
    // The real scan returns these (Phase 66, order 6): the fixtures
    // are ordinary photo'd items, so stage 3 passes them.
    has_photo: 1,
    config_json: '{}',
    ...overrides,
  };
}

const FULL_HEADROOM: DailyDraftHeadroom = {
  allowanceRemaining: DAILY_DRAFT_ALLOWANCE,
  // ADR-0092 §1 split (allowance 10): drain 5, resurrection 5.
  drainAllowanceRemaining: 5,
  resurrectionAllowanceRemaining: 5,
  workersAiHeadroom: 114,
  publishedToday: 0,
};

describe('DLQ resurrection pass (ADR-0088)', () => {
  it('resurrects the top 3, staggered by the breaker cooldown', async () => {
    const { executor, batches } = stubExecutor({
      candidates: [
        candidate({
          job_id: 'job-a',
          item_id: 'item-a',
          published_at_ms: NOW - 3 * 60 * 60 * 1000,
        }),
        candidate({
          job_id: 'job-b',
          item_id: 'item-b',
          source_id: 'ign_games',
          trust_tier: 84,
          title: 'New Call of Duty map is a single hallway',
          published_at_ms: NOW - 2 * 60 * 60 * 1000,
        }),
        candidate({
          job_id: 'job-c',
          item_id: 'item-c',
          source_id: 'gematsu_news',
          trust_tier: 86,
          title: 'Famitsu Sales: 11/23/26 – 11/29/26',
          published_at_ms: NOW - 60 * 60 * 1000,
        }),
        candidate({
          job_id: 'job-d',
          item_id: 'item-d',
          source_id: 'vgc_news',
          trust_tier: 86,
          title: 'GTA 6 tops Japan physical charts for a second week',
          published_at_ms: NOW - 30 * 60 * 1000,
        }),
      ],
    });
    const report = await resurrectDeadLetters({
      executor,
      nowMs: NOW,
      headroom: FULL_HEADROOM,
    });
    expect(report.scanned).toBe(4);
    expect(report.selected).toBe(3);
    expect(report.resurrected).toBe(3);
    // ADR-0092 §1: the drain's share (5) is untouched by the
    // resurrection — the cron's drain limit reads this, so fresh items
    // keep their reserved share even after recovery spent its own.
    expect(report.allowanceRemainingAfter).toBe(5);
    // One atomic batch, three fenced UPDATEs, run_after staggered 0/15/30 min.
    expect(batches).toHaveLength(1);
    const runAfters = batches[0]!.map((s) => s.params[0] as number);
    expect(runAfters).toEqual([
      NOW,
      NOW + AI_CIRCUIT_BREAKER_COOLDOWN_MS,
      NOW + 2 * AI_CIRCUIT_BREAKER_COOLDOWN_MS,
    ]);
    // Every statement fences on the observed resurrect_count (0) and
    // re-checks freshness at write time.
    for (const statement of batches[0]!) {
      expect(statement.sql).toContain("status = 'dead_letter'");
      expect(statement.sql).toContain('resurrect_count = ?');
      expect(statement.sql).toContain('published_at > ?');
      expect(statement.params).toContain(0);
    }
  });

  it('skips everything at zero allowance (and scans nothing)', async () => {
    const { executor, batches } = stubExecutor({ candidates: [candidate({})] });
    const report = await resurrectDeadLetters({
      executor,
      nowMs: NOW,
      headroom: {
        allowanceRemaining: 0,
        drainAllowanceRemaining: 0,
        resurrectionAllowanceRemaining: 0,
        workersAiHeadroom: 114,
        publishedToday: 6,
      },
    });
    expect(report.scanned).toBe(0);
    expect(report.resurrected).toBe(0);
    expect(batches).toHaveLength(0);
  });

  it('ADR-0092 §1: an exhausted resurrection share never starves the drain', async () => {
    // The Dec 6 live stall: 10 resurrections consumed the WHOLE shared
    // allowance, so the drain was skipped and 9 fresh items got no
    // draft job. With the split, the drain keeps its own share even
    // when recovery is exhausted.
    const { executor, batches } = stubExecutor({ candidates: [candidate({})] });
    const report = await resurrectDeadLetters({
      executor,
      nowMs: NOW,
      headroom: {
        allowanceRemaining: 0,
        drainAllowanceRemaining: 5,
        resurrectionAllowanceRemaining: 0,
        workersAiHeadroom: 114,
        publishedToday: 0,
      },
    });
    expect(report.scanned).toBe(0);
    expect(report.resurrected).toBe(0);
    expect(batches).toHaveLength(0);
    // The drain's share survives: the cron's drain limit reads this.
    expect(report.allowanceRemainingAfter).toBe(5);
  });

  it('skips on zero AI headroom (jobs would only park on budget_pressure)', async () => {
    const { executor, batches } = stubExecutor({ candidates: [candidate({})] });
    const report = await resurrectDeadLetters({
      executor,
      nowMs: NOW,
      headroom: {
        allowanceRemaining: 10,
        drainAllowanceRemaining: 5,
        resurrectionAllowanceRemaining: 5,
        workersAiHeadroom: 0,
        publishedToday: 0,
      },
    });
    expect(report.resurrected).toBe(0);
    expect(report.skippedBudget).toBe(3);
    expect(batches).toHaveLength(0);
  });

  it('asks the scan for at most 2 resurrections per row (the durable cap)', async () => {
    const { executor, queries } = stubExecutor({ candidates: [] });
    await resurrectDeadLetters({ executor, nowMs: NOW, headroom: FULL_HEADROOM });
    const scan = queries.find((sql) => sql.includes('FROM jobs j'))!;
    expect(scan).toContain('resurrect_count < ?');
    expect(DLQ_MAX_RESURRECTIONS).toBe(2);
  });

  it('resurrects only inside the 47h window: scan and fence share one threshold (ADR-0088 amendment, PR #61)', async () => {
    // Dec 5 18:00, live: items resurrected at 47.5–48h old were
    // gate-rejected 10/25/40 min later (stale at 48.16/47.93/48.18h) —
    // the 48h scan threshold is evaluated at tick time, the gate 10–40
    // min later. The resurrection window is the gate minus the 60-min
    // pipeline margin: 47h, one constant, used by both the scan and
    // the guarded UPDATE fence.
    expect(DLQ_RESURRECT_MAX_AGE_MS).toBe(FRESHNESS_MAX_AGE_MS - 60 * 60 * 1000);
    const { executor, batches, queries, scanParams } = stubExecutor({
      candidates: [candidate({})],
    });
    await resurrectDeadLetters({ executor, nowMs: NOW, headroom: FULL_HEADROOM });
    expect(scanParams).toHaveLength(1);
    // Scan params: [maxResurrections, freshness bound, limit].
    expect(scanParams[0]![1]).toBe(NOW - DLQ_RESURRECT_MAX_AGE_MS);
    // The scan takes the NEWEST fresh items first (the old oldest-first
    // order filled the pool with 44–48h items that died at the gate).
    const scanSql = queries.find((sql) => sql.includes('FROM jobs j'))!;
    expect(scanSql).toContain('ORDER BY si.published_at DESC');
    expect(batches).toHaveLength(1);
    // Batch params: [runAfter, now, now, now, jobId, resurrectCount,
    // itemId, freshAfterMs] — the fence re-checks the SAME 47h bound.
    expect(batches[0]![0]!.params[7]).toBe(NOW - DLQ_RESURRECT_MAX_AGE_MS);
  });

  it('computes the shared headroom: allowance minus created minus resurrected', async () => {
    const { executor, queries } = stubExecutor({
      candidates: [],
      budgetsUsed: 100,
      createdToday: 4,
      resurrectedToday: 3,
      publishedToday: 2,
    });
    const headroom = await computeDailyDraftHeadroom({ executor, nowMs: NOW });
    expect(headroom.allowanceRemaining).toBe(DAILY_DRAFT_ALLOWANCE - 4 - 3);
    // Effective cap 120 − reserve 6 − used 100 = 14.
    expect(headroom.workersAiHeadroom).toBe(14);
    expect(headroom.publishedToday).toBe(2);
    // ADR-0088 amendment: the created-today count excludes dead-lettered
    // rows (a failure is not a draft) — pin the predicate itself.
    const countSql = queries.find((sql) => sql.includes('created_at >='))!;
    expect(countSql).toContain("status != 'dead_letter'");
  });
});
