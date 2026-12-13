/**
 * Quote credibility (ADR-0086 §6, owner binding 2026-11-28 17:56): a
 * quote goes into a post ONLY from a credible, NAMED source (developer,
 * studio, reputable outlet, named critic). An anonymous quote — «the
 * most-upvoted review», a bare generic noun («a user», «reviewers») —
 * is NOT a quote, and a quote with NO attribution names nobody either.
 * A post with no credible quote ships with NO quote at all.
 *
 * ONE predicate for both enforcement layers: the mapper strips a
 * non-credible quote at draft creation (new drafts never store one)
 * and the renderer drops it at render time (old stored drafts — the
 * toaster's — never render it). The failing fixture is the toaster
 * quote: {"attribution": "the most-upvoted review", "text": "I love
 * this toaster"}.
 */

/** Substring signals of an anonymous attribution (case-insensitive). */
const ANONYMOUS_SUBSTRINGS: readonly RegExp[] = [
  /most[- ]upvoted/i,
  /top[- ](review|comment)/i,
  /anonymous/i,
  /\b(insider|leaker|sources?|rumou?r|reportedly|allegedly|unconfirmed)\b/i,
  /منبع ناشناس|شایعه/,
];

/**
 * A WHOLE attribution that is only a generic noun (optional article,
 * optional «reddit»): «a user», «reviewers», «some fans», «a reddit
 * user», «someone», «players». A real name, outlet, or studio never
 * matches this shape.
 */
const ANONYMOUS_WHOLE: RegExp =
  /^(?:the |a |an |one |some )?(?:reddit )?(?:user|reviewer|customer|reader|fan|commenter|person|review|player|someone|users|reviewers|customers|readers|fans|commenters|persons|reviews|players)s?$/i;

/**
 * True iff the attribution names a credible source: present, non-empty,
 * and neither an anonymous substring nor a bare generic noun. Missing
 * or empty attribution names nobody, so it is NOT credible.
 */
export function hasCredibleAttribution(attribution: string | undefined): boolean {
  if (attribution === undefined) {
    return false;
  }
  const trimmed = attribution.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (ANONYMOUS_SUBSTRINGS.some((pattern) => pattern.test(trimmed))) {
    return false;
  }
  if (ANONYMOUS_WHOLE.test(trimmed)) {
    return false;
  }
  return true;
}

/** Phase 71: a stored quote must be DIRECT evidence, not a paraphrase.
 * The quote text occurs (case/space/punctuation-folded) inside quote
 * marks in the evidence, the named speaker occurs beside that span, a
 * speech verb is nearby, and the neighbourhood carries no rumor/leak
 * marker (msg 82: an unconfirmed claim attributed to Sony; msg 63:
 * third-person reporter prose). Any doubt drops the quote only.
 * Phase 76: ONE validator for mapper, auto gate and renderer, and the
 * quote must also be STORY-RELATED when the caller knows the story
 * (game name + headline + claims): a verbatim quote from a sidebar or
 * a neighbouring story shares no significant token with this story
 * and is dropped. No significant story token (a purely Persian
 * headline over English evidence) skips only this check. */
const foldQuote = (t: string) =>
  t
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim();
const QUOTE_STOPWORDS = new Set([
  'the',
  'and',
  'with',
  'from',
  'that',
  'this',
  'will',
  'have',
  'has',
  'for',
  'game',
  'games',
  'new',
  'said',
  'says',
  'بازی',
  'خبر',
  'تازه',
  'جدید',
  'برای',
  'است',
  'شد',
  'می‌شود',
]);
const significantTokens = (t: string) =>
  new Set(
    foldQuote(t)
      .split(' ')
      .filter((w) => w.length >= 3 && !QUOTE_STOPWORDS.has(w)),
  );

export function isVerbatimCredibleQuote(
  quote: { readonly text: string; readonly attribution?: string },
  evidence: string,
  storyText?: string,
): boolean {
  if (!hasCredibleAttribution(quote.attribution)) return false;
  const wanted = foldQuote(quote.text);
  if (wanted.split(' ').filter(Boolean).length < 3) return false;
  const spans = [
    ...evidence.matchAll(/"([^"\n]{8,600})"|\u201c([^\u201d\n]{8,600})\u201d|«([^»\n]{8,600})»/g),
  ];
  const speaker = foldQuote(quote.attribution ?? '');
  const surname =
    speaker
      .split(' ')
      .filter((w) => w.length >= 3)
      .at(-1) ?? speaker;
  return spans.some((m) => {
    const span = foldQuote(m[1] ?? m[2] ?? m[3] ?? '');
    if (!span.includes(wanted) && !wanted.includes(span)) return false;
    const at = m.index ?? 0;
    const near = evidence.slice(Math.max(0, at - 260), at + m[0].length + 260);
    const nearFolded = foldQuote(near);
    // Latin/digit tokens only: Persian prose can never match English
    // evidence, so it must not make every quote look unrelated.
    const story = new Set(
      [...significantTokens(storyText ?? '')].filter((w) => /[a-z0-9]/.test(w)),
    );
    const related =
      story.size === 0 ||
      [...significantTokens(evidence.slice(Math.max(0, at - 600), at + m[0].length + 600))].some(
        (w) => story.has(w),
      ) ||
      story.has(surname);
    return (
      related &&
      (nearFolded.includes(speaker) || nearFolded.includes(surname)) &&
      /\b(said|says|told|wrote|posted|stated|added|explained|confirmed|announced|shared|noted)\b|گفت|نوشت|اعلام کرد/i.test(
        near,
      ) &&
      !/\b(rumou?r|reportedly|allegedly|unconfirmed|leak(?:ed|s)?|sources? claim|insider)\b|شایعه|تأییدنشده/i.test(
        near,
      )
    );
  });
}
