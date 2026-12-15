/**
 * `editorial.prepare_draft` handler (Phase 5A — ADR-0042 §5): the FIRST
 * integrated local source→draft path. ONE bounded handler execution:
 *
 *   load source_item → verify stored snapshot hash → reuse stable result
 *   → build traceable evidence → call the EXISTING `createAiDraftService`
 *   (real allowlist/budget/deadline/validation) → fenced atomic commit
 *   (story + source_report claim + mentions evidence + ai_runs row + ready
 *   draft + source_item→processed).
 *
 * Typed-outcome contract (Posidon R1.11 — stable execution; R1.11.1):
 * - unknown source item / missing source row → PERMANENT
 *   (`editorial_source_item_missing` / `editorial_source_missing`): retries
 *   cannot conjure a missing reference.
 * - stored-hash mismatch → PERMANENT `editorial_snapshot_mismatch`: the
 *   handler NEVER processes an imaginary snapshot.
 * - evidence input whose FULL defined text (title + body, BEFORE any
 *   truncation) exceeds the AI input byte bound → PERMANENT
 *   `editorial_input_invalid` (R1.11.1): a data property; truncation may
 *   never smuggle an oversized input past the AI limit. ZERO provider
 *   calls and ZERO AI charges for the rejection; the stored item text is
 *   never rewritten.
 * - a schema-valid draft with NO claim traceable to the request evidence
 *   → PERMANENT `editorial_no_traced_claim` (R1.11.1, editorial boundary
 *   only — the general AI schema is unchanged): never a ready draft, never
 *   a processed item; the REAL run is recorded as `invalid`; terminal
 *   because the identical input would deterministically repeat (no storm).
 * - provider SAFETY REFUSAL → PERMANENT `editorial_ai_refused`: terminal,
 *   no model/provider hopping (ADR-0041 contract preserved).
 * - the stored source snapshot changed between the identity-checked read
 *   and the commit → PERMANENT `editorial_snapshot_changed` (R1.11.1):
 *   the SQL snapshot predicate made the WHOLE atomic commit a no-op —
 *   zero editorial rows, zero processed flip. DISTINCT from a lost job
 *   fence; the consumed provider budget is NOT refunded; terminal because
 *   a retry would re-read the same stale identity (never a hot loop).
 * - typed AI deferrals (gate off, binding missing, budget store
 *   failure, deadline, provider unavailable/auth, circuit open,
 *   eligibility unverified, no free path, config invalid) → RECOVERABLE
 *   retry with the stable `job_handler_retryable_error` code; the
 *   engine's own bounded attempt budget and backoff own the schedule.
 *   Zero network happens behind the AI service's fail-closed gates.
 *   A `circuit_open` deferral means the breaker is holding provider
 *   calls AND charges, so the retry costs nothing until the cooldown
 *   passes. EXCEPTION
 *   (ADR-0083): `budget_pressure` / `budget_denied` PARK until after
 *   the next Tehran midnight (`job_budget_parked`, run_after = midnight
 *   + 5 min) — the daily budget resets at the day boundary, so no
 *   same-day retry can succeed; parking preserves the remaining
 *   attempts for when units exist instead of burning all 3 in minutes
 *   and dead-lettering. The item is NOT a quality rejection and is
 *   never written into the 30-day negative cache.
 * - mid-commit storage failure → propagates: the engine classifies it as
 *   transient (`job_internal_error`) and reschedules; the atomic batch
 *   guarantees NO partial editorial state and NO fake processed.
 * - a stale generation that loses the SQL ownership fence reports a
 *   recoverable retry; it can never write over a newer generation's state.
 *
 * R1.13 (Phase 5C-1 — candidate discovery, AFTER validation/reuse and
 * BEFORE any provider work): the handler derives the snapshot's ≤3 durable
 * fingerprints (url / content_hash / title_key — pure, versioned `sc1`
 * namespace) and performs AT MOST THREE parameterized prefix lookups
 * (≤9-row probe each) against the multi-owner `story_fingerprints` index.
 * The outcome is a versioned `candidateDiscovery` report — a PROPOSAL of
 * possibly-related previously-indexed stories at the lookup moment: NEVER
 * a merge, never truth verification, no confidence or trust raise. The
 * report and the NEW story's fingerprints travel inside the SAME fenced
 * atomic batch as the draft (≤3 extra INSERT statements, same fence AND
 * snapshot predicates): a lost fence or changed snapshot writes NO draft
 * AND NO fingerprint. A lookup DB error is NEVER a fabricated empty
 * success — it maps onto the engine's typed bounded retry with ZERO
 * provider calls and ZERO AI charges (the lookup runs before the AI).
 * Replay/reuse happens BEFORE the lookup: no backfill, no rewritten
 * report, no repeated AI spend. Exactly-once cross-story visibility is
 * NOT claimed: two stories committed simultaneously may not see each
 * other at their lookup moments.
 *
 * R1.15 (Phase 5C-3 — exact-content draft reuse with preserved
 * provenance): AFTER the input gates and BEFORE any provider work, the
 * handler reuses the SAME content_hash lookup outcome the discovery already
 * produced (NO extra probe) and attempts a VERIFIED reuse of one existing
 * stable result for the EXACT same full composed text:
 *
 *  1. REPLAY FAST-PATH: one indexed read proves whether THIS item already
 *     carries a durable source_report attachment (its claim + evidence +
 *     processed flip landed atomically in an earlier generation) — success
 *     with ZERO writes and ZERO provider involvement. R1.15.1 (Posidon P1):
 *     the relation answers ONLY when it is PROVABLY the CURRENT snapshot's
 *     — its story must still own a ready draft whose IMMUTABLE document
 *     basis (sourceReport + evidenceGuard.snapshot) byte-verifies THIS
 *     snapshot's full composed text. An OLD relation of a DIFFERENT
 *     snapshot (the item's text changed underneath it) is NEVER a success:
 *     it falls through and the new text takes its own honest path; the old
 *     provenance is never rewritten, reattributed, or presented as the new
 *     snapshot's result.
 *  2. VERIFIED TARGET: each candidate (the DIRECTLY-resolved group-anchor
 *     owner FIRST, then the probe page) must BOTH still own a usable ready
 *     draft at the pipeline's draft version AND REALLY equal the current
 *     full composed text through the draft's IMMUTABLE document basis
 *     (R1.15.1 — Posidon P2: the equality basis is the draft's own
 *     document record, never a mutable source_items row alone). The
 *     fingerprint is the LOCATOR; the DECISION is the byte-exact
 *     comparison — stale, corrupt, or foreign fingerprints can never cause
 *     a wrong reuse, and numbers, negations, units, and Persian/Latin
 *     digits are never equated.
 *  3. FENCED REUSE COMMIT: the reusing item's OWN deterministic
 *     source_report claim + mentions evidence + its processed flip — ONE
 *     atomic batch under the job fence, the item's snapshot predicate, AND
 *     the extended target-validity predicate (R1.15.1: the EXACT verified
 *     document bytes AND the compared original reference-row identity are
 *     re-evaluated INSIDE the batch). The reused draft/story/report
 *     documents are NEVER rewritten; the second provenance is added, never
 *     substituted; confidence/trust stay untouched; NO ai_runs row exists
 *     because NO provider call happens (a provider that never ran is never
 *     fabricated).
 *  4. GROUP UNIQUENESS UNDER CONCURRENCY: every NORMAL commit now also
 *     writes the group-unique exact-content anchor (`sc1:<digest>`, no
 *     story suffix). A concurrent second commit of the same full content
 *     collides on the anchor's PRIMARY KEY and its WHOLE batch rolls back
 *     with ZERO effects (typed `contentTaken`): the loser records its REAL
 *     provider run (it happened and stays charged — never presented as
 *     used in any final output) and retries into the verified reuse path.
 *     Exactly-once provider behavior is NOT claimed; one stable result
 *     per exact content IS enforced in SQL.
 *  5. DIRECT ANCHOR RESOLUTION (R1.15.1 — Posidon P3): the group anchor's
 *     owner is resolved by ONE parameterized PRIMARY-KEY point read
 *     (`kind = ? AND value = ?`) — INDEPENDENT of the ≤9-row discovery
 *     probe page (no LIMIT growth, no unbounded scan). A valid, ready
 *     owner outside the probe page is therefore STILL reusable with ZERO
 *     new provider calls/charges. When the anchor EXISTS and NO candidate
 *     verifies (an invalid/unusable owner), the handler returns the typed
 *     PERMANENT `editorial_exact_content_blocked` BEFORE any provider
 *     work: the paid provider→conflict→retry cycle is never entered, the
 *     outcome is honest and bounded, and no anchor is ever taken over or
 *     deleted. Two providers in a REAL race may still both run (their REAL
 *     costs stay recorded); the anchor rollback contract is unchanged.
 *
 * Honest scope limits (recorded, never hidden): the reuse probe is bounded
 * by the SAME ≤9-row discovery probe page PLUS the directly-resolved anchor
 * owner (R1.15.1) — stories beyond both are not consulted this round
 * (overflow is logged); historical stories WITHOUT sc1 content fingerprints
 * are not consulted (NO backfill); historical/seeded drafts WITHOUT a
 * coherent immutable document basis are NOT verifiable and therefore NOT
 * reusable targets (documented conservative limit — R1.15.1 makes the
 * draft's own document record the equality basis); a reuse target whose
 * draft died between lookup and commit is a typed bounded retry that
 * re-decides honestly; a replay whose existing relation cannot be re-proven
 * against a usable draft falls through conservatively (never a fake
 * success claim for an unprovable attachment).
 */
import type { JobHandler, HandlerOutcome, JobExecutionContext } from '../../domain/jobs/handler';
import type { EditorialPrepareDraftPayload } from '../../domain/jobs/payloads';
import type { DbExecutor } from '../../adapters/db/db-executor';
import {
  addSourceItemGamePageUrls,
  addSourceItemImage,
  addSourceItemImages,
  addSourceItemVideo,
  commitEditorialResult,
  commitEditorialReuse,
  findDraftForStory,
  findEditorialSource,
  findEditorialSourceAttachment,
  findEditorialSourceItem,
  findEntityMentionMatches,
  findStoryCandidatesByEntities,
  findStoryCandidatesByFingerprints,
  findStoryIdByExactContentAnchor,
  findStableEditorialResult,
  recordEditorialAiRun,
  type EditorialCommitInput,
  type EditorialSourceAttachmentRow,
  type EditorialSourceItemRow,
  type EditorialSourceRow,
  type StoryCandidateLookupOutcome,
  type StoryEntityCandidateOutcome,
} from '../../adapters/db/editorial-store';
import type { AiDraftService } from '../ai/draft-service';
import type { EventRelationService } from '../ai/event-relation-service';
import type {
  EventRelationAttemptRecord,
  EventRelationOutcome,
  EventRelationPairOutcome,
} from '../../domain/ai/event-relation-types';
import type { AiAttemptRecord, AiDeferredReason, AiOutcome } from '../../domain/ai/types';
import { AI_BOUNDS } from '../../domain/ai/policy';
import { AI_CIRCUIT_BREAKER_COOLDOWN_MS } from '../ai/ai-circuit-breaker';
import { canonicalizeJson } from '../../domain/jobs/payloads';
import { sha256Hex } from '../../shared/ids/idempotency-key';
import {
  aiRunIdForAttempt,
  aiRunIdForDraftProviderAttempt,
  aiRunIdForRelationAttempt,
  draftIdForStory,
  editorialAiInputHash,
  exactContentReuseClaimId,
  mentionsEvidenceId,
  sourceReportClaimId,
  storyIdForSnapshot,
  storyKeyForSnapshot,
  EDITORIAL_DRAFT_VERSION,
} from '../../domain/editorial/identity';
import {
  buildAiEvidenceInput,
  buildDraftDocument,
  buildFullEvidenceText,
  buildMentionsEvidence,
  buildSourceReportClaim,
  buildTraceableExcerpt,
  EDITORIAL_CREATED_BY,
  EDITORIAL_EXCERPT_MAX_CHARS,
  hasSufficientEvidence,
} from '../../domain/editorial/mapper';
import { buildEvidenceGuardReport } from '../../domain/editorial/evidence-guard';
import { buildFactGuardReport, type FactGuardReport } from '../../domain/editorial/fact-guard';
import type {
  ExaEnrichmentRecord,
  ExternalCorroborationRecord,
} from '../../domain/editorial/exa-records';
import { EXA_ENRICHMENT_UNCERTAIN_MAX_CHARS, type ExaEnrichmentService } from './exa-enrichment';
import { disabledEventRelationReport } from '../../domain/editorial/event-relation-decision';
import {
  buildEventRelationCandidatesReport,
  planEntityProbes,
  EVENT_RELATION_MAX_PAIR_EVALUATIONS,
  EVENT_RELATION_MAX_ROWS_PER_PROBE,
} from '../../domain/editorial/event-relation-candidates';
import { EVENT_RELATION_BOUNDS } from '../../domain/ai/event-relation-policy';
import { awaitWithDeadline, type DeadlineTimeoutScheduler } from '../../shared/time/deadline-wait';
import { msUntilNextBudgetResume } from '../../shared/time/tehran-day';
import { pacedRetryDelayMs } from '../ai/ai-budget-pressure';
import { DRAFT_MAX_AGE_MS, isDraftStale } from '../../domain/publishing/draft-freshness';
import type { EventRelationAttemptObservation } from '../../domain/ai/event-relation-types';
import {
  buildEventRelationPairBundle,
  type EventRelationPairBundle,
} from '../../domain/editorial/event-relation-evidence';
import {
  buildEventRelationDecisionReport,
  type EventRelationDecisionReport,
  type EventRelationPairAttempt,
  type EventRelationPairState,
} from '../../domain/editorial/event-relation-decision';
import {
  FINGERPRINT_LOOKUP_ROW_LIMIT,
  buildStoryFingerprints,
  planFingerprintLookups,
} from '../../domain/editorial/story-fingerprints';
import {
  exactContentAnchorValue,
  exactContentDigest,
  readReuseDocumentBasis,
  selectExactContentReuseTarget,
  verifyExactContentReuseCandidate,
  type ReuseCandidateVerification,
} from '../../domain/editorial/exact-content';
import { buildCandidateDiscoveryReport } from '../../domain/editorial/candidate-discovery';
import {
  NEAR_DUP_CANDIDATE_LIMIT,
  NEAR_DUP_WINDOW_MS,
  classifyNearDupScore,
  sameStoryEvent,
  scoreNearDup,
  STORY_EVENT_WINDOW_MS,
  type NearDupScore,
} from '../../domain/editorial/near-dup';
import {
  findLiveNegativeCacheEntry,
  findRecentStories,
  findStoryEntityIdsBatch,
  findStoryMergeBySourceItem,
  markCanonicalStoryUpdated,
  markSourceItemNearDupStatus,
  recordQualityRejection,
  recordStoryMerge,
  type QualityRejectionRow,
  type RecentStoryRow,
} from '../../adapters/db/near-dup-store';
import { extractSourceGamePageUrl } from '../../domain/game-links/game-page-links';
import { extractImageUrlsFromRawJson } from '../../domain/media/image-url';
import {
  extractAnimationUrlFromRawJson,
  extractTrailerLinkFromRawJson,
  extractVideoUrlFromRawJson,
  isPlayStationBlogUrl,
  requiresVideoFromRawJson,
} from '../../domain/media/image-url';
import type { ArticleVideo } from '../../domain/media/article-video';
import {
  categoriesFromRawJson,
  classifyEditorial,
  hasPiracyDownloadLanguage,
  isCompleteCrackReport,
  isCrackSubject,
} from '../../domain/publishing/topic-filter';
import { randomToken } from '../../domain/admin-post/fingerprint';
import { buildCandidateAssessmentReport } from '../../domain/editorial/candidate-assessment';
import { buildCandidateMatchingReport } from '../../domain/editorial/candidate-matching';
import { buildCandidateAdjudicationReport } from '../../domain/editorial/candidate-adjudication';
import {
  buildEntityMentionPhrases,
  buildEntityMentionsReport,
  type EntityMentionResolution,
  type EntityMentionsReport,
} from '../../domain/editorial/entity-mentions';
import type { Logger } from '../../observability/logger';

