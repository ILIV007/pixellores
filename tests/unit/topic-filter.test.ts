import { describe, expect, it } from 'vitest';
import { classifyTopicText } from '../../src/domain/publishing/topic-filter';

/**
 * ADR-0086 §7 — the deterministic topic/discount pre-filter: deal and
 * commerce language, and only deal/commerce language. The toaster is
 * the fixture; the free game and the sales-figures story are the
 * non-matches that keep the filter honest.
 */

describe('topic filter — discount / deal language', () => {
  it('trips on Persian discount language (title or excerpt)', () => {
    expect(classifyTopicText({ title: 'توستر تازه با ۵۰٪ تخفیف' }).kind).toBe('off_topic_discount');
    expect(classifyTopicText({ title: 'خبر بازی', excerpt: 'حراج آخر هفته آغاز شد.' }).kind).toBe(
      'off_topic_discount',
    );
  });

  it('trips on %-off, $N off, coupon, promo code, sale and price drop', () => {
    for (const title of [
      '50% off this weekend',
      '90% off all games',
      'Save $20 off the console',
      'Use this coupon at checkout',
      'Promo code inside',
      'Weekend sale ends tonight',
      'Big price drop on headsets',
    ]) {
      expect(classifyTopicText({ title }).kind).toBe('off_topic_discount');
    }
  });

  it('is case-insensitive and matches deal only in the title', () => {
    expect(classifyTopicText({ title: 'DISCOUNT weekend' }).kind).toBe('off_topic_discount');
    expect(classifyTopicText({ title: 'Best gaming deals this week' }).kind).toBe(
      'off_topic_discount',
    );
    // 'deal' in the excerpt alone is not a deal post — the title decides.
    expect(
      classifyTopicText({
        title: 'Studio signs a publishing agreement',
        excerpt: 'The deal covers three upcoming titles.',
      }).kind,
    ).toBe('ok');
  });

  it('trips on a household-product title (the toaster family)', () => {
    for (const title of [
      'Best toaster 2026 review',
      'New blender with 5 speeds',
      'Microwave oven deal of the day',
      'Air fryer review: is it worth it?',
    ]) {
      expect(classifyTopicText({ title }).kind).toBe('off_topic_discount');
    }
    // The same word in the excerpt alone does not trip the filter.
    expect(
      classifyTopicText({
        title: 'Studio kitchen opens for the dev team',
        excerpt: 'The office toaster broke again.',
      }).kind,
    ).toBe('ok');
  });

  it('carries the matched pattern key (log-safe, never source text)', () => {
    const result = classifyTopicText({ title: 'Big discount this weekend' });
    expect(result.kind).toBe('off_topic_discount');
    if (result.kind === 'off_topic_discount') {
      expect(result.matched).toBe('discount');
    }
    expect(classifyTopicText({ title: '50% off this weekend' })).toEqual({
      kind: 'off_topic_discount',
      matched: 'percent_off',
    });
  });
});

describe('topic filter — the non-matches that keep it honest', () => {
  it('never trips on «free» / «رایگان»: 100% off is how FREE games are described', () => {
    expect(classifyTopicText({ title: 'The game is 100% off this week' }).kind).toBe('ok');
    expect(classifyTopicText({ title: 'بازی تازه رایگان شد' }).kind).toBe('ok');
    expect(classifyTopicText({ title: 'Free game of the week' }).kind).toBe('ok');
  });

  it('never trips on sales FIGURES: «sales» is news, «sale» is a deal', () => {
    expect(classifyTopicText({ title: 'GTA 6 sales hit $3.79B in a day' }).kind).toBe('ok');
    expect(classifyTopicText({ title: 'Black Friday sales record for games' }).kind).toBe('ok');
    expect(classifyTopicText({ title: 'Weekend sale ends tonight' }).kind).toBe(
      'off_topic_discount',
    );
  });

  it('never trips on ordinary gaming news', () => {
    expect(
      classifyTopicText({
        title: 'GTA 6 trailer 2 breaks records',
        excerpt: 'The trailer passed 100 million views in a day.',
        claimTexts: ['The trailer shows Vice City at night.'],
      }).kind,
    ).toBe('ok');
    expect(classifyTopicText({ title: '' }).kind).toBe('ok');
  });
});
