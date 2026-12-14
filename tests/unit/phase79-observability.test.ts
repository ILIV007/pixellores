import { describe, expect, it } from 'vitest';
import {
  applyIntakeFunnel,
  type FunnelInputRow,
} from '../../src/application/editorial/intake-funnel';
import type { DbExecutor, DbStatement } from '../../src/adapters/db/db-executor';
import { stampIntakeVerdicts } from '../../src/adapters/db/intake-verdict-store';
import { intakeVerdictFromRawJson } from '../../src/domain/editorial/intake-verdict';
import { observeAiRun } from '../../src/application/editorial/prepare-draft-handler';
import {
  aiRunIdForAttempt,
  aiRunIdForDraftProviderAttempt,
} from '../../src/domain/editorial/identity';
import type { AiAttemptRecord } from '../../src/domain/ai/types';

const emptyCatalog = {
  query: async () => ({ rows: [] }),
  first: async () => null,
  run: async () => ({ changes: 0 }),
  batch: async () => [],
} as unknown as DbExecutor;

function row(overrides: Partial<FunnelInputRow> & { key: string }): FunnelInputRow {
  return {
    sourceId: 'ign_games',
    trustTier: 86,
    title: 'GTA VI trailer drops tomorrow',
    excerpt: null,
    publishedAtMs: 1_000,
    hasPhoto: false,
    ...overrides,
  };
}

describe('Phase 79 (#58) persisted intake verdicts', () => {
  it('every candidate gets the verdict actually reached, with real coverage', async () => {
    const result = await applyIntakeFunnel({
      executor: emptyCatalog,
      candidates: [
        row({ key: 'deal', title: 'Black Friday deal: 50% off this toaster' }),
        row({ key: 'a', publishedAtMs: 1000 }),
        row({
          key: 'b',
          sourceId: 'vgc',
          title: 'GTA VI trailer drops tomorrow with new details',
          publishedAtMs: 2000,
        }),
        row({
          key: 'c',
          sourceId: 'eurogamer',
          title: 'GTA VI trailer drops tomorrow, watch it here',
          publishedAtMs: 3000,
        }),
        row({
          key: 'thin',
          sourceId: 'gematsu',
          title: 'بازی تازه‌ای در ژاپن عرضه شد',
          excerpt: 'خلاصهٔ کوتاه.',
        }),
      ],
    });
    const by = new Map(result.verdicts.map((v) => [v.key, v.verdict]));
    expect([...by.keys()].sort()).toEqual(['a', 'b', 'c', 'deal', 'thin']);
    // Stage-1 reject: pairs/filter never ran — null, never assumed.
    expect(by.get('deal')).toMatchObject({
      lane: 'reject',
      disposition: 'dropped_deal',
      coverageSources: null,
      providerFilter: 'not_evaluated',
    });
    // Kept via two other outlets: the REAL coverage, not the panel's old 1.
    expect(by.get('a')).toMatchObject({
      disposition: 'kept',
      coverageSources: 2,
      providerFilter: 'pass',
      requiresVideo: true,
    });
    expect(by.get('b')!.disposition).toBe('held_near_dup');
    expect(by.get('b')!.providerFilter).toBe('not_evaluated');
    expect(by.get('thin')).toMatchObject({
      disposition: 'filtered_provider',
      coverageSources: 0,
      providerFilter: 'low_quality_signals',
    });
  });

  it('stamp is change-only, CAS on raw_json, and round-trips', async () => {
    const batches: DbStatement[][] = [];
    const executor = {
      ...emptyCatalog,
      batch: async (statements: readonly DbStatement[]) => {
        batches.push([...statements]);
        return statements.map(() => ({ changes: 1, durationMs: 0 }));
      },
    } as unknown as DbExecutor;
    const verdict = {
      lane: 'core_gaming' as const,
      reason: 'explicit_gaming',
      score: 80,
      hardReject: false,
      commerce: false,
      requiresVideo: false,
      coverageSources: 2,
      providerFilter: 'pass',
      disposition: 'kept' as const,
    };
    const raw = JSON.stringify({ imageUrl: 'https://example.com/a.jpg' });
    await stampIntakeVerdicts(executor, {
      atMs: 123,
      rows: [
        { sourceItemId: 'i1', rawJson: raw, verdict },
        { sourceItemId: 'bad', rawJson: '{oops', verdict },
      ],
    });
    expect(batches[0]).toHaveLength(1); // malformed raw_json left as found
    expect(batches[0]![0]!.sql).toContain('raw_json IS ?');
    expect(batches[0]![0]!.params![2]).toBe(raw);
    const stamped = batches[0]![0]!.params![0] as string;
    expect(JSON.parse(stamped).imageUrl).toBe('https://example.com/a.jpg');
    expect(intakeVerdictFromRawJson(stamped)).toEqual({ ...verdict, atMs: 123 });
    // Same decision re-scanned later: zero writes.
    expect(
      await stampIntakeVerdicts(executor, {
        atMs: 999,
        rows: [{ sourceItemId: 'i1', rawJson: stamped, verdict }],
      }),
    ).toBe(0);
    expect(batches).toHaveLength(1);
    expect(intakeVerdictFromRawJson(raw)).toBeNull(); // pre-stamp row
    expect(intakeVerdictFromRawJson('{"intakeVerdict":{"lane":"x"}}')).toBeNull();
  });
});