/** Deferred AI reasons that map onto the engine's recoverable retry path. */
const RETRYABLE_DEFERRED_REASONS: ReadonlySet<AiDeferredReason> = new Set([
  'ai_disabled',
  'config_invalid',
  'binding_missing',
  'key_missing',
  'eligibility_unverified',
  'budget_store_error',
  'deadline_exceeded',
  'provider_unavailable',
  'provider_auth_failed',
  'circuit_open',
  'no_free_path',
]);

export interface EditorialPrepareDraftHandlerOptions {
  readonly executor: DbExecutor;
  /** The EXISTING AI draft service (ADR-0041) — never a new orchestration. */
  readonly aiService: AiDraftService;
  /**
   * R1.17 (Phase 5E-1): the SEPARATE event-relation adjudication service
   * + its independent fail-closed flag. Absent OR disabled ⇒ the honest
   * `disabled` ledger with ZERO relation SQL and ZERO provider calls; the
   * accepted normal path stays intact. The flag NEVER implies AI_ENABLED
   * or EDITORIAL_ENABLED.
   */
  readonly eventRelation?: {
    readonly enabled: boolean;
    readonly service: EventRelationService;
  };
  /**
   * Phase 5C-4 (V4 Phase 5.2): the independent fail-closed gate for the
   * DETERMINISTIC candidate-MATCHING report. Absent OR disabled ⇒ NO
   * `candidateMatching` payload is computed or stored (the accepted
   * document shape stays byte-identical). Enabled ⇒ a PURE, zero-SQL,
   * zero-cost derivation of the discovery + assessment already produced
   * by the same commit rides INSIDE document_json. The flag NEVER implies
   * EDITORIAL_ENABLED or AI_ENABLED.
   */
  readonly matching?: {
    readonly enabled: boolean;
  };
  /**
   * Phase 5.3 (V4 2026-11-10): the independent fail-closed gate for the
   * DETERMINISTIC candidate-ADJUDICATION report. Absent OR disabled ⇒ NO
   * `candidateAdjudication` payload is computed or stored (the accepted
   * document shape stays byte-identical). Enabled ⇒ a PURE, zero-SQL,
   * zero-cost derivation of the matching report already produced by the
   * same commit rides INSIDE document_json — but ONLY when its sibling
   * matching gate is ALSO on (the flags NEVER imply each other; without
   * the sibling there is no basis and an HONEST warn is logged). The flag
   * NEVER implies EDITORIAL_ENABLED or AI_ENABLED.
   */
  readonly adjudication?: {
    readonly enabled: boolean;
  };
  /**
   * Phase 6.3 (V4, post 5→6 gate): the independent fail-closed gate for
   * the DETERMINISTIC FACT-GUARD report. Absent OR disabled ⇒ NO
   * `factGuard` payload is computed or stored (the accepted document
   * shape stays byte-identical). Enabled ⇒ a PURE, zero-SQL, zero-cost
   * bounded LEXICAL derivation over the draft's own claims + the SAME
   * traceable excerpt (unwitnessed claims, number tokens, quotation
   * spans, hedging markers, negation asymmetry) rides INSIDE
   * document_json of the same commit — observations only; it NEVER
   * rewrites a claim's stored `unverified` status. The flag NEVER
   * implies EDITORIAL_ENABLED or AI_ENABLED.
   */
  readonly factGuard?: {
    readonly enabled: boolean;
  };
  /**
   * Phase 66 (ADR-0096): the independent fail-closed gate for the Exa
   * full-article enrichment + targeted fact-check search. Absent OR
   * disabled ⇒ NO enrichment payload is computed or stored (the
   * accepted document shape stays byte-identical) and NO Exa call is
   * made. Enabled ⇒ thin and uncertain-band excerpts are enriched from
   * the full article BEFORE the AI call (Phase 78), and up to three
   * unwitnessed/heavy claims each get one cached Lite search whose
   * lexical match rides as an observation. It NEVER implies EDITORIAL_ENABLED or
   * AI_ENABLED, and it NEVER rewrites a claim's stored `unverified`
   * status.
   */
  readonly enrichment?: {
    readonly enabled: boolean;
    readonly service: ExaEnrichmentService;
  };
  /**
   * Slice 6: the independent fail-closed gates for the near-dup check
   * (DESIGN §10.1) and the negative cache (DESIGN §9.4). Absent OR
   * disabled ⇒ the step never runs and the handler keeps its exact
   * prior behavior (the accepted path stays intact). Enabled ⇒ the
   * deterministic similarity adjudication runs BEFORE any provider work
   * (a merge means no second post, ever) and quality-gate rejections
   * are cached 30 days (a cached item is never re-fed to AI). Neither
   * flag implies EDITORIAL_ENABLED or AI_ENABLED — both steps live
   * strictly inside the already-gated editorial pipeline.
   */
  readonly nearDup?: {
    readonly enabled: boolean;
  };
  readonly negativeCache?: {
    readonly enabled: boolean;
  };
  readonly nowMs: () => number;
  /** R1.17.2 (D2): the scheduler for the relation step's bounded read
   * races (trusted internal context — the same primitive the services
   * use). Absent ⇒ the production real-time scheduler. Injectable so the
   * deterministic tests can fire expiries without real sleeps. */
  readonly deadlineScheduler?: DeadlineTimeoutScheduler;
  readonly logger?: Logger;
}

/** Pure classification of one AI outcome into the handler's next step. */
export type EditorialAiStep =
  | { readonly kind: 'commit' }
  | { readonly kind: 'retry' }
  | {
      readonly kind: 'permanent';
      readonly reasonCode: 'editorial_input_invalid' | 'editorial_ai_refused';
    };

export function classifyAiOutcome(outcome: AiOutcome): EditorialAiStep {
  switch (outcome.kind) {
    case 'draft':
      return { kind: 'commit' };
    case 'refusal':
      return { kind: 'permanent', reasonCode: 'editorial_ai_refused' };
    case 'deferred':
      if (outcome.reason === 'input_invalid') {
        return { kind: 'permanent', reasonCode: 'editorial_input_invalid' };
      }
      // ADR-0083 — `budget_pressure` / `budget_denied` are RETRYABLE
      // here, not terminal: the handler parks them until after the next
      // Tehran midnight (see the retry branch below). A same-day retry
      // can never succeed, but dead-lettering would discard a good item
      // for a budget that resets at midnight.
      if (RETRYABLE_DEFERRED_REASONS.has(outcome.reason)) {
        return { kind: 'retry' };
      }
      return { kind: 'retry' };
  }
}

/** Phase 78: at most this many cached Lite searches per draft. */
export const FACT_CHECK_MAX_CLAIMS = 3;

export interface FactCheckCandidate {
  readonly claimIndex: number;
  readonly kind: 'unwitnessed_number' | 'heavy';
  readonly claimText: string;
  readonly tokens: readonly string[];
}

/**
 * Phase 66/71/78: the fact-check candidates, unwitnessed-number claims
 * first (fact-guard `number_not_observed_in_evidence` tokens), then
 * HEAVY numeric/legal/rumor claims even when lexically grounded —
 * deduped by claim, capped at FACT_CHECK_MAX_CLAIMS. Pure; the claim
 * text is the search query. A search miss is an observation only: an
 * unwitnessed claim is already reviewRequired in the fact guard, and a
 * grounded heavy claim is never rejected on a lexical miss.
 */
export function factCheckCandidates(
  factGuard: FactGuardReport,
  claims: readonly { readonly text: string }[],
): readonly FactCheckCandidate[] {
  const out: FactCheckCandidate[] = [];
  for (const claim of factGuard.claims) {
    const finding = claim.findings.find(
      (entry) =>
        entry.code === 'number_not_observed_in_evidence' &&
        entry.tokens !== undefined &&
        entry.tokens.length > 0,
    );
    const draftClaim = claims[claim.claimIndex];
    if (finding?.tokens === undefined || !draftClaim?.text.trim()) continue;
    out.push({
      claimIndex: claim.claimIndex,
      kind: 'unwitnessed_number',
      claimText: draftClaim.text,
      tokens: finding.tokens,
    });
  }
  claims.forEach((claim, claimIndex) => {
    if (out.some((c) => c.claimIndex === claimIndex)) return;
    const heavy = claim.text.match(
      /\b(lawsuit|shareholder|fraud|resign(?:ed|s)?|scandal|rumou?r|leak(?:ed|s)?|billion|million)\b|شکایت|سهامدار|استعفا|رسوایی|شایعه|میلیارد|میلیون|[0-9\u0660-\u0669\u06F0-\u06F9]+(?:\.[0-9\u0660-\u0669\u06F0-\u06F9]+)?\s*%/i,
    );
    if (!heavy) return;
    // Persian/Arabic digits count too (\d is ASCII-only); the search
    // match folds digits, so «۲» can corroborate against "2".
    const numbers =
      claim.text.match(/[0-9\u0660-\u0669\u06F0-\u06F9][0-9\u0660-\u0669\u06F0-\u06F9,.]*/g) ?? [];
    out.push({
      claimIndex,
      kind: 'heavy',
      claimText: claim.text,
      tokens: numbers.length ? numbers.slice(0, 4) : [heavy[0]],
    });
  });
  return out.slice(0, FACT_CHECK_MAX_CLAIMS);
}

export function firstUnwitnessedNumberClaim(
  factGuard: FactGuardReport,
  claims: readonly { readonly text: string }[],
): { readonly claimText: string; readonly tokens: readonly string[] } | null {
  const first = factCheckCandidates(factGuard, claims)[0];
  return first === undefined ? null : { claimText: first.claimText, tokens: first.tokens };
}

/** One real AI invocation observed by the handler (for ai_runs honesty). */
interface ObservedAiRunFields {
  readonly provider: string;
  readonly model: string;
  readonly promptVersion: string;
  readonly status: 'succeeded' | 'failed' | 'invalid';
  readonly latencyMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly errorCode: string | null;
}

/**
 * Phase 79 (B1): the primary row (legacy id, drafts.ai_run_id) plus every
 * OTHER real provider attempt of the same invocation — 8B invalid, its
 * repair, a transient alternate — each its own ai_runs row. At most
 * AI_BOUNDS.maxProviderAttempts (3) real calls exist, so at most 3 rows.
 */
interface ObservedAiRun extends ObservedAiRunFields {
  readonly otherAttempts?: readonly (ObservedAiRunFields & { readonly attemptIndex: number })[];
}

/** A real provider call: not a skip, and not a pre-call budget denial
 * (providerCalled false). Absent flag = legacy record, judged by outcome. */
function isRealDraftAttempt(attempt: AiAttemptRecord): boolean {
  return attempt.providerCalled !== false && !attempt.outcome.startsWith('skipped_');
}

function observedAttemptFields(attempt: AiAttemptRecord): ObservedAiRunFields {
  return {
    provider: attempt.provider,
    model: attempt.modelId,
    promptVersion: attempt.promptVersion,
    status:
      attempt.outcome === 'succeeded'
        ? 'succeeded'
        : attempt.outcome === 'invalid_output'
          ? 'invalid'
          : 'failed',
    latencyMs: attempt.durationMs,
    inputTokens: attempt.inputTokens ?? null,
    outputTokens: attempt.outputTokens ?? null,
    errorCode:
      attempt.outcome === 'succeeded'
        ? null
        : `${attempt.repair === true ? 'repair_' : ''}${attempt.outcome}` +
          (attempt.rejectionCode === undefined ? '' : `:${attempt.rejectionCode}`),
  };
}

/** Derive the real ai_runs fields from the outcome (never invent usage). */
export function observeAiRun(
  outcome: AiOutcome,
  startedAtMs: number,
  finishedAtMs: number,
): ObservedAiRun | null {
  const real = outcome.attempts
    .map((attempt, attemptIndex) => ({ attempt, attemptIndex }))
    .filter(({ attempt }) => isRealDraftAttempt(attempt));
  const others = (primaryIndex: number | undefined) =>
    real
      .filter(({ attemptIndex }) => attemptIndex !== primaryIndex)
      .map(({ attempt, attemptIndex }) => ({ ...observedAttemptFields(attempt), attemptIndex }));
  if (outcome.kind === 'draft') {
    const usage = outcome.usage[0];
    const succeeded = [...real].reverse().find(({ attempt }) => attempt.outcome === 'succeeded');
    return {
      provider: usage?.provider ?? succeeded?.attempt.provider ?? 'workers-ai',
      model: usage?.modelId ?? succeeded?.attempt.modelId ?? '',
      promptVersion: usage?.promptVersion ?? succeeded?.attempt.promptVersion ?? '',
      status: 'succeeded',
      latencyMs: succeeded?.attempt.durationMs ?? finishedAtMs - startedAtMs,
      inputTokens: usage?.inputTokens ?? succeeded?.attempt.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? succeeded?.attempt.outputTokens ?? null,
      errorCode: null,
      otherAttempts: others(succeeded?.attemptIndex),
    };
  }
  // The last REAL call, not a trailing skip: a deadline skip after an 8B
  // invalid must not become the row (Phase 79 — it never ran).
  const last = real.at(-1);
  if (last === undefined) {
    // Zero real provider involvement (e.g. ai_disabled, pre-AI input
    // rejection, or only skips / a pre-call budget denial): NO ai_runs
    // row — a provider that never ran is never fabricated.
    return null;
  }
  if (outcome.kind === 'refusal') {
    return {
      provider: outcome.provider,
      model: outcome.modelId,
      promptVersion: last.attempt.promptVersion,
      status: 'failed',
      latencyMs: last.attempt.durationMs,
      inputTokens: null,
      outputTokens: null,
      errorCode: 'provider_safety_refusal',
      otherAttempts: others(last.attemptIndex),
    };
  }
  return {
    ...observedAttemptFields(last.attempt),
    status: 'failed',
    errorCode: outcome.reason,
    otherAttempts: others(last.attemptIndex),
  };
}

