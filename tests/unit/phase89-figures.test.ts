import { describe, expect, it } from 'vitest';
import {
  renderEditorialPostCaption,
  renderEditorialPostText,
} from '../../src/domain/admin-post/editorial-post-render';

/**
 * Phase 89 (live album 120–123, msg 121): a GTA 6 jewelry-heist story
 * whose draft marked an incidental final-sentence sales line — absent
 * from the rewrite — `significance:'headline', main:true`, label
 * «فروش 60 میلیون نسخه», value «60 میلیون». The old render trusted the
 * marker and printed the number twice, huge, mid-post. The scheduler
 * re-renders the stored document at send (text and caption), so these
 * render cases are also the pre-send recheck for old queued drafts.
 */
const doc = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    headlineFa: 'سرقت جواهرفروشی GTA 6 لو رفت؛ جزئیات مأموریت تازه',
    summaryFa:
      'مأموریت تازه بازیکن را وسط یک سرقت برنامه‌ریزی‌شده می‌گذارد و راه‌های فرار چندگانه دارد. پلیس زود می‌رسد و انتخاب مسیر، پایان کار را عوض می‌کند.',
    verdict: 'همین یک مأموریت نشان می‌دهد شهر چقدر زنده طراحی شده.',
    gameName: 'GTA 6',
    modelClaims: [{ text: 'سرقت جواهرفروشی با راه‌های فرار چندگانه' }],
    figures: [
      { label: 'فروش 60 میلیون نسخه', value: '60 میلیون', significance: 'headline', main: true },
    ],
    ...o,
  });

const text = (json: string): string => {
  const r = renderEditorialPostText(json);
  expect(r.ok).toBe(true);
  return r.ok ? r.text : '';
};

describe('phase89 figures guard', () => {
  it('msg 121: incidental sales figure on a heist story never renders, post intact', () => {
    // جواهرفروشی contains فروش — a substring cue would re-earn the bug.
    for (const out of [
      text(doc()),
      (() => {
        const c = renderEditorialPostCaption(doc());
        expect(c.ok).toBe(true);
        return c.ok ? c.envelope.text : '';
      })(),
    ]) {
      expect(out).not.toContain('60');
      expect(out).not.toContain('میلیون');
      expect(out).toContain('سرقت جواهرفروشی');
      expect(out).toContain('همین یک مأموریت');
      expect(out).toContain('👾 @pixellores');
    }
  });

  it('number-led story keeps its block; the game name number is not a repetition', () => {
    const out = text(
      doc({
        headlineFa: 'GTA 6 رکورد فروش هفته اول را شکست',
        summaryFa:
          'فروش بازی در هفته اول از همه پیش‌بینی‌ها جلو زد و صف پیش‌خرید هم زود خالی شد. ناشر هنوز عدد رسمی بعدی را اعلام نکرده.',
        figures: [
          { label: 'فروش هفته اول', value: '6 میلیون', significance: 'headline', main: true },
          { label: 'پیش‌خرید', value: '2M', significance: 'headline' },
        ],
      }),
    );
    expect(out).toContain('فروش هفته اول:');
    expect(out).toContain('6 میلیون');
    expect(out).toContain('2M');
  });

  it('label-value repetition is stripped from the label, number once', () => {
    const out = text(
      doc({
        headlineFa: 'فروش بازی نمونه در هفته اول رکورد زد',
        summaryFa: 'فروش هفته اول از پیش‌بینی ناشر جلو زد و فروشگاه‌ها موجودی تازه خواستند.',
        gameName: 'Sample Game',
        figures: [
          {
            label: 'فروش 60 میلیون نسخه',
            value: '60 میلیون',
            significance: 'headline',
            main: true,
          },
        ],
      }),
    );
    expect(out).toContain('فروش نسخه:');
    expect(out.split('60').length - 1).toBe(1);
  });

  it('normalized repetition: Persian digits, units, verdict, percent, duplicate figures', () => {
    const sales = {
      headlineFa: 'فروش بازی نمونه رکورد تازه ثبت کرد',
      gameName: 'Sample Game',
    };
    // ۶۰ میلیون in the figure == 60,000,000 already in the body.
    expect(
      text(
        doc({
          ...sales,
          summaryFa: 'فروش بازی به 60,000,000 نسخه رسید و رکورد قبلی را کنار زد.',
          figures: [{ label: 'فروش', value: '۶۰ میلیون', significance: 'headline', main: true }],
        }),
      ),
    ).not.toContain('فروش:');
    // A number only in the verdict still counts as stated.
    expect(
      text(
        doc({
          ...sales,
          summaryFa: 'فروش بازی از پیش‌بینی‌ها جلو زد و رکورد قبلی را کنار زد.',
          verdict: 'عدد 5 میلیون تازه شروع ماجراست.',
          figures: [{ label: 'فروش', value: '5M', significance: 'headline', main: true }],
        }),
      ),
    ).not.toContain('5M');
    // 47 درصد == 47%; and the same figure twice renders once.
    const out = text(
      doc({
        ...sales,
        summaryFa: 'فروش بازی 47 درصد رشد کرد و رکورد قبلی را کنار زد.',
        figures: [
          { label: 'رشد فروش', value: '47%', significance: 'headline' },
          { label: 'فروش', value: '3 میلیون', significance: 'headline', main: true },
          { label: 'نسخه‌های فروخته‌شده', value: '3,000,000', significance: 'headline' },
        ],
      }),
    );
    expect(out).not.toContain('47%');
    expect(out).toContain('3 میلیون');
    expect(out).not.toContain('3,000,000');
  });

  it('incidental zoom and a mismatched family earn no block', () => {
    const out = text(
      doc({
        headlineFa: 'فروش بازی نمونه از پیش‌بینی‌ها جلو زد',
        summaryFa: 'فروش هفته اول قوی بود و ناشر از ادامه پشتیبانی گفت.',
        gameName: 'Sample Game',
        figures: [
          { label: 'زوم دوربین', value: '10x', significance: 'headline' },
          { label: 'بازیکنان همزمان', value: '900 هزار', significance: 'headline' },
          { label: 'قیمت', value: '$70', significance: 'headline' },
        ],
      }),
    );
    expect(out).not.toContain('10x');
    expect(out).not.toContain('900');
    expect(out).not.toContain('$70');
  });

  it('old queued draft: bad figure sanitized pre-send, trailer/verdict/postscript kept', () => {
    const queued = doc({
      summaryFa:
        'مأموریت تازه بازیکن را وسط یک سرقت برنامه‌ریزی‌شده می‌گذارد و راه‌های فرار چندگانه دارد. پ.ن: ویدیو را تا آخر ببینید.',
      trailerLinkUrl: 'https://www.youtube.com/watch?v=abcDEF123_-',
    });
    const caption = renderEditorialPostCaption(queued);
    expect(caption.ok).toBe(true);
    if (!caption.ok) return;
    expect(caption.envelope.text).not.toContain('60');
    expect(caption.envelope.text).toContain('🎬 تماشای ویدیو');
    expect(caption.envelope.text).toContain('همین یک مأموریت');
    expect(caption.envelope.text).toContain('پ.ن: ویدیو را تا آخر ببینید.');
    expect(
      caption.envelope.entities.some(
        (e) => e.type === 'text_link' && e.url === 'https://www.youtube.com/watch?v=abcDEF123_-',
      ),
    ).toBe(true);
  });
});
