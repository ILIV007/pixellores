/**
 * Slice 4 — inbound cleaner (MERGE_MAP §7 step 2, DESIGN §10.1).
 *
 * The deterministic clean step before classify/rewrite. Strips spam, ads,
 * channel mentions, join/follow lines, attribution-only lines, decorative
 * emoji-only lines and AI clichés. Phase 86 (ADR-0117) ports AI-admin's
 * forwarded-post furniture rules: emoji/@ signature and labeled-contact
 * lines (markdown-wrapped too), hashtag walls/spam, inline via/source
 * attribution, forward headers, discount/deal lines, invite links, and
 * source lines dropped whole (Pixel never prints a source). Content URLs,
 * code fences, versions, prices, platforms and dates survive verbatim —
 * the cleaner never touches content inside fenced code blocks.
 *
 * Pure: same input, same output. No I/O, no clock.
 */

/** Full-sentence AI clichés (blueprint persona §3) — the whole line goes. */
const CLICHE_PHRASES: readonly string[] = [
  'در دنیای هیجان‌انگیز بازی‌های ویدیویی',
  'خبر خوش برای گیمرها',
  'بالاخره انتظارها به پایان رسید',
];

/** A line that is ONLY an @mention (attribution, not content). */
const BARE_MENTION_LINE = /^\s*@[\w.]{1,64}\s*$/;

/** Join/follow/subscribe/عضو/دنبال calls to action. */
const JOIN_FOLLOW_LINE =
  /\b(join|follow|subscribe)\b|عضو\s*شو|دنبال\s*کن|سابسکرایب|عضویت در کانال/i;

/** Ad/sponsored lines. */
const AD_LINE = /تبلیغات|سفارش تبلیغ|تبلیغ کنید|اسپانسر/i;

/** Invite Telegram links (joinchat / +invite), bare or hidden — promo. */
const INVITE_LINK = /t\.me\/(?:joinchat\/|\+)\S+/i;

/** A source/credit line is dropped WHOLE, URL included (no source line). */
const SOURCE_LINE = /^\s*(?:منبع|source|src|credit)\s*[:：]/i;

/** Inline attribution: « via @x», « — source: @x» (AI-admin). */
const INLINE_ATTRIBUTION =
  /\s+(?:[—–-]\s+)?(?:via|source|src|منبع|credit)\s*[:：]?\s*@[A-Za-z0-9_]+/gi;

/** Pasted forward header: «--- forward from @channel ---». */
const FORWARD_HEADER =
  /^\s*[-—–=*]{2,}\s*(?:forward(?:ed)?\s+from|فوروارد\s+از|از\s+کانال)\s+@?[A-Za-z0-9_]+\s*[-—–=*]*\s*$/i;

/** Foreign footer/signature: emoji+@handle, @handle | desc, mention rows. */
const SIGNATURE_LINE =
  /^\s*(?:[\p{Extended_Pictographic}\u2600-\u27BF\s]|\uFE0F)*@[A-Za-z0-9_]+(?:\s+@[A-Za-z0-9_]+)*(?:\s*[|｜—–-]\s*.*)?(?:[ \t\p{Extended_Pictographic}.،,!…:]*)?$/u;

/** Labeled contact/social line (closed label set — the false-positive guard). */
const LABELED_CONTACT_LINE =
  /^\s*(?:(?:[\p{Extended_Pictographic}\u2600-\u27BF]|\uFE0F)+\s*)?(?:تلگرام|اینستاگرام|توییتر|وب[\s\u200c]?سایت|سایت|آیدی|شناسه|کانال(?:\s+(?:ما|تلگرام|دیگر\s+ما))?|گروه\s+ما|پیج\s+ما|ربات\s+ما|telegram|instagram|twitter|website|site|contact|id)(?:\s+ما)?\s*[:：]\s*\S.*$/iu;

/** A line that is only a channel link (t.me/handle, no post number). */
const CHANNEL_LINK_LINE = /^\s*(?:\[[^\]]+\]\()?(?:https?:\/\/)?t\.me\/[A-Za-z0-9_]+\/?\)?\s*$/i;

/** Discount/deal lines never publish (free games and sales figures do). */
const DISCOUNT_LINE =
  /تخفیف|حراج|\bdiscount(?:ed|s)?\b|\b(?:[1-9]|[1-9]\d)\s*(?:%|٪|percent)\s*off\b|\bon sale\b|\bdeals\b|\bdeal of the (?:day|week)\b|\bprice\s+(?:drop|cut|slash)\b|\bcoupon\b|\bpromo\s*code\b/i;

const HASHTAG_TOKEN = /#[\p{L}][\p{L}\p{N}_]*/gu;
/** 5+ consecutive hashtags inline are spam, not content. */
const HASHTAG_SPAM = /(?:#[\p{L}][\p{L}\p{N}_]*[ \t]*){5,}/gu;

/** As-an-AI disclaimer lines (English + Persian). */
const AI_DISCLAIMER_LINE =
  /^(as an ai|as a language model|به‌عنوان یک هوش مصنوعی|به عنوان یک مدل زبانی)/i;

/** A line with no letters or digits is decoration, not content. */
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

export function cleanInboundText(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (inFence) {
      kept.push(line);
      continue;
    }
    if (trimmed === '') {
      kept.push('');
      continue;
    }
    if (!HAS_LETTER_OR_DIGIT.test(line)) {
      continue;
    }
    // Furniture detection sees through the markdown dialect: a foreign
    // footer is as often **[🌀 @other](t.me/other)** or «> 🌀 @other».
    const bare = trimmed
      .replace(/^>\s*/, '')
      .replaceAll('**', '')
      .replace(/\[([^\]]+)\]\([^\s()]+\)/g, '$1');
    if (
      BARE_MENTION_LINE.test(bare) ||
      SIGNATURE_LINE.test(bare) ||
      LABELED_CONTACT_LINE.test(bare) ||
      SOURCE_LINE.test(bare) ||
      FORWARD_HEADER.test(bare) ||
      CHANNEL_LINK_LINE.test(trimmed.replace(/^>\s*/, '').replaceAll('**', ''))
    ) {
      continue;
    }
    if (JOIN_FOLLOW_LINE.test(line) || AD_LINE.test(line) || DISCOUNT_LINE.test(line)) {
      continue;
    }
    if (INVITE_LINK.test(line)) {
      continue;
    }
    // Hashtag wall (the line is only tags) goes whole.
    if (bare.replace(HASHTAG_TOKEN, '').trim() === '' && bare.includes('#')) {
      continue;
    }
    if (AI_DISCLAIMER_LINE.test(line)) {
      continue;
    }
    if (CLICHE_PHRASES.some((phrase) => line.includes(phrase))) {
      continue;
    }
    const cleanedLine = line.replace(HASHTAG_SPAM, '').replace(INLINE_ATTRIBUTION, '');
    if (cleanedLine.trim() !== '') {
      kept.push(cleanedLine);
    }
  }
  // Collapse runs of blank lines to at most one, trim the whole text.
  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}
