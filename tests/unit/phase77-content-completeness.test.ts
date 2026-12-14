import { describe, expect, it } from 'vitest';
import { buildNewsDraftSystemPrompt } from '../../src/domain/ai/prompt';
import {
  buildNewsRewriteSystemPrompt,
  buildNewsRewriteUserPrompt,
} from '../../src/domain/ai/rewrite-prompt';
import { checkRewritePreservesNumbers } from '../../src/domain/ai/rewrite-guard';

/**
 * Phase 77 — content completeness, from the live msgs 104/105 shapes
 * (synthetic sentences, no source text). 105: the stored 4,000-char
 * evidence carried size/DLC/packs/lighter edition/compatibility, but
 * extraction stopped at 3 generic claims and the rewrite (raw draft
 * only) could not recover them. 104: a thin main story padded with
 * community filler and an invented flagship-GPU requirement in the
 * verdict. Prompt v8/v6 carry the inventory + no-inference rules; the
 * guard deterministically refuses invented AND dropped digit tokens.
 * A numberless invention («کارت پرچمدار می‌خواهد») stays prompt-only —
 * no brittle Persian regex gate.
 */

describe('Phase 77 draft prompt v8 — complete fact checklist', () => {
  const prompt = buildNewsDraftSystemPrompt();

  it('claims are the full checklist, not a 3-claim sample', () => {
    expect(prompt).toContain('چک‌لیست کامل فکت‌های خبر اصلی');
    expect(prompt).toContain('۴ تا ۷ ادعای کوتاه');
    expect(prompt).toContain('در سه ادعا متوقف نشو');
    expect(prompt).toContain('ارزیابی کلی');
    expect(prompt).toContain('ادعای جدا');
  });

  it('demands every concrete category the evidence actually has', () => {
    expect(prompt).toContain('حجم و عددها');
    expect(prompt).toContain('بازی پایه و DLC');
    expect(prompt).toContain('پک‌ها/نسخه‌ها/ادیشن‌ها');
    expect(prompt).toContain('سازگاری/نیازمندی/محدودیت');
    expect(prompt).toContain('دست‌نخورده');
    expect(prompt).toContain('رایگان یا پولی بودن');
    expect(prompt).toContain('دستهٔ غایب را نساز');
    expect(prompt).toContain('حجم/تعداد/نسخه/شرایط دسترسی');
  });

  it('related lists and author bios are not the story; digit form is exact', () => {
    expect(prompt).toContain('مطالب مرتبط');
    expect(prompt).toContain('معرفی نویسنده');
    expect(prompt).toContain('همان واحد عیناً');
    // "eight packs" must stay «هشت پک»: an 8 the evidence never digitized
    // would trip the fact-guard numbers lens.
    expect(prompt).toContain('رقمی‌اش نکن');
    expect(prompt).toContain('جملهٔ کلی');
  });
});

describe('Phase 77 rewrite prompt v6 — checklist in, nothing else in', () => {
  const prompt = buildNewsRewriteSystemPrompt();

  it('every claim fact lands in the summary, even one the raw summary dropped', () => {
    expect(prompt).toContain('چک‌لیست الزامی‌اند');
    expect(prompt).toContain('حتی اگر خلاصهٔ خام آن را جا انداخته باشد');
    expect(prompt).toContain('همان توالی رقم‌ها');
    const user = buildNewsRewriteUserPrompt({
      headlineFa: 'تیتر',
      summaryFa: 'خلاصه',
      claimTexts: ['ادعای اول'],
      sourceName: 'DSOGaming',
    });
    expect(user).toContain('چک‌لیست الزامی');
    expect(user).toContain('فکتی بیرون از این‌ها اضافه نشود');
  });

  it('no filler and no requirement/performance inferred from the story type', () => {
    expect(prompt).toContain('جملهٔ پرکننده‌ای');
    expect(prompt).toContain('فضای جامعه');
    expect(prompt).toContain('از نوع خبر نتیجه نگیر');
    expect(prompt).toContain('خبر کوتاه کوتاه بماند');
    // The verdict's new angle is an opinion/question, never a new fact.
    expect(prompt).toContain('نه فکت تازه');
    expect(prompt).toContain('شرط صریح خود ادعاها سؤال بپرس');
  });
});

