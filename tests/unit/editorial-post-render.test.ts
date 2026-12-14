import { describe, expect, it } from 'vitest';
import {
  EDITORIAL_POST_LABELS,
  foldDigitsToLatin,
  isolateLatinSpan,
  renderEditorialPostCaption,
  renderEditorialPostText,
} from '../../src/domain/admin-post/editorial-post-render';
import { readRichTextEnvelope } from '../../src/domain/telegram/rich-text-envelope';

/**
 * R1.22 Phase A — the v3 editorial→post render contract (ADR-0071):
 * the owner-approved msg-16 form — bold emoji title, body, real-quote
 * blockquote, ONE figures block (each figure exactly once, Latin digits
 * only, main figure bold+mono), an unlabeled verdict, and the house
 * footer — with NO trust label, NO ⏺ separator, NO unverified line,
 * NO 'حرف آخر:' label, and NO source line.
 *
 * ADR-0086 §1 (owner order 2026-11-28): NO standalone game-name line
 * at all — the stored `gameName` is validated but never rendered, and
 * the Latin-alias fallback (`readLatinGameAlias`) is deleted. The
 * title block is the bold title ONLY.
 */

const LRI = '\u2066';
const PDI = '\u2069';

const HEADLINE = 'فروش خیره‌کننده در روز نخست';
const SUMMARY =
  'بالاخره اومد و از همون روز اول رکوردها رو جابه‌جا کرد — بزرگ‌ترین لانچ تاریخ سرگرمی.';
const GAME_NAME = 'Grand Theft Auto VI';
const GAME_URL = 'https://www.rockstargames.com/VI';
const QUOTE_TEXT =
  'It is with immense gratitude that we enter a new chapter of Rockstar Games with the release of Grand Theft Auto VI.';
const QUOTE_ATTRIBUTION = 'Sam Houser';
const VERDICT = 'این تازه شروعشه — عددهای هفتهٔ اول رو هم دنبال می‌کنیم.';

/** The GTA v3 document — the stored shape behind the live msg-16 example. */
function gtaDocumentJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    headlineFa: HEADLINE,
    summaryFa: SUMMARY,
    soulForm: { categoryEmoji: '🏆', trustLabel: '#تأییدشده' },
    gameName: GAME_NAME,
    gamePageUrl: GAME_URL,
    quote: { text: QUOTE_TEXT, attribution: QUOTE_ATTRIBUTION },
    figures: [
      { label: 'فروش روز اول', value: '$3.79B', main: true, significance: 'headline' },
      { label: 'پیش‌خرید', value: '32.5M', significance: 'headline' },
    ],
    verdict: VERDICT,
    modelClaims: [{ text: 'فروش ۳٫۷۹ میلیارد دلار و ۳۲٫۵ میلیون نسخه بود.', status: 'unverified' }],
    sourceReport: {
      sourceItemId: 'item-1',
      sourceName: 'Gematsu',
      stance: 'mentions',
      // Phase 76: the quote must be verbatim in the stored evidence.
      excerptText: `Sam Houser said, "${QUOTE_TEXT}" Sam Houser added, "A landmark release."`,
      truncated: false,
    },
    ...overrides,
  });
}

