import { readFactGuardReport, type FactGuardClaimResult } from '../editorial/fact-guard';
import {
  renderEditorialPostText,
  splitTrailingPostscript,
  type EditorialPostRenderFailureReason,
} from '../admin-post/editorial-post-render';
import { classifyEditorial } from '../publishing/topic-filter';
import { isVerbatimCredibleQuote } from '../editorial/quote-credibility';
import { EDITORIAL_EVIDENCE_RICH_CHARS, hasSufficientEvidence } from '../editorial/mapper';
import {
  countMeaningfulDistinctClaims,
  declaresInsufficientEvidence,
} from '../editorial/draft-substance';
import { checkRewriteRepetition } from '../ai/rewrite-guard';
import { hasSpoilerMarker, isIsolatedSpoiler } from '../editorial/spoiler';

/**
 * THE AUTO-PUBLISH CANDIDATE GATE (`ag2`) — plan slice 3's measurable,
 * fail-closed AUTO gate for the final AUTO stage's per-candidate decision.
 *
 * WHAT IT DECIDES (from the STORED data only, never prose): whether a ready
 * editorial draft may ride AUTOMATED publishing — the `auto`/`safe_auto`
 * outbox modes the schema-6 matrix already knows — without a human reading
 * THIS candidate first.
 *
 * THE MEASURABLE INPUTS (all-or-nothing, every one required):
 *  1. THE DOCUMENT RE-READ: the stored bytes are re-validated through the
 *     SAME strict reader discipline the send path uses
 *     (`renderEditorialPostText`). A document whose shape the renderer
 *     refuses (an unsupported schemaVersion, a malformed shape) can never
 *     be AUTO-approved, and a composition the renderer refuses on its
 *     caps is a DOOMED publication — never created quietly (the album
 *     producer's lesson, applied to AUTO). ADR-0071: the render NO LONGER
 *     polices the claim `status` (owner order 2026-11-22 — the unverified
 *     line is gone from posts); the status discipline lives here, in the
 *     fact-guard report basis below, not in the renderer.
 *  2. THE FACT-GUARD REPORT: the report MUST be present (its absence — the
 *     flag-off historical shape — is the fail-closed refusal, never a
 *     pass), well-formed, version-supported, and evaluated over a
 *     CONSISTENT snapshot identity.
 *  3. THE TOTALITY: the report must cover EXACTLY the document's own model
 *     claims — one result per claim index, no gaps, no strangers. A report
 *     that evaluated a different claim set is not a measurable basis.
 *  4. THE GROUNDING: ANY non-benign finding on ANY claim (the report's own
 *     `reviewRequired`) ⇒ the HUMAN review path with the per-claim finding
 *     codes as the reason. A claim the guard could not ground in the stored
 *     excerpt is exactly the unsupported-claim family (and the measurable
 *     containment for injection-shaped content: injection text is INERT
 *     DATA — it is never interpreted or obeyed; a claim it generated has no
 *     lexical basis in the stored excerpt and refuses here by CODE, not by
 *     any semantic detection claim).
 *  5. THE TOPIC (ADR-0086 §7): a discount/deal/off-topic draft is a
 *     POLICY rejection, not a thin draft — the deterministic topic filter
 *     runs over the document's headline + summary + claim texts BEFORE
 *     the substance count, and a trip is `requires_review` /
 *     `off_topic_discount`. The bridge translates that reason into a
 *     terminal retirement (the gate itself never writes).
 *  6. THE SUBSTANCE (ADR-0079 §3.7a + ADR-0086 §2): at least
 *     AUTO_GATE_MIN_CLAIMS DISTINCT claims — fewer go to human review,
 *     never auto-publish. Three copies of one fact are ONE fact
 *     (normalized-text dedupe). Then the summary floor: at least
 *     AUTO_GATE_MIN_SUMMARY_SENTENCES sentences AND at least
 *     AUTO_GATE_MIN_SUMMARY_WORDS words — a one-liner body is a thin
 *     draft, whatever its claim count. Both sit AFTER the topic check
 *     and after the report basis, the totality and the grounding — so
 *     the verdict names the FIRST failing rule in gate order.
 *  7. THE VERDICT (ADR-0086 §3): the document must carry a `verdict` —
 *     model-authored (prompt v4) or Soul-authored (rewrite v2). Absent
 *     ⇒ `requires_review` / `missing_verdict`. A verdict-less draft
 *     never reaches Gemini (owner order (i): Gemini only for approved
 *     posts) — it goes to human review.
 *
 * WHAT THE VERDICT CARRIES: the report's own limitation labels ride EVERY
 * verdict verbatim — the machine never claims semantic proof; the labels
 * (`lexical_presence_not_truth`, `marker_lists_are_not_exhaustive`, …) are
 * the honest boundary of what "grounded" means here.
 *
 * WHAT THE GATE NEVER DOES: no database access, no provider call, no
 * publish, no approval minted. The verdict is DATA; the DURABLE transition
 * (`approveDraftForAutoPublication`) is a separate, independently-gated
 * step — eligibility is NOT activation, and a non-eligible verdict can
 * never flip a row (the transition refuses it before any write).
 *
 * TOTAL and JSON-equal deterministic over the stored bytes (the house
 * pattern): the same bytes always yield the same verdict shape.
 */

