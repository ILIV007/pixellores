import { describe, expect, it } from 'vitest';
import {
  renderEditorialPostCaption,
  renderEditorialPostText,
} from '../../src/domain/admin-post/editorial-post-render';
import { parseTehranLocalMinute, tehranTimeHHMM } from '../../src/shared/time/tehran-day';
import { isInPublishWindow } from '../../src/domain/publishing/publishing-settings';

const doc = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    headlineFa: 'خبر تازه بازی',
    summaryFa:
      'جزئیات تازهٔ بازی منتشر شد و سازندگان از مراحل تازه گفتند. پایان داستان در این بخش لو می‌رود.\nپ.ن: واکنش ادمین اینجاست.',
    spoilerSentence: 'پایان داستان در این بخش لو می‌رود.',
    verdict: 'حرف آخر درباره پایان بازی است.',
    modelClaims: [{ text: 'فکت' }],
    sourceReport: { sourceName: 'IGN', excerptText: 'spoiler: the ending is discussed' },
    ...o,
  });

describe('Phase 80 spoiler entity + Tehran schedule time', () => {
  it('Phase 88: only the isolated beat hidden, everything else visible', () => {
    const r = renderEditorialPostText(doc());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text).toContain('⚠️ اسپویلر |');
    const spoilers = r.envelope.entities.filter((e) => e.type === 'spoiler');
    expect(spoilers).toHaveLength(1);
    const hidden = spoilers.map((e) => r.text.slice(e.offset, e.offset + e.length));
    expect(hidden).toEqual(['پایان داستان در این بخش لو می‌رود.']);
    expect(hidden.join('\n')).not.toContain('حرف آخر');
    expect(hidden.join('\n')).not.toContain('پ.ن:');
    expect(hidden.join('\n')).not.toContain('اسپویلر');
    expect(hidden.join('\n')).not.toContain('@pixellores');
  });

  it('non-spoiler post has no spoiler entity; caption trim keeps body hidden', () => {
    const plain = renderEditorialPostText(
      doc({
        summaryFa: 'جزئیات تازه بازی منتشر شد.',
        verdict: undefined,
        sourceReport: { sourceName: 'IGN', excerptText: 'a release date' },
      }),
    );
    expect(plain.ok && plain.envelope.entities.some((e) => e.type === 'spoiler')).toBe(false);
    const long = renderEditorialPostCaption(
      doc({
        summaryFa:
          'خبر تازه منتشر شد. ' +
          'پایان داستان در این جمله لو می‌رود و ادامه دارد. '.repeat(3) +
          'جزئیات دیگر بازی هم منتشر شد و سازندگان گفتند. '.repeat(30),
        spoilerSentence: 'پایان داستان در این جمله لو می‌رود و ادامه دارد.',
        verdict: undefined,
      }),
    );
    expect(long.ok).toBe(true);
    if (!long.ok) return;
    expect(long.trimmed).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(1024);
    const spoiler = long.envelope.entities.find((e) => e.type === 'spoiler');
    expect(spoiler).toBeDefined();
    expect(spoiler!.offset + spoiler!.length).toBeLessThanOrEqual(long.text.length);
    expect(long.text.slice(spoiler!.offset, spoiler!.offset + spoiler!.length)).toContain(
      'پایان داستان',
    );
  });

  it('Tehran wall clock: fixed +03:30, rollover rejected, quiet window', () => {
    const noon = parseTehranLocalMinute('2023-11-15T12:00')!;
    expect(tehranTimeHHMM(noon)).toBe('12:00');
    expect(new Date(noon).toISOString()).toBe('2023-11-15T08:30:00.000Z');
    expect(isInPublishWindow(noon)).toBe(true);
    expect(isInPublishWindow(parseTehranLocalMinute('2023-11-16T03:00')!)).toBe(false);
    expect(isInPublishWindow(parseTehranLocalMinute('2023-11-16T01:59')!)).toBe(true);
    expect(isInPublishWindow(parseTehranLocalMinute('2023-11-16T02:00')!)).toBe(false);
    expect(isInPublishWindow(parseTehranLocalMinute('2023-11-16T07:00')!)).toBe(true);
    expect(parseTehranLocalMinute('2023-02-31T12:00')).toBeNull();
    expect(parseTehranLocalMinute('2023-11-15 12:00')).toBeNull();
    expect(parseTehranLocalMinute('')).toBeNull();
  });
});
