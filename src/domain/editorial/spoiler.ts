/**
 * Phase 88 (live msg 115) — spoiler isolation, shared by the rewrite
 * guard, the auto gate and the renderer. Msg 115 was a cancellation
 * story whose SOURCE excerpt said another show gets "a proper
 * ending"; the old renderer tested headline+summary+excerpt for
 * \bending\b and blurred the whole prose. Now the excerpt never
 * triggers anything, a production ending is not a plot spoiler, and
 * only the one sentence/beat the rewrite isolated verbatim is hidden.
 */

/** Strong plot-spoiler markers in the POST's own words. Deliberately
 * no bare "ending"/"پایان": a show ending or being canceled is news. */
const SPOILER_MARKER =
  /اسپویل|پایان داستان|باس نهایی|تویست داستانی|لو رفتن داستان|\b(spoiler|plot twist|final boss|story leak|leaked story)\b/i;

export function hasSpoilerMarker(text: string): boolean {
  return SPOILER_MARKER.test(text);
}

/** A safe isolation: the sentence occurs verbatim in the summary, is
 * not the whole summary, and leaves most of the post visible. */
export function isIsolatedSpoiler(summary: string, sentence: string | undefined): boolean {
  if (sentence === undefined) return false;
  const beat = sentence.trim();
  const body = summary.trim();
  return (
    beat.length > 0 &&
    body.includes(beat) &&
    beat.length < body.length &&
    beat.length <= body.length * 0.7
  );
}