/** The gate's own version — bump ONLY with a documented contract change. */
export const AUTO_GATE_VERSION = 'ag2' as const;

/**
 * Minimum substance for auto-publish (ADR-0079 §3.7a): a draft bridges
 * ONLY with at least this many claims. Fewer claims go to human review,
 * never auto-publish — a 1-claim story cannot prove a post's substance.
 * Honest consequence: with 1-claim stories everywhere, NOTHING
 * auto-publishes until ingestion improves — which is the point.
 */
export const AUTO_GATE_MIN_CLAIMS = 3 as const;

/**
 * Minimum summary substance (ADR-0086 §2, the reference bar): a body
 * under 2 sentences or under 100 words is a one-liner, whatever its
 * claim count — msg 31 passed the claim count with one sentence.
 * Sentences end on `[.!؟?]` followed by whitespace/end, so `3.79`
 * decimals never split. Words are whitespace-separated tokens.
 */
export const AUTO_GATE_MIN_SUMMARY_SENTENCES = 2 as const;
export const AUTO_GATE_MIN_SUMMARY_WORDS = 100 as const;

/**
 * SHORT NEWS (ADR-0092 §2, owner order 2026-12-06; bar raised Phase 65
 * order 5, owner order 2026-12-06): a compact post format for brief
 * items. The Dec 6 live evidence: 3 drafts refused for
 * `insufficient_summary` (source excerpts ~100 chars — too thin for a
 * 100-word body, but real news). A brief is a legitimate format, NOT
 * a thin main post: it needs at least TWO distinct facts OR a real
 * quote, and a real summary (≥1 sentence, ≥15 words), and it is still
 * on-topic (the topic filter runs BEFORE this), still real facts,
 * still a photo (the send-time photo rule is unchanged), and a quote
 * only from a named source (the quote rule is unchanged). NO verdict
 * is required — a brief is a news flash, not an analysis. The 100–200
 * word bar stays for the main editorial posts; short news is a
 * separate, legitimate format.
 *
 * The bar was RAISED from ≥1 claim because the old bar let an
 * ANNOUNCEMENT through: the Dec 6 ~23:18 Corenswet / Superman DCU
 * draft had exactly ONE vague claim, no quote, and a one-sentence
 * summary ("he reacted and talked about the path ahead") — a topic
 * with no substance, not a post. One vague fact is not a brief; a
 * brief needs a second distinct fact to stand on, or a real quote
 * (the mapper guarantees credible attribution when it writes the
 * `quote` field, so its presence IS a real quote).
 *
 * The summary must ALSO be a BRIEF (<100 words, the full bar's
 * floor): a 1-claim draft with a 113-word body is a thin MAIN post
 * with a padded body, not a brief — it stays `insufficient_claims`.
 * Only a genuinely short body qualifies as short news.
 */
export const AUTO_GATE_SHORT_MIN_CLAIMS = 1 as const;
export const AUTO_GATE_SHORT_MIN_DISTINCT_CLAIMS = 2 as const;
export const AUTO_GATE_SHORT_MIN_SENTENCES = 1 as const;
export const AUTO_GATE_SHORT_MIN_WORDS = 15 as const;
export const AUTO_GATE_SHORT_MAX_WORDS = 99 as const;

