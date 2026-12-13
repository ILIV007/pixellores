import { describe, expect, it } from 'vitest';
import {
  planPublicationTime,
  type PublicationScheduleInputV1,
} from '../../src/domain/publishing/publication-schedule';
import {
  backlogPacingGapMs,
  dailyPublishSlots,
  isInPublishWindow,
  PUBLISH_WINDOW_MS,
  resolvePacingSlot,
} from '../../src/domain/publishing/publishing-settings';
import { selectTopCandidates } from '../../src/domain/editorial/selection';
import {
  estimateWorkersAiNeurons,
  WORKERS_AI_TEXT_DAILY_NEURON_CAP,
} from '../../src/domain/ai/policy';
import { AI_IMAGE_DAILY_NEURON_CAP } from '../../src/domain/ai/image-policy';
import { computeDailyDraftHeadroom } from '../../src/application/editorial/resurrect-dead-letters';
import type { DbExecutor } from '../../src/adapters/db/db-executor';

const MIN = 60_000;
const at = (h: number, m = 0, d = 11) => Date.UTC(2026, 10, d, h, m) - 210 * MIN;
function input(o: Partial<PublicationScheduleInputV1> = {}): PublicationScheduleInputV1 {
  return {
    schemaVersion: 1,
    nowMs: at(10),
    category: 'mainstream_industry',
    candidateLayout: 'hero',
    priorityScore: 60,
    jitterMs: 30 * MIN,
    previousSend: null,
    recentLayouts: [],
    recentCategories: [],
    sameGame: null,
    eventDriven: false,
    alternativeCategoryAvailable: true,
    alternativeLayoutAvailable: true,
    ...o,
  };
}
function due(o: Partial<PublicationScheduleInputV1>) {
  const d = planPublicationTime(input(o));
  if (!d.ok || d.outcome !== 'schedule') throw new Error(JSON.stringify(d));
  return d.dueAtMs;
}

describe('ADR-0098 owner window 07:00-02:00', () => {
  it('boundaries: 06:20 and 02:00 out, 07:00 and 01:59 in', () => {
    expect(isInPublishWindow(at(6, 20))).toBe(false);
    expect(isInPublishWindow(at(7))).toBe(true);
    expect(isInPublishWindow(at(2))).toBe(false);
    expect(isInPublishWindow(at(1, 59))).toBe(true);
    // The audit's 06:20 post: P2 and P1 both defer into the window.
    expect(due({ nowMs: at(6, 20) })).toBeGreaterThanOrEqual(at(7));
    expect(due({ nowMs: at(6, 20), priorityScore: 80, jitterMs: 30 * MIN })).toBeGreaterThanOrEqual(
      at(7),
    );
    expect(due({ nowMs: at(2) })).toBeGreaterThanOrEqual(at(7));
  });
  it('first post is jittered off the 07:00 tick; verified P0 exempt and not livelocked', () => {
    expect(due({ nowMs: at(7), jitterMs: 30 * MIN })).toBe(at(7) + 10 * MIN);
    const prev = { atMs: at(3), related: false, priorityClass: 'P2' as const };
    // Repeated scans: due is stable (prev+gap), never now+gap again.
    expect(due({ nowMs: at(3, 1), priorityScore: 95, jitterMs: 3 * MIN, previousSend: prev })).toBe(
      at(3, 3),
    );
    expect(due({ nowMs: at(3, 2), priorityScore: 95, jitterMs: 3 * MIN, previousSend: prev })).toBe(
      at(3, 3),
    );
    expect(
      due({ nowMs: at(3, 10), priorityScore: 95, jitterMs: 3 * MIN, previousSend: prev }),
    ).toBe(at(3, 10));
    // Backlog pacing never stretches a verified P0.
    expect(
      due({
        nowMs: at(3, 1),
        priorityScore: 95,
        jitterMs: 3 * MIN,
        previousSend: prev,
        waitingCount: 3,
      }),
    ).toBe(at(3, 3));
  });
});

