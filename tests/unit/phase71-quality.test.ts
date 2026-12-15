import { describe, expect, it } from 'vitest';
import { isVerbatimCredibleQuote } from '../../src/domain/editorial/quote-credibility';
import { sameStoryEvent } from '../../src/domain/editorial/near-dup';
import { extractSourceGamePageUrl } from '../../src/domain/game-links/game-page-links';
import { checkRewriteSpelling, resolveCategoryEmoji } from '../../src/domain/ai/rewrite-guard';
import { pickCloserShape } from '../../src/domain/ai/rewrite-prompt';
import { classifyEditorial } from '../../src/domain/publishing/topic-filter';
import {
  isolateLatinSpan,
  renderEditorialPostText,
} from '../../src/domain/admin-post/editorial-post-render';
import { firstUnwitnessedNumberClaim } from '../../src/application/editorial/prepare-draft-handler';

const doc = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    headlineFa: 'خبر تازه GTA 6',
    summaryFa: 'GTA VI\nبازی Grand Theft Auto 6 و جی‌تی‌ای با 47 درصد رشد آمد و جزئیات تازه دارد.',
    gameName: 'GTA VI',
    gamePageUrl: 'https://store.steampowered.com/app/1',
    figures: [
      { label: 'رشد', value: '47%', significance: 'headline' },
      { label: 'برترین', value: 'برترین بازی', significance: 'headline' },
      { label: 'فروش', value: '32.5M', significance: 'headline' },
    ],
    modelClaims: [{ text: 'فکت' }],
    sourceReport: { sourceName: 'IGN', excerptText: 'spoiler: the ending is discussed' },
    ...o,
  });

describe('Phase 71 Soul/grounding quality', () => {
  it('quote: verbatim+named+speech only; rumor and reporter prose dropped', () => {
    expect(
      isVerbatimCredibleQuote(
        { text: 'We are proud of this game', attribution: 'Sam Houser' },
        'Sam Houser said, "We are proud of this game."',
      ),
    ).toBe(true);
    expect(
      isVerbatimCredibleQuote(
        { text: 'The console launches soon', attribution: 'Sony' },
        'A rumor claims Sony said "The console launches soon."',
      ),
    ).toBe(false);
    expect(
      isVerbatimCredibleQuote(
        { text: 'Feige plans the next phase carefully', attribution: 'Kevin Feige' },
        'Kevin Feige plans the next phase carefully, the reporter wrote.',
      ),
    ).toBe(false);
    expect(
      isVerbatimCredibleQuote(
        { text: 'Something big is coming', attribution: 'an insider' },
        'An insider said "Something big is coming."',
      ),
    ).toBe(false);
  });
  it('story entity+event: Ananta/Ghost repeats merge, different events do not', () => {
    expect(
      sameStoryEvent(
        'Ananta gets a new gameplay trailer',
        'Watch the Ananta trailer from the showcase',
      ),
    ).toBe(true);
    expect(
      sameStoryEvent(
        'Ghost of Tsushima anime trailer revealed',
        'Ghost of Tsushima anime gets trailer',
      ),
    ).toBe(true);
    expect(sameStoryEvent('Ananta trailer released', 'Ananta studio layoffs announced')).toBe(
      false,
    );
    expect(
      sameStoryEvent('Frostrail launches in Early Access', 'Shadowstone launches in Early Access'),
    ).toBe(false);
  });
  it('Persian guards, formulaic closer, siren, closer distribution', () => {
    for (const bad of ['رالف فULTON', 'می‌آاد', 'یادآوردی', 'کدم یکی', 'باید دید چه می‌شود'])
      expect(
        checkRewriteSpelling({ headlineFa: 'تیتر', summaryFa: bad, verdictFa: 'پایان' }).ok,
      ).toBe(false);
    expect(resolveCategoryEmoji('🚨', 'تریلر تازه معرفی شد')).toBe('🔵');
    expect(resolveCategoryEmoji('🚨', 'استودیو تعطیل شد')).toBe('🚨');
    const shapes = new Set(Array.from({ length: 100 }, (_, i) => pickCloserShape(`draft-${i}`)));
    expect(shapes.size).toBe(5);
  });
  it('render: spoiler, one name, no standalone/repeated figures, source link, bidi', () => {
    const r = renderEditorialPostText(doc());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Phase 88: an excerpt spoiler word alone never labels or blurs.
    expect(r.text).not.toContain('⚠️ اسپویلر');
    expect(r.text).not.toContain('GTA 6');
    expect(r.text).not.toContain('جی‌تی‌ای');
    expect(r.text).not.toContain('برترین بازی:');
    expect(r.text.split('47').length - 1).toBe(1);
    // Phase 89: a sales figure on a non-stat title is incidental (msg 121).
    expect(r.text).not.toContain('32.5M');
    expect(r.envelope.entities.some((e) => e.type === 'text_link')).toBe(true);
    expect(isolateLatinSpan('بازی Ghost of Tsushima: Legends آمد')).toContain(
      '\u2066Ghost of Tsushima: Legends\u2069',
    );
    expect(isolateLatinSpan('بازی Ratchet & Clank آمد')).toContain('\u2066Ratchet & Clank\u2069');
  });
  it('guide/dangerous leak rejected; link only source allowlisted; heavy fact-check', () => {
    expect(classifyEditorial({ title: 'GTA 6 guide: how to get rich' }).lane).toBe('reject');
    expect(
      classifyEditorial({ title: 'Full game leaked online', excerpt: 'the full game leaked' }).lane,
    ).toBe('reject');
    expect(
      extractSourceGamePageUrl(
        'see https://evil.example/x and https://store.steampowered.com/app/9.',
      ),
    ).toBe('https://store.steampowered.com/app/9');
    const heavy = firstUnwitnessedNumberClaim({ claims: [] } as never, [
      { text: 'شکایت سهامدار و افت 47% ثبت شد' },
    ]);
    expect(heavy?.tokens).toContain('47');
  });
});
