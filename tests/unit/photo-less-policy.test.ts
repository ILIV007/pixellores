import { describe, expect, it } from 'vitest';
import {
  decidePhotoLessAction,
  PHOTO_LESS_MAX,
  PHOTO_LESS_WINDOW,
  PHOTO_LESS_WINDOW_DAYS,
  PHOTO_LESS_WINDOW_MS,
} from '../../src/domain/publishing/photo-less-policy';

/**
 * Order 3 — the photo-less budget (owner order 2026-12-06): photo-less
 * posts stay at or under ~10% of the rolling window, and half of that
 * share regenerates first.
 */

describe('photo-less policy (Order 3)', () => {
  it('pins the window constants: last 20 published within 7 days, max 2 photo-less', () => {
    expect(PHOTO_LESS_WINDOW).toBe(20);
    expect(PHOTO_LESS_WINDOW_DAYS).toBe(7);
    expect(PHOTO_LESS_WINDOW_MS).toBe(7 * 24 * 60 * 60_000);
    expect(PHOTO_LESS_MAX).toBe(2);
  });

  it('an empty window regenerates first (slot 1)', () => {
    expect(decidePhotoLessAction({ total: 0, photoLess: 0 })).toBe('regen_first');
    expect(decidePhotoLessAction({ total: 20, photoLess: 0 })).toBe('regen_first');
  });

  it('one photo-less post in the window sends as text with no generation attempt (slot 2)', () => {
    expect(decidePhotoLessAction({ total: 1, photoLess: 1 })).toBe('photo_less');
    expect(decidePhotoLessAction({ total: 20, photoLess: 1 })).toBe('photo_less');
  });

  it('two photo-less posts exhaust the budget — the next no-photo post retries', () => {
    expect(decidePhotoLessAction({ total: 2, photoLess: 2 })).toBe('retry');
    expect(decidePhotoLessAction({ total: 20, photoLess: 2 })).toBe('retry');
  });

  it('more photo-less posts than the ceiling still retry', () => {
    expect(decidePhotoLessAction({ total: 20, photoLess: 5 })).toBe('retry');
  });
});
