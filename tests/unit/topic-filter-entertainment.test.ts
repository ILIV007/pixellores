import { describe, expect, it } from 'vitest';
import { classifyTopicText } from '../../src/domain/publishing/topic-filter';

/**
 * ADR-0088 §2 stage 1 — entertainment-vertical off-topic rules.
 * Narrow by construction: a bare season/episode NEVER matches (a
 * game's Season 2 is gaming news). Only a recap OF a season/episode,
 * a red-carpet premiere, or a box-office figure matches. The existing
 * deal rules are untouched (covered by topic-filter.test.ts).
 */

describe('topic filter — entertainment vertical (ADR-0088)', () => {
  it('drops a TV episode recap', () => {
    expect(
      classifyTopicText({
        title: 'Percy Jackson and the Olympians Season 3, Episodes 5 & 6 Recap and Review',
      }),
    ).toEqual({ kind: 'off_topic_entertainment', matched: 'tv_recap' });
  });

  it('drops a red-carpet premiere story', () => {
    expect(
      classifyTopicText({
        title: 'Infamous Red Carpet Gate Crasher Rushes Thor Actor at Avengers Event',
      }),
    ).toEqual({ kind: 'off_topic_entertainment', matched: 'red_carpet' });
  });

  it('drops a box-office story', () => {
    expect(
      classifyTopicText({ title: 'This weekend box office: superhero film tops charts' }),
    ).toEqual({ kind: 'off_topic_entertainment', matched: 'box_office' });
  });

  it('keeps a game Season 2 announcement (season alone is not a signal)', () => {
    expect(classifyTopicText({ title: 'Dispatch Season 2 announced' })).toEqual({
      kind: 'ok',
    });
    expect(
      classifyTopicText({ title: 'Dispatch Season 2 Confirmed by AdHoc Studio in New Teaser' }),
    ).toEqual({ kind: 'ok' });
  });

  it('keeps a gaming podcast episode', () => {
    expect(
      classifyTopicText({ title: 'Official PlayStation Podcast Episode 554: Hard Mode' }),
    ).toEqual({ kind: 'ok' });
  });

  it('keeps a recap without a season/episode marker (a year-in-review is gaming)', () => {
    expect(
      classifyTopicText({ title: 'GTA 6 year in review: a recap of everything we learned' }),
    ).toEqual({ kind: 'ok' });
  });

  it('keeps the deal rules ahead of entertainment (first match wins)', () => {
    // Matches a deal rule AND two entertainment rules (red carpet, box
    // office): the deal rules are checked first, so the refusal names the
    // FIRST deal match in the documented order (the title `deal` pattern,
    // ahead of `percent_off` and ahead of every entertainment pattern).
    expect(
      classifyTopicText({ title: 'Red carpet premiere deal: 50% off box office tickets' }),
    ).toEqual({
      kind: 'off_topic_discount',
      matched: 'deal',
    });
  });
});
