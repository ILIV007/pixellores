/**
 * Phase 87 (live msg 111) — extraction substance, shared by the draft
 * ladder and the auto gate so the two can never drift. A 4,000-char
 * interview extracted to ONE real claim plus «the remake releases in
 * the future», its raw summary even saying the evidence was not enough
 * to summarize, and `eligible_short` polished that into a post.
 *
 * Bounded and lexical, NOT a semantic classifier: a self-declared
 * "not enough evidence to summarize", a narrow future-release
 * tautology (no digit, platform, season or month — a dated or
 * platform release stays a real claim), and the near-dup distinct
 * count the auto gate already used (moved here verbatim, tautologies
 * excluded). Rich evidence (>= the shared rich line) with under three
 * meaningful distinct claims is an EXTRACTION failure, never short
 * news; genuinely thin briefs keep their existing bar untouched.
 */

import { jaccardSimilarity, nearDupTitleTokens } from './near-dup';
import { EDITORIAL_EVIDENCE_RICH_CHARS } from './mapper';

export type DraftSubstanceCode = 'insufficient_evidence_declared' | 'rich_evidence_under_extracted';

/** Fold Arabic letters / ZWNJ so a phrase matches in any script variant. */
function fold(text: string): string {
  return text
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[\u200c\u200d]/g, ' ');
}

/** The model itself said the evidence cannot be summarized/written up.
 * Narrow on purpose: «شواهد کافی برای تأیید شایعه نیست» is real news
 * and does not match — only summarizing/writing the post does. */
export function declaresInsufficientEvidence(text: string): boolean {
  const t = fold(text);
  return (
    /(شواهد|اطلاعات|متن|داده)[^.。!؟\n]{0,40}کافی[^.。!؟\n]{0,50}(خلاصه|نوشتن|ساختن|تهیه)[^.。!؟\n]{0,40}نیست/.test(
      t,
    ) ||
    /کافی نیست[^.。!؟\n]{0,40}(خلاصه|نوشتن|ساختن|تهیه)/.test(t) ||
    /\b(insufficient|not enough)\b[^.\n]{0,50}\b(summari[sz]e|write|draft)\b/i.test(t) ||
    /\b(cannot|can't|can not|unable to)\b[^.\n]{0,30}\b(summari[sz]e|write|draft)\b/i.test(t)
  );
}

const CONCRETE_RELEASE_DETAIL =
  /[0-9۰-۹٠-٩]|xbox|playstation|\bps\s?[45]\b|\bpc\b|steam|switch|nintendo|epic|game pass|بهار|تابستان|پاییز|زمستان|ژانویه|فوریه|مارس|آوریل|ژوئن|ژوئیه|اوت|سپتامبر|اکتبر|نوامبر|دسامبر|فروردین|اردیبهشت|خرداد|مرداد|شهریور|آبان|آذر|بهمن|اسفند|january|february|march|april|june|july|august|september|october|november|december|spring|summer|autumn|fall|winter/i;

/** «در آینده منتشر می‌شود» with nothing concrete attached, or
 * «جزئیات بیشتر بعداً اعلام می‌شود» — true of every unreleased game,
 * so it earns no substance. Any digit/platform/season/month rescues it. */
export function isGenericTautologyClaim(text: string): boolean {
  const t = fold(text);
  if (CONCRETE_RELEASE_DETAIL.test(t)) return false;
  return (
    /(در آینده|بعدا|بعداً|به زودی|قرار است)[^.。!؟\n]{0,50}(منتشر|عرضه|می آید|خواهد آمد|می رسد)/.test(
      t,
    ) ||
    /(منتشر|عرضه)[^.。!؟\n]{0,30}در آینده/.test(t) ||
    /جزئیات (بیشتر|بیشتری)[^.。!؟\n]{0,40}(بعدا|بعداً|به زودی|در آینده|می شود|خواهد شد)/.test(t) ||
    /\b(will be released|releases|coming|launches)\b[^.\n]{0,30}\b(in the future|later|someday)\b/i.test(
      t,
    ) ||
    /\bmore details\b[^.\n]{0,30}\b(later|soon|to come|announced)\b/i.test(t)
  );
}

/** Distinct meaningful claim count: the auto gate's Phase 71 near-dup
 * count (near-identical rewordings are ONE fact; a claim repeating the
 * quote adds none), with Phase 87 tautologies / insufficiency
 * declarations earning nothing. */
export function countMeaningfulDistinctClaims(
  claimTexts: readonly string[],
  quoteText = '',
): number {
  const kept: ReadonlySet<string>[] = [];
  const quote = nearDupTitleTokens(quoteText);
  for (const text of claimTexts) {
    if (text.trim().length === 0) continue;
    if (isGenericTautologyClaim(text) || declaresInsufficientEvidence(text)) continue;
    const tokens = nearDupTitleTokens(text);
    if (quote.size > 0 && jaccardSimilarity(tokens, quote) >= 0.6) continue;
    const nums = (s: ReadonlySet<string>) =>
      [...s]
        .filter((w) => /^\d/.test(w))
        .sort()
        .join(',');
    if (!kept.some((k) => nums(k) === nums(tokens) && jaccardSimilarity(tokens, k) >= 0.6))
      kept.push(tokens);
  }
  return kept.length;
}

/** The extraction verdict: a stable code, or null when the draft may
 * proceed. Thin evidence is judged by the existing bars, not here. */
export function checkDraftSubstance(input: {
  readonly evidenceChars: number;
  readonly headlineFa: string;
  readonly summaryFa: string;
  readonly claimTexts: readonly string[];
}): DraftSubstanceCode | null {
  if (
    declaresInsufficientEvidence(
      [input.headlineFa, input.summaryFa, ...input.claimTexts].join('\n'),
    )
  ) {
    return 'insufficient_evidence_declared';
  }
  if (
    input.evidenceChars >= EDITORIAL_EVIDENCE_RICH_CHARS &&
    countMeaningfulDistinctClaims(input.claimTexts) < 3
  ) {
    return 'rich_evidence_under_extracted';
  }
  return null;
}
