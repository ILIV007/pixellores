import { describe, expect, it } from 'vitest';
import {
  AI_REWRITE_MAX_TOTAL_ATTEMPTS_PER_DRAFT,
  isRewriteRecoveryDue,
  rewriteRecoveryBackoffMs,
} from '../../src/domain/ai/policy';

/** Phase 77 — the recovery decision every seam and the handler share. */
const FAILED_AT = 1_700_000_000_000;
const MINUTE = 60_000;

function failed(overrides: Record<string, unknown> = {}) {
  return {
    status: 'failed',
    attempts: 2,
    reason: 'deadline_exceeded',
    failedAtMs: FAILED_AT,
    ...overrides,
  };
}

describe('rewrite recovery policy (Phase 77)', () => {
  it('backoff doubles past the initial budget: 30m / 1h / 2h, cap 5 total', () => {
    expect(rewriteRecoveryBackoffMs(2)).toBe(30 * MINUTE);
    expect(rewriteRecoveryBackoffMs(3)).toBe(60 * MINUTE);
    expect(rewriteRecoveryBackoffMs(4)).toBe(120 * MINUTE);
    expect(AI_REWRITE_MAX_TOTAL_ATTEMPTS_PER_DRAFT).toBe(5);
  });

  it('recoverable stored reasons are due only once the backoff elapsed', () => {
    // provider_unavailable is how the service stores transient /
    // invalid-output / guard-refusal endings (classifyExhausted).
    for (const reason of [
      'deadline_exceeded',
      'provider_unavailable',
      'circuit_open',
      'budget_store_error',
    ]) {
      expect(isRewriteRecoveryDue(failed({ reason }), FAILED_AT + 30 * MINUTE - 1)).toBe(false);
      expect(isRewriteRecoveryDue(failed({ reason }), FAILED_AT + 30 * MINUTE)).toBe(true);
    }
    // The next rounds wait longer, from their own fresh failedAtMs.
    expect(isRewriteRecoveryDue(failed({ attempts: 3 }), FAILED_AT + 59 * MINUTE)).toBe(false);
    expect(isRewriteRecoveryDue(failed({ attempts: 3 }), FAILED_AT + 60 * MINUTE)).toBe(true);
    expect(isRewriteRecoveryDue(failed({ attempts: 4 }), FAILED_AT + 120 * MINUTE)).toBe(true);
  });

  it('terminal, exhausted, manual and malformed failures are never due', () => {
    const longAfter = FAILED_AT + 7 * 24 * 60 * MINUTE;
    for (const reason of [
      'provider_safety_refusal',
      'provider_auth_failed',
      'input_invalid',
      'rewrite_attempts_exhausted',
      'something_unknown',
      undefined,
    ]) {
      expect(isRewriteRecoveryDue(failed({ reason }), longAfter)).toBe(false);
    }
    expect(isRewriteRecoveryDue(failed({ attempts: 5 }), longAfter)).toBe(false);
    expect(isRewriteRecoveryDue(failed({ attempts: 6 }), longAfter)).toBe(false);
    expect(isRewriteRecoveryDue(failed({ manual: true }), longAfter)).toBe(false);
    expect(isRewriteRecoveryDue(failed({ failedAtMs: undefined }), longAfter)).toBe(false);
    expect(isRewriteRecoveryDue(failed({ attempts: 0 }), longAfter)).toBe(false);
    expect(isRewriteRecoveryDue(failed({ status: 'pending' }), longAfter)).toBe(false);
    expect(isRewriteRecoveryDue(null, longAfter)).toBe(false);
    expect(isRewriteRecoveryDue(undefined, longAfter)).toBe(false);
  });
});