export function createEditorialPrepareDraftHandler(
  options: EditorialPrepareDraftHandlerOptions,
): JobHandler<EditorialPrepareDraftPayload> {
  const { executor, aiService, nowMs, logger } = options;
  const relationReadScheduler = options.deadlineScheduler;

  async function execute(
    context: JobExecutionContext<EditorialPrepareDraftPayload>,
  ): Promise<HandlerOutcome> {
    const { jobId, generation, payload } = context;

    // ---- 1. The referenced source item must exist (typed, terminal).
    const item = await findEditorialSourceItem(executor, payload.sourceItemId);
    if (item === null) {
      logger?.warn('editorial.prepare_draft.source_item_missing');
      return { kind: 'permanent', reasonCode: 'editorial_source_item_missing' };
    }

    // ---- 2. Snapshot identity: the payload hash must equal the STORED
    //         content hash — never process an imaginary snapshot.
    if (item.content_hash !== payload.snapshotHash) {
      logger?.warn('editorial.prepare_draft.snapshot_mismatch');
      return { kind: 'permanent', reasonCode: 'editorial_snapshot_mismatch' };
    }

    // ---- 3. The owning source row (attribution) must exist.
    const source = await findEditorialSource(executor, item.source_id);
    if (source === null) {
      logger?.warn('editorial.prepare_draft.source_missing');
      return { kind: 'permanent', reasonCode: 'editorial_source_missing' };
    }

    /**
     * Slice 6 — best-effort negative-cache record for a quality-gate
     * rejection. The cache write NEVER changes the outcome: a storage
     * failure is logged and the rejection still stands.
     */
    const rejectedItemId = item.id;
    const rejectedItemContentHash = item.content_hash;
    async function noteQualityRejection(reason: string): Promise<void> {
      if (options.negativeCache?.enabled !== true) {
        return;
      }
      try {
        await recordQualityRejection(executor, {
          id: `qr:${randomToken()}`,
          fingerprint: rejectedItemContentHash,
          reason,
          sourceItemId: rejectedItemId,
          nowMs: nowMs(),
        });
      } catch (error) {
        logger?.warn('editorial.prepare_draft.negative_cache_record_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    }

    // ---- 3b. Slice 6 — the negative cache (DESIGN §9.4): a fingerprint
    //          rejected by the quality gate within the last 30 days is
    //          NEVER re-fed to AI. A DB error is NEVER a fabricated
    //          "not cached": typed, bounded retry with ZERO provider
    //          calls and ZERO charges.
    if (options.negativeCache?.enabled === true) {
      let cached: QualityRejectionRow | null = null;
      try {
        cached = await findLiveNegativeCacheEntry(executor, {
          fingerprint: item.content_hash,
          nowMs: nowMs(),
        });
      } catch (error) {
        logger?.warn('editorial.prepare_draft.negative_cache_check_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      if (cached !== null) {
        logger?.warn('editorial.prepare_draft.negative_cache_skip', {
          reason: cached.reason,
        });
        return { kind: 'permanent', reasonCode: 'editorial_negative_cache_skip' };
      }
    }

    // ---- 4. Pre-AI stable-result reuse: retry after a successful commit
    //         finds the SAME story + ready draft and calls NO provider.
    const storyKey = await storyKeyForSnapshot(item.id, item.content_hash);
    const stable = await findStableEditorialResult(executor, storyKey, EDITORIAL_DRAFT_VERSION);
    if (stable !== null) {
      logger?.debug('editorial.prepare_draft.stable_result_reused', {
        storyId: stable.story.id,
        draftId: stable.draft.id,
      });
      return { kind: 'success' };
    }

    // ---- 4b. ADR-0100 freshness gate BEFORE any Exa/AI spend: an
    //          undated item, or one inside the pipeline margin of the
    //          48h bridge gate (incl. budget-parked jobs resuming stale),
    //          is terminal here — Dec 13 drafted 7 such items and the
    //          bridge retired all 7 as stale_source_age.
    if (
      isDraftStale({
        sourcePublishedAtMs: item.published_at_ms,
        claimDatePhrases: [],
        nowMs: nowMs(),
        maxAgeMs: DRAFT_MAX_AGE_MS,
      }).stale
    ) {
      logger?.info('editorial.prepare_draft.stale_source');
      return { kind: 'permanent', reasonCode: 'editorial_stale_source' };
    }

    // ---- 5. Traceable evidence from the item's OWN fields; byte-bounded
    //          on the FULL defined evidence input BEFORE any truncation
    //          (R1.11.1): the 16 KiB AI input limit is checked against
    //          title + body as stored — truncating first would let an
    //          oversized item reach the provider. The rejection happens
    //          BEFORE any provider work: ZERO provider calls, ZERO AI
    //          charges, ZERO ai_runs rows; the stored item is not touched.
    const fullEvidenceText = buildFullEvidenceText(item);
    const fullEvidenceBytes = new TextEncoder().encode(fullEvidenceText).length;
    if (fullEvidenceBytes > AI_BOUNDS.maxInputUtf8Bytes || fullEvidenceText.length === 0) {
      logger?.warn('editorial.prepare_draft.input_oversized');
      await noteQualityRejection('editorial_input_invalid');
      return { kind: 'permanent', reasonCode: 'editorial_input_invalid' };
    }
    let excerpt = buildTraceableExcerpt(item);
    // ---- 5a. Phase 76: thin-excerpt enrichment is MANDATORY evidence
    //          gathering (direct fetch, then cached Exa, then Exa), not
    //          optional decoration — BEFORE the AI input is built, so
    //          the AI call AND the evidence/fact guards all judge the
    //          SAME text. Every failure logs a stable reason code only.
    let enrichment: ExaEnrichmentRecord | undefined;
    let capturedGamePageUrls: readonly string[] = [];
    let capturedArticleImages: readonly string[] = [];
    // Phase 83: a draft-selected item under 2 images wants article-body
    // album media from the same direct fetch (rich text: one direct
    // fetch only, album hosts only, never Exa — service-gated).
    const wantMedia = extractImageUrlsFromRawJson(item.raw_json).length < 2;
    // Phase 84: trailer video state. A PlayStation Blog MP4 is a
    // gameplay loop (even when RSS stored it as videoUrl), never the
    // trailer. The direct article fetch below may rescue a probed MP4
    // or the article's own YouTube link before any AI spend.
    const playstation = isPlayStationBlogUrl(item.canonical_url);
    const requiresVideo =
      requiresVideoFromRawJson(item.raw_json) ??
      classifyEditorial({
        title: item.title,
        canonicalUrl: item.canonical_url,
        categories: categoriesFromRawJson(item.raw_json),
      }).requiresVideo;
    let videoUrl = playstation ? null : extractVideoUrlFromRawJson(item.raw_json);
    let animationUrl =
      extractAnimationUrlFromRawJson(item.raw_json) ??
      (playstation ? extractVideoUrlFromRawJson(item.raw_json) : null);
    let trailerLinkUrl = extractTrailerLinkFromRawJson(item.raw_json);
    let capturedVideo: ArticleVideo | null = null;
    const wantVideo =
      (requiresVideo && videoUrl === null && trailerLinkUrl === null) ||
      (playstation && animationUrl === null);
    // Phase 78: thin AND uncertain-band (<2,000 chars) evidence gets
    // the second look; rich evidence is fetched only for Phase 83/84 media.
    if (excerpt.text.trim().length < EXA_ENRICHMENT_UNCERTAIN_MAX_CHARS || wantMedia || wantVideo) {
      if (options.enrichment?.enabled !== true || item.canonical_url === null) {
        if (!hasSufficientEvidence(excerpt.text)) {
          logger?.warn('editorial.prepare_draft.enrichment_reason', {
            reason: item.canonical_url === null ? 'enrichment_no_url' : 'enrichment_unavailable',
          });
        }
      } else {
        try {
          const enriched = await options.enrichment.service.enrichThinExcerpt({
            canonicalUrl: item.canonical_url,
            excerptText: excerpt.text,
            logReason: (reason) =>
              logger?.warn('editorial.prepare_draft.enrichment_reason', { reason }),
            captureGamePageUrls: (urls) => {
              capturedGamePageUrls = urls;
            },
            wantMedia,
            title: item.title,
            captureArticleImages: (urls) => {
              capturedArticleImages = urls;
            },
            wantVideo,
            captureVideo: (video) => {
              capturedVideo = video;
            },
          });
          if (capturedVideo !== null) {
            // Durable first: an unstored rescue must not spend AI (the
            // scheduler reads raw_json, and cross-checks the link).
            const found: ArticleVideo = capturedVideo;
            try {
              if (await addSourceItemVideo(executor, item.id, found)) {
                videoUrl ??= playstation ? null : (found.videoUrl ?? null);
                animationUrl ??= found.animationUrl ?? null;
                if (requiresVideo) trailerLinkUrl ??= found.trailerLinkUrl ?? null;
              }
            } catch {
              logger?.warn('editorial.prepare_draft.video_store_failed');
            }
          }
          if (capturedGamePageUrls.length > 0) {
            // Best-effort provenance: a link merge never breaks a draft.
            try {
              await addSourceItemGamePageUrls(executor, item.id, capturedGamePageUrls);
            } catch {
              logger?.warn('editorial.prepare_draft.game_page_urls_store_failed');
            }
          }
          if (capturedArticleImages.length > 0) {
            // Phase 83: merge BEFORE any AI call, hero first, cap 4.
            // Best-effort like the link merge: media never breaks a draft.
            try {
              await addSourceItemImages(executor, item.id, capturedArticleImages);
            } catch {
              logger?.warn('editorial.prepare_draft.article_images_store_failed');
            }
          }
          if (enriched !== null) {
            // Keep the item's own headline in the evidence: it carries
            // the question the post must answer (winners, composer...).
            const title = item.title.trim();
            excerpt = {
              text: (enriched.text.includes(title)
                ? enriched.text
                : `${title}\n\n${enriched.text}`
              ).slice(0, EDITORIAL_EXCERPT_MAX_CHARS),
              truncated: true,
            };
            enrichment = enriched.record;
            if (enriched.imageUrl) await addSourceItemImage(executor, item.id, enriched.imageUrl);
            logger?.debug('editorial.prepare_draft.excerpt_enriched', {
              source: enriched.record.source,
              chars: enriched.record.chars,
            });
          }
        } catch (error) {
          logger?.warn('editorial.prepare_draft.enrichment_failed', {
            error: error instanceof Error ? error.name : 'UnknownError',
          });
        }
      }
    }
    // ---- 5b. Phase 76 THE EVIDENCE FLOOR, before any provider work:
    //          still thin after enrichment means ZERO AI calls. No
    //          negative-cache row — a transient fetch failure must not
    //          blacklist the item for 30 days.
    if (!hasSufficientEvidence(excerpt.text)) {
      logger?.warn('editorial.prepare_draft.thin_evidence', { chars: excerpt.text.trim().length });
      return { kind: 'permanent', reasonCode: 'editorial_thin_evidence' };
    }
    // ---- 5c. Phase 78 crack completeness, judged on the FULL
    //          post-enrichment evidence (intake defers report-outlet
    //          crack items; the article may name the group/DRM the RSS
    //          stub omitted), still before any AI call. Download/magnet
    //          language anywhere in title/URL/evidence is a hard reject
    //          — no piracy links ever — and an incomplete report is
    //          terminal with zero AI spend. No negative-cache row: a
    //          transient enrichment failure must not blacklist the item.
    if (isCrackSubject(item.title, item.canonical_url, categoriesFromRawJson(item.raw_json))) {
      if (
        hasPiracyDownloadLanguage(`${item.title}\n${item.canonical_url ?? ''}\n${excerpt.text}`)
      ) {
        logger?.warn('editorial.prepare_draft.piracy_download');
        return { kind: 'permanent', reasonCode: 'editorial_piracy_download' };
      }
      if (!isCompleteCrackReport(item.title, excerpt.text, item.canonical_url)) {
        logger?.warn('editorial.prepare_draft.crack_incomplete_report');
        return { kind: 'permanent', reasonCode: 'editorial_crack_incomplete_report' };
      }
    }
    // ---- 5d. Phase 84 trailer hold, after the article fetch and still
    //          before any AI call: a trailer/teaser subject publishes
    //          only with a direct MP4 or the article's own YouTube link.
    //          A gameplay loop never satisfies it. No negative-cache row:
    //          a transient fetch failure must not blacklist the item.
    if (requiresVideo && videoUrl === null && trailerLinkUrl === null) {
      logger?.warn('editorial.prepare_draft.trailer_video_missing');
      return { kind: 'permanent', reasonCode: 'trailer_video_missing' };
    }
    const { snippet } = buildAiEvidenceInput(item.id, excerpt);
    const snippetBytes = new TextEncoder().encode(snippet.text).length;
    if (snippetBytes > AI_BOUNDS.maxInputUtf8Bytes || snippet.text.length === 0) {
      // Defensive second layer (unreachable while the full-input gate
      // above holds: an allowed input's excerpt is always smaller).
      logger?.warn('editorial.prepare_draft.input_oversized');
      await noteQualityRejection('editorial_input_invalid');
      return { kind: 'permanent', reasonCode: 'editorial_input_invalid' };
    }
    const inputHash = await editorialAiInputHash([snippet]);

    // ---- 5.4 R1.15 REPLAY FAST-PATH (one indexed read, BEFORE any
    //          provider work): does THIS item already carry a durable
    //          source_report attachment? The atomic reuse commit guarantees
    //          claim + evidence + processed flip landed TOGETHER, so the
    //          claim's existence IS the relation's existence.
    //          R1.15.1 (Posidon P1): the relation answers with success ONLY
    //          when it is PROVABLY the CURRENT snapshot's — its story must
    //          still own a ready draft at the pipeline version whose
    //          IMMUTABLE document basis (sourceReport + evidenceGuard
    //          snapshot identity) byte-verifies THIS snapshot's full
    //          composed text. An old relation of a DIFFERENT snapshot (the
    //          item's text changed underneath it) NEVER succeeds here: it
    //          falls through and the new text takes its own honest path —
    //          the old provenance stays untouched and unclaimed.
    let attachment: EditorialSourceAttachmentRow | null = null;
    try {
      attachment = await findEditorialSourceAttachment(executor, item.id);
    } catch (error) {
      // A DB error here is NEVER a fabricated "not attached": typed,
      // bounded retry with ZERO provider calls and ZERO charges.
      logger?.warn('editorial.prepare_draft.attachment_check_failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
    }
    if (attachment !== null) {
      try {
        // R1.15.2 (Posidon snapshot-identity boundary): the stored relation
        // answers for the CURRENT snapshot ONLY when its durable claim
        // identity IS the versioned reuse identity of (target story, item
        // id, CURRENT snapshot hash). Composed-text equality of the old
        // draft's immutable basis is necessary but NEVER sufficient: a NEW
        // raw snapshot (a different content hash — e.g. an edge-space title
        // change under the pre-existing trim contract) must NOT be silently
        // acknowledged by the OLD snapshot's relation. The check is a pure
        // READ-side comparison of two authoritative identities (the stored
        // claim row vs the derived identity); every WRITE keeps its fenced
        // atomic path, and a relation whose identity does not name THIS
        // snapshot falls through — the old relation stays intact and the
        // new snapshot takes its own honest path below.
        const expectedReuseClaimId = await exactContentReuseClaimId(
          attachment.story_id,
          item.id,
          item.content_hash,
        );
        if (attachment.claim_id === expectedReuseClaimId) {
          const replayDraft = await findDraftForStory(
            executor,
            attachment.story_id,
            EDITORIAL_DRAFT_VERSION,
          );
          if (replayDraft !== null && replayDraft.status === 'ready') {
            const replayBasis = readReuseDocumentBasis(replayDraft.document_json);
            const replayReference =
              replayBasis === null
                ? null
                : await findEditorialSourceItem(executor, replayBasis.sourceItemId);
            const replayDecision = verifyExactContentReuseCandidate({
              basis: replayBasis,
              referenceRow: replayReference,
              fullText: fullEvidenceText,
            });
            if (replayDecision.verified) {
              logger?.info('editorial.prepare_draft.provenance_already_attached', {
                storyId: attachment.story_id,
                claimId: attachment.claim_id,
              });
              // The durable work IS provably done for THIS snapshot (the
              // versioned relation names THIS item's CURRENT snapshot hash
              // AND the draft's immutable basis byte-verifies its text):
              // success with ZERO writes and ZERO provider involvement.
              return { kind: 'success' };
            }
          }
        }
      } catch (error) {
        // A DB error in the replay verification is NEVER a fabricated
        // "unprovable": typed, bounded retry, zero provider involvement.
        logger?.warn('editorial.prepare_draft.replay_verification_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      // The relation exists but is NOT provably this snapshot's (a NEW
      // snapshot under an OLD attachment — P1 — or an unusable target
      // draft): CONSERVATIVE fall-through, honestly logged. The new text
      // takes its own path; the old relation is never claimed, rewritten,
      // or reattributed.
      logger?.warn('editorial.prepare_draft.attachment_not_proven_for_current_snapshot', {
        storyId: attachment.story_id,
      });
    }

    // ---- 5.5 R1.13 (Phase 5C-1) LIMITED candidate discovery — strictly
    //          AFTER early validation/reuse and BEFORE any provider work:
    //          the ≤3 durable fingerprints of THIS snapshot, then at most
    //          one ≤9-row prefix lookup per present signal. The current
    //          story is excluded by id; the outcome is a versioned,
    //          honest report — candidate discovery ONLY (no merge, no
    //          trust change, no truth claim), scoped to `sc1`-indexed
    //          stories (historical stories are NOT backfilled).
    const storyId = await storyIdForSnapshot(item.id, item.content_hash);
    const fingerprintSignals = {
      canonicalUrl: item.canonical_url,
      fullEvidenceText,
      title: item.title,
    };
    const fingerprints = await buildStoryFingerprints({ ...fingerprintSignals, storyId });
    // R1.15: the versioned exact-content digest of THIS item's own composed
    // text — the group anchor value the normal commit will claim (derived
    // from the item's OWN text, never from any stored fingerprint).
    const exactContentAnchor = {
      kind: 'content_hash' as const,
      value: exactContentAnchorValue(await exactContentDigest(fullEvidenceText)),
    };
    let lookupOutcomes: readonly StoryCandidateLookupOutcome[];
    try {
      const lookupPlans = await planFingerprintLookups(fingerprintSignals);
      lookupOutcomes = await findStoryCandidatesByFingerprints(
        executor,
        lookupPlans,
        storyId,
        FINGERPRINT_LOOKUP_ROW_LIMIT,
      );
    } catch (error) {
      // A DB error in discovery is NEVER a fabricated successful empty
      // report. Typed, bounded retry via the engine's own attempt budget;
      // ZERO provider calls and ZERO AI charges were made — the lookup
      // runs strictly BEFORE the provider.
      logger?.warn('editorial.prepare_draft.candidate_lookup_failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
    }
    const candidateDiscovery = buildCandidateDiscoveryReport({
      snapshot: { sourceItemId: item.id, contentHash: item.content_hash },
      storyId,
      lookups: lookupOutcomes.map((outcome) => ({
        kind: outcome.kind,
        overflow: outcome.overflow,
      })),
      matches: lookupOutcomes.flatMap((outcome) =>
        outcome.storyIds.map((candidateStoryId) => ({
          kind: outcome.kind,
          storyId: candidateStoryId,
        })),
      ),
    });
    logger?.debug('editorial.prepare_draft.candidates_observed', {
      observation: candidateDiscovery.observation,
      candidates: candidateDiscovery.counts.candidatesReported,
      overflow: candidateDiscovery.lookup.overflowObserved,
    });

    // ---- 5.55 R1.15 (Phase 5C-3) VERIFIED EXACT-CONTENT REUSE — BEFORE
    //          any provider work. R1.15.1 (Posidon P3): the candidate set
    //          is the DIRECTLY-resolved group-anchor owner (ONE parameterized
    //          PK point read on (kind,value) — independent of the ≤9-row
    //          discovery probe page) FIRST, then the probe page's
    //          content_hash outcome (NO extra probe). Each candidate must
    //          BOTH still own a usable ready draft AND REALLY equal this
    //          item's full composed text through the draft's IMMUTABLE
    //          document basis (R1.15.1 — Posidon P2: the equality basis is
    //          the draft's own document record + the bridged original
    //          reference row — never a mutable source_items row alone; the
    //          fingerprint is only the locator). On a verified target: the
    //          item's OWN deterministic source_report claim + mentions
    //          evidence + processed flip land in ONE fenced atomic batch
    //          (fence + snapshot + the EXTENDED target-validity predicate:
    //          the exact verified document bytes AND the compared reference
    //          identity are re-evaluated INSIDE the batch) — the second
    //          provenance is ADDED, the reused draft/story/report documents
    //          are NEVER rewritten, confidence/trust stay untouched, and
    //          ZERO provider calls happen (NO ai_runs row — a provider that
    //          never ran is never fabricated). If the anchor EXISTS but NO
    //          candidate verifies (an invalid/unusable owner), the typed
    //          PERMANENT `editorial_exact_content_blocked` is returned
    //          BEFORE any provider work: the paid
    //          provider→conflict→retry cycle is never entered. Any other
    //          verification miss proceeds to the honest independent path.
    const contentOutcome = lookupOutcomes.find((outcome) => outcome.kind === 'content_hash');
    let anchorOwnerStoryId: string | null = null;
    try {
      anchorOwnerStoryId = await findStoryIdByExactContentAnchor(executor, exactContentAnchor);
    } catch (error) {
      // A DB error in the anchor resolution is NEVER a fabricated "no
      // anchor": typed bounded retry, zero provider calls, zero charges.
      logger?.warn('editorial.prepare_draft.anchor_resolution_failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
    }
    const reuseCandidateStoryIds = [
      ...new Set(
        [
          ...(anchorOwnerStoryId !== null ? [anchorOwnerStoryId] : []),
          ...(contentOutcome?.storyIds ?? []),
        ].filter((candidateStoryId) => candidateStoryId !== storyId),
      ),
    ];
    if (reuseCandidateStoryIds.length > 0) {
      try {
        const verifications: ReuseCandidateVerification[] = [];
        const documentJsonByStoryId = new Map<string, string>();
        for (const candidateStoryId of reuseCandidateStoryIds) {
          const candidateDraft = await findDraftForStory(
            executor,
            candidateStoryId,
            EDITORIAL_DRAFT_VERSION,
          );
          const hasUsableDraft = candidateDraft !== null && candidateDraft.status === 'ready';
          let contentVerified = false;
          let fence: ReuseCandidateVerification['fence'];
          if (hasUsableDraft && candidateDraft !== null) {
            documentJsonByStoryId.set(candidateStoryId, candidateDraft.document_json);
            // R1.15.1: the immutable document basis of the candidate's OWN
            // ready draft — plus the candidate's ORIGINAL reference row
            // (located by the document, bridged by the guard's recorded
            // snapshot identity when the excerpt is truncated).
            const basis = readReuseDocumentBasis(candidateDraft.document_json);
            const referenceRow =
              basis === null ? null : await findEditorialSourceItem(executor, basis.sourceItemId);
            const decision = verifyExactContentReuseCandidate({
              basis,
              referenceRow,
              fullText: fullEvidenceText,
            });
            contentVerified = decision.verified;
            fence = decision.fence;
          }
          verifications.push({ storyId: candidateStoryId, hasUsableDraft, contentVerified, fence });
        }
        const target = selectExactContentReuseTarget(verifications);
        if (target === null) {
          if (anchorOwnerStoryId !== null) {
            // R1.15.1 (Posidon P3): the exact content is ALREADY OWNED (the
            // group anchor exists) but NO candidate — including the anchor's
            // own owner — is a verifiable usable reuse target. The fenced
            // normal commit would deterministically collide on the anchor
            // and roll back, so the PAID provider→conflict→retry cycle is
            // never entered: typed PERMANENT, BEFORE any provider work —
            // zero charges, zero writes, zero fake success, and no anchor
            // is ever taken over or deleted. A later re-enqueue after the
            // owner heals decides again honestly.
            logger?.warn('editorial.prepare_draft.exact_content_group_blocked', {
              anchorOwnerStoryId,
              candidatesProbed: verifications.length,
              overflow: contentOutcome?.overflow ?? false,
            });
            return { kind: 'permanent', reasonCode: 'editorial_exact_content_blocked' };
          }
          // Honest miss: no anchor and none of the probed candidates is
          // BOTH usable and really content-equal (includes stale/corrupt
          // fingerprints — scenario: the fingerprint said equal, the text
          // says NO). The item proceeds independently; the overflow flag
          // stays honest.
          logger?.info('editorial.prepare_draft.exact_content_no_verified_target', {
            candidatesProbed: verifications.length,
            overflow: contentOutcome?.overflow ?? false,
          });
        } else {
          if (target.fence === undefined) {
            // Unreachable by construction (a selected target always carries
            // its verified fence identity); the conservative guard keeps
            // the commit input total.
            logger?.error('editorial.prepare_draft.exact_content_missing_fence');
            return { kind: 'retry', reasonCode: 'job_internal_error' };
          }
          const reuseNowMs = nowMs();
          // R1.15.2: the reuse relation's durable claim identity is the
          // VERSIONED reuse identity — (target story, item id, CURRENT
          // snapshot hash) — so the committed relation demonstrably names
          // the snapshot it processed. The fenced atomic batch (fence +
          // snapshot + target predicates) guarantees the identity can only
          // land while the item IS the snapshot the verification compared.
          const reuseClaimId = await exactContentReuseClaimId(
            target.storyId,
            item.id,
            item.content_hash,
          );
          const reuseClaim = buildSourceReportClaim({ sourceName: source.name, excerpt });
          const reuseEvidence = buildMentionsEvidence({ excerpt });
          const reuse = await commitEditorialReuse(executor, {
            jobId,
            generation,
            fenceNowMs: reuseNowMs,
            snapshot: {
              sourceItemId: item.id,
              sourceId: item.source_id,
              contentHash: item.content_hash,
            },
            target: {
              storyId: target.storyId,
              draftVersion: EDITORIAL_DRAFT_VERSION,
              // R1.15.1: the verified comparison basis, carried INTO the
              // SQL predicate — the exact document bytes AND the original
              // reference-row identity as read at verification time.
              documentJson: documentJsonByStoryId.get(target.storyId)!,
              referenceItemId: target.fence.referenceItemId,
              referenceContentHash: target.fence.referenceContentHash,
            },
            claim: {
              id: reuseClaimId,
              storyId: target.storyId,
              claimType: reuseClaim.claimType,
              subject: reuseClaim.subject,
              predicate: reuseClaim.predicate,
              objectText: reuseClaim.objectText,
              confidence: reuseClaim.confidence,
              status: reuseClaim.status,
              createdAt: reuseNowMs,
            },
            evidence: {
              id: await mentionsEvidenceId(reuseClaimId, item.id),
              claimId: reuseClaimId,
              sourceItemId: item.id,
              stance: reuseEvidence.stance,
              confidence: reuseEvidence.confidence,
              excerpt: reuseEvidence.excerpt,
              createdAt: reuseNowMs,
            },
          });
          if (reuse.attached || reuse.alreadyAttached) {
            logger?.info('editorial.prepare_draft.exact_content_reused', {
              storyId: target.storyId,
              claimId: reuseClaimId,
              sourceItemProcessed: reuse.sourceItemProcessed,
            });
            return { kind: 'success' };
          }
          if (reuse.snapshotChanged) {
            logger?.warn('editorial.prepare_draft.reuse_snapshot_changed');
            return { kind: 'permanent', reasonCode: 'editorial_snapshot_changed' };
          }
          if (reuse.targetInvalid) {
            // The verified target died between the lookup and the commit:
            // ZERO effects; the next generation's lookup re-decides
            // honestly (bounded by the engine's attempt budget).
            logger?.warn('editorial.prepare_draft.reuse_target_invalid');
            return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
          }
          logger?.warn('editorial.prepare_draft.reuse_ownership_fence_lost');
          return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
        }
      } catch (error) {
        // A DB error in verification/reuse is NEVER a fabricated miss and
        // NEVER a fake attach: typed bounded retry with ZERO provider
        // calls and ZERO charges (the reuse runs strictly BEFORE the AI).
        logger?.warn('editorial.prepare_draft.exact_content_reuse_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
    }

    // ---- 5.6 R1.14 (Phase 5C-2) CONSERVATIVE candidate assessment — a
    //          PURE, deterministic derivation of the discovery report
    //          above (same lookup moment, zero new lookups, zero new SQL,
    //          zero provider involvement): what was ACTUALLY OBSERVED
    //          about each candidate's relation (full content composite
    //          equality / shared URL / shared weak title / several
    //          signals), with every real reason kept, correlated signals
    //          never counted as independent confirmations, no confidence
    //          or threshold, and `unrelatednessConcluded` fixed false —
    //          absence of signals is NEVER a negative proof. It rides
    //          INSIDE document_json of the SAME fenced commit.
    const candidateAssessment = buildCandidateAssessmentReport({
      discovery: candidateDiscovery,
    });

    // ---- 5.6b Phase 5C-4 (V4 Phase 5.2) DETERMINISTIC candidate matching
    //          — ONLY under the independent EDITORIAL_MATCHING_ENABLED
    //          gate (options.matching): a PURE derivation of the discovery
    //          + assessment reports above (same lookup moment, zero new
    //          lookups, zero new SQL, zero provider involvement): the
    //          transparent set-encoded score per candidate, the report-
    //          level identical-content-vs-similar-signals outcome, and the
    //          honest ambiguity/overflow resolution — NO threshold, NO
    //          merge, NO confidence, and `unrelatednessConcluded` fixed
    //          false. Flag OFF (the shipped default) ⇒ the payload is
    //          simply absent and the accepted path stays byte-identical.
    //          It rides INSIDE document_json of the SAME fenced commit.
    const candidateMatching =
      options.matching?.enabled === true
        ? buildCandidateMatchingReport({
            discovery: candidateDiscovery,
            assessment: candidateAssessment,
          })
        : undefined;
    if (candidateMatching !== undefined) {
      logger?.debug('editorial.prepare_draft.candidate_matching_observed', {
        outcome: candidateMatching.outcome,
        resolution: candidateMatching.resolution,
        matched: candidateMatching.counts.matched,
        topScore: candidateMatching.topScoreObserved,
      });
    }

    // ---- 5.6c Phase 5.3 (V4 2026-11-10) DETERMINISTIC candidate
    //          adjudication — ONLY under BOTH the independent
    //          EDITORIAL_ADJUDICATION_ENABLED gate (options.adjudication)
    //          AND the sibling matching gate above: a PURE derivation of
    //          the matching report (same lookup moment, zero new lookups,
    //          zero new SQL, zero provider involvement): the per-candidate
    //          identity-stance layer (exact content-composite identity is
    //          the ONLY reuse-locator support; every weaker similarity
    //          defers to review with `similarity_never_proves_identity`)
    //          under the versioned `mp1` merge policy, with the honest
    //          suppression (incomplete coverage), typed conflict (≥2
    //          identity-grade candidates, never auto-picked) and NO
    //          executed merge anywhere. Without the matching sibling the
    //          payload is honestly ABSENT and a warn is logged (the flags
    //          never imply each other). It rides INSIDE document_json of
    //          the SAME fenced commit.
    let candidateAdjudication: ReturnType<typeof buildCandidateAdjudicationReport> | undefined;
    if (options.adjudication?.enabled === true) {
      if (candidateMatching === undefined) {
        logger?.warn('editorial.prepare_draft.adjudication_requires_matching_gate');
      } else {
        candidateAdjudication = buildCandidateAdjudicationReport({
          matching: candidateMatching,
          discovery: candidateDiscovery,
          assessment: candidateAssessment,
        });
        logger?.debug('editorial.prepare_draft.candidate_adjudication_observed', {
          mergeDisposition: candidateAdjudication.mergeDisposition,
          reviewRequired: candidateAdjudication.reviewRequired,
          adjudicated: candidateAdjudication.counts.adjudicated,
        });
      }
    }

    // ---- 5.7 R1.16 (Phase 5D) CONTROLLED entity-alias mentions —
    //          strictly AFTER the input gates and the early-reuse
    //          decisions (replay/reuse never reach this point — their
    //          contracts stay untouched and their drafts are NEVER
    //          enriched) and BEFORE any provider work: the bounded `em1`
    //          phrase scan over THIS snapshot's OWN full composed text,
    //          ONE parameterized indexed lookup against
    //          `entity_aliases(normalized_alias)`, ambiguity = ZERO
    //          links (no first-row-wins), and a versioned report that
    //          travels INSIDE document_json of the SAME fenced commit.
    //          A DB error is NEVER a fabricated empty result: typed,
    //          bounded retry with ZERO provider calls and ZERO charges
    //          (the lookup runs strictly before the AI).
    const entityMentionScan = buildEntityMentionPhrases(fullEvidenceText);
    let entityMentionRows: readonly { normalized_alias: string; entity_id: string }[] = [];
    let entityMentionOverflow = false;
    if (entityMentionScan.phrases.length > 0) {
      try {
        const aliasLookup = await findEntityMentionMatches(executor, entityMentionScan.phrases);
        entityMentionRows = aliasLookup.rows;
        entityMentionOverflow = aliasLookup.overflow;
      } catch (error) {
        logger?.warn('editorial.prepare_draft.entity_alias_lookup_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
    }
    // `let` (R1.16.1, C1): the bounded catalog re-resolve below rebuilds
    // the resolution against the CURRENT catalog and the rebuilt report is
    // what the persisted draft carries.
    let entityMentionResolution = buildEntityMentionsReport({
      snapshot: { sourceItemId: item.id, contentHash: item.content_hash },
      scan: entityMentionScan,
      matches: entityMentionRows,
      resultOverflow: entityMentionOverflow,
    });
    const entityMentions: EntityMentionsReport = entityMentionResolution.report;
    logger?.debug('editorial.prepare_draft.entity_mentions_observed', {
      observation: entityMentions.observation,
      matched: entityMentions.counts.uniqueAliasesMatched,
      ambiguous: entityMentions.counts.ambiguousAliasesObserved,
      overflow: entityMentions.scan.resultOverflow,
    });

    // ---- 5.7b Slice 6 — NEAR-DUP adjudication (DESIGN §10.1): the same
    //          story from several sources with similar title/entities is
    //          ONE story — an update, never a second post. Runs BEFORE
    //          any provider work (the event-relation step and the AI call
    //          both come after): a bounded scan of recent stories, the
    //          pure nd1 similarity over title tokens + resolved entities,
    //          and the durable ledger decision. A DB error is NEVER a
    //          fabricated "distinct": typed, bounded retry with ZERO
    //          provider calls and ZERO charges. A `distinct` verdict
    //          records NOTHING — absence is the honest record — and the
    //          item takes its own normal path below.
    if (options.nearDup?.enabled === true) {
      let recent: readonly RecentStoryRow[];
      try {
        recent = await findRecentStories(executor, {
          sinceMs: nowMs() - NEAR_DUP_WINDOW_MS,
          limit: NEAR_DUP_CANDIDATE_LIMIT,
        });
      } catch (error) {
        logger?.warn('editorial.prepare_draft.near_dup_scan_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      const incomingEntityIds = [
        ...new Set(entityMentions.matched.map((mention) => mention.entityId)),
      ].sort();
      let entityIdsByStory: ReadonlyMap<string, readonly string[]>;
      try {
        entityIdsByStory = await findStoryEntityIdsBatch(
          executor,
          recent.map((candidate) => candidate.id),
        );
      } catch (error) {
        logger?.warn('editorial.prepare_draft.near_dup_entity_scan_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      let best: { readonly story: RecentStoryRow; readonly score: NearDupScore } | null = null;
      let eventMatch: { readonly story: RecentStoryRow; readonly score: NearDupScore } | null =
        null;
      for (const candidate of recent) {
        if (candidate.workingHeadline === null) {
          continue;
        }
        const candidateEntityIds = entityIdsByStory.get(candidate.id) ?? [];
        const score = scoreNearDup({
          incomingTitle: item.title,
          incomingEntityIds,
          candidateTitle: candidate.workingHeadline,
          candidateEntityIds,
        });
        if (best === null || score.combined > best.score.combined) {
          best = { story: candidate, score };
        }
        // Phase 71: entity+event within 72h beats low title Jaccard.
        if (
          eventMatch === null &&
          candidate.firstSeenAtMs !== undefined &&
          nowMs() - candidate.firstSeenAtMs <= STORY_EVENT_WINDOW_MS &&
          sameStoryEvent(item.title, candidate.workingHeadline)
        ) {
          eventMatch = { story: candidate, score };
        }
      }
      if (eventMatch !== null) best = eventMatch;
      if (best !== null) {
        const disposition =
          eventMatch !== null ? 'merged_as_update' : classifyNearDupScore(best.score);
        if (disposition !== 'distinct') {
          try {
            // Idempotent redelivery: a ledger row for this (item, story)
            // pair means the verdict already landed — re-apply only the
            // guarded effects (the item flip is guarded on new/queued;
            // the story bump may count twice across a crash window, a
            // cosmetic counter, never a second post).
            const prior = await findStoryMergeBySourceItem(executor, {
              sourceItemId: item.id,
              canonicalStoryId: best.story.id,
            });
            if (prior === null) {
              await recordStoryMerge(executor, {
                id: `nm:${randomToken()}`,
                canonicalStoryId: best.story.id,
                mergedStoryId: null,
                sourceItemId: item.id,
                similarityScore: best.score.combined,
                titleScore: best.score.title,
                entityScore: best.score.entity,
                method: 'deterministic',
                disposition,
                decidedBy: 'editorial.prepare_draft:near_dup_nd1',
                reasonCode:
                  disposition === 'merged_as_update'
                    ? 'near_dup_merge_threshold'
                    : 'near_dup_review_threshold',
                nowMs: nowMs(),
              });
            }
            if (disposition === 'merged_as_update') {
              await markCanonicalStoryUpdated(executor, {
                storyId: best.story.id,
                nowMs: nowMs(),
              });
              await markSourceItemNearDupStatus(executor, {
                sourceItemId: item.id,
                status: 'duplicate',
              });
              logger?.info('editorial.prepare_draft.near_dup_merged', {
                storyId: best.story.id,
              });
              return { kind: 'success' };
            }
            await markSourceItemNearDupStatus(executor, {
              sourceItemId: item.id,
              status: 'queued',
            });
            logger?.warn('editorial.prepare_draft.near_dup_review', {
              storyId: best.story.id,
            });
            return { kind: 'permanent', reasonCode: 'editorial_near_dup_review' };
          } catch (error) {
            logger?.warn('editorial.prepare_draft.near_dup_commit_failed', {
              error: error instanceof Error ? error.message : 'unknown',
            });
            return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
          }
        }
      }
    }

    // ---- 5.8 R1.17 (Phase 5E-1) BOUNDED event-relation step — strictly
    //          AFTER the mentions resolution (whose resolved entities feed
    //          the shared-entity probes) and BEFORE any provider work.
    //          The candidates are the deterministic UNION of THIS lookup
    //          moment's fingerprint-discovery report (zero new fingerprint
    //          probes) with shared-entity candidates from ≤3 indexed
    //          probes on idx_story_entities_entity (≤9 rows each). Each
    //          candidate's basis is resolved from its OWN ready draft's
    //          durable document record + the bridged reference row — a
    //          missing/legacy/stale basis is TYPED `basis_unavailable`,
    //          never silently skipped, never a different-event verdict.
    //          ≤2 pairs are bundled (both-side evidence ≤16 KiB, canonical
    //          input hash over BOTH bases + prompt/policy version) and
    //          evaluated by the SEPARATE injectable relation task (the
    //          shared budget/allowlist/deadline protections — ≤3 REAL
    //          provider attempts for the WHOLE step, one 15 s deadline).
    //          The verdicts are MODEL PROPOSALS recorded in the versioned
    //          `eventRelation` ledger that travels INSIDE document_json of
    //          the SAME fenced commit; every REAL provider attempt gets
    //          its own event_relation ai_runs row in that SAME batch; the
    //          evaluated candidate bases are re-verified INSIDE the batch
    //          by the SQL basis gate (typed `eventRelationBasisChanged`).
    //          A DB error here is NEVER a fabricated empty result: typed,
    //          bounded retry with ZERO provider calls so far. With the
    //          flag OFF: the honest `disabled` ledger, ZERO relation SQL,
    //          ZERO calls, and the accepted normal path byte-identical.
    const relationOptions = options.eventRelation;
    const relationEnabled = relationOptions !== undefined && relationOptions.enabled;
    let eventRelationReport: EventRelationDecisionReport;
    /** The REAL event-relation adjudication runs of THIS attempt (settle
     * atomically with the draft on the commit path; standalone honest
     * recording on every non-commit path). */
    const relationRunRows: {
      readonly pairId: string;
      readonly run: EditorialCommitInput['aiRun'];
    }[] = [];
    /** R1.17.2 (A2): EVERY REAL provider attempt observed AT RECORD TIME
     * by the relation service — the audit no longer depends on the step
     * RETURNING. On any post-provider failure exit the observations are
     * unioned with the outcome-mapped rows (deterministic ids — the
     * own-row guard dedups) so an invocation that happened can never
     * vanish from the audit. Zero fabricated rows: the service only
     * observes attempts that actually reached the provider. */
    const relationAttemptObservations: EventRelationAttemptObservation[] = [];
    /** The evaluated candidate bases the SQL basis gate pins at commit. */
    let relationBases: NonNullable<EditorialCommitInput['eventRelationBases']> = [];

    /** The relation runs' record-time anchor (the audit rows' createdAt) —
     * hoisted above the flag branch so the attempt-scoped post-provider
     * cleanup below can anchor the union rows even when the relation
     * step's own scope has already exited. */
    const relationStepStartedAtMs = nowMs();

    if (!relationEnabled || relationOptions === undefined) {
      eventRelationReport = disabledEventRelationReport({
        sourceItemId: item.id,
        contentHash: item.content_hash,
      });
      logger?.debug('editorial.prepare_draft.event_relation_disabled');
    } else {
      // R1.17.1 (D1): the step's ABSOLUTE deadline is set at the START of
      // the FIRST relation work — the retrieval probes INCLUDED — and
      // holds from retrieval/basis packaging through budget/provider/
      // output/usage. The service receives it as caller context it can
      // only SHORTEN (never reset or extend); reads stop STARTING after
      // expiry (a pending D1 query is not cancellable — expiry frees
      // the caller, it never claims real cancellation).
      const relationStepDeadlineAtMs = nowMs() + EVENT_RELATION_BOUNDS.stepWallDeadlineMs;
      let stepDeadlineObserved = false;

      try {
        // (a) ≤3 shared-entity probes over the resolved entities — none
        //     STARTS after the step deadline (the shortfall is honest).
        const resolvedEntityIds = [
          ...new Set(entityMentionResolution.resolved.map((pair) => pair.entityId)),
        ];
        const probePlan = planEntityProbes(resolvedEntityIds);
        let entityProbeOutcomes: readonly StoryEntityCandidateOutcome[] = [];
        if (probePlan.selected.length > 0) {
          entityProbeOutcomes = await findStoryCandidatesByEntities(
            executor,
            probePlan.selected,
            storyId,
            EVENT_RELATION_MAX_ROWS_PER_PROBE,
            {
              deadlineAtMs: relationStepDeadlineAtMs,
              nowMs,
              // R1.17.2 (D2): the pending PROBE ITSELF is bounded by the
              // same absolute deadline — expiry frees the caller.
              deadlineScheduler: relationReadScheduler,
            },
          );
        }
        // Deadline-stopped probes are the HONEST unprobed truth (the
        // planner's unprobedCount covers only the probe-cap shortfall).
        const deadlineUnprobed = probePlan.selected.length - entityProbeOutcomes.length;

        // (b) The deterministic union with THIS moment's fingerprint
        //     discovery candidates (multi-signal candidates checked once).
        const relationCandidates = buildEventRelationCandidatesReport({
          storyId,
          entityProbes: entityProbeOutcomes.map((probeOutcome) => ({
            entityId: probeOutcome.entityId,
            storyIds: probeOutcome.storyIds,
            overflow: probeOutcome.overflow,
          })),
          unprobedEntityCount: probePlan.unprobedCount + deadlineUnprobed,
          fingerprintCandidates: candidateDiscovery.candidates.map((candidate) => ({
            storyId: candidate.storyId,
            matchedSignalKinds: candidate.matchedSignals.map((signal) => signal.kind),
          })),
        });
        logger?.debug('editorial.prepare_draft.event_relation_candidates_observed', {
          candidates: relationCandidates.counts.candidatesReported,
          truncated: relationCandidates.candidatesTruncated,
          entityOverflow: relationCandidates.entityLookup.overflow,
        });

        // (c) Basis resolution per candidate (ascending storyId): the
        //     candidate's OWN ready draft + its durable document basis +
        //     the identity bridge to the original reference row.
        const basisStates = new Map<
          string,
          | {
              readonly ok: true;
              readonly draftId: string;
              readonly documentJson: string;
              readonly basis: NonNullable<ReturnType<typeof readReuseDocumentBasis>>;
              readonly reference: EditorialSourceItemRow;
            }
          | { readonly ok: false; readonly reason: string }
        >();
        for (const relationCandidate of relationCandidates.candidates) {
          // R1.17.1 (D1): a NEW basis read never STARTS after the step
          // deadline — the unread candidate is a TYPED technical state
          // (never a semantic verdict, never a fabricated basis claim).
          // R1.17.2 (D2): an expiry OBSERVED by a bounded race stops all
          // further relation reads too — no new work starts after expiry.
          if (stepDeadlineObserved || nowMs() >= relationStepDeadlineAtMs) {
            basisStates.set(relationCandidate.storyId, {
              ok: false,
              reason: 'step_deadline_expired',
            });
            continue;
          }
          // R1.17.2 (D2): the pending basis read is BOUNDED by the step's
          // absolute deadline through the accepted race primitive — a read
          // that never settles can no longer suspend the whole step past
          // expiry; the late settlement is observed and absorbed (never a
          // fabricated basis, never a resurrected read).
          const draftReadWait = await awaitWithDeadline(
            findDraftForStory(executor, relationCandidate.storyId, EDITORIAL_DRAFT_VERSION),
            relationStepDeadlineAtMs,
            nowMs(),
            { scheduleTimeout: relationReadScheduler },
          );
          if (draftReadWait.kind === 'timed_out') {
            stepDeadlineObserved = true;
            basisStates.set(relationCandidate.storyId, {
              ok: false,
              reason: 'step_deadline_expired',
            });
            continue;
          }
          const candidateDraft = draftReadWait.value;
          if (candidateDraft === null || candidateDraft.status !== 'ready') {
            basisStates.set(relationCandidate.storyId, {
              ok: false,
              reason: 'draft_missing_or_not_ready',
            });
            continue;
          }
          const candidateBasis = readReuseDocumentBasis(candidateDraft.document_json);
          if (candidateBasis === null) {
            basisStates.set(relationCandidate.storyId, { ok: false, reason: 'malformed_basis' });
            continue;
          }
          if (candidateBasis.guardSnapshot === null) {
            // A legacy document without the guard's recorded snapshot
            // identity has NO identity bridge to its item: honestly
            // unavailable — never silently evaluated.
            basisStates.set(relationCandidate.storyId, { ok: false, reason: 'legacy_basis' });
            continue;
          }
          // R1.17.2 (D2 — ORIGINAL): a bounded wait that RETURNED data does
          // not prove time remains. The SAME absolute deadline is re-checked
          // IMMEDIATELY BEFORE every new asynchronous operation — here, the
          // reference-row read after the candidate draft resolved. An expired
          // clock starts NO eager query: the candidate is the typed technical
          // state (never a semantic verdict, never a fake empty lookup) and
          // the read can never open a post-expiry window that the deadline
          // primitive cannot retract.
          if (stepDeadlineObserved || nowMs() >= relationStepDeadlineAtMs) {
            basisStates.set(relationCandidate.storyId, {
              ok: false,
              reason: 'step_deadline_expired',
            });
            continue;
          }
          // R1.17.2 (D2): the pending reference read is bounded by the SAME
          // step deadline (the same race/absorption contract as above).
          const referenceReadWait = await awaitWithDeadline(
            findEditorialSourceItem(executor, candidateBasis.sourceItemId),
            relationStepDeadlineAtMs,
            nowMs(),
            { scheduleTimeout: relationReadScheduler },
          );
          if (referenceReadWait.kind === 'timed_out') {
            stepDeadlineObserved = true;
            basisStates.set(relationCandidate.storyId, {
              ok: false,
              reason: 'step_deadline_expired',
            });
            continue;
          }
          const candidateReference = referenceReadWait.value;
          if (candidateReference === null) {
            basisStates.set(relationCandidate.storyId, { ok: false, reason: 'reference_missing' });
            continue;
          }
          if (candidateReference.content_hash !== candidateBasis.guardSnapshot.contentHash) {
            basisStates.set(relationCandidate.storyId, { ok: false, reason: 'stale_reference' });
            continue;
          }
          basisStates.set(relationCandidate.storyId, {
            ok: true,
            draftId: candidateDraft.id,
            documentJson: candidateDraft.document_json,
            basis: candidateBasis,
            reference: candidateReference,
          });
        }

        // (d) ≤2 pair bundles over the evaluable candidates (ascending
        //     storyId; the smallest-ID tie-break is a COST CAP, never a
        //     "best candidate" claim) + the typed slot records.
        const pairAttempts: EventRelationPairAttempt[] = [];
        const bundles: EventRelationPairBundle[] = [];
        for (const relationCandidate of relationCandidates.candidates) {
          if (bundles.length >= EVENT_RELATION_MAX_PAIR_EVALUATIONS) {
            break; // beyond-capacity candidates stay explicit in the report
          }
          const basisState = basisStates.get(relationCandidate.storyId);
          if (basisState === undefined || !basisState.ok) {
            continue; // non-evaluable here; the candidate entry records it
          }
          // R1.17.2 (D2 — ORIGINAL): the SAME absolute deadline is re-checked
          // IMMEDIATELY BEFORE the hash/bundle work — a returned basis read
          // does not prove time remains. An expired clock builds NO new
          // bundle and starts NO hash work: the candidate's basis flips to
          // the typed technical state (the same honest surface the
          // deadline-stopped basis reads record) and NO pair is ever bundled
          // from a post-expiry window.
          if (stepDeadlineObserved || nowMs() >= relationStepDeadlineAtMs) {
            basisStates.set(relationCandidate.storyId, {
              ok: false,
              reason: 'step_deadline_expired',
            });
            continue;
          }
          const bundleResult = await buildEventRelationPairBundle({
            pairId: bundles.length === 0 ? 'erp-1' : 'erp-2',
            sideA: {
              evidenceId: item.id,
              text: fullEvidenceText,
              truncated: excerpt.truncated,
              storyId,
              sourceItemId: item.id,
              contentHash: item.content_hash,
            },
            sideB: {
              evidenceId: basisState.basis.sourceItemId,
              text: basisState.basis.excerptText,
              truncated: basisState.basis.truncated,
              storyId: relationCandidate.storyId,
              sourceItemId: basisState.basis.sourceItemId,
              contentHash: basisState.reference.content_hash,
              draftId: basisState.draftId,
              draftVersion: EDITORIAL_DRAFT_VERSION,
              documentSha256: await sha256Hex(basisState.documentJson),
            },
          });
          if (!bundleResult.ok) {
            pairAttempts.push({
              storyId: relationCandidate.storyId,
              pairId: null,
              state: 'bundle_invalid' as EventRelationPairState,
              basisUnavailableReason: bundleResult.reason,
              aiRunIds: [],
            });
            continue;
          }
          bundles.push(bundleResult.bundle);
        }

        // (e) The SEPARATE relation task over the shared protections.
        let relationOutcome: EventRelationOutcome = { kind: 'decisions', pairs: [] };
        if (bundles.length > 0) {
          relationOutcome = await relationOptions.service.evaluateEventRelations(
            {
              pairs: bundles.map((bundle) => ({
                pairId: bundle.pairId,
                sideA: {
                  evidenceId: bundle.sideA.evidenceId,
                  text: bundle.sideA.text,
                  storyId: bundle.sideA.storyId,
                  sourceItemId: bundle.sideA.sourceItemId,
                  contentHash: bundle.sideA.contentHash,
                },
                sideB: {
                  evidenceId: bundle.sideB.evidenceId,
                  text: bundle.sideB.text,
                  storyId: bundle.sideB.storyId,
                  sourceItemId: bundle.sideB.sourceItemId,
                  contentHash: bundle.sideB.contentHash,
                },
                canonicalInputHash: bundle.canonicalInputHash,
              })),
            },
            // R1.17.1 (D1): the ABSOLUTE step deadline — the service can
            // only shorten it; retrieval time already counts against it.
            // R1.17.2 (A2): the attempt collector — every REAL invocation
            // is observed at record time, independent of the step's return.
            {
              deadlineAtMs: relationStepDeadlineAtMs,
              onAttempt: (observation) => {
                relationAttemptObservations.push(observation);
              },
            },
          );
        }

        // (f) Map the typed outcomes onto the ledger + the REAL run rows.
        // R1.17.1: EVERY ledger pair carries the REAL self-side identity —
        // a deferred pair is still an honest record of THIS snapshot (the
        // reader rejects an empty sideA evidence id, and the audit needs
        // the pair's own basis, not a default placeholder).
        const relationSelfSideA = {
          evidenceId: item.id,
          sourceItemId: item.id,
          contentHash: item.content_hash,
        };
        if (relationOutcome.kind === 'deferred') {
          // Step-level typed deferral (flag/input): zero runs exist.
          logger?.warn('editorial.prepare_draft.event_relation_step_deferred', {
            reason: relationOutcome.reason,
          });
          for (const bundle of bundles) {
            pairAttempts.push({
              storyId: bundle.sideB.storyId,
              pairId: bundle.pairId,
              state: 'provider_deferred' as EventRelationPairState,
              sideA: relationSelfSideA,
              deferredReason: relationOutcome.reason,
              canonicalInputHash: bundle.canonicalInputHash,
              aiRunIds: [],
            });
          }
        } else {
          for (const bundle of bundles) {
            const pairOutcome: EventRelationPairOutcome | undefined = relationOutcome.pairs.find(
              (entry) => entry.pairId === bundle.pairId,
            );
            const bundleByPair = bundle;
            const attemptRunIds: string[] = [];
            const attempts: readonly EventRelationAttemptRecord[] = pairOutcome?.attempts ?? [];
            for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
              const attempt = attempts[attemptIndex]!;
              const runId = await aiRunIdForRelationAttempt(
                jobId,
                generation,
                bundleByPair.pairId,
                attemptIndex,
              );
              attemptRunIds.push(runId);
              relationRunRows.push({
                pairId: bundleByPair.pairId,
                run: {
                  id: runId,
                  task: 'event_relation',
                  provider: attempt.provider,
                  model: attempt.modelId,
                  promptVersion: attempt.promptVersion,
                  inputHash: bundleByPair.canonicalInputHash,
                  status: attempt.status,
                  latencyMs: attempt.latencyMs,
                  inputTokens: attempt.inputTokens,
                  outputTokens: attempt.outputTokens,
                  errorCode: attempt.errorCode,
                  errorMessage: null,
                  createdAt: relationStepStartedAtMs,
                  completedAt: nowMs(),
                },
              });
            }
            const sharedSideB = {
              storyId: bundle.sideB.storyId,
              evidenceId: bundle.sideB.evidenceId,
              sourceItemId: bundle.sideB.sourceItemId,
              contentHash: bundle.sideB.contentHash,
              draftId: bundle.sideB.draftId,
              draftVersion: bundle.sideB.draftVersion,
            };
            if (pairOutcome === undefined) {
              pairAttempts.push({
                storyId: bundle.sideB.storyId,
                pairId: bundle.pairId,
                state: 'provider_deferred' as EventRelationPairState,
                sideA: relationSelfSideA,
                deferredReason: 'no_pair_outcome',
                canonicalInputHash: bundle.canonicalInputHash,
                aiRunIds: attemptRunIds,
              });
              continue;
            }
            switch (pairOutcome.kind) {
              case 'evaluated':
                pairAttempts.push({
                  storyId: bundle.sideB.storyId,
                  pairId: bundle.pairId,
                  state: 'evaluated' as EventRelationPairState,
                  sideA: {
                    evidenceId: bundle.sideA.evidenceId,
                    sourceItemId: bundle.sideA.sourceItemId,
                    contentHash: bundle.sideA.contentHash,
                  },
                  sideB: sharedSideB,
                  canonicalInputHash: bundle.canonicalInputHash,
                  verdict: pairOutcome.verdict,
                  reasons: [...pairOutcome.reasons],
                  conflicts: [...pairOutcome.conflicts],
                  references: [...pairOutcome.references],
                  citationsReported:
                    pairOutcome.references.length === 0
                      ? ('none_reported' as const)
                      : new Set(pairOutcome.references.map((reference) => reference.side)).size ===
                          2
                        ? ('both_sides' as const)
                        : ('partial' as const),
                  aiRunIds: attemptRunIds,
                });
                break;
              case 'refused':
                pairAttempts.push({
                  storyId: bundle.sideB.storyId,
                  pairId: bundle.pairId,
                  state: 'provider_refused' as EventRelationPairState,
                  sideA: relationSelfSideA,
                  sideB: sharedSideB,
                  canonicalInputHash: bundle.canonicalInputHash,
                  aiRunIds: attemptRunIds,
                });
                break;
              case 'invalid_output':
                pairAttempts.push({
                  storyId: bundle.sideB.storyId,
                  pairId: bundle.pairId,
                  state: 'provider_invalid_output' as EventRelationPairState,
                  sideA: relationSelfSideA,
                  sideB: sharedSideB,
                  canonicalInputHash: bundle.canonicalInputHash,
                  aiRunIds: attemptRunIds,
                });
                break;
              case 'deferred':
                pairAttempts.push({
                  storyId: bundle.sideB.storyId,
                  pairId: bundle.pairId,
                  state:
                    pairOutcome.reason === 'budget_denied'
                      ? ('skipped_budget' as EventRelationPairState)
                      : pairOutcome.reason === 'step_deadline'
                        ? ('skipped_deadline' as EventRelationPairState)
                        : pairOutcome.reason === 'step_attempt_cap'
                          ? ('skipped_step_capacity' as EventRelationPairState)
                          : ('provider_deferred' as EventRelationPairState),
                  sideA: relationSelfSideA,
                  sideB: sharedSideB,
                  deferredReason: pairOutcome.reason,
                  canonicalInputHash: bundle.canonicalInputHash,
                  aiRunIds: attemptRunIds,
                });
                break;
            }
          }
        }

        // (g) The SQL-gated evaluated bases (≤2): the exact document bytes
        //     and reference identities the pairs were bundled from.
        relationBases = bundles.map((bundle) => {
          const basisState = basisStates.get(bundle.sideB.storyId);
          if (basisState === undefined || !basisState.ok) {
            // Unreachable: a bundle exists only for an ok basis.
            throw new Error('event_relation_bundle_without_basis');
          }
          return {
            draftId: basisState.draftId,
            storyId: bundle.sideB.storyId,
            draftVersion: EDITORIAL_DRAFT_VERSION,
            documentJson: basisState.documentJson,
            referenceItemId: basisState.basis.sourceItemId,
            referenceContentHash: basisState.reference.content_hash,
          };
        });

        eventRelationReport = buildEventRelationDecisionReport({
          snapshot: { sourceItemId: item.id, contentHash: item.content_hash },
          candidates: {
            entityLookup: {
              probed: relationCandidates.entityLookup.probed,
              unprobedCount: relationCandidates.entityLookup.unprobedCount,
              overflow: relationCandidates.entityLookup.overflow,
            },
            counts: {
              uniqueCandidatesObserved: relationCandidates.counts.uniqueCandidatesObserved,
              candidatesReported: relationCandidates.counts.candidatesReported,
            },
            candidatesTruncated: relationCandidates.candidatesTruncated,
            candidateEntries: relationCandidates.candidates.map((relationCandidate) => {
              const basisState = basisStates.get(relationCandidate.storyId);
              return {
                storyId: relationCandidate.storyId,
                origins: relationCandidate.origins.map((origin) =>
                  origin.kind === 'fingerprint'
                    ? `fingerprint:${origin.signal}`
                    : `entity:${origin.entityId}`,
                ),
                basisState:
                  basisState !== undefined && basisState.ok
                    ? ('ok' as const)
                    : ('basis_unavailable' as const),
                ...(basisState !== undefined && !basisState.ok
                  ? { basisUnavailableReason: basisState.reason }
                  : {}),
              };
            }),
          },
          pairAttempts,
        });
        logger?.debug('editorial.prepare_draft.event_relation_observed', {
          observation: eventRelationReport.observation,
          pairsAttempted: eventRelationReport.counts.pairsAttempted,
          pairsEvaluated: eventRelationReport.counts.pairsEvaluated,
          providerAttempts: eventRelationReport.counts.providerAttempts,
        });
      } catch (error) {
        // R1.17.1 (A1): this catch no longer ASSUMES zero provider calls —
        // if the relation provider already ran for this step and real
        // invocation rows were collected before the failure, they are
        // recorded best-effort (fenced standalone inserts, deterministic
        // ids); a step that never reached the provider contributes ZERO
        // fabricated rows. Either way the step is a typed bounded retry —
        // NEVER a fabricated empty report and never a semantic verdict.
        // R1.17.2 (A2): the record-time observations are UNIONED with the
        // outcome-mapped rows (deterministic per-(job,generation,pair,
        // attempt) ids; the own-row guard dedups) — a failure in the
        // service's own result path after the provider answered can no
        // longer erase the invocation from the audit.
        logger?.warn('editorial.prepare_draft.event_relation_step_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        await recordRealRelationRuns(
          executor,
          jobId,
          generation,
          await unionRealRelationRunRows(
            relationRunRows,
            relationAttemptObservations,
            jobId,
            generation,
            relationStepStartedAtMs,
            nowMs(),
          ),
          nowMs(),
        );
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
    }

    // R1.17.2 (A2 — ORIGINAL): ATTEMPT-SCOPED post-provider cleanup. From
    // here until the fenced commit, EVERY exceptional exit — the drafting
    // throw, a document/commit-input construction failure — records the
    // REAL invocations of THIS attempt BEFORE the engine schedules the
    // retry: the relation runs (record-time observations ∪ the
    // outcome-mapped rows — deterministic per-(job,generation,pair,
    // attempt) ids, the fenced standalone inserts' own-row guard dedups)
    // and the draft run when one was actually observed. Each audit type
    // is cleaned INDEPENDENTLY (a failure cleaning one never skips the
    // other when its store works); the original error then propagates
    // UNCHANGED — the engine's typed bounded retry owns the outcome. No
    // fabricated rows (a draft call the provider never saw is never
    // invented), no refund, no re-inference; a persistent store outage
    // can still defeat this best-effort record — an honest limitation,
    // never an exactly-once claim.
    let observed: ObservedAiRun | null = null;
    try {
      // ---- 6. The EXISTING AI service (real gates: flag, budget authority,
      //         allowlist ladder, wall deadline, output validation).
      const aiStartedAtMs = nowMs();
      const outcome = await aiService.generateNewsDraft({
        taskType: 'news_draft',
        locale: 'fa',
        evidence: [snippet],
      });
      const aiFinishedAtMs = nowMs();
      observed = observeAiRun(outcome, aiStartedAtMs, aiFinishedAtMs);
      const step = classifyAiOutcome(outcome);

      // ---- 7a. Deferred/refusal paths: record the REAL runs when they
      //          happened (drafting AND any relation adjudication), then map
      //          onto the engine's durable outcomes (no fake success, no
      //          disappearance, no retry storm).
      if (step.kind === 'retry') {
        if (observed !== null) {
          await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
        }
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        logger?.info('editorial.prepare_draft.ai_deferred', { outcome: outcome.kind });
        if (outcome.kind === 'deferred' && outcome.reason === 'budget_paced') {
          // Phase 93: the hour's share is spent, the day's is not. No
          // real call this generation = the claim attempt is refunded;
          // a real call already recorded keeps its attempt (parked code,
          // same short delay) so no ai_runs id is ever reused.
          return {
            kind: 'retry',
            reasonCode:
              observed === null && relationRunRows.length === 0
                ? 'job_budget_paced'
                : 'job_budget_parked',
            retryAfterMs: pacedRetryDelayMs(jobId),
          };
        }
        if (
          outcome.kind === 'deferred' &&
          (outcome.reason === 'budget_pressure' || outcome.reason === 'budget_denied')
        ) {
          // ADR-0083 — PARK until after the next Tehran midnight (+ 5
          // min past the boundary, so the retry never lands on the
          // reset itself): the budget resets at the day boundary, so a
          // short backoff would only re-deny and burn the job's 3
          // attempts in minutes. The engine honors this delay past its
          // 1h backoff cap ONLY for the parking reason code.
          return {
            kind: 'retry',
            reasonCode: 'job_budget_parked',
            retryAfterMs: msUntilNextBudgetResume(nowMs()),
          };
        }
        if (outcome.kind === 'deferred' && outcome.reason === 'deadline_exceeded') {
          // ADR-0087 — spread deadline retries by the breaker cooldown
          // (15 min): retrying in seconds only re-hits a possibly-open
          // breaker and burns the job's 3 attempts in minutes (Dec 1–5:
          // 590 jobs dead-lettered `job_exhausted` that way). The provider
          // gets 15 min to recover; the engine honors this delay via the
          // normal retryAfterFloorMs path (under its 1 h backoff cap).
          return {
            kind: 'retry',
            reasonCode: 'job_handler_retryable_error',
            retryAfterMs: AI_CIRCUIT_BREAKER_COOLDOWN_MS,
          };
        }
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }
      if (step.kind === 'permanent') {
        if (observed !== null) {
          await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
        }
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        logger?.warn('editorial.prepare_draft.ai_terminal', { reasonCode: step.reasonCode });
        // Slice 6 — the quality gate rejected this item: cache the
        // fingerprint 30 days so the NEXT cycle never re-feeds it to AI.
        // (Budget exhaustion never reaches this branch since ADR-0083 —
        // it parks instead — so no budget exception is needed here.)
        await noteQualityRejection(step.reasonCode);
        return { kind: 'permanent', reasonCode: step.reasonCode };
      }

      if (outcome.kind !== 'draft') {
        // Unreachable (classifyAiOutcome returned 'commit' only for drafts).
        return { kind: 'retry', reasonCode: 'job_internal_error' };
      }

      // ---- 7a'. Editorial acceptance guard (R1.11.1): at least ONE model
      //          claim must reference the request evidence. A schema-valid
      //          draft with empty claims (or none pointing at THIS input) is
      //          NOT a success of this path: it never becomes a ready draft
      //          and never processes the item. The general AI schema and
      //          other callers' contract stay unchanged. The REAL run is
      //          recorded as `invalid` (the provider DID run and stays
      //          charged — no refund); the outcome is TERMINAL because the
      //          identical input would deterministically repeat (no storm).
      const hasTracedClaim = outcome.draft.claims.some((claim) =>
        claim.evidenceIds.includes(snippet.id),
      );
      if (!hasTracedClaim) {
        if (observed !== null) {
          await recordRealAiRun(
            executor,
            jobId,
            generation,
            { ...observed, status: 'invalid', errorCode: 'editorial_no_traced_claim' },
            inputHash,
            nowMs(),
          );
        }
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        logger?.warn('editorial.prepare_draft.no_traced_claim', {
          claims: outcome.draft.claims.length,
        });
        return { kind: 'permanent', reasonCode: 'editorial_no_traced_claim' };
      }

      // ---- 7b. Commit path: conservative story + source_report claim +
      //          mentions evidence + real ai_runs row + READY draft +
      //          source_item→processed — ONE fenced atomic batch.
      //
      //          R1.12 (Phase 5B): BEFORE building the document, the PURE
      //          Evidence Guard v1 evaluator judges EVERY model claim of the
      //          validated draft against the SAME verified snapshot identity
      //          and the SAME traceable excerpt that produced it. The report
      //          is deterministic, versioned, honest (direct-text observation
      //          is never "verified"; paraphrase/translation stay unresolved;
      //          headline/summary are recorded unassessed) and travels INSIDE
      //          document_json of the SAME fenced commit — zero new SQL
      //          statements, zero extra rounds, and it can never outlive the
      //          draft it describes (a lost fence/snapshot writes nothing).
      const evidenceGuard = buildEvidenceGuardReport({
        snapshot: {
          sourceItemId: item.id,
          contentHash: item.content_hash,
        },
        evidence: {
          evidenceId: snippet.id,
          excerptText: excerpt.text,
          excerptTruncated: excerpt.truncated,
        },
        draftClaims: outcome.draft.claims,
        draftHeadlineFa: outcome.draft.headlineFa,
        draftSummaryFa: outcome.draft.summaryFa,
        draftSourceItemId: item.id,
      });
      // ---- 7b' Phase 6.3 (V4, post 5→6 gate) DETERMINISTIC fact guard —
      //          ONLY under the independent EDITORIAL_FACT_GUARD_ENABLED
      //          gate (options.factGuard): a PURE, bounded LEXICAL
      //          derivation over THIS draft's own claims + the SAME
      //          verified excerpt the evidence guard just judged (same
      //          lookup moment, zero new reads, zero new SQL, zero
      //          provider involvement): per-claim witness/number/quotation/
      //          rumor/negation OBSERVATIONS with the fixed versioned
      //          marker lists, a derived reviewRequired, and the honesty
      //          boundary `lexical_presence_not_truth` — it NEVER rewrites
      //          a claim's stored `unverified` status. Flag OFF (the
      //          shipped default) ⇒ the payload is simply absent and the
      //          accepted path stays byte-identical. It rides INSIDE
      //          document_json of the SAME fenced commit.
      const factGuard =
        options.factGuard?.enabled === true
          ? buildFactGuardReport({
              snapshot: {
                sourceItemId: item.id,
                contentHash: item.content_hash,
              },
              evidence: {
                evidenceId: snippet.id,
                excerptText: excerpt.text,
                excerptTruncated: excerpt.truncated,
              },
              draftClaims: outcome.draft.claims,
              draftHeadlineFa: outcome.draft.headlineFa,
              draftSummaryFa: outcome.draft.summaryFa,
              draftSourceItemId: item.id,
            })
          : undefined;
      if (factGuard !== undefined) {
        logger?.debug('editorial.prepare_draft.fact_guard_observed', {
          evaluationStatus: factGuard.evaluationStatus,
          claimsRequiringReview: factGuard.counts.claimsRequiringReview,
          unwitnessedClaims: factGuard.counts.unwitnessedClaims,
        });
      }
      // ---- 7b'' Phase 66/78: targeted fact-check — ONLY under the
      //          independent enrichment gate, recorded as observations
      //          (lexical match only, never a truth verdict). No
      //          unwitnessed/heavy claim ⇒ no search, zero Exa calls.
      let externalCorroboration: ExternalCorroborationRecord | undefined;
      if (options.enrichment?.enabled === true && factGuard !== undefined) {
        // Phase 78: up to 3 claims (unwitnessed first, then heavy),
        // each one KV-cached Lite search; a failed search is simply
        // not recorded — corroboration is never invented.
        const candidates = factCheckCandidates(factGuard, outcome.draft.claims);
        const searched = await Promise.all(
          candidates.map(async (candidate) => {
            try {
              const record = await options.enrichment!.service.factCheck({
                query: candidate.claimText,
                missingTokens: candidate.tokens,
              });
              return record === null ? null : { candidate, record };
            } catch (error) {
              // Fail-soft: a failed fact-check never breaks a draft.
              logger?.warn('editorial.prepare_draft.fact_check_failed', {
                error: error instanceof Error ? error.name : 'UnknownError',
              });
              return null;
            }
          }),
        );
        const done = searched.filter((entry) => entry !== null);
        if (done.length > 0) {
          externalCorroboration = {
            ...done[0]!.record,
            checks: done.map(({ candidate, record }) => ({
              claimIndex: candidate.claimIndex,
              kind: candidate.kind,
              tokens: candidate.tokens,
              matchedTokens: record.matchedTokens,
              results: record.results,
              source: record.source,
            })),
            ...(done.some(
              ({ candidate, record }) =>
                candidate.kind === 'heavy' && record.matchedTokens.length === 0,
            )
              ? { heavyCorroborationMiss: true }
              : {}),
          };
        }
      }
      const claimId = await sourceReportClaimId(storyId, item.id);
      const evidenceId = await mentionsEvidenceId(claimId, item.id);
      const draftId = await draftIdForStory(storyId);
      const aiRunId = await aiRunIdForAttempt(jobId, generation);
      // Phase 79 (B1): the other real attempts ride the SAME fenced atomic
      // batch as the draft (deterministic ids, own-row guard).
      const draftAttemptAiRuns = await Promise.all(
        (observed?.otherAttempts ?? []).map(async (attempt) => ({
          id: await aiRunIdForDraftProviderAttempt(jobId, generation, attempt.attemptIndex),
          task: 'news_draft',
          provider: attempt.provider,
          model: attempt.model,
          promptVersion: attempt.promptVersion,
          inputHash,
          status: attempt.status,
          latencyMs: attempt.latencyMs,
          inputTokens: attempt.inputTokens,
          outputTokens: attempt.outputTokens,
          errorCode: attempt.errorCode,
          errorMessage: null,
          createdAt: aiStartedAtMs,
          completedAt: aiFinishedAtMs,
        })),
      );
      const sourceReportClaim = buildSourceReportClaim({
        sourceName: source.name,
        excerpt,
      });
      const mentionsEvidence = buildMentionsEvidence({ excerpt });
      // R1.16.1 (C1): the commit-input builder is a closure over the STABLE
      // attempt state (provider draft, evidence guard, fingerprints) so the
      // bounded catalog re-resolve below can rebuild the SAME editorial
      // result around a FRESH mentions report — the provider is never
      // called again and no other part of the result is recomputed.
      const buildCommitInput = (resolution: EntityMentionResolution, nowMsValue: number) => {
        const document = buildDraftDocument({
          sourceItemId: item.id,
          sourceName: source.name,
          excerpt,
          semanticDraft: outcome.draft,
          evidenceGuard,
          candidateDiscovery,
          candidateAssessment,
          // Phase 5C-4 (V4 5.2): the versioned matching report ONLY under
          // its gate — absent (key never written) otherwise.
          candidateMatching,
          // Phase 5.3 (V4): the versioned adjudication report ONLY under
          // BOTH its gate and the matching gate — absent otherwise.
          candidateAdjudication,
          // Phase 6.3 (V4, post 5→6 gate): the versioned fact-guard report
          // ONLY under its independent gate — absent otherwise.
          factGuard,
          // Phase 66 (ADR-0096): the Exa enrichment provenance + the
          // targeted fact-check observation — ONLY under the independent
          // enrichment gate, absent otherwise.
          enrichment,
          externalCorroboration,
          gamePageUrl: extractSourceGamePageUrl(
            `${excerpt.text}\n${item.raw_json ?? ''}\n${capturedGamePageUrls.join('\n')}`,
          ),
          reportUrl: isCompleteCrackReport(item.title, excerpt.text, item.canonical_url)
            ? (item.canonical_url ?? undefined)
            : undefined,
          // Phase 84: only when no direct video will carry the post.
          trailerLinkUrl:
            requiresVideo && videoUrl === null ? (trailerLinkUrl ?? undefined) : undefined,
          entityMentions: resolution.report,
          // R1.17: the bounded relation step's versioned ledger — rides in
          // the SAME fenced draft INSERT (the decision ledger of THIS input).
          eventRelation: eventRelationReport,
        });
        return {
          jobId,
          generation,
          fenceNowMs: nowMsValue,
          // The snapshot identity the handler READ and verified: re-checked
          // INSIDE the atomic batch (R1.11.1) so a source item that changed
          // mid-flight produces zero effects with a distinct typed outcome.
          snapshot: {
            sourceItemId: item.id,
            sourceId: item.source_id,
            contentHash: item.content_hash,
          },
          story: {
            id: storyId,
            storyKey,
            // ADR-0068 (the dead near-dup check): the story's working
            // headline IS the source item's title (already bounded
            // ≤ 512 at ingestion). The nd1 scan compares the incoming
            // item's title against this headline — with NULL here
            // every candidate was skipped and story_merges stayed
            // empty. Same language both sides: the incoming title
            // is the same field (item.title).
            workingHeadline: item.title,
            createdAt: nowMsValue,
          },
          claim: {
            id: claimId,
            storyId,
            claimType: sourceReportClaim.claimType,
            subject: sourceReportClaim.subject,
            predicate: sourceReportClaim.predicate,
            objectText: sourceReportClaim.objectText,
            confidence: sourceReportClaim.confidence,
            status: sourceReportClaim.status,
            createdAt: nowMsValue,
          },
          evidence: {
            id: evidenceId,
            claimId,
            sourceItemId: item.id,
            stance: mentionsEvidence.stance,
            confidence: mentionsEvidence.confidence,
            excerpt: mentionsEvidence.excerpt,
            createdAt: nowMsValue,
          },
          aiRun: {
            id: aiRunId,
            task: 'news_draft',
            provider: observed?.provider ?? '',
            model: observed?.model ?? '',
            promptVersion: observed?.promptVersion ?? '',
            inputHash,
            status: observed?.status ?? 'succeeded',
            latencyMs: observed?.latencyMs ?? null,
            inputTokens: observed?.inputTokens ?? null,
            outputTokens: observed?.outputTokens ?? null,
            errorCode: observed?.errorCode ?? null,
            errorMessage: null,
            createdAt: aiStartedAtMs,
            completedAt: aiFinishedAtMs,
          },
          draft: {
            id: draftId,
            storyId,
            status: 'ready',
            language: 'fa',
            layout: document.layout,
            title: document.title,
            documentJson: canonicalizeJson(document.document),
            factsJson: canonicalizeJson(document.facts),
            warningsJson: canonicalizeJson(document.warnings),
            aiRunId,
            version: EDITORIAL_DRAFT_VERSION,
            createdBy: EDITORIAL_CREATED_BY,
            createdAt: nowMsValue,
          },
          // R1.13: the NEW story's ≤3 durable fingerprints ride in the SAME
          // fenced batch — a lost fence or changed snapshot writes NO draft
          // AND NO fingerprint row.
          fingerprints: fingerprints.map((plan) => ({ kind: plan.kind, value: plan.value })),
          // R1.15: the exact-content GROUP anchor — the group-unique value
          // derived from THIS item's own composed text. A live cross-story
          // owner trips the PRIMARY KEY inside this batch and rolls the WHOLE
          // commit back (typed contentTaken below).
          exactContentAnchor,
          // R1.16: the deterministic unique controlled-alias mention pairs —
          // written by the SAME fenced batch; R1.16.1 conditions the WHOLE
          // result in SQL on the validity of EVERY relied mapping (typed
          // catalogChanged below — the report can never claim a durable link
          // that did not persist).
          entityMentions: resolution.resolved,
          // R1.17: the REAL event-relation adjudication runs settle ATOMICALLY
          // with the ledger that references them (zero rows on the disabled/
          // no-candidate paths — a provider that never ran is never written);
          // and the evaluated candidate bases are re-verified INSIDE this
          // batch by the SQL basis gate (typed eventRelationBasisChanged).
          eventRelationAiRuns: relationRunRows.map((entry) => entry.run),
          draftAttemptAiRuns,
          eventRelationBases: relationBases,
        };
      };

      let commit: Awaited<ReturnType<typeof commitEditorialResult>>;
      try {
        commit = await commitEditorialResult(
          executor,
          buildCommitInput(entityMentionResolution, nowMs()),
        );
      } catch (error) {
        // R1.17.1 (A1): the FIRST commit THREW after the providers ran (a
        // transient store failure inside the atomic batch). The batch left
        // ZERO state (atomic), but the REAL invocations of THIS generation
        // — drafting AND any relation adjudication — must never vanish from
        // the audit: they are recorded best-effort with their DETERMINISTIC
        // per-(job,generation,pair,attempt) ids through the fenced
        // standalone inserts (own-row guard prevents duplicates). The
        // charges stay (never refunded); the bounded engine retry owns the
        // next generation. A persistent store outage can defeat even this
        // best-effort record — an honest limitation; no exactly-once
        // guarantee is invented here.
        logger?.warn('editorial.prepare_draft.commit_failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        if (observed !== null) {
          await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
        }
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }

      if (commit.catalogChanged) {
        // R1.16.1 (C1): at least ONE relied alias mapping was invalidated
        // inside the lookup→commit window — the SQL catalog gate zeroed the
        // WHOLE batch (zero effects, zero orphans, nothing persisted). The
        // bounded honest retry: ONE re-resolve against the CURRENT catalog
        // (a FRESH SQL lookup — never a JS reuse of the stale rows) and ONE
        // re-commit of the SAME provider draft. ZERO provider calls, ZERO
        // new charges, no fabricated outcome, no blind engine re-run.
        try {
          const retryScan = buildEntityMentionPhrases(fullEvidenceText);
          let retryRows: readonly { normalized_alias: string; entity_id: string }[] = [];
          let retryOverflow = false;
          if (retryScan.phrases.length > 0) {
            const retryLookup = await findEntityMentionMatches(executor, retryScan.phrases);
            retryRows = retryLookup.rows;
            retryOverflow = retryLookup.overflow;
          }
          entityMentionResolution = buildEntityMentionsReport({
            snapshot: { sourceItemId: item.id, contentHash: item.content_hash },
            scan: retryScan,
            matches: retryRows,
            resultOverflow: retryOverflow,
          });
          commit = await commitEditorialResult(
            executor,
            buildCommitInput(entityMentionResolution, nowMs()),
          );
        } catch (error) {
          // The re-resolve or its commit failed after the provider ran: the
          // REAL runs stay recorded (charged, never refunded) and the
          // bounded engine retry owns the next generation.
          if (observed !== null) {
            await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
          }
          await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
          logger?.warn('editorial.prepare_draft.entity_catalog_revalidate_failed', {
            error: error instanceof Error ? error.message : 'unknown',
          });
          return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
        }
        if (commit.catalogChanged) {
          // STILL invalidated after one honest re-resolve: the catalog is
          // mutating under this attempt. Zero effects landed twice — the
          // real provider runs stay recorded (charged, never refunded) and
          // the bounded engine retry re-runs the NEXT generation against a
          // settled catalog. No third in-handler attempt, no fabricated
          // report, no forced invalid link.
          if (observed !== null) {
            await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
          }
          await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
          logger?.warn('editorial.prepare_draft.entity_catalog_changed_twice');
          return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
        }
      }

      if (commit.eventRelationBasisChanged) {
        // R1.17: at least ONE evaluated candidate basis was mutated, deleted,
        // or version-changed inside the lookup→commit window — the SQL basis
        // gate zeroed the WHOLE batch (zero stale decision, zero partial
        // editorial effects, zero orphan runs). The REAL runs (drafting AND
        // relation adjudication) stay recorded honestly (charged, never
        // refunded); the bounded engine retry owns the next generation, which
        // re-decides against the CURRENT bases. No stale verdict is ever
        // stored; no C1-style no-op link can ride along.
        if (observed !== null) {
          await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
        }
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        logger?.warn('editorial.prepare_draft.event_relation_basis_changed', {
          evaluatedBases: relationBases.length,
        });
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }

      if (commit.contentTaken) {
        // The exact-content anchor collided: ANOTHER story already owns this
        // exact full content (the concurrent-commit race). The WHOLE batch
        // rolled back — ZERO editorial rows, ZERO processed flip. The REAL
        // provider run above is recorded honestly (it happened and stays
        // charged; it is referenced by NO draft — never presented as used in
        // any final output), then a bounded recoverable retry: the next
        // generation's lookup sees the winner and takes the verified reuse
        // path. No overwrite, no second stable result, no fake free lunch.
        if (observed !== null) {
          await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
        }
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        logger?.warn('editorial.prepare_draft.content_result_exists');
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }

      if (commit.snapshotChanged) {
        // The source snapshot changed between the read and the atomic
        // commit (R1.11.1): ZERO editorial rows and ZERO processed flips
        // landed — the SQL snapshot predicate no-oped the whole batch. A
        // DISTINCT terminal outcome — never conflated with a lost fence.
        // The provider call happened and stays charged (no refund); the
        // real runs are recorded honestly as failed with the editorial code.
        if (observed !== null) {
          await recordRealAiRun(
            executor,
            jobId,
            generation,
            { ...observed, status: 'failed', errorCode: 'editorial_snapshot_changed' },
            inputHash,
            nowMs(),
          );
        }
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        logger?.warn('editorial.prepare_draft.source_snapshot_changed');
        return { kind: 'permanent', reasonCode: 'editorial_snapshot_changed' };
      }

      if (commit.fenceLost) {
        // Zero fenced effects landed — a newer generation owns the work.
        // The engine's own fenced terminal write will also fail; report a
        // recoverable retry and never touch the newer generation's state.
        await recordRealRelationRuns(executor, jobId, generation, relationRunRows, nowMs());
        logger?.warn('editorial.prepare_draft.ownership_fence_lost');
        return { kind: 'retry', reasonCode: 'job_handler_retryable_error' };
      }

      logger?.info('editorial.prepare_draft.committed', {
        storyInserted: commit.storyInserted,
        draftId,
        sourceItemProcessed: commit.sourceItemProcessed,
        fingerprintsInserted: commit.fingerprintsInserted,
        entityMentionsInserted: commit.entityMentionsInserted,
        eventRelationRunsInserted: commit.eventRelationRunsInserted,
      });
      // R1.16.1 (C1) invariant tripwire: with the whole-result catalog gate a
      // committed result ALWAYS inserts exactly the distinct entities the
      // report claims (multi-alias mentions of one entity dedup through the
      // statement's own PK guard). A mismatch would mean the persisted report
      // and the durable story_entities rows diverged — never ignore it,
      // never weaken the report, never fake a link.
      const distinctMentionedEntities = new Set(
        entityMentionResolution.resolved.map((pair) => pair.entityId),
      ).size;
      if (commit.entityMentionsInserted !== distinctMentionedEntities) {
        logger?.warn('editorial.prepare_draft.entity_mention_link_count_mismatch', {
          resolvedPairs: entityMentionResolution.resolved.length,
          distinctEntities: distinctMentionedEntities,
          inserted: commit.entityMentionsInserted,
        });
      }
      // ADR-0086 §4 (owner order (i)): the rewrite job is NO LONGER
      // enqueued at draft creation — Gemini Soul rewrites ONLY
      // gate-approved drafts, and the bridge enqueues the rewrite job
      // after the gate passes (see ./enqueue-rewrite-draft.ts and the
      // bridge). A draft is committed here and the bridge defers it
      // while the flag is on until its rewrite lands.
      return { kind: 'success' };
    } catch (error) {
      // R1.17.2 (A2 — ORIGINAL): the attempt-scoped cleanup — the REAL
      // invocations of THIS attempt are recorded BEFORE the retry is
      // scheduled: the relation runs (record-time observations ∪ the
      // outcome-mapped rows — deterministic ids, the own-row guard
      // dedups) and the draft run when one was observed (an exception
      // BEFORE the provider call observes nothing — zero fictional
      // rows). The two audit types are recorded INDEPENDENTLY; the
      // original error then propagates unchanged (the engine's typed
      // handling owns the outcome; the charge stays, never refunded; a
      // persistent store outage can still defeat this best-effort
      // record — an honest limitation, never an exactly-once claim).
      logger?.warn('editorial.prepare_draft.post_provider_failure', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      if (observed !== null) {
        await recordRealAiRun(executor, jobId, generation, observed, inputHash, nowMs());
      }
      await recordRealRelationRuns(
        executor,
        jobId,
        generation,
        await unionRealRelationRunRows(
          relationRunRows,
          relationAttemptObservations,
          jobId,
          generation,
          relationStepStartedAtMs,
          nowMs(),
        ),
        nowMs(),
      );
      throw error;
    }
  }

  return { type: 'editorial.prepare_draft', execute };
}

/** Record the REAL ai_runs rows for deferred/refusal paths (fenced
 * inserts): the primary plus, Phase 79, every other real provider attempt
 * (<=3 total). Each insert is independent — one failure never skips the rest. */
async function recordRealAiRun(
  executor: DbExecutor,
  jobId: string,
  generation: number,
  observed: ObservedAiRun,
  inputHash: string,
  fenceNowMs: number,
): Promise<void> {
  const rows = [
    { id: await aiRunIdForAttempt(jobId, generation), fields: observed },
    ...(await Promise.all(
      (observed.otherAttempts ?? []).map(async (attempt) => ({
        id: await aiRunIdForDraftProviderAttempt(jobId, generation, attempt.attemptIndex),
        fields: attempt,
      })),
    )),
  ];
  for (const { id, fields } of rows) {
    try {
      await recordEditorialAiRun(executor, {
        jobId,
        generation,
        fenceNowMs,
        aiRun: {
          id,
          task: 'news_draft',
          provider: fields.provider,
          model: fields.model,
          promptVersion: fields.promptVersion,
          inputHash,
          status: fields.status,
          latencyMs: fields.latencyMs,
          inputTokens: fields.inputTokens,
          outputTokens: fields.outputTokens,
          errorCode: fields.errorCode,
          errorMessage: null,
          createdAt: fenceNowMs,
          completedAt: fenceNowMs,
        },
      });
    } catch {
      // The ai_runs rows for a NON-success path are observability, not the
      // durable outcome: their failure never changes the handler's typed
      // result (the engine's own bookkeeping carries the reason code).
    }
  }
}
/**
 * R1.17 — record the REAL event-relation adjudication runs for every
 * NON-commit path AND every post-provider failure exit (R1.17.1/A1):
 * first-commit throw, catalog re-commit throw, basis/drafting deferrals,
 * the relation-step catch — a provider that ran stays charged and honestly
 * auditable even when no draft/decision lands; a pair that never reached
 * the provider contributes ZERO fabricated rows. The fenced standalone
 * insert's own-row guard (deterministic per-attempt ids) prevents any
 * duplicate on re-recording. A persistent store outage can defeat this
 * best-effort record — an honest limitation, never a claimed
 * exactly-once guarantee.
 */
async function recordRealRelationRuns(
  executor: DbExecutor,
  jobId: string,
  generation: number,
  runs: readonly { readonly pairId: string; readonly run: EditorialCommitInput['aiRun'] }[],
  fenceNowMs: number,
): Promise<void> {
  for (const entry of runs) {
    try {
      await recordEditorialAiRun(executor, {
        jobId,
        generation,
        fenceNowMs,
        aiRun: entry.run,
      });
    } catch {
      // Same observability-only contract as the drafting run's fallback.
    }
  }
}

/**
 * R1.17.2 (A2): union the outcome-mapped relation run rows with the
 * service's RECORD-TIME attempt observations. The deterministic
 * per-(job,generation,pair,attempt) ids make the union exact: an attempt
 * the outcome mapping already collected keeps its row; an attempt whose
 * outcome mapping never completed (a step that failed after the provider
 * answered) is built from its observation — same id it would have had,
 * honest status, zero fabricated rows (the service observes only attempts
 * that actually reached the provider). The own-row guard dedups at the
 * durable boundary even if both surfaces carried the same id.
 */
async function unionRealRelationRunRows(
  mappedRows: readonly { readonly pairId: string; readonly run: EditorialCommitInput['aiRun'] }[],
  observations: readonly EventRelationAttemptObservation[],
  jobId: string,
  generation: number,
  stepStartedAtMs: number,
  completedAtMs: number,
): Promise<readonly { readonly pairId: string; readonly run: EditorialCommitInput['aiRun'] }[]> {
  const union = new Map<
    string,
    { readonly pairId: string; readonly run: EditorialCommitInput['aiRun'] }
  >();
  for (const entry of mappedRows) {
    union.set(entry.run.id, entry);
  }
  for (const observation of observations) {
    const runId = await aiRunIdForRelationAttempt(
      jobId,
      generation,
      observation.pairId,
      observation.attemptIndex,
    );
    if (union.has(runId)) {
      continue; // the outcome mapping already collected this invocation
    }
    union.set(runId, {
      pairId: observation.pairId,
      run: {
        id: runId,
        task: 'event_relation',
        provider: observation.attempt.provider,
        model: observation.attempt.modelId,
        promptVersion: observation.attempt.promptVersion,
        inputHash: observation.canonicalInputHash,
        status: observation.attempt.status,
        latencyMs: observation.attempt.latencyMs,
        inputTokens: observation.attempt.inputTokens,
        outputTokens: observation.attempt.outputTokens,
        errorCode: observation.attempt.errorCode,
        errorMessage: null,
        createdAt: stepStartedAtMs,
        completedAt: completedAtMs,
      },
    });
  }
  return [...union.values()];
}

/**
 * Type-level assertion kept close to the handler: the handler deps accept
 * the exact AiDraftServiceDeps-derived service contract (structural).
 */
export type EditorialAiService = AiDraftService;
export type { EditorialSourceItemRow, EditorialSourceRow };
