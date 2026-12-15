/**
 * Claim-preservation guard for the Gemini rewrite (ADR-0070 §4).
 *
 * PURE, lexical, bounded — a numbers/dates check, NOT a truth engine.
 * Every digit-sequence in the rewritten headline + summary must occur in
 * the raw text (raw headline + raw summary + all claim texts). Names are
 * constrained by the rewrite prompt only — the ADR records that honestly.
 *
 * Phase 77: the news-rewrite check runs BOTH directions over exact
 * digit-sequence token sets (thousand separators normalized away, so
 * 10,000 == 10000; decimals stay exact). A rewritten token absent from
 * the raw basis is invented, and a CLAIM token absent from the rewritten
 * post was dropped — msg 105 lost its numbers at extraction (prompt v8's
 * job); once a claim carries one, the rewrite may not lose it again.
 * Token sets, not substrings: a raw 63 no
 * longer licenses a rewritten 6, and a rewritten 4K still carries the
 * claim's 4. Only claim tokens are mandatory (claims are the curated
 * checklist; raw headline/summary numbers may be framing), and word
 * numbers («هشت پک») carry no digits, so they stay prompt-only.
 *
 * Digit folding reuses the ADR-0066 mapping (the fact-guard numbers
 * lens): Persian digits ۰-۹ and Arabic-Indic digits ٠-٩ fold to Latin
 * 0-9, the Arabic decimal separator ٫ folds to '.' and the thousand
 * separator ٬ folds to ',' — a 1:1 code-point map, so a folded token is
 * a substring of the folded raw text exactly when the raw text carries
 * the same digits in any script. Folding never rewrites stored text; it
 * only decides whether the number is observed.
 */

const NUMBER_TOKEN = /[\d۰-۹٠-٩]+(?:[.,٬٫][\d۰-۹٠-٩]+)*/gu;

/**
 * Fold digits for the guard's matching only (ADR-0066 mapping, reused).
 */
export function foldDigitsForRewriteGuard(text: string): string {
  return text.replace(/[\u0660-\u0669\u06F0-\u06F9\u066B\u066C]/g, (ch) => {
    const code = ch.codePointAt(0)!;
    if (code >= 0x0660 && code <= 0x0669) {
      return String(code - 0x0660);
    }
    if (code >= 0x06f0 && code <= 0x06f9) {
      return String(code - 0x06f0);
    }
    return code === 0x066b ? '.' : ',';
  });
}

/** All digit-sequences in a text, folded for comparison. */
export function rewriteDigitSequences(text: string): readonly string[] {
  return foldDigitsForRewriteGuard(text).match(NUMBER_TOKEN) ?? [];
}

/** Stable guard refusal codes (never raw text). */
export type RewriteGuardRefusalCode =
  | 'empty_rewrite'
  | 'number_not_in_raw'
  | 'claim_number_dropped'
  | 'verdict_repeats_summary'
  | 'body_repeats_title'
  | 'summary_sentence_repeated'
  | 'spoiler_not_isolated'
  | 'rewrite_still_dry'
  | 'spelling_denied';

/**
 * Check a rewritten headline + summary + verdict against the raw fact
 * basis. Returns `ok: true` when every digit-sequence in the rewritten
 * text is a token of the raw basis (raw headline + raw summary + claim
 * texts) AND every claim digit-sequence survives in the rewritten post
 * (Phase 77); otherwise the FIRST offending sequence is named (the folded
 * token only — never raw draft text) so the refusal stays log-safe.
 * ADR-0086 §3: the rewritten verdict is checked too — a number the
 * Soul invented in the closing takeaway refuses exactly like one in
 * the body.
 */