/**
 * The typed refusal family: the gate found the stored basis UNUSABLE —
 * these are NOT review outcomes, they are the fail-closed "no measurable
 * basis" refusals. The detail carries the underlying typed reason verbatim
 * where one exists (bounded, stable — never free text).
 */
export type AutoGateRefusalReason =
  // Phase 76: stored evidence below the shared 800-char floor, or the
  // SOURCE item re-classifies as reject (minor screen talk etc.).
  | 'thin_evidence'
  | 'insufficient_evidence_declared'
  | 'repetitive_rewrite'
  | 'spoiler_not_isolated'
  | 'off_topic_source'
  | 'document_unreadable'
  | 'composition_not_sendable'
  | 'report_absent'
  | 'report_malformed'
  | 'report_version_unsupported'
  | 'snapshot_identity_invalid'
  | 'no_claims'
  | 'report_claims_incomplete';

/** One per-claim review entry: the index + the guard's OWN finding codes. */
export interface AutoGateReviewClaim {
  readonly claimIndex: number;
  readonly findings: readonly string[];
}

export type AutoGateVerdict =
  | {
      readonly kind: 'refused';
      readonly reason: AutoGateRefusalReason;
      readonly detail: string;
    }
  | {
      readonly kind: 'requires_review';
      readonly reason:
        | 'fact_guard_findings'
        | 'insufficient_claims'
        | 'off_topic_discount'
        | 'insufficient_summary'
        | 'missing_verdict';
      readonly claims: readonly AutoGateReviewClaim[];
      readonly limitationLabels: readonly string[];
    }
  | {
      readonly kind: 'eligible_auto';
      readonly claimCount: number;
      readonly factGuardVersion: number;
      readonly limitationLabels: readonly string[];
    }
  | {
      /** ADR-0092 §2 — short news: a brief that meets the short bar
       * (≥1 grounded claim, ≥1 sentence, ≥15 words). It publishes as
       * a compact post, NOT a 100-word main editorial. No verdict
       * required. The bridge treats it like `eligible_auto` for the
       * rewrite + publish path, and records it distinctly. */
      readonly kind: 'eligible_short';
      readonly claimCount: number;
      readonly factGuardVersion: number;
      readonly limitationLabels: readonly string[];
    };

/** Count sentences: split on `[.!؟?]` followed by whitespace/end, so a
 * `3.79` decimal never splits a sentence. An unterminated tail counts
 * as one sentence; empty text counts zero. */
export function countSummarySentences(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return trimmed
    .split(/[.!؟?]+(?=\s|$)/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0).length;
}

/** Count whitespace-separated words; empty text counts zero. */
export function countSummaryWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return trimmed.split(/\s+/u).length;
}

/** The claim texts of a stored document's modelClaims (strings only). */
function readClaimTexts(claims: readonly unknown[]): readonly string[] {
  const texts: string[] = [];
  for (const claim of claims) {
    if (typeof claim === 'object' && claim !== null && !Array.isArray(claim)) {
      const text = (claim as Record<string, unknown>)['text'];
      if (typeof text === 'string') {
        texts.push(text);
      }
    }
  }
  return texts;
}

/** Whether the stored document carries a real quote (ADR-0086 §6):
 * the mapper writes the `quote` field ONLY with credible attribution,
 * so a present, non-empty quote text IS a real quote — no
 * re-validation here. */
function documentExcerpt(document: Record<string, unknown>): string {
  const report = document['sourceReport'];
  const text =
    typeof report === 'object' && report !== null
      ? (report as Record<string, unknown>)['excerptText']
      : undefined;
  return typeof text === 'string' ? text : '';
}
function hasDocumentQuote(
  document: Record<string, unknown>,
  claimTexts: readonly string[],
): boolean {
  const quote = document['quote'];
  if (typeof quote !== 'object' || quote === null || Array.isArray(quote)) {
    return false;
  }
  const text = (quote as Record<string, unknown>)['text'];
  // Phase 76: the SAME verbatim + story-related validator as the
  // mapper and the renderer — an old stored quote earns nothing here
  // that it would not earn at creation or render.
  return (
    typeof text === 'string' &&
    isVerbatimCredibleQuote(
      {
        text,
        attribution: (quote as Record<string, unknown>)['attribution'] as string | undefined,
      },
      documentExcerpt(document),
      [
        typeof document['gameName'] === 'string' ? document['gameName'] : '',
        typeof document['headlineFa'] === 'string' ? document['headlineFa'] : '',
        ...claimTexts,
      ].join('\n'),
    )
  );
}
function documentQuoteText(document: Record<string, unknown>): string {
  const q = document['quote'];
  return typeof q === 'object' &&
    q !== null &&
    typeof (q as Record<string, unknown>)['text'] === 'string'
    ? ((q as Record<string, unknown>)['text'] as string)
    : '';
}