/** The exact v3 text for the GTA document (LRI/PDI written out). */
const GTA_TITLE_LINE = `🏆 ${HEADLINE}`;
const GTA_QUOTE_BLOCK = `«${LRI}${QUOTE_TEXT}${PDI}»\n— ${LRI}${QUOTE_ATTRIBUTION}${PDI}`;
const GTA_FIGURES_BLOCK = `فروش روز اول: ${LRI}$3.79B${PDI}\nپیش‌خرید: ${LRI}32.5M${PDI}`;
// ADR-0086 §1: NO game-name line — the title block is the title only.
// The game name survives exactly ONCE in the whole post: inside the
// quote text itself («...release of Grand Theft Auto VI.»).
const GTA_EXPECTED_TEXT = [
  GTA_TITLE_LINE,
  SUMMARY,
  GTA_QUOTE_BLOCK,
  GTA_FIGURES_BLOCK,
  VERDICT,
  EDITORIAL_POST_LABELS.footer,
].join('\n\n');

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('v3 — renderEditorialPostText reproduces the approved msg-16 form', () => {
  it('renders the full GTA form byte-for-byte: title only, body, quote, figures, verdict, footer', () => {
    const outcome = renderEditorialPostText(gtaDocumentJson());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(GTA_EXPECTED_TEXT);
    expect(outcome.envelope.kind).toBe('text');
    expect(outcome.envelope.text).toBe(outcome.text);

    // Title bold over exactly the title line (ADR-0086 §1: no
    // game-name line — the title block IS the title).
    const titleLen = GTA_TITLE_LINE.length;
    expect(outcome.envelope.entities).toContainEqual({
      type: 'bold',
      offset: 0,
      length: titleLen,
    });
    // The game name appears exactly ONCE in the whole post — inside
    // the quote text — never as a standalone line, never italic,
    // never a link (the stored gamePageUrl is validated, never
    // rendered).
    expect(countOccurrences(outcome.text, GAME_NAME)).toBe(1);
    expect(outcome.text).not.toContain(`${LRI}${GAME_NAME}${PDI}\n`);
    expect(outcome.envelope.entities.some((entity) => entity.type === 'italic')).toBe(false);
    expect(outcome.envelope.entities.some((entity) => entity.type === 'text_link')).toBe(false);

    // Quote blockquote over the whole quote block (attribution on its own
    // line INSIDE it); figures: main line bold with the mono value inside,
    // second figure mono only; footer blockquote.
    const quoteOffset = outcome.text.indexOf('«');
    expect(outcome.envelope.entities).toContainEqual({
      type: 'blockquote',
      offset: quoteOffset,
      length: GTA_QUOTE_BLOCK.length,
    });
    const fig1Offset = outcome.text.indexOf('فروش روز اول:');
    const fig1Line = `فروش روز اول: ${LRI}$3.79B${PDI}`;
    expect(outcome.envelope.entities).toContainEqual({
      type: 'bold',
      offset: fig1Offset,
      length: fig1Line.length,
    });
    expect(outcome.envelope.entities).toContainEqual({
      type: 'code',
      offset: outcome.text.indexOf('$3.79B'),
      length: '$3.79B'.length,
    });
    expect(outcome.envelope.entities).toContainEqual({
      type: 'code',
      offset: outcome.text.indexOf('32.5M'),
      length: '32.5M'.length,
    });
    expect(outcome.envelope.entities).toContainEqual({
      type: 'blockquote',
      offset: outcome.text.length - EDITORIAL_POST_LABELS.footer.length,
      length: EDITORIAL_POST_LABELS.footer.length,
    });
  });

  it('never repeats a figure: each value appears exactly once, in the figures block', () => {
    const outcome = renderEditorialPostText(gtaDocumentJson());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(countOccurrences(outcome.text, '$3.79B')).toBe(1);
    expect(countOccurrences(outcome.text, '32.5M')).toBe(1);
    // The body carries no figure at all: the only '32.5' in the post is the figure itself.
    expect(outcome.text.split('32.5').length - 1).toBe(1);
  });

  it('renders Latin digits only — Persian/Arabic digits fold at render time, never stored', () => {
    const outcome = renderEditorialPostText(gtaDocumentJson());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).not.toMatch(/[۰-۹٠-٩]/);
    expect(outcome.text).not.toContain('۳٫۷۹');
    // The stored document is untouched: the source JSON still has them.
    expect(gtaDocumentJson()).toContain('۳٫۷۹');
  });

  it('never renders the trust label, the ⏺ separator, the unverified line, the حرف آخر label, or a source line', () => {
    const outcome = renderEditorialPostText(gtaDocumentJson());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).not.toContain('#تأییدشده');
    expect(outcome.text).not.toContain('تأییدشده');
    expect(outcome.text).not.toContain('⏺');
    expect(outcome.text).not.toContain('وضعیت:');
    expect(outcome.text).not.toContain('unverified');
    expect(outcome.text).not.toContain('حرف آخر');
    expect(outcome.text).not.toContain('Gematsu');
    expect(outcome.text).not.toContain('منبع');
    // The emojis stay: category emoji in the title, house footer emoji.
    expect(outcome.text).toContain('🏆');
    expect(outcome.text).toContain('👾 @pixellores');
    expect(outcome.text.endsWith(EDITORIAL_POST_LABELS.footer)).toBe(true);
  });

  it('is deterministic and round-trips through the defensive envelope reader unchanged', () => {
    const first = renderEditorialPostText(gtaDocumentJson());
    const second = renderEditorialPostText(gtaDocumentJson());
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const serialized = JSON.stringify({
      schemaVersion: first.envelope.schemaVersion,
      kind: first.envelope.kind,
      text: first.envelope.text,
      entities: first.envelope.entities,
    });
    const read = readRichTextEnvelope(serialized);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.envelope.text).toBe(first.text);
      expect(read.envelope.entities).toEqual(first.envelope.entities);
    }
  });

  it('renders NO figures block when the document carries no figures, even when its claims carry numbers (ADR-0080: the derivation is deleted)', () => {
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'فروش خیره‌کننده در روز نخست',
        summaryFa: 'بالاخره اومد و رکوردها رو جابه‌جا کرد.',
        soulForm: { categoryEmoji: '🏆', trustLabel: '#گزارش‌شده' },
        modelClaims: [
          { text: 'فروش روز اول ۳٫۷۹ میلیارد دلار بود.', status: 'unverified' },
          { text: 'پیش‌خرید ۳۲٫۵ میلیون نسخه بود.', status: 'unverified' },
        ],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The claim numbers stay in the claims only — they are NOT a block,
    // and the body carries none either: no figure value appears at all.
    expect(outcome.text).not.toContain('$3.79B');
    expect(outcome.text).not.toContain('32.5M');
    expect(outcome.text).not.toContain('فروش روز اول:');
    expect(outcome.text).toBe(
      [
        '🏆 فروش خیره‌کننده در روز نخست',
        'بالاخره اومد و رکوردها رو جابه‌جا کرد.',
        EDITORIAL_POST_LABELS.footer,
      ].join('\n\n'),
    );
  });

  it('renders the figures block for model-authored figures marked significance headline', () => {
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'فروش خیره‌کننده در روز نخست',
        summaryFa: 'بالاخره اومد و رکوردها رو جابه‌جا کرد.',
        figures: [
          { label: 'فروش روز اول', value: '$3.79B', main: true, significance: 'headline' },
          { label: 'پیش‌خرید', value: '32.5M', significance: 'headline' },
        ],
        modelClaims: [{ text: 'فروش ۳٫۷۹ میلیارد دلار بود.', status: 'unverified' }],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toContain(`فروش روز اول: ${LRI}$3.79B${PDI}`);
    expect(outcome.text).toContain(`پیش‌خرید: ${LRI}32.5M${PDI}`);
    const figOffset = outcome.text.indexOf('فروش روز اول:');
    expect(outcome.envelope.entities).toContainEqual({
      type: 'bold',
      offset: figOffset,
      length: `فروش روز اول: ${LRI}$3.79B${PDI}`.length,
    });
    expect(outcome.envelope.entities).toContainEqual({
      type: 'code',
      offset: outcome.text.indexOf('$3.79B'),
      length: 6,
    });
  });

  it('renders NO figures block for context-marked or unmarked figures (fail-closed toward no block)', () => {
    const document = (figures: unknown): string =>
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'فروش خیره‌کننده در روز نخست',
        summaryFa: 'بالاخره اومد و رکوردها رو جابه‌جا کرد.',
        figures,
        modelClaims: [{ text: 'فروش ۳٫۷۹ میلیارد دلار بود.', status: 'unverified' }],
      });
    for (const figures of [
      [{ label: 'فروش روز اول', value: '$3.79B', main: true, significance: 'context' }],
      [{ label: 'فروش روز اول', value: '$3.79B', main: true }],
      [
        { label: 'فروش روز اول', value: '$3.79B', main: true, significance: 'context' },
        { label: 'پیش‌خرید', value: '32.5M', significance: 'context' },
      ],
    ]) {
      const outcome = renderEditorialPostText(document(figures));
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) continue;
      expect(outcome.text).not.toContain('$3.79B');
      expect(outcome.text).not.toContain('32.5M');
      expect(outcome.text).not.toContain('فروش روز اول:');
    }
  });

  it('renders ONLY the headline figure when a document mixes headline and context figures', () => {
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'فروش خیره‌کننده در روز نخست',
        summaryFa: 'بالاخره اومد و رکوردها رو جابه‌جا کرد.',
        figures: [
          { label: 'فروش روز اول', value: '$3.79B', main: true, significance: 'headline' },
          { label: 'قیمت', value: '$70', significance: 'context' },
        ],
        modelClaims: [{ text: 'فروش ۳٫۷۹ میلیارد دلار بود.', status: 'unverified' }],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toContain(`فروش روز اول: ${LRI}$3.79B${PDI}`);
    expect(outcome.text).not.toContain('$70');
    expect(outcome.text).not.toContain('قیمت:');
  });

  it('renders no figures block (and no invented content) when no claim carries a number', () => {
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'به‌روزرسانی بزرگ بازی نمونه منتشر شد',
        summaryFa: 'استودیوی نمونه از انتشار به‌روزرسانی بزرگ خبر داد.',
        modelClaims: [
          { text: 'به‌روزرسانی با بخش داستانی تازه در دسترس است.', status: 'unverified' },
        ],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(
      [
        'به‌روزرسانی بزرگ بازی نمونه منتشر شد',
        'استودیوی نمونه از انتشار به‌روزرسانی بزرگ خبر داد.',
        EDITORIAL_POST_LABELS.footer,
      ].join('\n\n'),
    );
  });

  it('ADR-0086 §1: never renders a game-name line from the mentions report — the Latin-alias fallback is deleted', () => {
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: HEADLINE,
        summaryFa: SUMMARY,
        entityMentions: {
          mentionsVersion: 1,
          matched: [
            { normalizedAlias: 'GTA VI', entityId: 'e-1' },
            { normalizedAlias: 'Grand Theft Auto VI', entityId: 'e-2' },
            { normalizedAlias: 'جی‌تی‌ای', entityId: 'e-3' },
          ],
        },
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).not.toContain('Grand Theft Auto VI');
    expect(outcome.text).not.toContain('GTA VI');
    expect(outcome.text).not.toContain('جی‌تی‌ای');
    expect(outcome.text).toBe([HEADLINE, SUMMARY, EDITORIAL_POST_LABELS.footer].join('\n\n'));
  });

  it('ADR-0086 §1: renders no game-name line whether or not a game-page URL is stored (the URL is validated, never rendered)', () => {
    const outcome = renderEditorialPostText(gtaDocumentJson({ gamePageUrl: undefined }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(GTA_EXPECTED_TEXT);
    expect(outcome.envelope.entities.some((entity) => entity.type === 'text_link')).toBe(false);
    expect(outcome.envelope.entities.some((entity) => entity.type === 'italic')).toBe(false);
  });

  it('ADR-0086 §6: never renders a quote whose attribution is not a credible NAMED source — the toaster quote is dropped, never rendered', () => {
    const outcome = renderEditorialPostText(
      gtaDocumentJson({
        quote: { text: 'I love this toaster', attribution: 'the most-upvoted review' },
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).not.toContain('I love this toaster');
    expect(outcome.text).not.toContain('most-upvoted');
    expect(outcome.text).not.toContain('«');
    // Everything else renders: the dropped quote leaves no hole.
    expect(outcome.text).toContain(SUMMARY);
    expect(outcome.text).toContain('$3.79B');
    expect(outcome.text).toContain(VERDICT);
  });

  it('ADR-0086 §6: a quote from a credible NAMED source still renders — the drop is attribution-shaped, not quote-shaped', () => {
    const outcome = renderEditorialPostText(
      gtaDocumentJson({
        quote: { text: 'A landmark release.', attribution: 'Sam Houser' },
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toContain('A landmark release.');
    expect(outcome.text).toContain('Sam Houser');
  });

  it('renders no quote block and no verdict when the document carries neither (never invented)', () => {
    const outcome = renderEditorialPostText(
      gtaDocumentJson({ quote: undefined, verdict: undefined, figures: undefined }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).not.toContain('«');
    expect(outcome.text).not.toContain(VERDICT);
  });

  it('uses expandable_blockquote for a long quote', () => {
    const longQuote =
      'It is with immense gratitude that we enter a new chapter of Rockstar Games with the release of Grand Theft Auto VI. '.repeat(
        3,
      );
    const outcome = renderEditorialPostText(
      gtaDocumentJson({ quote: { text: longQuote, attribution: QUOTE_ATTRIBUTION } }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(
      outcome.envelope.entities.some((entity) => entity.type === 'expandable_blockquote'),
    ).toBe(true);
    expect(outcome.envelope.entities.some((entity) => entity.type === 'blockquote')).toBe(true); // footer
  });

  it('drops a quote without attribution (ADR-0086 §6: no named source = no quote)', () => {
    const outcome = renderEditorialPostText(gtaDocumentJson({ quote: { text: QUOTE_TEXT } }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // An attribution-less quote names nobody, so it is NOT credible —
    // the post ships with NO quote at all, not a bare blockquote.
    expect(outcome.text).not.toContain(QUOTE_TEXT);
    expect(outcome.text).not.toContain('«');
  });

  it('renders a prompt-v1 document (no soulForm) with a plain headline and no emoji', () => {
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: HEADLINE,
        summaryFa: SUMMARY,
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe([HEADLINE, SUMMARY, EDITORIAL_POST_LABELS.footer].join('\n\n'));
    expect(outcome.envelope.entities).toContainEqual({
      type: 'bold',
      offset: 0,
      length: HEADLINE.length,
    });
  });

  it('folds Persian digits and isolates Latin runs inside Persian text', () => {
    expect(foldDigitsToLatin('۳٫۷۹ میلیارد و ۳۲٫۵ میلیون')).toBe('3.79 میلیارد و 32.5 میلیون');
    expect(isolateLatinSpan('بازی GTA VI منتشر شد')).toBe(`بازی ${LRI}GTA VI${PDI} منتشر شد`);
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: 'فروش ۳٫۷۹ میلیارد دلاری در روز نخست',
        summaryFa: 'بازی GTA VI منتشر شد.',
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toContain(`فروش ${LRI}3.79${PDI} میلیارد دلاری در روز نخست`);
    expect(outcome.text).toContain(`بازی ${LRI}GTA VI${PDI} منتشر شد.`);
    expect(outcome.text).not.toMatch(/[۰-۹٠-٩]/);
  });

  it('Phase 66 — a multi-word Latin name takes ONE isolation pair, so it cannot flip', () => {
    // Per-word isolation rendered "GTA VI" as "VI GTA" in the channel.
    expect(isolateLatinSpan('بازی‌های تازه‌ای مثل Attack on Titan 3')).toBe(
      `بازی‌های تازه‌ای مثل ${LRI}Attack on Titan 3${PDI}`,
    );
    expect(isolateLatinSpan('بازی Professor Layton and the New World of Steam منتشر شد')).toBe(
      `بازی ${LRI}Professor Layton and the New World of Steam${PDI} منتشر شد`,
    );
    expect(isolateLatinSpan("تو مأموریت «Child's Play»")).toBe(
      `تو مأموریت «${LRI}Child's Play${PDI}»`,
    );
    // A figure with a leading $ still isolates whole; a single word is unchanged.
    expect(isolateLatinSpan('فروش $3.79B ثبت شد')).toBe(`فروش ${LRI}$3.79B${PDI} ثبت شد`);
    expect(isolateLatinSpan('بازی Everbloom منتشر شد')).toBe(`بازی ${LRI}Everbloom${PDI} منتشر شد`);
    // The pair never swallows the space before Persian text.
    expect(isolateLatinSpan('در GTA VI بازی کن')).toBe(`در ${LRI}GTA VI${PDI} بازی کن`);
  });

  it('accepts claims on their text alone: a non-unverified or missing status no longer fails the render', () => {
    const base = {
      schemaVersion: 1,
      headlineFa: HEADLINE,
      summaryFa: SUMMARY,
    };
    for (const modelClaims of [
      [{ text: 'ادعای آزمون.', status: 'verified' }],
      [{ text: 'ادعای آزمون.' }],
      [{ text: 'ادعای آزمون.', status: 'confirmed' }],
    ]) {
      const outcome = renderEditorialPostText(JSON.stringify({ ...base, modelClaims }));
      expect(outcome.ok).toBe(true);
    }
  });

  it('fails typed on malformed JSON / non-object / unsupported version', () => {
    expect(renderEditorialPostText('not json')).toEqual({
      ok: false,
      reason: 'malformed_json',
    });
    expect(renderEditorialPostText('[]')).toEqual({ ok: false, reason: 'malformed_document' });
    expect(
      renderEditorialPostText(JSON.stringify({ schemaVersion: 2, headlineFa: HEADLINE })),
    ).toEqual({ ok: false, reason: 'unsupported_version' });
  });

  it('fails typed on an empty/missing headline and wrong-typed core fields', () => {
    expect(renderEditorialPostText(JSON.stringify({ schemaVersion: 1 }))).toEqual({
      ok: false,
      reason: 'empty_headline',
    });
    expect(renderEditorialPostText(JSON.stringify({ schemaVersion: 1, headlineFa: '' }))).toEqual({
      ok: false,
      reason: 'empty_headline',
    });
    expect(renderEditorialPostText(JSON.stringify({ schemaVersion: 1, headlineFa: 42 }))).toEqual({
      ok: false,
      reason: 'malformed_document',
    });
    expect(
      renderEditorialPostText(
        JSON.stringify({ schemaVersion: 1, headlineFa: HEADLINE, summaryFa: 7 }),
      ),
    ).toEqual({ ok: false, reason: 'malformed_document' });
    expect(renderEditorialPostText(gtaDocumentJson({ sourceReport: 'not an object' }))).toEqual({
      ok: false,
      reason: 'malformed_document',
    });
  });

  it('fails typed on malformed claims (non-list, non-object, empty text) — but not on status', () => {
    expect(renderEditorialPostText(gtaDocumentJson({ modelClaims: [{ text: '' }] }))).toEqual({
      ok: false,
      reason: 'malformed_document',
    });
    expect(renderEditorialPostText(gtaDocumentJson({ modelClaims: 'not a list' }))).toEqual({
      ok: false,
      reason: 'malformed_document',
    });
  });

  it('fails typed on malformed v3 fields: bad emoji, two main figures, bad quote, bad game URL', () => {
    expect(
      renderEditorialPostText(
        gtaDocumentJson({ soulForm: { categoryEmoji: '💥', trustLabel: '#رسمی' } }),
      ),
    ).toEqual({ ok: false, reason: 'malformed_document' });
    expect(renderEditorialPostText(gtaDocumentJson({ soulForm: { categoryEmoji: '🏆' } }))).toEqual(
      { ok: false, reason: 'malformed_document' },
    );
    expect(
      renderEditorialPostText(
        gtaDocumentJson({
          figures: [
            { label: 'الف', value: '1', main: true },
            { label: 'ب', value: '2', main: true },
          ],
        }),
      ),
    ).toEqual({ ok: false, reason: 'malformed_document' });
    // ADR-0080: a significance marker outside 'headline' | 'context' is
    // malformed — never silently treated as headline.
    expect(
      renderEditorialPostText(
        gtaDocumentJson({
          figures: [{ label: 'الف', value: '1', main: true, significance: 'viral' }],
        }),
      ),
    ).toEqual({ ok: false, reason: 'malformed_document' });
    expect(renderEditorialPostText(gtaDocumentJson({ quote: { text: '' } }))).toEqual({
      ok: false,
      reason: 'malformed_document',
    });
    expect(
      renderEditorialPostText(gtaDocumentJson({ gamePageUrl: 'javascript:alert(1)' })),
    ).toEqual({ ok: false, reason: 'malformed_document' });
    expect(
      renderEditorialPostText(gtaDocumentJson({ gamePageUrl: 'https://example.com/VI' })),
    ).toEqual({
      ok: true,
      envelope: expect.anything(),
      text: expect.any(String),
    });
  });

  it('fails typed (no truncation) when the composed text exceeds the 4096-unit post limit', () => {
    const hugeSummary = 'خ'.repeat(4200);
    const outcome = renderEditorialPostText(
      JSON.stringify({ schemaVersion: 1, headlineFa: HEADLINE, summaryFa: hugeSummary }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('text_too_large');
  });
});

describe('Phase 65 order 7 — the پ.ن is the VERY LAST content line', () => {
  const POSTSCRIPT = 'پ.ن: نسخهٔ فیزیکی بازی هم همزمان عرضه شد.';
  const MID_SUMMARY = 'متن اول خبر. پ.ن: نکتهٔ وسطی. متن بعد ادامه دارد.';

  it('renders a trailing پ.ن AFTER the verdict, as the last content line before the footer (msg 35: the پ.ن sat in the middle, verdict after it)', () => {
    const outcome = renderEditorialPostText(
      gtaDocumentJson({ summaryFa: `${SUMMARY}\n${POSTSCRIPT}` }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(
      [
        GTA_TITLE_LINE,
        SUMMARY,
        GTA_QUOTE_BLOCK,
        GTA_FIGURES_BLOCK,
        VERDICT,
        POSTSCRIPT,
        EDITORIAL_POST_LABELS.footer,
      ].join('\n\n'),
    );
    // The پ.ن appears exactly once, and after the verdict — never in the body.
    expect(countOccurrences(outcome.text, 'پ.ن')).toBe(1);
    expect(outcome.text.indexOf(POSTSCRIPT)).toBeGreaterThan(outcome.text.indexOf(VERDICT));
  });

  it('splits an inline trailing «پ.ن: …» out of the body the same way', () => {
    const outcome = renderEditorialPostText(
      gtaDocumentJson({ summaryFa: `${SUMMARY} ${POSTSCRIPT}` }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(
      [
        GTA_TITLE_LINE,
        SUMMARY,
        GTA_QUOTE_BLOCK,
        GTA_FIGURES_BLOCK,
        VERDICT,
        POSTSCRIPT,
        EDITORIAL_POST_LABELS.footer,
      ].join('\n\n'),
    );
    expect(countOccurrences(outcome.text, 'پ.ن')).toBe(1);
  });

  it('renders a document without a پ.ن unchanged (no postscript block)', () => {
    const outcome = renderEditorialPostText(gtaDocumentJson());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(GTA_EXPECTED_TEXT);
    expect(outcome.text).not.toContain('پ.ن');
  });

  it('renders the پ.ن last (before the footer) when the document carries no verdict', () => {
    const outcome = renderEditorialPostText(
      gtaDocumentJson({ summaryFa: `${SUMMARY}\n${POSTSCRIPT}`, verdict: undefined }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(
      [
        GTA_TITLE_LINE,
        SUMMARY,
        GTA_QUOTE_BLOCK,
        GTA_FIGURES_BLOCK,
        POSTSCRIPT,
        EDITORIAL_POST_LABELS.footer,
      ].join('\n\n'),
    );
  });

  it('leaves a mid-summary «پ.ن» in the body', () => {
    const outcome = renderEditorialPostText(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: HEADLINE,
        summaryFa: MID_SUMMARY,
        verdict: VERDICT,
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe(
      [HEADLINE, MID_SUMMARY, VERDICT, EDITORIAL_POST_LABELS.footer].join('\n\n'),
    );
    // The mid-summary پ.ن sits inside the body, BEFORE the verdict.
    expect(outcome.text.indexOf('پ.ن')).toBeLessThan(outcome.text.indexOf(VERDICT));
  });
});

describe('v3 — renderEditorialPostCaption (photo send, 1024-unit cap)', () => {
  it('renders the same GTA form as a caption, untrimmed, when it fits', () => {
    const caption = renderEditorialPostCaption(gtaDocumentJson());
    const text = renderEditorialPostText(gtaDocumentJson());
    expect(caption.ok).toBe(true);
    expect(text.ok).toBe(true);
    if (!caption.ok || !text.ok) return;
    expect(caption.envelope.kind).toBe('caption');
    expect(caption.text).toBe(text.text);
    expect(caption.text.length).toBeLessThanOrEqual(1024);
    expect(caption.trimmed).toBe(false);
    expect(caption.envelope.entities).toEqual(text.envelope.entities);
  });

  it('keeps the postscript last in the caption when it fits, untrimmed (Phase 65 order 7)', () => {
    const caption = renderEditorialPostCaption(
      gtaDocumentJson({ summaryFa: `${SUMMARY}\nپ.ن: نسخهٔ فیزیکی بازی هم همزمان عرضه شد.` }),
    );
    const text = renderEditorialPostText(
      gtaDocumentJson({ summaryFa: `${SUMMARY}\nپ.ن: نسخهٔ فیزیکی بازی هم همزمان عرضه شد.` }),
    );
    expect(caption.ok).toBe(true);
    expect(text.ok).toBe(true);
    if (!caption.ok || !text.ok) return;
    expect(caption.text).toBe(text.text);
    expect(caption.trimmed).toBe(false);
    expect(caption.text.indexOf('پ.ن')).toBeGreaterThan(caption.text.indexOf(VERDICT));
    expect(caption.text.endsWith(EDITORIAL_POST_LABELS.footer)).toBe(true);
  });

  it('drops the postscript — never the verdict — when the caption is over budget (Phase 65 order 7)', () => {
    const longPostscript = `پ.ن: ${'نکتهٔ پایانی. '.repeat(14)}`.trim();
    const caption = renderEditorialPostCaption(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: HEADLINE,
        summaryFa: `${'متن خبر. '.repeat(90)}\n${longPostscript}`,
        verdict: VERDICT,
      }),
    );
    expect(caption.ok).toBe(true);
    if (!caption.ok) return;
    expect(caption.text.length).toBeLessThanOrEqual(1024);
    expect(caption.trimmed).toBe(true);
    // The verdict survives (keep-priority above the postscript); the
    // postscript is the block that was dropped to fit.
    expect(caption.text).toContain(VERDICT);
    expect(caption.text).not.toContain('نکتهٔ پایانی');
    expect(caption.text).toContain(HEADLINE);
    expect(caption.text.endsWith(EDITORIAL_POST_LABELS.footer)).toBe(true);
  });

  it('trims a long body to the caption cap (photo kept, never a second send)', () => {
    const caption = renderEditorialPostCaption(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: HEADLINE,
        summaryFa: 'متن طولانی خبر. '.repeat(90),
      }),
    );
    expect(caption.ok).toBe(true);
    if (!caption.ok) return;
    expect(caption.envelope.kind).toBe('caption');
    expect(caption.text.length).toBeLessThanOrEqual(1024);
    expect(caption.trimmed).toBe(true);
    expect(caption.text).toContain(HEADLINE);
    expect(caption.text.endsWith(EDITORIAL_POST_LABELS.footer)).toBe(true);
    expect(caption.text).toContain('…');
  });

  it('drops the verdict and the quote before trimming the body, and keeps the figures', () => {
    const caption = renderEditorialPostCaption(
      gtaDocumentJson({ summaryFa: 'متن طولانی خبر. '.repeat(70) }),
    );
    expect(caption.ok).toBe(true);
    if (!caption.ok) return;
    expect(caption.text.length).toBeLessThanOrEqual(1024);
    expect(caption.trimmed).toBe(true);
    // Figures survive (keep-priority); verdict + quote were dropped first.
    expect(caption.text).toContain('$3.79B');
    expect(caption.text).toContain('32.5M');
    expect(caption.text).not.toContain(VERDICT);
    expect(caption.text).not.toContain('Sam Houser');
    expect(caption.text).toContain(HEADLINE);
    expect(caption.text.endsWith(EDITORIAL_POST_LABELS.footer)).toBe(true);
  });

  it('is deterministic: the same document bytes trim to the same caption', () => {
    const first = renderEditorialPostCaption(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: HEADLINE,
        summaryFa: 'متن طولانی خبر. '.repeat(90),
      }),
    );
    const second = renderEditorialPostCaption(
      JSON.stringify({
        schemaVersion: 1,
        headlineFa: HEADLINE,
        summaryFa: 'متن طولانی خبر. '.repeat(90),
      }),
    );
    expect(first).toEqual(second);
  });
});

describe('phase 72 crack report link', () => {
  it('renders only an allowlisted report URL, before the footer', () => {
    const ok = renderEditorialPostText(
      gtaDocumentJson({ reportUrl: 'https://www.dsogaming.com/news/x-cracked/' }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.text).toContain('گزارش منبع');
      expect(JSON.stringify(ok.envelope)).toContain('dsogaming.com/news/x-cracked');
    }
    const bad = renderEditorialPostText(gtaDocumentJson({ reportUrl: 'https://example.com/dl' }));
    expect(bad.ok && bad.text).not.toContain('گزارش منبع');
  });
});

describe('Phase 85 — meaningful title markers only', () => {
  const render = (categoryEmoji: string, trustLabel = '#گزارش‌شده', headlineFa = HEADLINE) =>
    renderEditorialPostText(
      gtaDocumentJson({ soulForm: { categoryEmoji, trustLabel }, headlineFa }),
    );
  it('drops generic categories and unconfirmed sirens', () => {
    for (const e of ['🔵', '🔴', '🎮', '🟢', '🚨']) {
      const o = render(e);
      expect(o.ok).toBe(true);
      if (o.ok) expect(o.text.startsWith(HEADLINE)).toBe(true);
    }
  });
  it('keeps only real signals', () => {
    const a = render('🚨', '#رسمی');
    if (a.ok) expect(a.text.startsWith('🚨 ')).toBe(true);
    const b = render('🏆');
    if (b.ok) expect(b.text.startsWith('🏆 ')).toBe(true);
    const c = render('🟢', '#رسمی', 'بازی تازه رایگان شد');
    if (c.ok) expect(c.text.startsWith('🆓 ')).toBe(true);
  });
});