describe('ADR-0098 pacing', () => {
  it('backlog gap: base under 3, clamped formula with >=25m floor', () => {
    expect(
      backlogPacingGapMs({
        nowMs: at(10),
        waitingCount: 2,
        baseGapMs: 30 * MIN,
        jitterMs: 30 * MIN,
      }),
    ).toBe(30 * MIN);
    const many = backlogPacingGapMs({
      nowMs: at(10),
      waitingCount: 100,
      baseGapMs: 45 * MIN,
      jitterMs: 25 * MIN,
    });
    expect(many).toBe(25 * MIN);
    const few = backlogPacingGapMs({
      nowMs: at(7),
      waitingCount: 3,
      baseGapMs: 25 * MIN,
      jitterMs: 35 * MIN,
    });
    expect(few).toBeGreaterThan(25 * MIN);
    expect(few).toBeLessThanOrEqual(75 * MIN * 1.1);
  });
  it('freshness escape keeps base gap for a near-stale source', () => {
    const prev = { atMs: at(10), related: false, priorityClass: 'P2' as const };
    const stretched = due({
      nowMs: at(10),
      previousSend: prev,
      waitingCount: 3,
      jitterMs: 25 * MIN,
    });
    const escaped = due({
      nowMs: at(10),
      previousSend: prev,
      waitingCount: 3,
      jitterMs: 25 * MIN,
      sourcePublishedAtMs: at(10) - 37 * 60 * MIN,
    });
    expect(escaped).toBe(at(10) + 25 * MIN);
    expect(stretched).toBeGreaterThan(escaped);
  });
  it('capped slots are stratified; unlimited never paces', () => {
    const slots = dailyPublishSlots(10, at(7));
    slots.forEach((slot, i) => {
      expect(slot).toBeGreaterThanOrEqual(at(7) + (i * PUBLISH_WINDOW_MS) / 10 - 1);
      expect(slot).toBeLessThan(at(7) + ((i + 1) * PUBLISH_WINDOW_MS) / 10 + 1);
    });
    expect(resolvePacingSlot({ cap: Infinity, nowMs: at(7), publishedInWindow: 999 })).toEqual({
      due: true,
      slotMs: null,
    });
  });
});

describe('ADR-0098 selection, neurons, headroom', () => {
  it('round-robin: one per source before any second, rank kept', () => {
    const c = (id: string, sourceId: string, trustTier: number, publishedAtMs: number) => ({
      id,
      sourceId,
      trustTier,
      publishedAtMs,
    });
    const picked = selectTopCandidates({
      candidates: [
        c('a1', 'a', 9, 1),
        c('a2', 'a', 9, 2),
        c('b1', 'b', 8, 1),
        c('c1', 'c', 7, 1),
        c('b2', 'b', 8, 2),
      ],
      limit: 5,
    });
    expect(picked.map((x) => x.id)).toEqual(['a2', 'b2', 'c1', 'a1', 'b1']);
  });
  it('neuron ceilings total under 50% of free; estimate is positive and model-aware', () => {
    expect(WORKERS_AI_TEXT_DAILY_NEURON_CAP + AI_IMAGE_DAILY_NEURON_CAP).toBeLessThan(5_000);
    const small = estimateWorkersAiNeurons({
      modelId: '@cf/meta/llama-3.1-8b-instruct-fast',
      inputChars: 7_000,
      maxOutputTokens: 1024,
    });
    const big = estimateWorkersAiNeurons({
      modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      inputChars: 7_000,
      maxOutputTokens: 1024,
    });
    expect(small).toBeGreaterThan(0);
    expect(big).toBeGreaterThan(small);
  });
  it('unlimited headroom skips jobs counts and survives the midnight tick', async () => {
    const sql: string[] = [];
    const executor = {
      query: async (s: { sql: string }) => {
        sql.push(s.sql);
        return { rows: [] };
      },
      first: async (s: { sql: string }) => {
        sql.push(s.sql);
        return null;
      },
      run: async () => ({ changes: 0 }),
      batch: async () => [],
    } as unknown as DbExecutor;
    const h = await computeDailyDraftHeadroom({ executor, nowMs: at(0), allowance: Infinity });
    expect(h.drainAllowanceRemaining).toBe(Infinity);
    expect(sql.some((s) => s.includes('FROM jobs'))).toBe(false);
  });
});
