import { describe, expect, it } from 'vitest';
import { classifyEditorial } from '../../src/domain/publishing/topic-filter';
import { selectTopCandidates } from '../../src/domain/editorial/selection';

/** ADR-0099 fixtures: audit + live IGN shapes, after blanket screen rejection. */
const long = 'The report includes the date, the people involved and what changed for fans. ';
const cases: readonly [string, string, string][] = [
  [
    'Avengers: Doomsday Fans Stunned After Marvel Actually Uses MF DOOM Song in Official Teaser',
    'Marvel has released a new Avengers: Doomsday teaser. ' + long,
    'geek_culture',
  ],
  [
    'Sonic Movie Trailer Reveals a New Villain',
    'Paramount released the trailer and confirmed the release date. ' + long,
    'geek_culture',
  ],
  ['Bad Day Review', 'A Netflix comedy review with Cameron Diaz. ' + long, 'reject'],
  [
    'Invincible Season 5 Images Show First Look Before 2027 Premiere',
    'The animated series returns with a new arc and cast. ' + long,
    'geek_culture',
  ],
  [
    'Small Town Season 2 Premiere Date',
    'A television series returns next month. ' + long,
    'reject',
  ],
  ['Get a 36V Adult Electric Bike for $212 Shipped', long, 'reject'],
  ['The Best Gaming Gift Guide for Christmas', long, 'reject'],
  ['Actor Faces Death Threats After Film Interview', long, 'reject'],
  ['The Wheel of Time Book Gets a New Edition', long, 'reject'],
  [
    'Fallout Season 2 Trailer Reveals New Vegas',
    'Prime Video confirmed the premiere and returning cast. ' + long,
    'geek_culture',
  ],
  [
    'Demon Slayer Anime Trailer Confirms Release Date',
    'The new film opens this summer with the returning cast. ' + long,
    'geek_culture',
  ],
  ['GTA 6 Gameplay Trailer Breaks Records', long, 'core_gaming'],
  ['Game Sales Hit 5 Million', long, 'industry'],
  ['Free Game of the Week Is Yours to Keep', long, 'core_gaming'],
  ['GTA 6 Walkthrough: How to Get the $40,000', long, 'reject'],
  ['Marvel Trailer', '', 'reject'],
  ['Percy Jackson Season 3 Episodes 5 and 6 Recap and Review', long, 'reject'],
  ['This Weekend Box Office: Superhero Film Tops Charts', long, 'reject'],
  ['Dispatch Season 2 Confirmed by AdHoc Studio in New Teaser', long, 'core_gaming'],
  ['Official PlayStation Podcast Episode 554: Hard Mode', long, 'core_gaming'],
  ['Professor Layton Review So Far', long, 'core_gaming'],
  ['Injustice 3 Trailer: Every Hero in the DC Game', long, 'core_gaming'],
  ['Fallout Game Update Adds Armor From the TV Series', long, 'core_gaming'],
  ['Studio Layoffs Hit 200 Developers', long, 'industry'],
  ['Download the Cracked Game Free Download', long, 'reject'],
];

describe('editorial classifier lanes (ADR-0099)', () => {
  it.each(cases)('%s', (title, excerpt, lane) => {
    const result = classifyEditorial({
      title,
      excerpt,
      canonicalUrl: 'https://www.ign.com/articles/example',
      trustTier: 80,
      hasPhoto: true,
    });
    expect(result.lane).toBe(lane);
    expect(result.reason).toBeTruthy();
    if (lane !== 'reject') expect(result.score).toBeGreaterThan(50);
  });
  it('trailers require video and real signals only raise score', () => {
    const base = classifyEditorial({ title: cases[0]![0], excerpt: cases[0]![1] });
    const rich = classifyEditorial({
      title: cases[0]![0],
      excerpt: cases[0]![1],
      trustTier: 95,
      hasPhoto: true,
      coverageSources: 2,
      publishedAtMs: 0,
      nowMs: 3600_000,
    });
    expect(base.requiresVideo).toBe(true);
    expect(rich.lane).toBe(base.lane);
    expect(rich.score).toBeGreaterThan(base.score);
  });
  it('geek culture is bounded per pass, gaming fills unused slots', () => {
    const candidates = [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `g${i}`,
        sourceId: `s${i}`,
        trustTier: 80,
        publishedAtMs: i,
        lane: 'core_gaming',
        score: 80,
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `x${i}`,
        sourceId: `x${i}`,
        trustTier: 80,
        publishedAtMs: i,
        lane: 'geek_culture',
        score: 99,
      })),
    ];
    const selected = selectTopCandidates({ candidates, limit: 10 });
    expect(selected).toHaveLength(10);
    expect(selected.filter((c) => c.lane === 'geek_culture')).toHaveLength(2);
    expect(selectTopCandidates({ candidates, limit: 1 })[0]?.lane).toBe('core_gaming');
  });
});