/**
 * ADR-0092 §2, bar raised Phase 65 order 5 — the short-news bar. A
 * draft that fails the full (100-word / 3-claim) bar is a SHORT NEWS
 * candidate when it still has at least one grounded claim, at least
 * TWO distinct facts OR a real quote, and a real BRIEF summary (≥1
 * sentence, 15–99 words). The topic filter already ran (step 6), so
 * a short-news item is on-topic by construction. A fragment (0
 * sentences or <15 words) is not a brief — it stays thin. A long
 * body (≥100 words) is not a brief either — it is a thin main post,
 * and stays `insufficient_claims`. A single vague claim with no
 * quote is an announcement, not a brief — it stays thin too.
 */
function meetsShortNewsBar(input: {
  readonly claimCount: number;
  readonly distinctClaimCount: number;
  readonly hasQuote: boolean;
  readonly summaryText: string;
}): boolean {
  const words = countSummaryWords(input.summaryText);
  return (
    input.claimCount >= AUTO_GATE_SHORT_MIN_CLAIMS &&
    (input.distinctClaimCount >= AUTO_GATE_SHORT_MIN_DISTINCT_CLAIMS || input.hasQuote) &&
    countSummarySentences(input.summaryText) >= AUTO_GATE_SHORT_MIN_SENTENCES &&
    words >= AUTO_GATE_SHORT_MIN_WORDS &&
    words <= AUTO_GATE_SHORT_MAX_WORDS
  );
}

/** The document-shape failure reasons (the strict reader's own family). */
/** Phase 78: a heavy claim's Exa search ran and matched no token.
 * Surfaced in every verdict's limitation labels (persisted by the
 * auto-approval store), never a verdict change: the claim is grounded
 * in the stored evidence, a lexical search miss is not disproof, and
 * requires_review retires after 3 bridge ticks — holding it there
 * would auto-reject grounded sales/legal posts on a search miss. */
export const HEAVY_CORROBORATION_MISS_LABEL = 'heavy_claim_corroboration_miss';

const DOCUMENT_SHAPE_FAILURES: ReadonlySet<string> = new Set([
  'malformed_json',
  'unsupported_version',
  'malformed_document',
  'empty_headline',
] as const);

/**
 * The gate order is FAIL-CLOSED and fixed: the document basis first (the
 * send path's own discipline), then the report basis, then the totality,
 * then the per-claim grounding, then the topic (a discount draft is a
 * policy rejection, decided before any substance counting), then the
 * substance (count, then distinct facts, then the summary floor), then
 * the verdict. The first failure wins — nothing is repaired, guessed
 * or partially evaluated.
 */
/** The SOURCE item behind a draft, when the caller has it (bridge and
 * scheduler do): re-classified with the CURRENT classifier over the
 * same stored fields intake judged, so a draft approved under older
 * rules is judged by today's. */
export interface AutoGateSource {
  readonly title: string;
  readonly excerpt?: string;
  readonly canonicalUrl?: string | null;
  readonly categories?: readonly string[];
}