const attempt = (over: Partial<AiAttemptRecord>): AiAttemptRecord => ({
  provider: 'workers-ai',
  modelId: 'm8b',
  promptVersion: 'v8',
  outcome: 'invalid_output',
  durationMs: 5,
  providerCalled: true,
  ...over,
});

describe('Phase 79 (B1) per-attempt ai_runs', () => {
  it('deferred: last REAL call is primary, earlier calls ride along, skips never do', () => {
    const observed = observeAiRun(
      {
        kind: 'deferred',
        reason: 'deadline_exceeded',
        attempts: [
          attempt({ rejectionCode: 'malformed_json', inputTokens: 10, outputTokens: 3 }),
          attempt({ repair: true, rejectionCode: 'schema_mismatch' }),
          attempt({ modelId: 'm70b', outcome: 'skipped_deadline', providerCalled: false }),
        ],
      },
      0,
      100,
    );
    expect(observed).toMatchObject({
      model: 'm8b',
      status: 'failed',
      errorCode: 'deadline_exceeded',
    });
    expect(observed!.otherAttempts).toEqual([
      expect.objectContaining({
        attemptIndex: 0,
        status: 'invalid',
        errorCode: 'invalid_output:malformed_json',
        inputTokens: 10,
      }),
    ]);
  });

  it('only skips / a pre-call budget denial = no row at all', () => {
    expect(
      observeAiRun(
        {
          kind: 'deferred',
          reason: 'budget_pressure',
          attempts: [
            attempt({ outcome: 'quota_denied', providerCalled: false, durationMs: 0 }),
            attempt({ modelId: 'm70b', outcome: 'skipped_shared_quota', providerCalled: false }),
          ],
        },
        0,
        1,
      ),
    ).toBeNull();
  });

  it('attempt ids are deterministic and never collide with the primary', async () => {
    const [primary, a0, a0again, a1, nextGen] = await Promise.all([
      aiRunIdForAttempt('job1', 1),
      aiRunIdForDraftProviderAttempt('job1', 1, 0),
      aiRunIdForDraftProviderAttempt('job1', 1, 0),
      aiRunIdForDraftProviderAttempt('job1', 1, 1),
      aiRunIdForDraftProviderAttempt('job1', 2, 0),
    ]);
    expect(a0).toBe(a0again);
    expect(new Set([primary, a0, a1, nextGen]).size).toBe(4);
  });
});