describe('Phase 77 guard — msg 105 shape (texture pack)', () => {
  const CLAIMS = [
    'مودر DeathTheReaper9 پک بافت 63GB با کیفیت 4K برای Elden Ring منتشر کرده است',
    'نزدیک به 10,000 بافت بازی پایه و DLC مربوط به Shadow of the Erdtree جایگزین شده‌اند',
    'پروژه هشت پک جدا دارد و نسخهٔ سبک‌تر 2x VRAM هم عرضه شده است',
    'مود با Elden Ring Reforged سازگار است و چهره‌ها دست‌نخورده مانده‌اند',
  ];
  const RAW = {
    rawHeadlineFa: 'پک بافت Elden Ring منتشر شد',
    rawSummaryFa: 'یک پک بافت تازه منتشر شده است.',
    rawClaimTexts: CLAIMS,
  };
  const COMPLETE = {
    rewrittenHeadlineFa: 'بافت‌های Elden Ring یک پک 63GB گرفتند',
    rewrittenSummaryFa:
      'DeathTheReaper9 نزدیک به 10000 بافت بازی پایه و DLC را با نسخه‌های 4K جایگزین کرده؛ هشت پک جدا داری، نسخهٔ سبک‌تر 2x VRAM هم هست، با Reforged سازگار است و چهره‌ها دست‌نخورده مانده‌اند.',
    rewrittenVerdictFa: 'انتخاب با خودته: پک کامل یا فقط همان بخش‌هایی که لازم داری؟',
  };

  it('accepts the complete rewrite (thousand separator and word number included)', () => {
    expect(checkRewritePreservesNumbers({ ...RAW, ...COMPLETE })).toEqual({ ok: true });
  });

  it('refuses the fluent rewrite that drops the 63GB size', () => {
    const outcome = checkRewritePreservesNumbers({
      ...RAW,
      ...COMPLETE,
      rewrittenHeadlineFa: 'کیفیت بصری Elden Ring متحول می‌شه',
    });
    expect(outcome).toEqual({ ok: false, code: 'claim_number_dropped', token: '63' });
  });

  it('refuses dropping the lighter-edition token', () => {
    const outcome = checkRewritePreservesNumbers({
      ...RAW,
      ...COMPLETE,
      rewrittenSummaryFa:
        'DeathTheReaper9 نزدیک به 10000 بافت بازی پایه و DLC را با نسخه‌های 4K جایگزین کرده و هشت پک جدا داری.',
    });
    expect(outcome).toEqual({ ok: false, code: 'claim_number_dropped', token: '2' });
  });

  it('token sets, not substrings: 10,000 rewritten as ۱۰ هزار is a changed number', () => {
    const outcome = checkRewritePreservesNumbers({
      ...RAW,
      ...COMPLETE,
      rewrittenSummaryFa: COMPLETE.rewrittenSummaryFa.replace('10000', '۱۰ هزار'),
    });
    expect(outcome).toEqual({ ok: false, code: 'number_not_in_raw', token: '10' });
  });

  it('Persian digits fold: a ۶۳ claim survives as 63', () => {
    const outcome = checkRewritePreservesNumbers({
      rawHeadlineFa: 'تیتر',
      rawSummaryFa: 'خلاصه',
      rawClaimTexts: ['حجم پک ۶۳ گیگابایت است و عرضه در ۲۰۲۷ است'],
      rewrittenHeadlineFa: 'پک 63 گیگابایتی',
      rewrittenSummaryFa: 'عرضه‌اش 2027 است.',
      rewrittenVerdictFa: 'منتظرش می‌مانی؟',
    });
    expect(outcome).toEqual({ ok: true });
  });

  it('a raw framing number outside the claims may be dropped', () => {
    const outcome = checkRewritePreservesNumbers({
      rawHeadlineFa: 'خبرهای 2026',
      rawSummaryFa: 'در 2026 یک مود آمد.',
      rawClaimTexts: ['یک مود تازه منتشر شده است'],
      rewrittenHeadlineFa: 'مود تازه آمد',
      rewrittenSummaryFa: 'یک مود تازه منتشر شده.',
      rewrittenVerdictFa: 'امتحانش می‌کنی؟',
    });
    expect(outcome).toEqual({ ok: true });
  });
});

describe('Phase 77 guard — msg 104 shape (path tracing, thin main story)', () => {
  const RAW = {
    rawHeadlineFa: 'مود Path Tracing برای Fallout 4',
    rawSummaryFa: 'مود در دسترسی زودهنگام است.',
    rawClaimTexts: [
      'Kim2091 مود RTX Path Tracing بازی Fallout 4 را در دسترسی زودهنگام Patreon منتشر کرده است',
      'قرار است نسخهٔ رایگان بعداً بیاید و ویدئوی نمایش مقایسهٔ قبل و بعد ندارد',
    ],
  };
  const HONEST = {
    rewrittenHeadlineFa: 'Fallout 4 مود Path Tracing گرفت، فعلاً پشت Patreon',
    rewrittenSummaryFa:
      'Kim2091 مودش را در دسترسی زودهنگام گذاشته و قرار است نسخهٔ رایگان بعداً بیاید؛ ویدئوی نمایش هم مقایسهٔ قبل و بعد ندارد.',
    rewrittenVerdictFa: 'سؤال اصلی این است نسخهٔ رایگان کی می‌رسد؟',
  };

  it('accepts the short honest rewrite — title digit and name digits intact', () => {
    expect(checkRewritePreservesNumbers({ ...RAW, ...HONEST })).toEqual({ ok: true });
  });

  it('refuses an invented hardware number in the verdict', () => {
    const outcome = checkRewritePreservesNumbers({
      ...RAW,
      ...HONEST,
      rewrittenVerdictFa: 'برای فریم معقول دست‌کم 16 گیگ VRAM می‌خواهی.',
    });
    expect(outcome).toEqual({ ok: false, code: 'number_not_in_raw', token: '16' });
  });

  it('refuses dropping the modder (name digits are claim tokens too)', () => {
    const outcome = checkRewritePreservesNumbers({
      ...RAW,
      ...HONEST,
      rewrittenSummaryFa: 'مود در دسترسی زودهنگام است و نسخهٔ رایگان بعداً می‌آید.',
    });
    expect(outcome).toEqual({ ok: false, code: 'claim_number_dropped', token: '2091' });
  });
});
