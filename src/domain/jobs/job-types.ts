/**
 * Job framework domain types (Phase 3 — ADR-0036).
 *
 * Pure domain vocabulary: no Cloudflare, Telegram, provider SDK, or HTTP
 * client types (blueprint §3). Persistence lives in `src/adapters/db/`,
 * orchestration in `src/application/jobs/`, entrypoints in
 * `src/entrypoints/`.
 *
 * Clock unit: epoch MILLISECONDS everywhere (matches the rest of the
 * schema — ADR-0036 §1).
 */

/**
 * Job statuses (blueprint schema CHECK constraint, migration 0001).
 *
 * `failed` is RESERVED: never written by the Phase 3 engine. The durable
 * lifecycle distinguishes `retry_wait` (durable schedule in `run_after`)
 * from terminal `dead_letter`; a raw `failed` row encountered by the
 * consumer or reconciliation is treated as non-executable and left alone.
 * A future phase that owns that status must document it in its own ADR.
 */
export type JobStatus =
  | 'pending'
  | 'queued'
  | 'claimed'
  | 'succeeded'
  | 'retry_wait'
  | 'failed'
  | 'dead_letter'
  | 'cancelled';

/** Statuses from which the atomic claim may take ownership. */
export const CLAIMABLE_STATUSES: readonly ['pending', 'queued', 'retry_wait'] = [
  'pending',
  'queued',
  'retry_wait',
];

/** Terminal statuses: never executable, safe to acknowledge on redelivery. */
export const TERMINAL_STATUSES: readonly ['succeeded', 'dead_letter', 'cancelled'] = [
  'succeeded',
  'dead_letter',
  'cancelled',
];

export function isJobStatus(value: string): value is JobStatus {
  return (
    value === 'pending' ||
    value === 'queued' ||
    value === 'claimed' ||
    value === 'succeeded' ||
    value === 'retry_wait' ||
    value === 'failed' ||
    value === 'dead_letter' ||
    value === 'cancelled'
  );
}

/**
 * Registered job types. ONLY implemented handlers are registered
 * (ADR-0036 §7, ADR-0038 §1): the Phase 3 maintenance heartbeat, the
 * Phase 4 source poll (registered ONLY while the ingestion gate is on),
 * and the Phase 5A editorial prepare-draft (registered ONLY while the
 * editorial gate is on — an unregistered type can never be created or
 * executed, ADR-0036 §7; the gate-off pause is LOSSLESS per ADR-0040/0042).
 */
export const JOB_TYPES = [
  'jobs.maintenance_heartbeat',
  'sources.fetch_poll',
  'editorial.prepare_draft',
  'editorial.rewrite_draft',
] as const;

export type JobType = (typeof JOB_TYPES)[number];

/** Bounded job-type syntax enforced on every contract boundary. */
export const JOB_TYPE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/;
export const JOB_TYPE_MAX_LENGTH = 64;

/**
 * Stable, safe error codes persisted in `jobs.last_error` and carried in
 * DLQ references. These are AUTHORED constants — never raw provider error
 * messages, source text, tokens, or dynamic strings (AGENTS.md §3; the
 * persisted value must be safe to log, audit, and deliver).
 */
