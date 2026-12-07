import { describe, expect, it } from 'vitest';
import {
  AUTO_PUBLISH_PRIORITY_P1,
  AUTO_PUBLISH_PRIORITY_P2,
  autoPriorityScoreForCategory,
} from '../../src/domain/publishing/auto-priority';
import { readCategoryEmoji } from '../../src/domain/editorial/mapper';

/**
 * Phase 66, order 3e — the overnight flood: every auto publication
 * scored 80 (P1, not quiet-gated), so 9 posts went out 00:40–05:01
 * on Dec 7. Only 🚨 stays P1; routine news is P2 (quiet-gated until
 * 08:30). Unknown/missing emoji fails open to P1.
 */
describe('category-based auto-publish priority (Phase 66, order 3e)', () => {
  it('keeps genuinely breaking news at P1', () => {
    expect(autoPriorityScoreForCategory('🚨')).toBe(AUTO_PUBLISH_PRIORITY_P1);
    expect(AUTO_PUBLISH_PRIORITY_P1).toBe(80);
  });

  it('drops routine categories to P2', () => {
    for (const emoji of ['🔴', '🏆', '🎮', '🟢', '🔵'] as const) {
      expect(autoPriorityScoreForCategory(emoji)).toBe(AUTO_PUBLISH_PRIORITY_P2);
    }
    expect(AUTO_PUBLISH_PRIORITY_P2).toBe(60);
  });

  it('fails open to P1 for a missing or unknown emoji', () => {
    expect(autoPriorityScoreForCategory(undefined)).toBe(AUTO_PUBLISH_PRIORITY_P1);
    expect(autoPriorityScoreForCategory(null)).toBe(AUTO_PUBLISH_PRIORITY_P1);
    expect(autoPriorityScoreForCategory('📰' as never)).toBe(AUTO_PUBLISH_PRIORITY_P1);
  });

  it('reads the emoji from the draft document soulForm', () => {
    expect(readCategoryEmoji(JSON.stringify({ soulForm: { categoryEmoji: '🎮' } }))).toBe('🎮');
    expect(readCategoryEmoji(JSON.stringify({ soulForm: { categoryEmoji: '🚨' } }))).toBe('🚨');
  });

  it('returns null when the document has no soulForm or is unparsable', () => {
    expect(readCategoryEmoji(JSON.stringify({ headlineFa: 'تیتر' }))).toBeNull();
    expect(readCategoryEmoji('not json')).toBeNull();
    expect(readCategoryEmoji(JSON.stringify({ soulForm: { trustLabel: '#رسمی' } }))).toBeNull();
  });
});
