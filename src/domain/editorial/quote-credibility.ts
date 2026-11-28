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
