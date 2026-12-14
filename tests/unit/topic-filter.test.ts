import { describe, expect, it } from 'vitest';
import { classifyEditorial } from '../../src/domain/publishing/topic-filter';

/**
 * ADR-0086 §7 — the deterministic topic/discount pre-filter: deal and
 * commerce language, and only deal/commerce language. The toaster is
 * the fixture; the free game and the sales-figures story are the
 * non-matches that keep the filter honest.
 */

describe('topic filter — discount / deal language', () => {
  it('trips on Persian discount language (title or excerpt)', () => {
    expect(classifyEditorial({ title: 'توستر تازه با ۵۰٪ تخفیف' }).lane).toBe('reject');
    expect(classifyEditorial({ title: 'خبر بازی', excerpt: 'حراج آخر هفته آغاز شد.' }).lane).toBe(
      'reject',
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
      expect(classifyEditorial({ title }).lane).toBe('reject');
    }
  });

  it('is case-insensitive and matches deal only in the title', () => {
    expect(classifyEditorial({ title: 'DISCOUNT weekend' }).lane).toBe('reject');
    expect(classifyEditorial({ title: 'Best gaming deals this week' }).lane).toBe('reject');
    // 'deal' in the excerpt alone is not a deal post — the title decides.
    expect(
      classifyEditorial({
        title: 'Studio signs a publishing agreement',
        excerpt: 'The deal covers three upcoming titles.',
      }).lane,
    ).toBe('core_gaming');
  });

  it('trips on a household-product title (the toaster family)', () => {
    for (const title of [
      'Best toaster 2026 review',
      'New blender with 5 speeds',
      'Microwave oven deal of the day',
      'Air fryer review: is it worth it?',
    ]) {
      expect(classifyEditorial({ title }).lane).toBe('reject');
    }
    // The same word in the excerpt alone does not trip the filter.
    expect(
      classifyEditorial({
        title: 'Studio kitchen opens for the dev team',
        excerpt: 'The office toaster broke again.',
      }).lane,
    ).toBe('core_gaming');
  });

  it('carries the matched pattern key (log-safe, never source text)', () => {
    const result = classifyEditorial({ title: 'Big discount this weekend' });
    expect(result.lane).toBe('reject');
    if (result.lane === 'reject') {
      expect(result.reason).toBe('discount');
    }
    expect(classifyEditorial({ title: '50% off this weekend' }).reason).toBe('percent_off');
  });
});

describe('topic filter — the non-matches that keep it honest', () => {
  it('never trips on «free» / «رایگان»: 100% off is how FREE games are described', () => {
    expect(classifyEditorial({ title: 'The game is 100% off this week' }).lane).toBe('core_gaming');
    expect(classifyEditorial({ title: 'بازی تازه رایگان شد' }).lane).toBe('core_gaming');
    expect(classifyEditorial({ title: 'Free game of the week' }).lane).toBe('core_gaming');
  });

  it('never trips on sales FIGURES: «sales» is news, «sale» is a deal', () => {
    expect(classifyEditorial({ title: 'GTA 6 sales hit $3.79B in a day' }).lane).toBe('industry');
    expect(classifyEditorial({ title: 'Black Friday sales record for games' }).lane).toBe(
      'industry',
    );
    expect(classifyEditorial({ title: 'Weekend sale ends tonight' }).lane).toBe('reject');
  });

  it('never trips on ordinary gaming news', () => {
    expect(
      classifyEditorial({
        title: 'GTA 6 trailer 2 breaks records',
        excerpt: 'The trailer passed 100 million views in a day.',
        claimTexts: ['The trailer shows Vice City at night.'],
      }).lane,
    ).toBe('core_gaming');
    expect(classifyEditorial({ title: '' }).lane).toBe('core_gaming');
  });
});

describe('phase 72 provider filters', () => {
  const c = (title: string, canonicalUrl: string, excerpt = '') =>
    classifyEditorial({ title, canonicalUrl, excerpt });
  it('Nintendo Life news only; ESI major only; TorrentFreak gaming DRM only', () => {
    expect(
      c('Spyro Switch 2 game', 'https://www.nintendolife.com/news/2026/12/spyro').lane,
    ).not.toBe('reject');
    expect(c('Poll: best box art', 'https://www.nintendolife.com/features/poll').reason).toBe(
      'provider_not_news',
    );
    expect(c('FURIA reach Major final', 'https://esportsinsider.com/2026/12/furia').lane).not.toBe(
      'reject',
    );
    expect(c('Team wins SEA qualifier', 'https://esportsinsider.com/2026/12/q').reason).toBe(
      'provider_routine_esports',
    );
    expect(
      c('Proton VPN blocklists', 'https://torrentfreak.com/proton', 'VPN piracy blocklist').reason,
    ).toBe('provider_not_gaming');
  });
  it('crack is a full report or nothing; Humble Choice is not free', () => {
    const full = c(
      'Game cracked',
      'https://www.dsogaming.com/news/x-cracked/',
      'The Denuvo anti-tamper DRM was cracked by the EMPRESS group; status: cracked.',
    );
    expect(full.lane).not.toBe('reject');
    // Phase 78: a report-outlet stub is DEFERRED to post-enrichment
    // judging in prepare-draft; a non-report outlet still rejects here.
    expect(
      c('Game cracked', 'https://www.dsogaming.com/news/y-cracked/', 'It happened.').lane,
    ).not.toBe('reject');
    expect(c('Game cracked', 'https://www.ign.com/articles/y-cracked', 'It happened.').reason).toBe(
      'crack_incomplete_report',
    );
    expect(
      c(
        'Game cracked',
        'https://www.dsogaming.com/news/z-cracked/',
        'Denuvo cracked by EMPRESS group. Free download here.',
      ).reason,
    ).toBe('piracy_download');
    expect(c('Free games in Humble Choice', 'https://www.ign.com/articles/x').lane).toBe('reject');
    expect(c('Unofficial PC port of a game', 'https://www.dsogaming.com/news/p/').reason).toBe(
      'unofficial_port_unclear_rights',
    );
    expect(
      c('Mirror Edge mod improves performance', 'https://www.dsogaming.com/mods/m/').lane,
    ).not.toBe('reject');
  });
});