export function evaluateAutoPublishGate(
  documentJson: string,
  source?: AutoGateSource,
): AutoGateVerdict {
  // 1. THE DOCUMENT RE-READ through the send path's strict reader: the
  //    renderer validates the shape AND the composition caps in ONE pass —
  //    a draft that cannot be rendered can never be AUTO-approved (a doomed
  //    publication is never created quietly). ADR-0071: the claim `status`
  //    is NOT policed here anymore — the renderer accepts a claim on its
  //    text alone by owner order, and the fact-guard report basis below is
  //    the internal gate that still decides eligibility.
  const rendered = renderEditorialPostText(documentJson);
  if (!rendered.ok) {
    const reason = rendered.reason as EditorialPostRenderFailureReason;
    if (DOCUMENT_SHAPE_FAILURES.has(reason)) {
      return {
        kind: 'refused',
        reason: 'document_unreadable',
        detail: reason,
      };
    }
    return {
      kind: 'refused',
      reason: 'composition_not_sendable',
      detail: reason,
    };
  }

  // 2. THE STORED DOCUMENT, parsed once more for the claim/report reading
  //    (the renderer already proved the shape parseable and validated).
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentJson);
  } catch {
    // Unreachable after the renderer's ok — kept for the TOTAL contract.
    return { kind: 'refused', reason: 'document_unreadable', detail: 'malformed_json' };
  }
  const document = parsed as Record<string, unknown>;
  // Phase 76, before everything else measurable: the shared evidence
  // floor over the STORED excerpt (an old ready/auto-approved thin
  // draft is rejected here, however clean its report is), then the
  // source re-classification when the caller supplied the item.
  if (!hasSufficientEvidence(documentExcerpt(document))) {
    return { kind: 'refused', reason: 'thin_evidence', detail: 'evidence_below_floor' };
  }
  if (source !== undefined) {
    // Screen family only: guides/commerce/provider rules keep their
    // existing lanes and counts; this re-check exists for the minor
    // interview class approved under older rules.
    const lane = classifyEditorial(source);
    if (
      lane.lane === 'reject' &&
      ['minor_screen_talk', 'low_interest_screen', 'routine_screen', 'thin_geek_item'].includes(
        lane.reason,
      )
    ) {
      return { kind: 'refused', reason: 'off_topic_source', detail: lane.reason };
    }
  }
  const modelClaims = Array.isArray(document['modelClaims']) ? document['modelClaims'] : [];
  if (modelClaims.length === 0) {
    return { kind: 'refused', reason: 'no_claims', detail: 'document_has_zero_model_claims' };
  }

  // 3. THE FACT-GUARD REPORT BASIS: absent/malformed/unsupported/identity.
  const read = readFactGuardReport(parsed);
  if (read.kind === 'absent') {
    return { kind: 'refused', reason: 'report_absent', detail: 'fact_guard_key_not_written' };
  }
  if (read.kind === 'malformed') {
    return { kind: 'refused', reason: 'report_malformed', detail: 'fact_guard_v1_shape_refused' };
  }
  if (read.kind === 'unsupported_version') {
    return {
      kind: 'refused',
      reason: 'report_version_unsupported',
      detail: 'fact_guard_version_not_v1',
    };
  }
  const report = read.report;
  const corroboration = document['externalCorroboration'];
  const limitationLabels =
    typeof corroboration === 'object' &&
    corroboration !== null &&
    (corroboration as Record<string, unknown>)['heavyCorroborationMiss'] === true
      ? [...report.limitations, HEAVY_CORROBORATION_MISS_LABEL]
      : report.limitations;
  if (report.evaluationStatus === 'invalid_snapshot_identity') {
    return {
      kind: 'refused',
      reason: 'snapshot_identity_invalid',
      detail: 'fact_guard_could_not_bind_the_snapshot',
    };
  }

  // 4. THE TOTALITY: the report must cover EXACTLY the document's own
  //    claim indices — 0..n-1, each once, no strangers.
  const claimResults: readonly FactGuardClaimResult[] = report.claims;
  const expectedIndices = modelClaims.length;
  const seen = new Set<number>();
  for (const result of claimResults) {
    const index = result.claimIndex;
    if (!Number.isInteger(index) || index < 0 || index >= expectedIndices || seen.has(index)) {
      return {
        kind: 'refused',
        reason: 'report_claims_incomplete',
        detail: 'report_does_not_cover_the_document_claims_exactly',
      };
    }
    seen.add(index);
  }
  if (seen.size !== expectedIndices) {
    return {
      kind: 'refused',
      reason: 'report_claims_incomplete',
      detail: 'report_does_not_cover_the_document_claims_exactly',
    };
  }

  // 5. THE GROUNDING: the report's OWN reviewRequired per claim — the
  //    machine never publishes a claim it cannot ground in the stored
  //    excerpt (references alone are not semantic proof; the limitation
  //    labels ride the verdict verbatim).
  const reviewClaims = claimResults
    .filter((result) => result.reviewRequired === true)
    .map((result) => ({
      claimIndex: result.claimIndex,
      findings: result.findings.map((finding) => finding.code),
    }));
  if (reviewClaims.length > 0) {
    return {
      kind: 'requires_review',
      reason: 'fact_guard_findings',
      claims: reviewClaims,
      limitationLabels,
    };
  }

  // 6. THE TOPIC (ADR-0086 §7): a discount/deal/off-topic draft is a
  // POLICY rejection, decided BEFORE the substance count — a toaster
  // with 3 grounded claims is still a toaster. The classifier is
  // deterministic over the document's own headline + summary + claim
  // texts; the bridge translates this verdict into a terminal
  // retirement (the gate itself never writes).
  const claimTexts = readClaimTexts(modelClaims);
  const topic = classifyEditorial({
    title: typeof document['headlineFa'] === 'string' ? document['headlineFa'] : '',
    excerpt: typeof document['summaryFa'] === 'string' ? document['summaryFa'] : undefined,
    claimTexts,
  });
  if (topic.lane === 'reject' && topic.hardReject) {
    return {
      kind: 'requires_review',
      reason: 'off_topic_discount',
      claims: modelClaims.map((_, index) => ({ claimIndex: index, findings: [] })),
      limitationLabels,
    };
  }

  // Phase 87 (msg 111): a raw draft that itself said the evidence was
  // not enough to summarize never passes or gets polished (the raw
  // fields survive a rewrite, so an already-rewritten one is caught
  // too), and an already-rewritten post — any prompt version — must
  // pass today's near-duplicate guard before it can bridge or send.
  // A clean older rewrite passes untouched; a repetitive one is
  // refused (the bridge retires it, the scheduler dead-letters it —
  // the queue is never stranded, and no sentence is deleted for it).
  const textField = (key: string) =>
    typeof document[key] === 'string' ? (document[key] as string) : '';
  if (
    declaresInsufficientEvidence(
      [
        textField('headlineFa'),
        textField('summaryFa'),
        textField('rawHeadlineFa'),
        textField('rawSummaryFa'),
        ...claimTexts,
      ].join('\n'),
    )
  ) {
    return {
      kind: 'refused',
      reason: 'insufficient_evidence_declared',
      detail: 'raw_draft_declared_insufficient_evidence',
    };
  }
  const rewriteBlock = document['rewrite'];
  if (
    typeof rewriteBlock === 'object' &&
    rewriteBlock !== null &&
    (rewriteBlock as Record<string, unknown>)['status'] === 'rewritten'
  ) {
    const repetition = checkRewriteRepetition({
      headlineFa: textField('headlineFa'),
      summaryFa: textField('summaryFa'),
      verdictFa: textField('verdict'),
    });
    if (!repetition.ok) {
      return { kind: 'refused', reason: 'repetitive_rewrite', detail: repetition.code };
    }
  }

  // Phase 88: a rewritten post whose own words mark a plot spoiler
  // but carries no isolated beat is held, never blurred whole and
  // never sent visible. Unrewritten drafts are judged after rewrite.
  if (
    typeof rewriteBlock === 'object' &&
    rewriteBlock !== null &&
    (rewriteBlock as Record<string, unknown>)['status'] === 'rewritten' &&
    hasSpoilerMarker(`${textField('headlineFa')}\n${textField('summaryFa')}`) &&
    !isIsolatedSpoiler(
      textField('summaryFa'),
      typeof document['spoilerSentence'] === 'string'
        ? (document['spoilerSentence'] as string)
        : undefined,
    )
  ) {
    return { kind: 'refused', reason: 'spoiler_not_isolated', detail: 'spoiler_not_isolated' };
  }

  // 7. THE SUBSTANCE COUNT (ADR-0079 §3.7a): fewer than
  // AUTO_GATE_MIN_CLAIMS claims go to human review, never auto-publish.
  // It sits after the no_claims refusal AND after the report basis, the
  // totality, the grounding and the topic — so the verdict names the
  // FIRST failing rule in gate order: a thin draft without a report is
  // refused (not reviewed), a thin draft with an ungrounded claim
  // reports its finding, a discount draft reports its topic, and only
  // a thin draft that is otherwise fully grounded and on-topic reports
  // the count. The per-claim entries carry no findings — the COUNT is
  // the reason, not any one claim — and the report's limitation labels
  // ride verbatim.
  // ADR-0092 §2: before returning `insufficient_claims`, check the
  // SHORT-NEWS bar — a brief with ≥2 distinct facts (or a real quote)
  // and a real summary is eligible as short news, not a thin main post.
  // Phase 71: substance counts the body alone — a پ.ن never pads it.
  const summaryText = splitTrailingPostscript(
    typeof document['summaryFa'] === 'string' ? document['summaryFa'] : '',
  ).body;
  const distinctClaimCount = countMeaningfulDistinctClaims(claimTexts, documentQuoteText(document));
  // Phase 87: rich evidence with under three meaningful claims is an
  // extraction failure (the ladder repairs new drafts; a stored one
  // stays in review and retires), never eligible_short. A genuinely
  // thin brief keeps the short bar exactly as before.
  const richUnderExtracted =
    documentExcerpt(document).trim().length >= EDITORIAL_EVIDENCE_RICH_CHARS &&
    distinctClaimCount < AUTO_GATE_MIN_CLAIMS;
  const shortNewsBar = {
    claimCount: modelClaims.length,
    distinctClaimCount,
    hasQuote: hasDocumentQuote(document, claimTexts),
    summaryText,
  };
  if (modelClaims.length < AUTO_GATE_MIN_CLAIMS) {
    if (!richUnderExtracted && meetsShortNewsBar(shortNewsBar)) {
      return {
        kind: 'eligible_short',
        claimCount: expectedIndices,
        factGuardVersion: report.factGuardVersion,
        limitationLabels,
      };
    }
    return {
      kind: 'requires_review',
      reason: 'insufficient_claims',
      claims: modelClaims.map((_, index) => ({ claimIndex: index, findings: [] })),
      limitationLabels,
    };
  }

  // 8. THE SUBSTANCE DEPTH (ADR-0086 §2): three copies of one fact are
  // ONE fact (normalized-text dedupe), and a one-liner body is a thin
  // draft whatever its claim count — msg 31 passed the count with one
  // sentence. Both go to human review, never auto-publish.
  // ADR-0092 §2: the short-news bar applies here too — a brief that
  // meets it is eligible as short news.
  if (distinctClaimCount < AUTO_GATE_MIN_CLAIMS) {
    if (!richUnderExtracted && meetsShortNewsBar(shortNewsBar)) {
      return {
        kind: 'eligible_short',
        claimCount: expectedIndices,
        factGuardVersion: report.factGuardVersion,
        limitationLabels,
      };
    }
    return {
      kind: 'requires_review',
      reason: 'insufficient_claims',
      claims: modelClaims.map((_, index) => ({ claimIndex: index, findings: [] })),
      limitationLabels,
    };
  }
  if (
    countSummarySentences(summaryText) < AUTO_GATE_MIN_SUMMARY_SENTENCES ||
    countSummaryWords(summaryText) < AUTO_GATE_MIN_SUMMARY_WORDS
  ) {
    if (!richUnderExtracted && meetsShortNewsBar(shortNewsBar)) {
      return {
        kind: 'eligible_short',
        claimCount: expectedIndices,
        factGuardVersion: report.factGuardVersion,
        limitationLabels,
      };
    }
    return {
      kind: 'requires_review',
      reason: 'insufficient_summary',
      claims: modelClaims.map((_, index) => ({ claimIndex: index, findings: [] })),
      limitationLabels,
    };
  }

  // 9. THE VERDICT (ADR-0086 §3): the document must carry a `verdict`
  // — model-authored (prompt v4) or Soul-authored (rewrite v2). Absent
  // ⇒ human review: a verdict-less draft never reaches Gemini (owner
  // order (i) — Gemini only for approved posts).
  const verdictText = document['verdict'];
  if (typeof verdictText !== 'string' || verdictText.trim().length === 0) {
    return {
      kind: 'requires_review',
      reason: 'missing_verdict',
      claims: modelClaims.map((_, index) => ({ claimIndex: index, findings: [] })),
      limitationLabels,
    };
  }

  return {
    kind: 'eligible_auto',
    claimCount: expectedIndices,
    factGuardVersion: report.factGuardVersion,
    limitationLabels,
  };
}
