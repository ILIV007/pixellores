/**
 * Order 3 — the PHOTO-LESS BUDGET (owner order 2026-12-06, binding).
 * Supersedes the "AI images OFF" standing rule for this subset only:
 * photo-less posts must stay at or under ~10% of all posts, and HALF of
 * that share gets an AI-regenerated image first — so truly photo-less
 * ends at ~5%. The og:image backfill stays the PRIMARY photo path; this
 * is the safety net for posts with no source photo at all, not a
 * replacement.
 *
 * The rule, over a rolling window (the last PHOTO_LESS_WINDOW published
 * posts inside PHOTO_LESS_WINDOW_DAYS days — the 7-day bound keeps
 * pre-policy photo-less posts, e.g. msg 33 from Nov 28, from consuming
 * slots):
 *   - photoLess >= PHOTO_LESS_MAX (2) → 'retry': the budget is spent;
 *     the post retries for a photo that may arrive later (ADR-0086 §5).
 *   - photoLess === 0 → 'regen_first': slot 1 — attempt generation
 *     first; if it fails, fall back to the photo-less slot (a provider
 *     failure must not kill the post).
 *   - photoLess === 1 → 'photo_less': slot 2 — publish as text, no
 *     generation attempt at all.
 * The "half" is the slot order: the first photo-less candidate per
 * window regenerates; the second goes out as text.
 *
 * Pure: no D1, no clock — the caller reads the window (see
 * readPhotoLessBudgetWindow in the publication outbox store) and feeds
 * the counts in. Phase 66 (order 3d): a post counts as photo-less iff
 * it was published with NO source photo — an AI-generated image does
 * NOT count as a photo here (the old zero-usages count let 7 AI
 * images in a row through on Dec 7, because every regen records a
 * usage).
 */

/** The rolling window size: the last N published posts. */
export const PHOTO_LESS_WINDOW = 20;

/** The trailing window bound, in days — pre-policy posts fall out. */
export const PHOTO_LESS_WINDOW_DAYS = 7;

/** The trailing window bound, in milliseconds. */
export const PHOTO_LESS_WINDOW_MS = PHOTO_LESS_WINDOW_DAYS * 24 * 60 * 60_000;

/**
 * The photo-less ceiling inside one window: 2 of 20 is the owner's
 * ~10%.
 */
export const PHOTO_LESS_MAX = 2;

/** What the scheduler does with a no-source-photo post. */
export type PhotoLessAction = 'regen_first' | 'photo_less' | 'retry';

/**
 * Decide the action for a no-source-photo post from the budget window
 * counts. `total` is the window size (unused by the decision itself —
 * the ceiling binds on the photo-less count alone); `photoLess` is how
 * many of those went out photo-less.
 */
export function decidePhotoLessAction(input: {
  readonly total: number;
  readonly photoLess: number;
}): PhotoLessAction {
  if (input.photoLess >= PHOTO_LESS_MAX) {
    return 'retry';
  }
  if (input.photoLess === 0) {
    return 'regen_first';
  }
  return 'photo_less';
}
