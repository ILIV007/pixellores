import { describe, expect, it } from 'vitest';
import { pacedBudgetCeiling, pacedRetryDelayMs } from '../../src/application/ai/ai-budget-pressure';
import { decideRetry } from '../../src/domain/jobs/lifecycle';

/** Phase 93: cumulative paced ceiling over 07:00-02:00 Tehran with a
 * 3h burst; unused rolls forward, full total before window end. */
const tehran = (h: number, m = 0, day = 15) => Date.UTC(2026, 11, day, h, m) - 3.5 * 3_600_000;

describe('phase 93 ai pacing', () => {
  it('neuron (UTC) ceiling: burst at open, grows, full 3h before close', () => {
    expect(pacedBudgetCeiling(4400, tehran(7), 'utc')).toBe(695);
    expect(pacedBudgetCeiling(4400, tehran(8), 'utc')).toBeLessThan(1000); // Dec 15 first hour burned ~3,200
    expect(pacedBudgetCeiling(4400, tehran(14), 'utc')).toBe(2316);
    expect(pacedBudgetCeiling(4400, tehran(23), 'utc')).toBe(4400);
    expect(pacedBudgetCeiling(4400, tehran(1, 30, 16), 'utc')).toBe(4400);
    expect(pacedBudgetCeiling(4400, tehran(5), 'utc')).toBe(695); // quiet: burst only
  });

  it('gemini (Tehran) ceiling counts the 00:00-02:00 tail of its bucket', () => {
    expect(pacedBudgetCeiling(34, tehran(0), 'tehran')).toBe(6);
    expect(pacedBudgetCeiling(34, tehran(7), 'tehran')).toBe(9);
    expect(pacedBudgetCeiling(34, tehran(21), 'tehran')).toBe(34);
  });

  it('paced retry never exhausts and staggers 30-59 min', () => {
    expect(
      decideRetry(
        'retryable',
        'job_budget_paced',
        3,
        3,
        { baseMs: 1, capMs: 2, retryAfterFloorMs: 1_800_000 },
        () => 0,
      ),
    ).toEqual({ kind: 'reschedule', delayMs: 1_800_000 });
    for (const id of ['a', 'job-1', 'job-2', 'x'.repeat(40)]) {
      expect(pacedRetryDelayMs(id)).toBeGreaterThanOrEqual(30 * 60_000);
      expect(pacedRetryDelayMs(id)).toBeLessThan(60 * 60_000);
    }
  });
});