export function checkRewritePreservesNumbers(input: {
  readonly rawHeadlineFa: string;
  readonly rawSummaryFa: string;
  readonly rawClaimTexts: readonly string[];
  readonly rewrittenHeadlineFa: string;
  readonly rewrittenSummaryFa: string;
  readonly rewrittenVerdictFa: string;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RewriteGuardRefusalCode; readonly token?: string } {
  if (
    input.rewrittenHeadlineFa.trim().length === 0 ||
    input.rewrittenSummaryFa.trim().length === 0 ||
    input.rewrittenVerdictFa.trim().length === 0
  ) {
    return { ok: false, code: 'empty_rewrite' };
  }
  // Thousand separators are formatting, not value: 10,000 == 10000.
  // The decimal point is value and stays exact (3.79 != 379 != 3.80).
  const normalize = (token: string): string => token.replace(/,/g, '');
  const rawTokens = new Set(
    rewriteDigitSequences(
      [input.rawHeadlineFa, input.rawSummaryFa, ...input.rawClaimTexts].join('\n'),
    ).map(normalize),
  );
  const rewrittenTokens = rewriteDigitSequences(
    `${input.rewrittenHeadlineFa}\n${input.rewrittenSummaryFa}\n${input.rewrittenVerdictFa}`,
  );
  for (const token of rewrittenTokens) {
    if (!rawTokens.has(normalize(token))) {
      return { ok: false, code: 'number_not_in_raw', token };
    }
  }
  // Phase 77, the other direction: every digit-sequence a CLAIM carries
  // must survive somewhere in the rewritten post. Invented is checked
  // first, so a rewrite that both invents and drops names the invention.
  const rewrittenSet = new Set(rewrittenTokens.map(normalize));
  for (const claim of input.rawClaimTexts) {
    for (const token of rewriteDigitSequences(claim)) {
      if (!rewrittenSet.has(normalize(token))) {
        return { ok: false, code: 'claim_number_dropped', token };
      }
    }
  }
  return { ok: true };
}

/**
 * Check a rewritten inbound post against the owner's raw text (ADR-0073
 * §1): the single-text twin of `checkRewritePreservesNumbers`. Every
 * digit-sequence in the rewritten text must occur in the folded raw
 * text; the FIRST offending sequence is named (the folded token only —
 * never raw post text) so the refusal stays log-safe.
 */
export function checkInboundRewritePreservesNumbers(input: {
  readonly rawText: string;
  readonly rewrittenText: string;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RewriteGuardRefusalCode; readonly token?: string } {
  if (input.rewrittenText.trim().length === 0) {
    return { ok: false, code: 'empty_rewrite' };
  }
  const rawFolded = foldDigitsForRewriteGuard(input.rawText);
  for (const token of rewriteDigitSequences(input.rewrittenText)) {
    if (!rawFolded.includes(token)) {
      return { ok: false, code: 'number_not_in_raw', token };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Spelling denylist (Phase 66, order 3g)
// ---------------------------------------------------------------------------

/**
 * Known misspellings observed in published posts — a rewritten text
 * containing one is refused (retry-once-then-reject, like the other
 * guards). Entries MUST be distinctive misspellings, never common
 * words: the match is a substring over the Arabic-letter-folded,
 * ZWNJ-stripped text, so a short entry would false-positive inside
 * legitimate words. Seeded with the live msg-44 typo «بازیکنرای»
 * (correct: «بازیکن‌های»); extend with observed typos only.
 */
export const PERSIAN_SPELLING_DENYLIST: readonly string[] = [
  'بازیکنرای',
  'می‌آاد',
  'یادآوردی',
  'کدم یکی',
  'ششتا',
  'معتقدست',
  'باید دید',
];

/** Fold Arabic letters and strip ZWNJ/ZWJ so a typo matches in any script variant. */
function foldForSpellingCheck(text: string): string {
  return text
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[\u200c\u200d]/g, '');
}

/**
 * Check a rewritten headline + summary + verdict against the spelling
 * denylist. Returns the FIRST matching entry (the denylist token only
 * — never raw draft text) so the refusal stays log-safe.
 */
export function checkRewriteSpelling(input: {
  readonly headlineFa: string;
  readonly summaryFa: string;
  readonly verdictFa: string;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RewriteGuardRefusalCode; readonly token?: string } {
  const folded = foldForSpellingCheck(
    `${input.headlineFa}\n${input.summaryFa}\n${input.verdictFa}`,
  );
  for (const entry of PERSIAN_SPELLING_DENYLIST) {
    if (folded.includes(foldForSpellingCheck(entry))) {
      return { ok: false, code: 'spelling_denied', token: entry };
    }
  }
  // Phase 71: a token mixing Persian and Latin letters is a broken name
  // («فULTON», msg 70) — refuse the attempt, never publish it.
  const raw = `${input.headlineFa}\n${input.summaryFa}\n${input.verdictFa}`;
  if (raw.split(/\s+/).some((w) => /[\u0600-\u06FF]/.test(w) && /[A-Za-z]/.test(w))) {
    return { ok: false, code: 'spelling_denied', token: 'mixed_script_name' };
  }
  return { ok: true };
}

/** Phase 71: 🚨 only when the raw facts are truly decisive; a routine
 * announcement/trailer/port is downgraded deterministically. */
export function resolveCategoryEmoji(emoji: string, rawText: string): string {
  if (emoji !== '🚨') return emoji;
  return /تعطیل|لغو شد|رکورد|تعدیل نیرو|اخراج|تأخیر بزرگ|shut(?:s|ting)? down|closure|cancelled|canceled|record|layoffs?/i.test(
    rawText,
  )
    ? emoji
    : '🔵';
}

// ---------------------------------------------------------------------------
// Verdict-repetition guard (rewrite v3, Phase 65 order 1)
// ---------------------------------------------------------------------------

/**
 * A verdict counts as a restatement when at least this fraction of its
 * content words (stemmed) already appear in the summary. Calibrated
 * against the two live December 6 restatements: the Power Rangers
 * verdict overlaps its summary at 0.765 and the Japan-releases verdict
 * at 0.75, while a genuine new angle («اگه بازی رو داری، این هفته
 * آخرین فرصتته») overlaps at 0.4 — 0.7 refuses both live cases and
 * passes the new angle with margin on both sides.
 */
const REWRITE_VERDICT_REPETITION_THRESHOLD = 0.7;

/**
 * A verdict with fewer content words than this cannot meaningfully
 * restate the summary, so it passes unconditionally (a two-word take
 * is a reaction, not a restatement).
 */
const REWRITE_VERDICT_MIN_CONTENT_WORDS = 4;

/** Small Persian stopword set: pronouns, prepositions, auxiliaries. */
const REWRITE_PERSIAN_STOPWORDS: ReadonlySet<string> = new Set(
  'این آن اینها آنها به از در برای با که و یا هم را رو روی زیر بین بعد قبل است بود شد شده هست نیست اگر اگه اما ولی چون تا من تو او ما شما خود همین همان چنین چنان هر هیچ همه'.split(
    ' ',
  ),
);

/**
 * A ZWNJ-joined trailing component that is itself a suffix («تازه\u200cای»،
 * «بازی\u200cهای»، «پرونده\u200cاش»): it drops as one unit before stemming, so
 * the ezafe/indefinite form stems to the same root as the bare form.
 */
const REWRITE_ZWNJ_SUFFIXES: ReadonlySet<string> = new Set([
  'ها',
  'های',
  'ای',
  'ی',
  'ان',
  'ات',
  'اش',
  'ام',
  'ش',
]);

/**
 * Word-final suffixes with a minimum word length, longest first. ONE
 * strip only — a second strip eats roots («تمامی» → «تمام», never
 * «تم»; «پشتیبانی» → «پشتیبان»). The length floors keep short roots
 * whole («الان» keeps its «ان», «تمام» keeps its «ام»). The bare «ش»
 * is the colloquial possessive that attaches directly after a vowel
 * («آنلاینش»، «آخرش»), where «اش» needs its alef.
 */
const REWRITE_PERSIAN_SUFFIXES: readonly (readonly [string, number])[] = [
  ['های', 4],
  ['ها', 3],
  ['ان', 4],
  ['ات', 4],
  ['اش', 3],
  ['ام', 4],
  ['ش', 3],
  ['ی', 2],
];

/** True when the word is a stopword, ignoring any ZWNJ/ZWJ inside it. */
function isRewriteStopword(word: string): boolean {
  return (
    REWRITE_PERSIAN_STOPWORDS.has(word) ||
    REWRITE_PERSIAN_STOPWORDS.has(word.replace(/[\u200c\u200d]/g, ''))
  );
}

/** Fold one word to its stem: Arabic-letter fold, ZWNJ-suffix drop, one suffix strip. */
function stemRewriteWord(word: string): string {
  let stem = word.replace(/ي/g, 'ی').replace(/ك/g, 'ک');
  const parts = stem.split('\u200c');
  const last = parts[parts.length - 1];
  if (parts.length > 1 && last !== undefined && REWRITE_ZWNJ_SUFFIXES.has(last)) {
    parts.pop();
    stem = parts.join('\u200c');
  }
  for (const [suffix, minLength] of REWRITE_PERSIAN_SUFFIXES) {
    if (stem.length > minLength && stem.endsWith(suffix)) {
      stem = stem.slice(0, -suffix.length);
      break;
    }
  }
  return stem.replace(/[\u200c\u200d]+$/u, '');
}

/**
 * Content stems of a text: digits folded (same ADR-0066 map as the
 * numbers guard), split on anything that is not a letter, a digit, or
 * a joiner (so ZWNJ-joined words stay one token), stopwords dropped
 * before AND after stemming. Pure, bounded, log-safe (stems only).
 */
function rewriteContentStems(text: string): readonly string[] {
  const folded = foldDigitsForRewriteGuard(text.toLowerCase());
  return folded
    .split(/[^\p{L}\p{N}\u200c\u200d]+/u)
    .filter((word) => word.length > 0)
    .filter((word) => !isRewriteStopword(word))
    .map((word) => stemRewriteWord(word))
    .filter((stem) => stem.length > 0 && !isRewriteStopword(stem));
}

/**
 * Refuse a verdict that restates the summary instead of adding a new
 * angle (rewrite v3, Phase 65 order 1). The overlap is the fraction
 * of the verdict's content words whose stem appears in the summary's
 * stem set; below the threshold — or under four content words — the
 * verdict passes. Pure and deterministic.
 */
export function checkRewriteVerdictRepetition(input: {
  readonly summaryFa: string;
  readonly verdictFa: string;
  /** Phase 87: the title is part of the post — a verdict restating
   * only the title is still a restatement. */
  readonly headlineFa?: string;
}): { readonly ok: true } | { readonly ok: false; readonly code: RewriteGuardRefusalCode } {
  const verdictStems = rewriteContentStems(input.verdictFa);
  if (verdictStems.length < REWRITE_VERDICT_MIN_CONTENT_WORDS) {
    return { ok: true };
  }
  const summaryStems = new Set(
    rewriteContentStems(`${input.headlineFa ?? ''}\n${input.summaryFa}`),
  );
  const repeated = verdictStems.filter((stem) => summaryStems.has(stem)).length;
  if (repeated / verdictStems.length >= REWRITE_VERDICT_REPETITION_THRESHOLD) {
    return { ok: false, code: 'verdict_repeats_summary' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Dryness guard (rewrite v3, Phase 65 order 5)
// ---------------------------------------------------------------------------

/**
 * A rewritten summary counts as a dry echo when at least this
 * fraction of its content stems already appear in the raw summary's
 * stem set. Calibrated so ONLY a true echo refuses: an identical
 * summary overlaps at 1.0 and a one-word change on a 13-stem summary
 * at ~0.92, while a genuinely revoiced rewrite that keeps the facts
 * but changes the wording drops to ~0.15. The threshold is inclusive
 * (4 of 5 kept words = 0.8 refuses) — a short summary that swaps a
 * single verb still refuses, and the refusal only falls to the next
 * Gemini model, which gets a fresh chance to revoice.
 */
const REWRITE_DRYNESS_THRESHOLD = 0.8;

/**
 * Refuse a rewrite whose summary is a near-verbatim echo of the raw
 * summary (Phase 65 order 5): the Soul rewrite must ADD voice, not
 * re-polish the same words — the Dec 6 Corenswet draft proved a dry
 * rewrite of a thin draft stays dry. The overlap is the fraction of
 * the rewritten summary's content stems that appear in the raw
 * summary's stem set, reusing the verdict-repetition guard's
 * normalization (same stems, same stopwords, same stemmer — no new
 * stemmer invented). An empty rewritten summary passes here: the
 * numbers guard owns emptiness. Pure and deterministic.
 */
export function checkRewriteAddsSoul(input: {
  readonly rawSummaryFa: string;
  readonly rewrittenSummaryFa: string;
}): { readonly ok: true } | { readonly ok: false; readonly code: RewriteGuardRefusalCode } {
  const rewrittenStems = rewriteContentStems(input.rewrittenSummaryFa);
  if (rewrittenStems.length === 0) {
    return { ok: true };
  }
  const rawStems = new Set(rewriteContentStems(input.rawSummaryFa));
  const echoed = rewrittenStems.filter((stem) => rawStems.has(stem)).length;
  if (echoed / rewrittenStems.length >= REWRITE_DRYNESS_THRESHOLD) {
    return { ok: false, code: 'rewrite_still_dry' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Whole-post repetition guard (rewrite v8, Phase 87, live msg 111)
// ---------------------------------------------------------------------------

/** Sentences, same split as the auto gate's counter (a `3.79` decimal
 * never splits); newlines also end a beat. */
function rewriteSentences(text: string): readonly string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => line.split(/[.!؟?]+(?=\s|$)/u))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Fraction of `stems` already present in `basis`. */
function stemOverlap(stems: readonly string[], basis: ReadonlySet<string>): number {
  return stems.length === 0 ? 0 : stems.filter((stem) => basis.has(stem)).length / stems.length;
}

/**
 * Refuse a post that says the same thing twice (Phase 87; the verdict
 * guard alone never bound — 13 of the last 15 posts were short and the
 * title/first-sentence overlap sat at a 0.64 median). Same stems and
 * stopwords as every guard above, near-duplicate bars only:
 *
 * - `body_repeats_title`: at least 70% of the FIRST sentence's content
 *   stems are already in the title (msg 111's body opened by restating
 *   its 16-word title). Directional on purpose — a long game name plus
 *   substantial new detail keeps most of the sentence new and passes.
 * - `summary_sentence_repeated`: a later sentence whose stems are at
 *   least 80% inside an earlier sentence (either direction).
 * - `verdict_repeats_summary`: the existing 0.7 verdict bar, now over
 *   title + body.
 *
 * Short fragments (under four content stems) never trip a bar. Pure.
 */
export function checkRewriteRepetition(input: {
  readonly headlineFa: string;
  readonly summaryFa: string;
  readonly verdictFa: string;
}): { readonly ok: true } | { readonly ok: false; readonly code: RewriteGuardRefusalCode } {
  const sentences = rewriteSentences(input.summaryFa).map((sentence) =>
    rewriteContentStems(sentence),
  );
  const first = sentences[0] ?? [];
  if (
    first.length >= REWRITE_VERDICT_MIN_CONTENT_WORDS &&
    stemOverlap(first, new Set(rewriteContentStems(input.headlineFa))) >=
      REWRITE_VERDICT_REPETITION_THRESHOLD
  ) {
    return { ok: false, code: 'body_repeats_title' };
  }
  for (let i = 0; i < sentences.length; i += 1) {
    for (let j = i + 1; j < sentences.length; j += 1) {
      const a = sentences[i]!;
      const b = sentences[j]!;
      if (
        a.length < REWRITE_VERDICT_MIN_CONTENT_WORDS ||
        b.length < REWRITE_VERDICT_MIN_CONTENT_WORDS
      )
        continue;
      if (
        stemOverlap(b, new Set(a)) >= REWRITE_DRYNESS_THRESHOLD ||
        stemOverlap(a, new Set(b)) >= REWRITE_DRYNESS_THRESHOLD
      ) {
        return { ok: false, code: 'summary_sentence_repeated' };
      }
    }
  }
  return checkRewriteVerdictRepetition(input);
}

// ---------------------------------------------------------------------------
// Known proper-name spelling repair (Phase 88, live msg 115)
// ---------------------------------------------------------------------------

/**
 * Observed invented transliterations, repaired ONLY when the source
 * excerpt carries the Latin name — msg 115 wrote Negan as «نگن»; the
 * established Persian is «نیگان». A small observed map, not a
 * transliterator: rewrite v9 orders Latin whenever the established
 * Persian form is not certain, and this catches the known slip
 * deterministically instead of losing the attempt.
 */
const KNOWN_NAME_SPELLINGS: readonly (readonly [RegExp, RegExp, string])[] = [
  [/\bNegan\b/, /(?<![\u0600-\u06FF])نگن(?![\u0600-\u06FF])/g, 'نیگان'],
];

export function repairKnownNameSpellings(text: string, excerptText: string): string {
  let out = text;
  for (const [latin, wrong, right] of KNOWN_NAME_SPELLINGS) {
    if (latin.test(excerptText)) out = out.replace(wrong, right);
  }
  return out;
}