export const JOB_ERROR_CODES = [
  'job_exhausted',
  'job_payload_invalid',
  'job_type_unregistered',
  'job_handler_retryable_error',
  'job_handler_permanent_error',
  'job_handler_timeout',
  'job_internal_error',
  // ADR-0083 — budget parking: a handler-asked deferral past the next
  // Tehran midnight (NOT backoff — decideRetry honors its floor past the
  // 1h backoff cap ONLY for this code). Persisted in jobs.last_error so
  // a parked job is diagnosable as parked, not merely retrying.
  'job_budget_parked',
  // Phase 93 — paced deferral: the hour's AI share is spent but the
  // day's is not. No provider call ran, so the retry refunds the claim
  // attempt (markJobRetryWait) and never exhausts the job.
  'job_budget_paced',
  // Phase 4 source ingestion (ADR-0038 §4) — stable, safe constants.
  'ingestion_source_missing',
  'ingestion_connector_unavailable',
  // Round 1.6 policy pause (ADR-0040): a schema-KNOWN type whose handler is
  // missing in this deployment while its enablement gate is NOT holding it
  // back — a visible wiring bug, deliberately DISTINCT from the pause
  // (`paused_by_policy`) and from the unknown-type poison class.
  'handler_misconfigured',
  // Round 1.9.1 (R19-01): the schema capability is unavailable or not a
  // known version — the handler fails closed BEFORE budget/network/items/
  // source-state effects and returns this stable RECOVERABLE code; the
  // engine's own retry bookkeeping (retry_wait/last_error) carries it.
  'ingestion_capability_unresolved',
  // Phase 5A editorial (ADR-0042) — stable, safe, authored constants.
  // The handler maps AI/identity failures onto these; the engine's fenced
  // bookkeeping carries them into retry_wait/dead_letter/last_error.
  'editorial_source_item_missing',
  'editorial_source_missing',
  'editorial_snapshot_mismatch',
  'editorial_input_invalid',
  // ADR-0100 — source undated or inside the pipeline margin of the 48h
  // gate at draft time: terminal, zero Exa/AI spend.
  'editorial_stale_source',
  // Phase 76 — evidence still below the shared 800-char floor after
  // direct fetch + cached Exa + Exa: terminal, ZERO AI calls.
  'editorial_thin_evidence',
  // Phase 78 — crack completeness judged AFTER enrichment in
  // prepare-draft: still no named DRM/group/status in the full
  // evidence, or download/magnet language in it. Terminal, zero AI.
  'editorial_crack_incomplete_report',
  'editorial_piracy_download',
  // Phase 84 — a trailer/teaser subject with neither a probed direct
  // MP4 nor a source-article YouTube link after the article fetch:
  // terminal before any AI call (the scheduler re-checks at send).
  'trailer_video_missing',
  'editorial_ai_refused',
  // R1.11.1 (Posidon correctness review): the stored source snapshot
  // changed BETWEEN the handler's identity-checked read and the atomic
  // commit — the SQL snapshot predicate made the WHOLE commit a no-op.
  // Deliberately DISTINCT from a lost job fence and from the pre-read
  // `editorial_snapshot_mismatch`; terminal (a retry would re-read the
  // same stale identity and dead-end anyway — never a hot loop).
  'editorial_snapshot_changed',
  // R1.11.1: the provider returned a schema-valid draft with NO claim
  // traceable to the request evidence — editorially unusable at THIS
  // boundary (the general AI schema contract for other callers is
  // unchanged). Terminal: retrying the identical input deterministically
  // repeats; the real run is recorded as `invalid`, never a ready draft.
  'editorial_no_traced_claim',
  // Slice 6 — near-dup + negative cache (DESIGN §10.1/§9.4). The item
  // is already adjudicated against a recent story (merged as an update
  // or held for review) or its fingerprint sits in the 30-day negative
  // cache — terminal either way: a retry would re-read the same ledger
  // row and land on the same verdict, never a hot loop, never a second
  // AI feed.
  'editorial_near_dup_merged',
  'editorial_near_dup_review',
  'editorial_negative_cache_skip',
  // ai-policy-v2.2: the daily AI attempt budget is exhausted. Since
  // ADR-0083 NOTHING produces this code anymore: a budget denial parks
  // the job until after the next Tehran midnight (`job_budget_parked`)
  // instead of dead-lettering. Kept in the registry because old rows
  // still carry it in `jobs.last_error`. Distinct from the quality-gate
  // codes: the item itself is NOT rejected, so the handler must NOT
  // write it into the 30-day negative cache (see prepare-draft-handler).
  'editorial_budget_exhausted',
  // R1.15.1 (Posidon exact-content reuse correctness): the exact-content
  // GROUP anchor exists — one stable result for this full composed text is
  // already owned IN SQL — but NO candidate (including the anchor's own
  // owner story) could be verified as a usable reuse target. The fenced
  // normal commit would deterministically collide on the anchor and roll
  // back, so entering the PAID provider→conflict→retry cycle is forbidden:
  // the handler returns this PERMANENT code BEFORE any provider work — zero
  // charges, zero writes, zero fake success. The anchor is never taken over
  // or deleted; a later re-enqueue after the owner heals decides again.
  'editorial_exact_content_blocked',
  // ADR-0070 (Gemini Soul rewrite stage): the rewrite job's draft row is
  // gone (missing) or its stored document is structurally unusable for a
  // rewrite (unparsable / missing headline, summary, claims, or source
  // report). Both are terminal: a retry would re-read the same row and
  // land on the same verdict, never a hot loop, never a provider call.
  'editorial_rewrite_draft_missing',
  'editorial_rewrite_document_invalid',
] as const;

export type JobErrorCode = (typeof JOB_ERROR_CODES)[number];

export function isJobErrorCode(value: string): value is JobErrorCode {
  return (JOB_ERROR_CODES as readonly string[]).includes(value);
}

/**
 * Bounded error-code syntax for values persisted by the engine. Handlers
 * may only return codes from JOB_ERROR_CODES; this pattern is the fail-safe
 * backstop before anything reaches `last_error` or a DLQ reference.
 */
export const JOB_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;
