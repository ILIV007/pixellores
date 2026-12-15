/**
 * Editorial durable-state store (Phase 5A — ADR-0042 §4): ALL editorial SQL
 * in ONE typed D1 adapter (ADR-0022). Domain/application code contains no
 * SQL and no Cloudflare types; every value is bound, never interpolated.
 *
 * WRITE-FENCING CONTRACT (Posidon R1.11 — stable execution): every
 * mutation of the editorial commit runs as ONE atomic `executor.batch()`
 * and EVERY statement carries the same ownership predicate — the job row
 * must STILL be claimed by EXACTLY this generation:
 *
 *   EXISTS (SELECT 1 FROM jobs
 *            WHERE id = ?1 AND status = 'claimed' AND attempts = ?2)
 *
 * SNAPSHOT PREDICATE (R1.11.1 — Posidon correctness review): EVERY
 * statement ALSO carries the identity of the source snapshot the handler
 * read — (source item id, source id, content_hash) — evaluated INSIDE the
 * same atomic batch:
 *
 *   EXISTS (SELECT 1 FROM source_items
 *            WHERE id = ? AND source_id = ? AND content_hash = ?)
 *
 * If the stored item changes between the handler's identity-checked read
 * and the commit (the R1.11.1 demonstrated race), EVERY effect of the
 * batch — story, claim, evidence, ai_run, draft AND the processed flip —
 * matches ZERO rows: a draft of an OLD snapshot can never be committed
 * while the item is marked processed as a NEW one. A JS re-read never
 * substitutes for this SQL condition; a post-batch read only CLASSIFIES
 * which predicate failed for the typed outcome (the write protection
 * itself is entirely in SQL).
 *
 * IDEMPOTENCY CONTRACT: story/claim/evidence/draft rows use DETERMINISTIC
 * ids derived from (sourceItemId, snapshotHash) (ADR-0042 §2), so the
 * INSERT..SELECT guards (`NOT EXISTS` same id) make the whole commit
 * re-runnable without creating duplicates: replay after a successful
 * commit finds the stable result BEFORE the AI service is called and
 * never re-invokes the provider.
 *
 * AT-LEAST-ONCE HONESTY (R1.11): a crash after the provider answered but
 * before this batch commits loses the ai_runs row WITH the draft — the
 * retry is a NEW generation that legitimately calls the provider again
 * and writes its own ai_runs row. Each attempt was charged through the
 * durable AI budget authority (ai-budget-store) BEFORE the call. Exactly-
 * once external behavior is NOT claimed.
 */

import type { DbExecutor, DbQueryMeta } from './db-executor';
import type {
  FingerprintLookupPlan,
  StoryFingerprintKind,
} from '../../domain/editorial/story-fingerprints';
import type { EntityMentionLookupRow } from '../../domain/editorial/entity-mentions';
import {
  ENTITY_MENTION_MAX_RESULT_ROWS,
  STORY_ENTITY_MENTION_CONFIDENCE,
  STORY_ENTITY_RELATION_MENTIONED,
} from '../../domain/editorial/entity-mentions';
import { isAppError } from '../../shared/errors/app-error';
import {
  dedupeImageUrls,
  extractImageUrlsFromRawJson,
  isDirectMp4Url,
  isYouTubeTrailerLink,
} from '../../domain/media/image-url';
import type { ArticleVideo } from '../../domain/media/article-video';
import { classifyGamePageUrl, GAME_PAGE_HREF_CAP } from '../../domain/game-links/game-page-links';
import { awaitWithDeadline, type DeadlineTimeoutScheduler } from '../../shared/time/deadline-wait';

/** Editorial-owned read shape of a source_items row (traceable fields only). */
export interface EditorialSourceItemRow {
  readonly id: string;
  readonly source_id: string;
  readonly title: string;
  readonly body_excerpt: string | null;
  /** R1.13: read in the SAME projection (no extra read) — the verbatim
   * stored URL identity behind the `url` fingerprint signal. */
  readonly canonical_url: string | null;
  readonly content_hash: string;
  readonly processing_status: string;
  /** ADR-0079 §3.3: the source item's publication instant — the freshness
   * gate's age input. Null when the feed carried no date (undated). */
  readonly published_at_ms: number | null;
  readonly approval_policy?: string;
  readonly raw_json?: string | null;
}

/** Editorial-owned read shape of a sources row (attribution only). */
export interface EditorialSourceRow {
  readonly id: string;
  readonly name: string;
  readonly trust_tier: number;
}

export async function findEditorialSourceItem(
  executor: DbExecutor,
  sourceItemId: string,
): Promise<EditorialSourceItemRow | null> {
  return executor.first<EditorialSourceItemRow>({
    sql: `SELECT si.id, si.source_id, si.title, si.body_excerpt, si.canonical_url, si.content_hash,
                 si.processing_status, si.published_at AS published_at_ms, s.approval_policy, si.raw_json
            FROM source_items si JOIN sources s ON s.id=si.source_id WHERE si.id = ?`,
    params: [sourceItemId],
  });
}

export async function findEditorialSource(
  executor: DbExecutor,
  sourceId: string,
): Promise<EditorialSourceRow | null> {
  return executor.first<EditorialSourceRow>({
    sql: `SELECT id, name, trust_tier FROM sources WHERE id = ?`,
    params: [sourceId],
  });
}

/**
 * Slice 9 — the fresh-item scan for the ingestion→editorial drain (Link 2).
 * The bounded, freshest-first read (ADR-0100) of items the poll handler committed as
 * `new` and no drain has claimed yet. Freshest-first per source
 * (ADR-0100: oldest-first drafted 48h-edge items that went stale
 * before publishing); fairness is the 4/source bound + round-robin. The drain marks each item it
 * enqueues as `queued` (below), so a later tick never re-enqueues it;
 * the prepare-draft handler's own commit flips it to `processed`.
 */
export interface FreshSourceItemRow {
  readonly id: string;
  /** ADR-0088 §2: the funnel reads these stored fields (no new queries). */
  readonly source_id: string;
  readonly trust_tier: number;
  readonly title: string;
  readonly body_excerpt: string | null;
  readonly published_at_ms: number | null;
  /**
   * Phase 66 order 6 — the provider filter's photo signal: 1 when a
   * usable source photo exists (a media_assets row in a sendable
   * status for this item), else 0. A blocked asset is not a photo.
   */
  readonly has_photo: number;
  /** Phase 66 order 6 — the source's raw config_json (the providerFilter lives under it). */
  readonly config_json: string | null;
  readonly canonical_url: string | null;
  readonly raw_json: string | null;
}

export async function listFreshSourceItems(
  executor: DbExecutor,
  input: { readonly limit: number; readonly freshAfterMs: number },
): Promise<readonly FreshSourceItemRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(input.limit)));
  // Phase 68: freshness in SQL (undated/stale can never pass bridge 48h gate),
  // signal-only excluded, bounded 4/source so one feed cannot head-block others.
  const rows = await executor.query<FreshSourceItemRow>({
    sql: `WITH ranked AS (
            SELECT si.id, si.source_id, s.trust_tier, si.title, si.body_excerpt,
                   si.published_at AS published_at_ms, si.fetched_at, s.config_json,
                   si.canonical_url, si.raw_json,
                   ROW_NUMBER() OVER (PARTITION BY si.source_id
                     ORDER BY si.published_at DESC, si.fetched_at DESC, si.id ASC) AS rn
              FROM source_items si JOIN sources s ON s.id = si.source_id
             WHERE si.processing_status = 'new' AND si.published_at >= ?
               AND s.approval_policy NOT IN ('signal_only','never_publish'))
          SELECT id, source_id, trust_tier, title, body_excerpt, published_at_ms,
                 CASE WHEN EXISTS (SELECT 1 FROM media_assets ma
                   WHERE ma.source_item_id = ranked.id
                     AND ma.status IN ('validated','selected','uploaded')
                     AND ma.rights_status <> 'blocked') THEN 1 ELSE 0 END AS has_photo,
                 config_json, canonical_url, raw_json
            FROM ranked WHERE rn <= 4
           ORDER BY published_at_ms DESC, fetched_at DESC, id ASC LIMIT ?`,
    params: [input.freshAfterMs, limit],
  });
  return rows.rows;
}

/**
 * Slice 9 — claim a fresh item for the editorial drain. The fenced
 * `processing_status = 'new'` predicate is the authority: only a still-new
 * item flips to `queued` (a concurrent drain, a retry, or a handler that
 * already processed it observes zero changes and enqueues nothing twice).
 * The enqueue itself stays idempotent independently (the deterministic
 * (sourceItemId, snapshotHash) job key), so a crash between the enqueue
 * and this flip is absorbed by the next tick's `existing` outcome.
 */
export async function markSourceItemQueued(
  executor: DbExecutor,
  input: { readonly sourceItemId: string },
): Promise<boolean> {
  const meta = await executor.run({
    sql: `UPDATE source_items SET processing_status = 'queued'
           WHERE id = ? AND processing_status = 'new'`,
    params: [input.sourceItemId],
  });
  return meta.changes === 1;
}

/**
 * ADR-0086 §8 — terminally reject a fresh item at the intake
 * pre-filter. The fenced `processing_status = 'new'` predicate is the
 * authority (same shape as `markSourceItemQueued`): only a still-new
 * item flips to `rejected` — `rejected` is a migration-0001 CHECK
 * value, and a rejected item never re-enters the drain (the drain
 * scans `new` only). The caller counts the rejection; the item is
 * never fed to AI.
 */
export async function markSourceItemRejected(
  executor: DbExecutor,
  input: { readonly sourceItemId: string },
): Promise<boolean> {
  const meta = await executor.run({
    sql: `UPDATE source_items SET processing_status = 'rejected'
           WHERE id = ? AND processing_status = 'new'`,
    params: [input.sourceItemId],
  });
  return meta.changes === 1;
}

/**
 * ADR-0068: the durable provenance (`raw_json`) of one source item —
 * the carrier of the feed/og:image image URL (`imageUrl`). A missing
 * row or a missing value is null — never a throw.
 */
export async function findSourceItemRawJson(
  executor: DbExecutor,
  sourceItemId: string,
): Promise<string | null> {
  const row = await executor.first<{ raw_json: string | null }>({
    sql: `SELECT raw_json FROM source_items WHERE id = ?`,
    params: [sourceItemId],
  });
  if (row === null || row.raw_json === null) return null;
  return row.raw_json;
}

/** Phase 70: merge one Exa image into raw_json (deduped, cap 4). */
export async function addSourceItemImage(
  executor: DbExecutor,
  id: string,
  imageUrl: string,
): Promise<void> {
  return addSourceItemImages(executor, id, [imageUrl]);
}

/** Phase 83: merge article-body album images into raw_json. Stored
 * images stay first (the feed/og hero leads the album), then the new
 * URLs in body order, shared dedup, cap 4. */
export async function addSourceItemImages(
  executor: DbExecutor,
  id: string,
  imageUrls: readonly string[],
): Promise<void> {
  const raw = await findSourceItemRawJson(executor, id);
  if (raw === null) return;
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  const urls = dedupeImageUrls([...extractImageUrlsFromRawJson(raw), ...imageUrls], 4);
  if (!urls.length) return;
  rec['imageUrl'] = urls[0];
  if (urls.length > 1) rec['imageUrls'] = urls;
  else delete rec['imageUrls'];
  const json = JSON.stringify(rec);
  if (json.length > 16384) return;
  await executor.run({
    sql: `UPDATE source_items SET raw_json = ? WHERE id = ?`,
    params: [json, id],
  });
}

/** Phase 78: merge allowlisted store hrefs from the direct article
 * fetch into raw_json (`gamePageUrls`, deduped, cap 4) — the shape the
 * existing excerpt+raw_json game-page extraction already reads. */
export async function addSourceItemGamePageUrls(
  executor: DbExecutor,
  id: string,
  urls: readonly string[],
): Promise<void> {
  const raw = await findSourceItemRawJson(executor, id);
  if (raw === null) return;
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  const existing = Array.isArray(rec['gamePageUrls'])
    ? rec['gamePageUrls'].filter((u): u is string => typeof u === 'string')
    : [];
  const merged = [...new Set([...existing, ...urls])]
    .filter((u) => classifyGamePageUrl(u).ok)
    .slice(0, GAME_PAGE_HREF_CAP);
  if (!merged.length) return;
  rec['gamePageUrls'] = merged;
  const json = JSON.stringify(rec);
  if (json.length > 16384) return;
  await executor.run({
    sql: `UPDATE source_items SET raw_json = ? WHERE id = ?`,
    params: [json, id],
  });
}

/** Phase 84: merge article-fetched video into raw_json (validated at
 * this boundary; an existing stored value is never overwritten).
 * Returns false when nothing was durably stored. */
export async function addSourceItemVideo(
  executor: DbExecutor,
  id: string,
  video: ArticleVideo,
): Promise<boolean> {
  const raw = await findSourceItemRawJson(executor, id);
  if (raw === null) return false;
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (isDirectMp4Url(video.videoUrl) && !isDirectMp4Url(rec['videoUrl']))
    rec['videoUrl'] = video.videoUrl;
  if (isDirectMp4Url(video.animationUrl) && !isDirectMp4Url(rec['animationUrl']))
    rec['animationUrl'] = video.animationUrl;
  if (isYouTubeTrailerLink(video.trailerLinkUrl) && !isYouTubeTrailerLink(rec['trailerLinkUrl']))
    rec['trailerLinkUrl'] = video.trailerLinkUrl;
  const json = JSON.stringify(rec);
  if (json.length > 16384) return false;
  const meta = await executor.run({
    sql: `UPDATE source_items SET raw_json = ? WHERE id = ?`,
    params: [json, id],
  });
  return meta.changes === 1;
}

/**
 * ADR-0068: the content type of one story — the bridge's category-cap
 * input. A missing row is null (the caller treats it as unclassifiable
 * and skips the cap check; the scheduler stays the backstop).
 */
export async function findStoryContentType(
  executor: DbExecutor,
  storyId: string,
): Promise<string | null> {
  const row = await executor.first<{ content_type: string | null }>({
    sql: `SELECT content_type FROM stories WHERE id = ?`,
    params: [storyId],
  });
  if (row === null || row.content_type === null) return null;
  return row.content_type;
}

/**
 * Slice 9 — the ready-draft scan for the draft→publication bridge
 * (Link 4). The bounded, oldest-first read of drafts in `ready` status
 * awaiting an approval decision. Only `ready` drafts are listed: an
 * `approved` (human) draft, an `auto_approved` draft, or any terminal
 * state is never re-decided here — the bridge decides ONLY what no human
 * and no earlier bridge run has decided.
 */
export interface ReadyDraftRow {
  readonly id: string;
  /** ADR-0068: the owning story — the bridge's lane + cap input. */
  readonly story_id: string;
  readonly document_json: string;
  readonly created_at: number;
}

export async function listReadyDrafts(
  executor: DbExecutor,
  input: { readonly limit: number },
): Promise<readonly ReadyDraftRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(input.limit)));
  const rows = await executor.query<ReadyDraftRow>({
    sql: `SELECT id, story_id, document_json, created_at FROM drafts
           WHERE status = 'ready'
           ORDER BY created_at ASC, id ASC
           LIMIT ?`,
    params: [limit],
  });
  return rows.rows;
}

/**
 * ADR-0094 — the human-approval sweeper's first scan: drafts a human
 * approved (`approved` status) that have NO publication row yet — the
 * approval happened while the Soul rewrite was still running (the
 * gate deferred the enqueue), or the enqueue itself failed after the
 * transition. Bounded, oldest-first. A draft whose publication was
 * already enqueued (or cancelled) never appears here.
 */
export async function listApprovedDraftsWithoutPublication(
  executor: DbExecutor,
  input: { readonly limit: number },
): Promise<readonly ReadyDraftRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(input.limit)));
  const rows = await executor.query<ReadyDraftRow>({
    sql: `SELECT d.id, d.story_id, d.document_json, d.created_at FROM drafts d
           WHERE d.status = 'approved'
             AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.draft_id = d.id)
           ORDER BY d.created_at ASC, d.id ASC
           LIMIT ?`,
    params: [limit],
  });
  return rows.rows;
}

/**
 * ADR-0094 — the human-approval sweeper's second scan: still-waiting
 * publications (`pending` / `retry_wait`) joined with their draft's
 * document, so the sweeper can ensure a Soul rewrite job exists for
 * every un-rewritten draft behind a live publication row — the
 * convergence for a publication enqueued by a direct D1 write (or
 * before this phase), whose draft never passed the human gate. The
 * send guard defers such a row with `rewrite_pending`; this scan is
 * what makes that deferral converge instead of cycling to a
 * dead-letter. Bounded, oldest-first.
 */
export interface PendingPublicationWithDraftRow {
  readonly publicationId: string;
  readonly draftId: string;
  readonly draftStatus: string;
  readonly documentJson: string;
}

export async function listPendingPublicationsWithDrafts(
  executor: DbExecutor,
  input: { readonly limit: number },
): Promise<readonly PendingPublicationWithDraftRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(input.limit)));
  const rows = await executor.query<PendingPublicationWithDraftRow>({
    sql: `SELECT p.id AS publicationId, p.draft_id AS draftId,
                 d.status AS draftStatus, d.document_json AS documentJson
            FROM publications p
            JOIN drafts d ON d.id = p.draft_id
           WHERE p.status IN ('pending', 'retry_wait')
           ORDER BY p.created_at ASC, p.id ASC
           LIMIT ?`,
    params: [limit],
  });
  return rows.rows;
}

/**
 * ADR-0094 — the latest auto-gate verdict for one draft (the rich
 * publish report's format line: `eligible_short` ⇒ short news,
 * anything else ⇒ main post). Null when the draft was never
 * gate-evaluated (a human-approved draft the bridge never saw).
 */
export async function findLastGateOutcome(
  executor: DbExecutor,
  draftId: string,
): Promise<string | null> {
  const row = await executor.first<{ last_outcome: string }>({
    sql: `SELECT last_outcome FROM draft_gate_evaluations WHERE draft_id = ?`,
    params: [draftId],
  });
  return row === null ? null : row.last_outcome;
}

/**
 * Phase 80 (#33) — manual triggers take the FRESHEST ready draft, not
 * the oldest: freshest source `published_at` through the ingestion
 * linkage first (a backlog draft created late must not beat fresh
 * news), draft creation as the tiebreak / sourceless fallback.
 */
/** Phase 90 (owner live test): a manual tap must publish NOW, not park
 * on a budget-deferred rewrite (live: 35 ready, 1 rewritten, the
 * freshest unrewritten approved into silence). Rewritten first, a
 * terminally failed rewrite never; freshness decides within each. */
const MANUAL_REWRITE_ORDER = `CASE WHEN json_extract(d.document_json, '$.rewrite.status') = 'rewritten' THEN 0 ELSE 1 END`;
const MANUAL_NOT_FAILED = `COALESCE(json_extract(d.document_json, '$.rewrite.status'), '') != 'failed'`;
const FRESHEST_SOURCE_MS = `(SELECT MAX(si.published_at) FROM claims c
              JOIN evidence e ON e.claim_id = c.id
              JOIN source_items si ON si.id = e.source_item_id
             WHERE c.story_id = d.story_id)`;

export async function findFreshestReadyDraft(executor: DbExecutor): Promise<ReadyDraftRow | null> {
  const row = await executor.first<ReadyDraftRow>({
    sql: `SELECT d.id, d.story_id, d.document_json, d.created_at FROM drafts d
           WHERE d.status = 'ready' AND ${MANUAL_NOT_FAILED}
           ORDER BY ${MANUAL_REWRITE_ORDER}, ${FRESHEST_SOURCE_MS} DESC, d.created_at DESC, d.id ASC
           LIMIT 1`,
    params: [],
  });
  return row ?? null;
}

export async function findFreshestReadyDraftByContentType(
  executor: DbExecutor,
  input: { readonly contentType: string },
): Promise<ReadyDraftRow | null> {
  const row = await executor.first<ReadyDraftRow>({
    sql: `SELECT d.id, d.story_id, d.document_json, d.created_at
            FROM drafts d
            JOIN stories s ON s.id = d.story_id
           WHERE d.status = 'ready' AND s.content_type = ? AND ${MANUAL_NOT_FAILED}
           ORDER BY ${MANUAL_REWRITE_ORDER}, ${FRESHEST_SOURCE_MS} DESC, d.created_at DESC, d.id ASC
           LIMIT 1`,
    params: [input.contentType],
  });
  return row ?? null;
}

/** By Provider: freshest item OF THAT source (multi-source stories
 *  match each source — attribution, not a partition). */
export async function findFreshestReadyDraftBySource(
  executor: DbExecutor,
  input: { readonly sourceId: string },
): Promise<ReadyDraftRow | null> {
  const row = await executor.first<ReadyDraftRow>({
    sql: `SELECT d.id, d.story_id, d.document_json, d.created_at
            FROM drafts d
            JOIN stories st ON st.id = d.story_id
            JOIN claims c ON c.story_id = st.id
            JOIN evidence e ON e.claim_id = c.id
            JOIN source_items si ON si.id = e.source_item_id
           WHERE d.status = 'ready' AND si.source_id = ? AND ${MANUAL_NOT_FAILED}
           ORDER BY ${MANUAL_REWRITE_ORDER}, si.published_at DESC, d.created_at DESC, d.id ASC
           LIMIT 1`,
    params: [input.sourceId],
  });
  return row ?? null;
}

export interface StoryManualSourceRow {
  readonly contentType: string;
  readonly sourceId: string | null;
  readonly sourceName: string | null;
  readonly sourceItemId: string | null;
  readonly canonicalUrl: string | null;
}

/**
 * ADR-0085 — the manual-publish report's source line: the story's
 * content type + its FIRST attributed source item (source name, item
 * id, canonical URL) through the ingestion linkage (`claims →
 * evidence → source_items → sources`). With `sourceId` the lookup is
 * restricted to that provider (the manual By-Provider trigger's own
 * item, never another source's). A story with no mapped source still
 * returns its content type (the source fields are null — the report
 * shows '—', never an invented URL).
 */
export async function findStorySourceForManual(
  executor: DbExecutor,
  input: { readonly storyId: string; readonly sourceId?: string },
): Promise<StoryManualSourceRow | null> {
  const row = await executor.first<{
    readonly content_type: string;
    readonly source_id: string | null;
    readonly source_name: string | null;
    readonly source_item_id: string | null;
    readonly canonical_url: string | null;
  }>({
    sql: `SELECT st.content_type AS content_type, s.id AS source_id,
                 s.name AS source_name, si.id AS source_item_id,
                 si.canonical_url AS canonical_url
            FROM stories st
            LEFT JOIN claims c ON c.story_id = st.id AND c.claim_type = 'source_report'
            LEFT JOIN evidence e ON e.claim_id = c.id
            LEFT JOIN source_items si ON si.id = e.source_item_id
            LEFT JOIN sources s ON s.id = si.source_id
           WHERE st.id = ?${input.sourceId === undefined ? '' : ' AND si.source_id = ?'}
           ORDER BY si.id ASC
           LIMIT 1`,
    params: input.sourceId === undefined ? [input.storyId] : [input.storyId, input.sourceId],
  });
  return row === null
    ? null
    : {
        contentType: row.content_type,
        sourceId: row.source_id,
        sourceName: row.source_name,
        sourceItemId: row.source_item_id,
        canonicalUrl: row.canonical_url,
      };
}

export interface DraftRow extends ReadyDraftRow {
  readonly status: string;
}

/**
 * ADR-0081 — the single-draft read for the web panel's draft preview.
 * Returns null for an unknown id (the handler answers 404); the
 * document parses defensively in the service, never here.
 */
export async function getDraftById(
  executor: DbExecutor,
  draftId: string,
): Promise<DraftRow | null> {
  return await executor.first<DraftRow>({
    sql: `SELECT id, story_id, document_json, status, created_at FROM drafts
          WHERE id = ?`,
    params: [draftId],
  });
}

export interface ReadyDraftsByContentTypeRow {
  readonly contentType: string;
  readonly count: number;
}

/**
 * ADR-0081 — ready-draft counts per story content type, for the web
 * panel's Manual Post screen (one grouped query, bounded by the
 * content-type enum).
 */
export async function countReadyDraftsByContentType(
  executor: DbExecutor,
): Promise<readonly ReadyDraftsByContentTypeRow[]> {
  const rows = await executor.query<{
    readonly content_type: string;
    readonly count: number;
  }>({
    sql: `SELECT s.content_type, COUNT(*) AS count
          FROM drafts d
          JOIN stories s ON s.id = d.story_id
          WHERE d.status = 'ready'
          GROUP BY s.content_type
          ORDER BY count DESC, s.content_type ASC`,
  });
  return rows.rows.map((row) => ({ contentType: row.content_type, count: row.count }));
}

export interface AiRunsByProviderRow {
  readonly provider: string;
  readonly runs: number;
  readonly succeeded: number;
  readonly outputTokens: number;
}

/**
 * ADR-0081 — ai_runs totals per provider, for the web panel's Soul &
 * Memory screen ("AI today") and Stats screen (all time). `sinceMs`
 * bounds the window (Tehran-day start for "today"); omitted means all
 * time. Output tokens are the honest cost signal (input tokens are not
 * stored per run — see the ai_runs table).
 */
export async function countAiRunsByProvider(
  executor: DbExecutor,
  input: { readonly sinceMs?: number },
): Promise<readonly AiRunsByProviderRow[]> {
  const rows = await executor.query<{
    readonly provider: string;
    readonly runs: number;
    readonly succeeded: number;
    readonly output_tokens: number;
  }>(
    input.sinceMs === undefined
      ? {
          sql: `SELECT provider, COUNT(*) AS runs,
                SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
                COALESCE(SUM(output_tokens), 0) AS output_tokens
              FROM ai_runs
              GROUP BY provider
              ORDER BY runs DESC, provider ASC`,
        }
      : {
          sql: `SELECT provider, COUNT(*) AS runs,
                SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
                COALESCE(SUM(output_tokens), 0) AS output_tokens
              FROM ai_runs
              WHERE created_at >= ?
              GROUP BY provider
              ORDER BY runs DESC, provider ASC`,
          params: [input.sinceMs],
        },
  );
  return rows.rows.map((row) => ({
    provider: row.provider,
    runs: row.runs,
    succeeded: row.succeeded,
    outputTokens: row.output_tokens,
  }));
}

/**
 * ADR-0074 — the bridge's progress-ordered ready-draft scan (migration
 * 0013). The plain oldest-first scan livelocks when the oldest drafts
 * fail the TOTAL deterministic gate on every pass: the same front rows
 * are re-scanned forever and drafts behind them are never reached.
 * This scan orders by (consecutive gate failures ASC, created_at ASC,
 * id ASC) over the `draft_gate_evaluations` progress table, so each
 * pass reaches unevaluated drafts first and deterministically-failing
 * drafts sink below fresh ones instead of head-blocking the queue. The
 * ordering NEVER changes what the gate decides — a draft's verdict is
 * computed from its own stored bytes, whatever its position in the
 * scan. A draft with no evaluation row counts as zero failures.
 */
export interface BridgeReadyDraftRow extends ReadyDraftRow {
  /** Consecutive gate failures recorded for this draft (0 when unevaluated). */
  readonly consecutive_failures: number;
}

export async function listReadyDraftsForBridge(
  executor: DbExecutor,
  input: { readonly limit: number },
): Promise<readonly BridgeReadyDraftRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(input.limit)));
  const rows = await executor.query<BridgeReadyDraftRow>({
    sql: `SELECT d.id, d.story_id, d.document_json, d.created_at,
                 COALESCE(g.consecutive_failures, 0) AS consecutive_failures
            FROM drafts d
            LEFT JOIN draft_gate_evaluations g ON g.draft_id = d.id
           WHERE d.status = 'ready'
           ORDER BY COALESCE(g.consecutive_failures, 0) ASC, d.created_at ASC, d.id ASC
           LIMIT ?`,
    params: [limit],
  });
  return rows.rows;
}

/**
 * ADR-0076 — the DISTINCT story content types behind the READY pool,
 * for the category cap's single-category-pool exemption: the cap can
 * only shape a mix when the pool holds another category. One bounded
 * indexed scan per bridge pass (the pool is the WHOLE ready set, not
 * the scanned five — a five-draft window cannot see the alternatives
 * behind it).
 */
export async function listReadyDraftContentTypes(executor: DbExecutor): Promise<readonly string[]> {
  const rows = await executor.query<{ content_type: string }>({
    sql: `SELECT DISTINCT s.content_type AS content_type
            FROM drafts d
            JOIN stories s ON s.id = d.story_id
           WHERE d.status = 'ready'`,
    params: [],
  });
  return rows.rows.map((row) => row.content_type);
}

/** The source-item fields the fact-guard re-evaluation rebuilds from. */
export interface SourceItemForReevaluation {
  readonly id: string;
  readonly title: string;
  readonly body_excerpt: string | null;
  readonly content_hash: string;
}

/**
 * ADR-0074 — the stored source item a fact-guard re-evaluation rebuilds
 * its excerpt from (title + body_excerpt, the mapper's own composition).
 * The caller verifies `content_hash` against the stored report's
 * snapshot BEFORE rebuilding anything — a changed item can never
 * produce a report that claims an identity it does not have.
 */
export async function findSourceItemForReevaluation(
  executor: DbExecutor,
  sourceItemId: string,
): Promise<SourceItemForReevaluation | null> {
  return executor.first<SourceItemForReevaluation>({
    sql: `SELECT id, title, body_excerpt, content_hash FROM source_items WHERE id = ?`,
    params: [sourceItemId],
  });
}

/**
 * ADR-0074 — the fenced fact-guard report replacement: the derived
 * `factGuard` payload inside `drafts.document_json` is replaced ONLY
 * when the row is still `ready` AND its document is byte-identical to
 * the one the caller evaluated (the rewrite handler's compare-and-swap
 * discipline). The rowcount is the authority: 0 means another writer
 * moved the document first and NOTHING was applied. Model claims,
 * excerpts and titles are never touched here — only the derived report.
 */
export async function replaceDraftFactGuardReport(
  executor: DbExecutor,
  input: {
    readonly draftId: string;
    /** The document_json the caller evaluated — the CAS expectation. */
    readonly expectedDocumentJson: string;
    /** The NEW document_json (same document, rebuilt factGuard). */
    readonly documentJson: string;
    readonly nowMs: number;
  },
): Promise<boolean> {
  const meta = await executor.run({
    sql: `UPDATE drafts SET document_json = ?, updated_at = ?
           WHERE id = ? AND status = 'ready' AND document_json = ?`,
    params: [input.documentJson, input.nowMs, input.draftId, input.expectedDocumentJson],
  });
  return meta.changes > 0;
}

/** The gate verdict family a progress row records (never a free string). */
export type GateEvaluationOutcome =
  'eligible_auto' | 'eligible_short' | 'requires_review' | 'refused' | 'deferred';

/**
 * ADR-0074 — record one bridge gate evaluation (migration 0013). The
 * upsert is the progress memory: a failure increments
 * `consecutive_failures`, an eligible verdict resets it to 0, and the
 * last failure reason rides along for diagnosis. The write is
 * best-effort progress, never a gate: a caller that cannot record an
 * evaluation logs and continues — the pass's verdicts stand either way.
 *
 * ADR-0097 §5 (OD-024): a `deferred` outcome ALSO increments the count
 * — a deferral is not a pass, and repeatedly-deferred drafts must sink
 * below unevaluated ones in the `consecutive_failures` scan order.
 */
export async function recordGateEvaluation(
  executor: DbExecutor,
  input: {
    readonly draftId: string;
    readonly outcome: GateEvaluationOutcome;
    /** Stable verdict reason (gate refusal reason or 'fact_guard_findings'); null when eligible. */
    readonly failureReason: string | null;
    readonly nowMs: number;
  },
): Promise<void> {
  await executor.run({
    sql: `INSERT INTO draft_gate_evaluations
            (draft_id, last_evaluated_at_ms, last_outcome, consecutive_failures, last_failure_reason, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(draft_id) DO UPDATE SET
            last_evaluated_at_ms = excluded.last_evaluated_at_ms,
            last_outcome = excluded.last_outcome,
            consecutive_failures = CASE WHEN excluded.last_outcome IN ('requires_review', 'refused', 'deferred')
              THEN draft_gate_evaluations.consecutive_failures + 1 ELSE 0 END,
            last_failure_reason = excluded.last_failure_reason,
            updated_at_ms = excluded.updated_at_ms`,
    params: [
      input.draftId,
      input.nowMs,
      input.outcome,
      // ADR-0092 §2: both eligible kinds reset the failure count.
      input.outcome === 'eligible_auto' || input.outcome === 'eligible_short' ? 0 : 1,
      input.failureReason,
      input.nowMs,
    ],
  });
}

/**
 * ADR-0087 — reconcile orphaned gate evals: a `requires_review` eval whose
 * draft already left `ready` for a TERMINAL status (`rejected` /
 * `superseded` / `failed`) finalizes to `refused`, so the progress table
 * stops claiming a live hold. Non-terminal non-ready statuses
 * (`validated`, `approval_required`, `approved`, `auto_approved`) are
 * deliberately excluded — a draft awaiting human review is not dead.
 * Returns the number of rows finalized. One bounded UPDATE per call.
 */
export async function finalizeStaleGateEvaluations(
  executor: DbExecutor,
  input: { readonly nowMs: number },
): Promise<number> {
  const meta = await executor.run({
    sql: `UPDATE draft_gate_evaluations
          SET last_outcome = 'refused', updated_at_ms = ?
          WHERE last_outcome = 'requires_review'
            AND draft_id IN (
              SELECT id FROM drafts
              WHERE status IN ('rejected', 'superseded', 'failed')
            )`,
    params: [input.nowMs],
  });
  return meta.changes;
}

/** The system actor that performs fact-guard re-evaluations. */
export const FACT_GUARD_REEVALUATION_ACTOR_ID = 'fact_guard:reevaluation' as const;
/** The audit action for a rebuilt stored fact-guard report. */
export const FACT_GUARD_REEVALUATION_AUDIT_ACTION = 'fact_guard_reevaluated' as const;

/**
 * ADR-0074 — ONE system audit event per rebuilt fact-guard report (the
 * auto-approval audit discipline: metadata carries ids and counts only
 * — never document content, never excerpts; the audit failure does NOT
 * roll back the report replacement, it is recorded as the honest gap;
 * a duplicate audit id is absorbed, never a second event).
 */
export async function insertFactGuardReevaluationAudit(
  executor: DbExecutor,
  input: {
    readonly draftId: string;
    readonly nowMs: number;
    readonly metadata: {
      readonly factGuardVersion: number;
      readonly claimsRequiringReviewBefore: number;
      readonly claimsRequiringReviewAfter: number;
      readonly snapshotSourceItemId: string;
    };
  },
): Promise<void> {
  try {
    await executor.run({
      sql: `INSERT INTO audit_events (id, actor_type, actor_id, action, target_type,
              target_id, trace_id, metadata_json, created_at)
            VALUES (?, 'system', ?, ?, 'draft', ?, NULL, ?, ?)`,
      params: [
        `fact-guard-reeval:${input.draftId}:${input.nowMs}`,
        FACT_GUARD_REEVALUATION_ACTOR_ID,
        FACT_GUARD_REEVALUATION_AUDIT_ACTION,
        input.draftId,
        JSON.stringify(input.metadata),
        input.nowMs,
      ],
    });
  } catch (error) {
    if (!(isAppError(error) && error.code === 'db_constraint_violation')) {
      throw error;
    }
    // A duplicate audit id means the same re-evaluation was recorded
    // twice within the same millisecond window — the audit absorption,
    // never a second event.
  }
}

export interface EditorialStoryRow {
  readonly id: string;
  readonly story_key: string;
  readonly status: string;
}

export async function findStoryByKey(
  executor: DbExecutor,
  storyKey: string,
): Promise<EditorialStoryRow | null> {
  return executor.first<EditorialStoryRow>({
    sql: `SELECT id, story_key, status FROM stories WHERE story_key = ?`,
    params: [storyKey],
  });
}

export interface EditorialDraftRow {
  readonly id: string;
  readonly story_id: string;
  readonly status: string;
  readonly version: number;
  /** R1.15.1: the draft's OWN immutable document record — the reuse
   * verification basis (`sourceReport` + `evidenceGuard.snapshot`) lives
   * here. Drafts are write-once (no update path exists), so the basis read
   * here is the snapshot content the draft was REALLY built from. */
  readonly document_json: string;
  /** Phase 82: news_draft prompt that built the claims (findDraftById). */
  readonly draft_prompt_version?: string | null;
}

export async function findDraftForStory(
  executor: DbExecutor,
  storyId: string,
  version: number,
): Promise<EditorialDraftRow | null> {
  return executor.first<EditorialDraftRow>({
    sql: `SELECT id, story_id, status, version, document_json
            FROM drafts WHERE story_id = ? AND version = ?`,
    params: [storyId, version],
  });
}

/**
 * ADR-0070 — the rewrite handler's draft lookup: one draft by its
 * durable id (the rewrite job carries ONLY the draft id — all state is
 * read from D1, never from the payload).
 */
export async function findDraftById(
  executor: DbExecutor,
  draftId: string,
): Promise<EditorialDraftRow | null> {
  return executor.first<EditorialDraftRow>({
    sql: `SELECT id, story_id, status, version, document_json,
                   (SELECT prompt_version FROM ai_runs WHERE id = drafts.ai_run_id)
                     AS draft_prompt_version
            FROM drafts WHERE id = ?`,
    params: [draftId],
  });
}

/**
 * The STABLE-RESULT lookup: the (story, ready draft) pair that proves the
 * pipeline's durable effect already exists for this snapshot — the pre-AI
 * idempotency check (retry after a successful commit must NOT call the
 * provider again, ADR-0042 §5).
 */
export async function findStableEditorialResult(
  executor: DbExecutor,
  storyKey: string,
  draftVersion: number,
): Promise<{ readonly story: EditorialStoryRow; readonly draft: EditorialDraftRow } | null> {
  const story = await findStoryByKey(executor, storyKey);
  if (story === null) {
    return null;
  }
  const draft = await findDraftForStory(executor, story.id, draftVersion);
  if (draft === null || draft.status !== 'ready') {
    return null;
  }
  return { story, draft };
}

/**
 * The DURABLE source_report attachment of one source item (R1.15): the
 * (claim, story) pair that proves the item's provenance relation to a
 * story result already exists — the replay fast-path of the exact-content
 * reuse. ONE indexed read (evidence by source_item_id → claims by PK);
 * the atomic commit guarantees a claim and its evidence (and the item's
 * processed flip) always landed TOGETHER, so claim existence is the
 * relation's existence proof.
 */
export interface EditorialSourceAttachmentRow {
  readonly claim_id: string;
  readonly story_id: string;
}

export async function findEditorialSourceAttachment(
  executor: DbExecutor,
  sourceItemId: string,
): Promise<EditorialSourceAttachmentRow | null> {
  return executor.first<EditorialSourceAttachmentRow>({
    sql: `SELECT c.id AS claim_id, c.story_id
            FROM evidence e
            JOIN claims c ON c.id = e.claim_id
           WHERE e.source_item_id = ? AND c.claim_type = 'source_report'
           ORDER BY c.created_at ASC, c.id ASC
           LIMIT 1`,
    params: [sourceItemId],
  });
}

/**
 * The DIRECT exact-content anchor resolution (R1.15.1 — Posidon P3): ONE
 * parameterized PRIMARY-KEY point read on `story_fingerprints(kind,value)`
 * for the group-unique anchor value `sc1:<digest>` — INDEPENDENT of the ≤9-row
 * discovery probe page (no LIMIT growth, no unbounded scan, no wildcard).
 * Returns the owner story id, or `null` when NO story owns this exact
 * content yet. The anchor alone is a LOCATOR: the owner must still pass the
 * full reuse verification (usable ready draft + immutable basis) before any
 * reuse, and a BLOCKING anchor with an unusable owner never drives the paid
 * provider→conflict→retry cycle (the handler decides before any provider
 * work).
 */
export async function findStoryIdByExactContentAnchor(
  executor: DbExecutor,
  anchor: {
    readonly kind: StoryFingerprintKind;
    readonly value: string;
  },
): Promise<string | null> {
  const row = await executor.first<{ story_id: string }>({
    sql: `SELECT story_id FROM story_fingerprints WHERE kind = ? AND value = ?`,
    params: [anchor.kind, anchor.value],
  });
  return row?.story_id ?? null;
}

/**
 * The REFERENCE items of one candidate story (R1.15): the source items
 * attached to the story through its `source_report` claims' evidence —
 * the honest reference surface of a story's provenance. R1.15.1: the reuse
 * DECISION no longer compares these mutable rows (the draft's immutable
 * document basis is the decision, through the ONE original reference row);
 * this bounded read remains the store contract for inspecting a story's
 * attached references. Bounded, deterministic (ascending item id); all
 * joins are index/PK driven (claims by story, evidence by claim's UNIQUE
 * index, source_items by PK).
 */
export async function findStoryReferenceItems(
  executor: DbExecutor,
  storyId: string,
  limit: number,
): Promise<readonly EditorialSourceItemRow[]> {
  const { rows } = await executor.query<EditorialSourceItemRow>({
    sql: `SELECT si.id, si.source_id, si.title, si.body_excerpt, si.canonical_url,
                 si.content_hash, si.processing_status, si.published_at AS published_at_ms,
                 src.approval_policy, si.raw_json
            FROM claims c
            JOIN evidence e ON e.claim_id = c.id
            JOIN source_items si ON si.id = e.source_item_id
            JOIN sources src ON src.id = si.source_id
           WHERE c.story_id = ? AND c.claim_type = 'source_report'
           ORDER BY si.id ASC
           LIMIT ?`,
    params: [storyId, limit],
  });
  return rows;
}

/**
 * One candidate lookup's outcome: the DISTINCT story owners of ONE
 * fingerprint digest within the exact namespace prefix, plus the honest
 * overflow flag (a full probe page means "at least N seen — maybe more",
 * never "all"). A DB error PROPAGATES to the caller — a failed lookup is
 * NEVER reported as a successful empty one (R1.13 honesty boundary).
 */
export interface StoryCandidateLookupOutcome {
  readonly kind: StoryFingerprintKind;
  readonly storyIds: readonly string[];
  readonly overflow: boolean;
}

/**
 * The LIMITED candidate lookup (R1.13): at most one parameterized range
 * query per present signal, each reading AT MOST the probe limit (9) rows
 * from the (kind, value) primary-key index of `story_fingerprints` — the
 * exact `sc1:<digest>:` namespace prefix, story-scope excluded for the
 * current story, no wildcards, no full scan, no unbounded reads.
 *
 * R1.13.1 (bounded selection fix): `ORDER BY value ASC` before LIMIT. For
 * a fixed kind and digest the value is `sc1:<digest>:<storyId>`, so this
 * order IS the PK order of the probed range — SQLite satisfies it straight
 * from the index scan (no temporary sort, EXPLAIN-verified), and the probe
 * page becomes the SAME first-9 rows regardless of scan direction or
 * physical insertion order. Without it, a full probe page could return a
 * DIFFERENT set of owners for the SAME stored data (demonstrated on real
 * workerd D1 with PRAGMA reverse_unordered_selects), changing the final
 * candidates with zero writes. Row order without ORDER BY is never a
 * SQLite guarantee; relying on the builder's post-LIMIT sort cannot make
 * the PRE-LIMIT selection deterministic.
 */
export async function findStoryCandidatesByFingerprints(
  executor: DbExecutor,
  plans: readonly FingerprintLookupPlan[],
  excludeStoryId: string,
  probeLimit: number,
): Promise<readonly StoryCandidateLookupOutcome[]> {
  const outcomes: StoryCandidateLookupOutcome[] = [];
  for (const plan of plans) {
    const rows = await executor.query<{ story_id: string }>({
      sql: `SELECT story_id FROM story_fingerprints
             WHERE kind = ? AND value >= ? AND value < ? AND story_id <> ?
             ORDER BY value ASC
             LIMIT ?`,
      params: [plan.kind, plan.lowerBound, plan.upperBound, excludeStoryId, probeLimit],
    });
    outcomes.push({
      kind: plan.kind,
      storyIds: [...new Set(rows.rows.map((row) => row.story_id))],
      overflow: rows.rows.length >= probeLimit,
    });
  }
  return outcomes;
}

/**
 * The R1.16 CONTROLLED-ALIAS lookup (Phase 5D): ONE parameterized, indexed
 * IN-list query against `entity_aliases(normalized_alias)` — the ONLY
 * lookup this round performs (no full-table scan, no per-word unbounded
 * queries, no SQL interpolation; the IN-list size is the caller's bounded
 * phrase cap, ≤ the D1 per-query bound-parameter limit). The page is
 * `ORDER BY`-ed BEFORE the LIMIT so the probed page is the SAME first rows
 * regardless of scan direction or physical order (R1.13.1 lesson), and
 * the +1 row probe detects overflow HONESTLY. A DB error PROPAGATES to
 * the caller — a failed lookup is NEVER reported as a successful empty
 * one. Empty phrase list → ZERO SQL (the bounded no-op).
 */
export async function findEntityMentionMatches(
  executor: DbExecutor,
  phrases: readonly string[],
): Promise<{ readonly rows: readonly EntityMentionLookupRow[]; readonly overflow: boolean }> {
  if (phrases.length === 0) {
    return { rows: [], overflow: false };
  }
  const placeholders = phrases.map(() => '?').join(', ');
  const { rows } = await executor.query<EntityMentionLookupRow>({
    sql: `SELECT entity_id, normalized_alias FROM entity_aliases
           WHERE normalized_alias IN (${placeholders})
          ORDER BY normalized_alias ASC, entity_id ASC
           LIMIT ${ENTITY_MENTION_MAX_RESULT_ROWS}`,
    params: [...phrases],
  });
  return { rows, overflow: rows.length >= ENTITY_MENTION_MAX_RESULT_ROWS };
}

/**
 * The R1.17 SHARED-ENTITY candidate lookup (Phase 5E-1): ONE parameterized,
 * indexed query PER probed entity against
 * `idx_story_entities_entity(entity_id, story_id)` — no full scan, no
 * wildcard, no SQL interpolation, no unbounded N+1 (the caller bounds the
 * probe count at 3). Each page is `ORDER BY story_id ASC` BEFORE the LIMIT
 * so the probed page is the SAME first rows regardless of scan direction
 * or physical order (the R1.13.1 lesson), and a full page is the honest
 * overflow probe. A DB error PROPAGATES to the caller — a failed lookup is
 * NEVER reported as a successful empty one. An empty entity list → ZERO
 * SQL (the bounded no-op). R1.17.1 (D1): a NEW probe never STARTS after
 * the caller's absolute step deadline (the shortfall is detectable by the
 * outcome count — never hidden).
 */
export interface StoryEntityCandidateOutcome {
  readonly entityId: string;
  readonly storyIds: readonly string[];
  readonly overflow: boolean;
}

export async function findStoryCandidatesByEntities(
  executor: DbExecutor,
  entityIds: readonly string[],
  excludeStoryId: string,
  probeLimit: number,
  options?: {
    /** R1.17.1 (D1): the step's ABSOLUTE deadline — a NEW probe never
     * STARTS after expiry (already-completed probes stay; the caller
     * detects the shortfall by the outcome count). A pending D1 query is
     * NOT cancellable — expiry frees the CALLER only, never a claimed
     * real cancellation.
     * R1.17.2 (D2): the pending probe itself is BOUNDED by the same
     * absolute deadline through the accepted race primitive — a probe
     * that never settles can no longer suspend the step past expiry; the
     * late settlement is observed and absorbed (never a fabricated
     * outcome, never a resurrected probe). */
    readonly deadlineAtMs?: number;
    readonly nowMs?: () => number;
    readonly deadlineScheduler?: DeadlineTimeoutScheduler;
  },
): Promise<readonly StoryEntityCandidateOutcome[]> {
  const outcomes: StoryEntityCandidateOutcome[] = [];
  const nowMsFn = options?.nowMs ?? Date.now;
  for (const entityId of entityIds) {
    if (options?.deadlineAtMs !== undefined && nowMsFn() >= options.deadlineAtMs) {
      break; // the step's time budget is spent — no new probe starts
    }
    const probeStatement = {
      sql: `SELECT story_id FROM story_entities
             WHERE entity_id = ? AND story_id <> ?
             ORDER BY story_id ASC
             LIMIT ?`,
      params: [entityId, excludeStoryId, probeLimit],
    } as const;
    let rows: readonly { story_id: string }[];
    if (options?.deadlineAtMs === undefined) {
      rows = (await executor.query<{ story_id: string }>(probeStatement)).rows;
    } else {
      // R1.17.2 (D2): the bounded race — expiry frees the caller; the
      // still-pending probe's late settlement is absorbed by the
      // primitive (handlers stay attached for its whole lifetime).
      const probeWait = await awaitWithDeadline(
        executor.query<{ story_id: string }>(probeStatement),
        options.deadlineAtMs,
        nowMsFn(),
        { scheduleTimeout: options.deadlineScheduler },
      );
      if (probeWait.kind === 'timed_out') {
        break; // the honest shortfall — the caller detects it by the count
      }
      rows = probeWait.value.rows;
    }
    outcomes.push({
      entityId,
      storyIds: [...new Set(rows.map((row) => row.story_id))],
      overflow: rows.length >= probeLimit,
    });
  }
  return outcomes;
}

/** One statement's insertion target inside the fenced commit batch. */
export interface EditorialCommitInput {
  /** Ownership fence: the durable job id. */
  readonly jobId: string;
  /** Ownership fence: the claimed generation (jobs.attempts). */
  readonly generation: number;
  /** Ownership fence: the "now" the lease freshness is judged against. */
  readonly fenceNowMs: number;
  /**
   * Snapshot identity the handler READ and verified (R1.11.1): applied as
   * an SQL predicate on EVERY statement of the batch so a source item that
   * changed between the read and the commit produces ZERO editorial
   * effects and ZERO processed flips.
   */
  readonly snapshot: {
    readonly sourceItemId: string;
    readonly sourceId: string;
    readonly contentHash: string;
  };
  readonly story: {
    readonly id: string;
    readonly storyKey: string;
    readonly workingHeadline: string | null;
    readonly createdAt: number;
  };
  readonly claim: {
    readonly id: string;
    readonly storyId: string;
    readonly claimType: string;
    readonly subject: string;
    readonly predicate: string;
    readonly objectText: string;
    readonly confidence: number;
    readonly status: string;
    readonly createdAt: number;
  };
  readonly evidence: {
    readonly id: string;
    readonly claimId: string;
    readonly sourceItemId: string;
    readonly stance: string;
    readonly confidence: number;
    readonly excerpt: string;
    readonly createdAt: number;
  };
  readonly aiRun: {
    readonly id: string;
    readonly task: string;
    readonly provider: string;
    readonly model: string;
    readonly promptVersion: string;
    readonly inputHash: string;
    readonly status: string;
    readonly latencyMs: number | null;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly errorCode: string | null;
    readonly errorMessage: string | null;
    readonly createdAt: number;
    readonly completedAt: number | null;
  };
  readonly draft: {
    readonly id: string;
    readonly storyId: string;
    readonly status: string;
    readonly language: string;
    readonly layout: string;
    readonly title: string;
    readonly documentJson: string;
    readonly factsJson: string;
    readonly warningsJson: string;
    readonly aiRunId: string;
    readonly version: number;
    readonly createdBy: string;
    readonly createdAt: number;
  };
  /**
   * R1.13: the NEW story's durable fingerprints (≤3, one per present
   * signal) — inserted by the SAME atomic batch, each statement carrying
   * the SAME fence AND snapshot predicates, so a lost fence or a changed
   * snapshot writes NO draft AND NO fingerprint, and a stale generation
   * can never leave an orphan row behind. Values are story-scoped
   * (`sc1:<digest>:<storyId>`), so an insert can never replace another
   * owner; the NOT EXISTS guard covers only the story's OWN row (idempotent
   * replay). INSERT OR REPLACE / silent collision overrides are forbidden.
   */
  readonly fingerprints: readonly {
    readonly kind: StoryFingerprintKind;
    readonly value: string;
  }[];
  /**
   * R1.15 (Phase 5C-3): the exact-content GROUP anchor — the group-unique
   * `sc1:<digest>` value (NO story suffix) derived from THIS item's OWN
   * full composed text. The `(kind,value)` PRIMARY KEY makes the anchor
   * unique across ALL stories: when another commit already owns this
   * exact content, the anchor's PRIMARY KEY COLLIDES and the WHOLE atomic
   * batch is rolled back (D1 batch = transaction) — the SQL-level
   * uniqueness of one stable result per exact content. The REAL path
   * ALWAYS provides the anchor; the own-row NOT EXISTS guard keeps the
   * commit re-runnable for the SAME story only.
   */
  readonly exactContentAnchor: {
    readonly kind: StoryFingerprintKind;
    readonly value: string;
  };
  /**
   * R1.16 (Phase 5D): the DETERMINISTIC unique controlled-alias mentions
   * resolved for THIS draft (policy `em1` — ambiguous aliases are NEVER
   * here). Each pair becomes ONE `story_entities` statement in the SAME
   * atomic batch, and the WHOLE RESULT is SQL-conditioned on the validity
   * of EVERY relied mapping (R1.16.1, C1): a mapping deleted, remapped,
   * or given a second owner between the lookup and the commit zeroes EVERY
   * statement (typed `catalogChanged` — zero effects, zero orphans, no
   * draft/report claiming links that did not persist), never an invalid
   * link and never a partial editorial state. The PK (story_id, entity_id,
   * relation) dedups multi-alias mentions of one entity; confidence is the
   * fixed conservative 0; INSERT OR REPLACE and link deletion are forbidden.
   */
  readonly entityMentions: readonly {
    readonly normalizedAlias: string;
    readonly entityId: string;
  }[];
  /**
   * R1.17 (Phase 5E-1): the REAL event-relation adjudication ai_runs rows
   * (task 'event_relation', ≤3 per step) — inserted by the SAME fenced
   * atomic batch as the draft so decision runs settle atomically with the
   * ledger that references them. Ids are deterministic per
   * (job, generation, pair, attempt) and never collide with the news_draft
   * run; `drafts.ai_run_id` stays the news_draft run. An empty list (the
   * disabled/no-candidate/flag-off paths) writes NOTHING — a provider that
   * never ran is never fabricated.
   */
  readonly eventRelationAiRuns?: readonly EditorialCommitInput['aiRun'][];
  /** Phase 79 (B1): the OTHER real news_draft provider attempts (<=2 beside
   * the primary aiRun), same batch/fences/gate; drafts.ai_run_id stays the
   * primary. Empty/absent writes nothing. */
  readonly draftAttemptAiRuns?: readonly EditorialCommitInput['aiRun'][];
  /**
   * R1.17 (Phase 5E-1): the mutable candidate bases the event-relation
   * decision REALLY evaluated (≤2, one per evaluated pair's side B).
   * EVERY statement of the batch additionally carries the basis gate: each
   * candidate story must STILL own its ready draft at the pinned version
   * with the EXACT document bytes the pair was bundled from, AND the
   * bridged reference row must STILL carry the content hash that was read
   * — ALL evaluated INSIDE the atomic batch (a JS re-read is never a
   * substitute). One invalidated basis (mutation/deletion/version change
   * inside the lookup→commit window) zeroes EVERY statement — zero stale
   * decision, zero partial editorial effects — classified typed
   * `eventRelationBasisChanged`. An empty list is the trivial always-true
   * gate (`1 = 1`): every non-relation path stays unchanged.
   */
  readonly eventRelationBases?: readonly {
    readonly draftId: string;
    readonly storyId: string;
    readonly draftVersion: number;
    readonly documentJson: string;
    readonly referenceItemId: string;
    readonly referenceContentHash: string;
  }[];
}

/** Per-statement outcome of the fenced atomic commit. */
export interface EditorialCommitResult {
  /** The draft row was inserted by THIS generation (ownership proven). */
  readonly draftInserted: boolean;
  /** The story row was inserted by THIS batch (false = reused existing). */
  readonly storyInserted: boolean;
  /** The source_item processing_status moved to 'processed' by this batch. */
  readonly sourceItemProcessed: boolean;
  /** R1.13: fingerprint rows inserted by THIS batch (0..3; 0 on any
   * predicate failure — never orphaned, never half-written). */
  readonly fingerprintsInserted: number;
  /** R1.16: durable `story_entities` mention links inserted by THIS batch
   * (on a committed result this EQUALS the distinct entity count of the
   * resolved pairs — R1.16.1's whole-result catalog gate guarantees every
   * relied mapping was valid inside the batch, so the report counts and
   * the durable rows can never diverge). */
  readonly entityMentionsInserted: number;
  /**
   * R1.17: event-relation adjudication ai_runs rows inserted by THIS batch
   * (0..3; 0 on any predicate failure — never orphaned, never half-written;
   * a pair never attempted contributes zero fabricated runs).
   */
  readonly eventRelationRunsInserted: number;
  /**
   * R1.17: the WHOLE editorial result was withheld because at least ONE
   * candidate basis the relation decision evaluated was mutated, deleted,
   * or version-changed inside the lookup→commit window — the SQL basis
   * gate zeroed EVERY statement (zero stale decision, zero partial
   * editorial effects). DISTINCT from `catalogChanged`/`fenceLost`/
   * `snapshotChanged`/`contentTaken` on purpose: the caller records its
   * REAL provider runs honestly (charged, never refunded) and hands the
   * bounded engine retry — the next generation re-decides against the
   * CURRENT bases.
   */
  readonly eventRelationBasisChanged: boolean;
  /**
   * R1.16.1 (C1): the WHOLE editorial result was withheld — at least one
   * alias mapping the report relied on was deleted, remapped, or given a
   * second owner inside the lookup→commit window, so the SQL catalog gate
   * zeroed EVERY statement of the batch (zero effects, zero orphans, no
   * draft/report claiming links that did not persist). DISTINCT from
   * `fenceLost`/`snapshotChanged`/`contentTaken` on purpose: the caller
   * re-resolves against the CURRENT catalog (one fresh SQL lookup, NO new
   * provider call) and only then retries — never a blind re-run, never a
   * fabricated outcome.
   */
  readonly catalogChanged: boolean;
  /**
   * R1.15: the exact-content anchor PRIMARY KEY collided — ANOTHER story
   * already owns this exact full content, so the WHOLE batch (including
   * the anchor) rolled back with ZERO effects. DISTINCT from fence/snapshot
   * failures on purpose: the caller records its REAL provider run (it
   * happened and stays charged) and retries into the verified reuse path —
   * never an overwrite, never a second stable result.
   */
  readonly contentTaken: boolean;
  /** Zero fenced effects: the caller lost ownership (stale generation). */
  readonly fenceLost: boolean;
  /**
   * Zero effects because the SOURCE SNAPSHOT changed between the
   * handler's read and this batch (R1.11.1) — the job fence still holds.
   * DISTINCT from `fenceLost` on purpose: the caller maps it to a
   * terminal, snapshot-specific outcome, never to a blind retry.
   */
  readonly snapshotChanged: boolean;
}

const FENCE_PREDICATE = `EXISTS (SELECT 1 FROM jobs
                        WHERE id = ? AND status = 'claimed' AND attempts = ?
                          AND lease_until IS NOT NULL AND lease_until > ?)`;

const SNAPSHOT_PREDICATE = `EXISTS (SELECT 1 FROM source_items
                              WHERE id = ? AND source_id = ? AND content_hash = ?)`;

/**
 * The R1.15 exact-content anchor statement — appended LAST in the fenced
 * commit batch. Deliberately NO cross-story NOT EXISTS: when another story
 * already owns the `sc1:<digest>` anchor, the PRIMARY KEY collision is the
 * SIGNAL that aborts the whole atomic batch (typed `contentTaken`). The
 * own-row guard keeps the statement re-runnable for the SAME story only.
 * Fence, snapshot and catalog-gate (R1.16.1) predicates still gate the
 * insert, so a stale generation, a changed snapshot or an invalidated
 * relied alias mapping can NEVER plant an anchor.
 */
function exactContentAnchorStatement(
  input: EditorialCommitInput,
  fenceParams: readonly unknown[],
  snapshotParams: readonly unknown[],
  gate: { readonly sql: string; readonly params: readonly unknown[] },
): { readonly sql: string; readonly params: readonly unknown[] } {
  const anchor = input.exactContentAnchor;
  return {
    sql: `INSERT INTO story_fingerprints (story_id, kind, value, created_at)
          SELECT ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM story_fingerprints
                              WHERE kind = ? AND value = ? AND story_id = ?)
             AND ${FENCE_PREDICATE}
             AND ${SNAPSHOT_PREDICATE}
             AND ${gate.sql}`,
    params: [
      input.story.id,
      anchor.kind,
      anchor.value,
      input.draft.createdAt,
      anchor.kind,
      anchor.value,
      input.story.id,
      ...fenceParams,
      ...snapshotParams,
      ...gate.params,
    ],
  };
}

/**
 * Classification of a caught batch error into the R1.15 typed
 * `contentTaken` outcome: the ONLY constraint the unguarded anchor can
 * violate is its own `(kind, value)` PRIMARY KEY (every other statement
 * carries a NOT EXISTS/deterministic-id guard), so a constraint violation
 * whose raw driver message names `story_fingerprints` IS the anchor
 * collision. The raw message is inspected for CLASSIFICATION ONLY and is
 * never surfaced, logged, or serialized (d1-errors.ts contract).
 */
function isExactContentAnchorConflict(error: unknown): boolean {
  if (!isAppError(error) || error.code !== 'db_constraint_violation') {
    return false;
  }
  const cause = error.cause;
  return cause instanceof Error && cause.message.includes('story_fingerprints');
}

/**
 * Fenced standalone ai_runs insert for NON-success paths (deferred /
 * refusal): records the REAL provider/model/prompt/status of an attempt
 * that actually happened, without faking a success and without touching
 * any editorial row. A never-attempted run (zero provider involvement)
 * is never written by any caller — a provider that did not run is never
 * fabricated.
 */
export async function recordEditorialAiRun(
  executor: DbExecutor,
  input: {
    readonly jobId: string;
    readonly generation: number;
    readonly fenceNowMs: number;
    readonly aiRun: EditorialCommitInput['aiRun'];
  },
): Promise<boolean> {
  const run = input.aiRun;
  const fenceParams = [input.jobId, input.generation, input.fenceNowMs];
  const meta = await executor.run({
    sql: `INSERT INTO ai_runs (id, task, provider, model, prompt_version, input_hash, status,
                                latency_ms, input_tokens, output_tokens, error_code,
                                error_message, created_at, completed_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM ai_runs WHERE id = ?)
             AND ${FENCE_PREDICATE}`,
    params: [
      run.id,
      run.task,
      run.provider,
      run.model,
      run.promptVersion,
      run.inputHash,
      run.status,
      run.latencyMs,
      run.inputTokens,
      run.outputTokens,
      run.errorCode,
      run.errorMessage,
      run.createdAt,
      run.completedAt,
      run.id,
      ...fenceParams,
    ],
  });
  return meta.changes > 0;
}

/**
 * ADR-0070 — the fenced rewrite commit: replace ONE ready draft's
 * `document_json` (rewritten / pending / failed) AND its `title` (the
 * rewritten headline — unchanged for pending/failed) in the SAME atomic
 * D1 batch as the REAL rewrite ai_runs row (task 'news_rewrite').
 *
 * Rowcount is the authority, following the `commitEditorialResult`
 * pattern:
 * - the UPDATE carries the job-ownership fence AND the pre-publish
 *   status predicate (`ready` / `approved` / `auto_approved`,
 *   ADR-0094 — the rewrite runs on human-approved drafts too) AND the
 *   exact document bytes the handler read: a draft whose document
 *   changed underneath (a concurrent rewrite) or whose status moved
 *   on is NEVER overwritten — zero rows update, `documentUpdated:
 *   false`, and the ai_runs row is withheld with it (the batch is
 *   atomic — a lost fence writes NO run and NO document).
 * - the ai_runs INSERT carries the same fence plus its own-row guard.
 * - `aiRun: null` (no provider attempt happened — the defensive
 *   attempts-exhausted correction) writes the document ONLY, never a
 *   fabricated run: a provider that never ran is never recorded.
 */
export interface RewriteCommitInput {
  /** Ownership fence: the durable job id. */
  readonly jobId: string;
  /** Ownership fence: the claimed generation (jobs.attempts). */
  readonly generation: number;
  /** Ownership fence: the "now" the lease freshness is judged against. */
  readonly fenceNowMs: number;
  readonly draftId: string;
  /** The NEW document_json (already rewritten / pending / failed). */
  readonly documentJson: string;
  /** The NEW title (the rewritten headline) — or null to leave the
   * stored title untouched (pending/failed commits). */
  readonly title: string | null;
  /** The REAL rewrite ai_runs row (task 'news_rewrite'), or null when no
   * provider attempt happened in this invocation. */
  readonly aiRun: EditorialCommitInput['aiRun'] | null;
  /** Phase 82: other REAL Gemini attempts, same fenced batch. */
  readonly otherAiRuns?: readonly EditorialCommitInput['aiRun'][];
  /** The document_json the handler READ — the batch refuses to overwrite
   * a draft whose document changed underneath. */
  readonly expectedDocumentJson: string;
}

export interface RewriteCommitResult {
  /** The draft row's document was replaced by THIS generation. */
  readonly documentUpdated: boolean;
  /** The rewrite ai_runs row was inserted by THIS generation. */
  readonly aiRunInserted: boolean;
  /** Zero fenced effects: the caller lost ownership (stale generation). */
  readonly fenceLost: boolean;
}

export async function commitRewriteResult(
  executor: DbExecutor,
  input: RewriteCommitInput,
): Promise<RewriteCommitResult> {
  const fenceParams = [input.jobId, input.generation, input.fenceNowMs];
  const run = input.aiRun;
  const statements: { sql: string; params: readonly unknown[] }[] = [
    {
      sql: `UPDATE drafts SET document_json = ?, title = COALESCE(?, title), updated_at = ?
             WHERE id = ? AND status IN ('ready', 'approved', 'auto_approved') AND document_json = ?
               AND ${FENCE_PREDICATE}`,
      params: [
        input.documentJson,
        input.title,
        input.fenceNowMs,
        input.draftId,
        input.expectedDocumentJson,
        ...fenceParams,
      ],
    },
  ];
  for (const run of [
    ...(input.aiRun === null ? [] : [input.aiRun]),
    ...(input.otherAiRuns ?? []),
  ]) {
    statements.push({
      sql: `INSERT INTO ai_runs (id, task, provider, model, prompt_version, input_hash, status,
                                  latency_ms, input_tokens, output_tokens, error_code,
                                  error_message, created_at, completed_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM ai_runs WHERE id = ?)
               AND ${FENCE_PREDICATE}`,
      params: [
        run.id,
        run.task,
        run.provider,
        run.model,
        run.promptVersion,
        run.inputHash,
        run.status,
        run.latencyMs,
        run.inputTokens,
        run.outputTokens,
        run.errorCode,
        run.errorMessage,
        run.createdAt,
        run.completedAt,
        run.id,
        ...fenceParams,
      ],
    });
  }
  const metas = await executor.batch(statements);
  const documentUpdated = (metas[0]?.changes ?? 0) > 0;
  const aiRunInserted = run === null ? false : (metas[1]?.changes ?? 0) > 0;
  // The fence is the ONLY predicate shared by every statement: zero
  // document effects with a present aiRun means ownership is gone (a
  // changed document or a moved status would ALSO zero the update — the
  // caller classifies that by re-reading the draft; both are retried
  // honestly by the engine's bounded retry, never overwritten).
  return {
    documentUpdated,
    aiRunInserted,
    fenceLost: !documentUpdated && run !== null && (metas[1]?.changes ?? 0) === 0,
  };
}

/**
 * THE atomic editorial commit (ADR-0042 §4): story + source_report claim +
 * mentions evidence + ai_runs row + ready draft + source_item→processed,
 * all in ONE atomic D1 batch, every statement fenced on job ownership AND
 * on the read source snapshot (R1.11.1). A failure anywhere rolls the
 * WHOLE batch back (no partial editorial state, no fake success, no fake
 * processed). When the draft lands with zero effects, ONE classification
 * read decides WHICH predicate failed (fence vs snapshot) — the guards
 * themselves never leave SQL.
 */
export async function commitEditorialResult(
  executor: DbExecutor,
  input: EditorialCommitInput,
): Promise<EditorialCommitResult> {
  const fenceParams = [input.jobId, input.generation, input.fenceNowMs];
  const snapshotParams = [
    input.snapshot.sourceItemId,
    input.snapshot.sourceId,
    input.snapshot.contentHash,
  ];

  let metas: readonly DbQueryMeta[];
  try {
    metas = await buildAndRunCommitBatch(executor, input, fenceParams, snapshotParams);
  } catch (error) {
    if (isExactContentAnchorConflict(error)) {
      // The exact-content anchor collided: ANOTHER story owns this exact
      // full content. The D1 batch is a transaction — the WHOLE batch
      // (story, claim, evidence, ai_run, draft, processed flip, story-
      // scoped fingerprints AND the anchor) rolled back with ZERO effects.
      // Typed, distinct outcome: never conflated with a lost fence or a
      // changed snapshot; the caller owns the honest retry into reuse.
      return {
        draftInserted: false,
        storyInserted: false,
        sourceItemProcessed: false,
        fingerprintsInserted: 0,
        entityMentionsInserted: 0,
        eventRelationRunsInserted: 0,
        eventRelationBasisChanged: false,
        catalogChanged: false,
        contentTaken: true,
        fenceLost: false,
        snapshotChanged: false,
      };
    }
    throw error;
  }

  return classifyCommitMetas(metas, input, fenceParams, snapshotParams, executor);
}

/**
 * The R1.16 alias-mapping validity predicate (per-mention statement): the
 * normalized alias the decision was made from must STILL map to EXACTLY
 * ONE entity AND that entity must still be THIS one — evaluated INSIDE the
 * atomic batch on the mention's own statement (a JS re-read is never a
 * substitute). R1.16.1 (C1): this per-pair predicate is now
 * DEFENSE-IN-DEPTH — the WHOLE result is additionally conditioned on the
 * same validity for EVERY relied mapping (the catalog gate below), so a
 * mapping invalidated inside the lookup→commit window can no longer leave
 * a committed draft whose report claims a link that did not persist.
 */
const ALIAS_UNIQOWN_PREDICATE = `1 = (SELECT COUNT(DISTINCT ea.entity_id)
                                      FROM entity_aliases ea
                                       WHERE ea.normalized_alias = ?)
   AND EXISTS (SELECT 1 FROM entity_aliases ea
                WHERE ea.normalized_alias = ? AND ea.entity_id = ?)`;

/**
 * R1.16.1 (C1): the WHOLE-RESULT catalog-mapping gate — appended to EVERY
 * statement of the commit batch. The editorial result may persist ONLY if
 * EVERY (alias, entity) pair the report claims as durable STILL holds at
 * commit time: the alias still maps to EXACTLY ONE entity AND that entity
 * is the claimed one. One invalidated mapping (deleted, remapped, or given
 * a second owner inside the lookup→commit window) zeroes EVERY statement —
 * ZERO effects, zero orphans, and no draft/report that claims links which
 * did not persist — classified typed `catalogChanged`.
 *
 * The claimed pairs travel as ONE bound JSON parameter read through
 * `json_each` (injection-safe, ≤ ENTITY_MENTION_MAX_PHRASES pairs, TWO
 * bound parameters per statement) — never per-pair SQL text interpolation
 * and never a per-pair parameter blowup against the D1 per-query bound
 * limit of 100. An EMPTY claimed list is the trivial always-true gate
 * (`1 = 1`): the no-mention path stays byte-identical to R1.16.
 */
function catalogMappingGate(input: EditorialCommitInput): {
  readonly sql: string;
  readonly params: readonly unknown[];
} {
  if (input.entityMentions.length === 0) {
    return { sql: '1 = 1', params: [] };
  }
  return {
    sql: `(SELECT COUNT(*) FROM json_each(?) claimed
            WHERE EXISTS (SELECT 1 FROM entity_aliases ea
                           WHERE ea.normalized_alias = json_extract(claimed.value, '$[0]')
                             AND ea.entity_id = json_extract(claimed.value, '$[1]'))
              AND 1 = (SELECT COUNT(DISTINCT ea2.entity_id) FROM entity_aliases ea2
                        WHERE ea2.normalized_alias = json_extract(claimed.value, '$[0]')))
         = ?`,
    params: [
      JSON.stringify(input.entityMentions.map((pair) => [pair.normalizedAlias, pair.entityId])),
      input.entityMentions.length,
    ],
  };
}

/**
 * R1.17 (Phase 5E-1): the candidate-BASIS validity gate — the R1.17 twin of
 * the catalog gate, appended to EVERY statement of the commit batch. For
 * EVERY candidate basis the event-relation decision really evaluated (≤2,
 * one per pair's side B): the candidate story must STILL own its ready
 * draft at the pinned version with the EXACT document bytes the pair was
 * bundled from (`rd.document_json = ?`), AND the bridged reference row
 * must STILL carry the content hash that was really read (`ri.id = ? AND
 * ri.content_hash = ?`) — ALL evaluated INSIDE the atomic batch (a JS
 * re-read is never a substitute). One invalidated basis (candidate
 * mutation/deletion/version change inside the lookup→commit window) zeroes
 * EVERY statement — zero stale decision, zero partial editorial effects —
 * classified typed `eventRelationBasisChanged`.
 *
 * Six bound parameters per basis (≤2 bases → ≤12 per statement) — injection
 * -safe, never interpolated, well under the D1 per-query bound limit of
 * 100. An EMPTY basis list is the trivial always-true gate (`1 = 1`): every
 * non-relation path stays byte-identical to R1.16.1.
 */
function eventRelationBasisGate(input: EditorialCommitInput): {
  readonly sql: string;
  readonly params: readonly unknown[];
} {
  const bases = input.eventRelationBases ?? [];
  if (bases.length === 0) {
    return { sql: '1 = 1', params: [] };
  }
  const perBasis = (basis: (typeof bases)[number]): { sql: string; params: unknown[] } => ({
    sql: `EXISTS (SELECT 1 FROM drafts rd
                    WHERE rd.id = ? AND rd.story_id = ?
                      AND rd.status = 'ready' AND rd.version = ?
                      AND rd.document_json = ?
                      AND EXISTS (SELECT 1 FROM claims rc
                                   JOIN evidence re ON re.claim_id = rc.id
                                   JOIN source_items ri ON ri.id = re.source_item_id
                                   WHERE rc.story_id = rd.story_id
                                     AND rc.claim_type = 'source_report'
                                     AND re.source_item_id = ?
                                     AND ri.content_hash = ?))`,
    params: [
      basis.draftId,
      basis.storyId,
      basis.draftVersion,
      basis.documentJson,
      basis.referenceItemId,
      basis.referenceContentHash,
    ],
  });
  const parts = bases.map((basis) => perBasis(basis));
  return {
    sql: parts.map((part) => part.sql).join(' AND '),
    params: parts.flatMap((part) => part.params),
  };
}

/**
 * The WHOLE-result gate every commit statement carries: the R1.16.1
 * catalog-mapping gate AND the R1.17 candidate-basis gate (each trivially
 * `1 = 1` when its list is empty — the legacy paths keep their exact
 * behavior with zero extra bound parameters).
 */
function combinedResultGate(input: EditorialCommitInput): {
  readonly sql: string;
  readonly params: readonly unknown[];
} {
  const catalog = catalogMappingGate(input);
  const basis = eventRelationBasisGate(input);
  return {
    sql: `${catalog.sql} AND ${basis.sql}`,
    params: [...catalog.params, ...basis.params],
  };
}

/** One fenced standalone event-relation ai_runs insert (R1.17): the REAL
 * adjudication attempt row, fenced on job ownership + the snapshot + the
 * whole-result gate — used INSIDE the commit batch for the commit path. */
function eventRelationRunStatement(
  input: EditorialCommitInput,
  run: EditorialCommitInput['aiRun'],
  fenceParams: readonly unknown[],
  snapshotParams: readonly unknown[],
  gate: { readonly sql: string; readonly params: readonly unknown[] },
): { readonly sql: string; readonly params: readonly unknown[] } {
  return {
    sql: `INSERT INTO ai_runs (id, task, provider, model, prompt_version, input_hash, status,
                                 latency_ms, input_tokens, output_tokens, error_code,
                                 error_message, created_at, completed_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM ai_runs WHERE id = ?)
             AND ${FENCE_PREDICATE}
             AND ${SNAPSHOT_PREDICATE}
             AND ${gate.sql}`,
    params: [
      run.id,
      run.task,
      run.provider,
      run.model,
      run.promptVersion,
      run.inputHash,
      run.status,
      run.latencyMs,
      run.inputTokens,
      run.outputTokens,
      run.errorCode,
      run.errorMessage,
      run.createdAt,
      run.completedAt,
      run.id,
      ...fenceParams,
      ...snapshotParams,
      ...gate.params,
    ],
  };
}

/** One fenced `story_entities` mention-link statement (R1.16; R1.16.1 —
 * carries the whole-result catalog gate as defense-in-depth). */
function entityMentionStatement(
  input: EditorialCommitInput,
  mention: { readonly normalizedAlias: string; readonly entityId: string },
  fenceParams: readonly unknown[],
  snapshotParams: readonly unknown[],
  gate: { readonly sql: string; readonly params: readonly unknown[] },
): { readonly sql: string; readonly params: readonly unknown[] } {
  return {
    sql: `INSERT INTO story_entities (story_id, entity_id, relation, confidence)
          SELECT ?, ?, '${STORY_ENTITY_RELATION_MENTIONED}', ${STORY_ENTITY_MENTION_CONFIDENCE}
           WHERE NOT EXISTS (SELECT 1 FROM story_entities
                              WHERE story_id = ? AND entity_id = ?
                                AND relation = '${STORY_ENTITY_RELATION_MENTIONED}')
             AND ${ALIAS_UNIQOWN_PREDICATE}
             AND ${FENCE_PREDICATE}
             AND ${SNAPSHOT_PREDICATE}
             AND ${gate.sql}`,
    params: [
      input.story.id,
      mention.entityId,
      input.story.id,
      mention.entityId,
      mention.normalizedAlias,
      mention.normalizedAlias,
      mention.entityId,
      ...fenceParams,
      ...snapshotParams,
      ...gate.params,
    ],
  };
}

/**
 * The atomic statement list: the six base statements + the ≤3 story-scoped
 * fingerprints (R1.13) + the ≤resolved controlled-alias mention links
 * (R1.16) + the ≤3 event-relation adjudication ai_runs rows (R1.17) + the
 * exact-content anchor (R1.15, LAST). Every statement also carries the
 * R1.16.1 whole-result catalog gate AND the R1.17 candidate-basis gate:
 * the batch persists only if every relied (alias, entity) mapping AND
 * every evaluated candidate basis is still valid inside the transaction.
 * Any statement failure rolls back the whole transaction; the anchor's
 * PRIMARY KEY collision is the R1.15 group-uniqueness signal.
 */
async function buildAndRunCommitBatch(
  executor: DbExecutor,
  input: EditorialCommitInput,
  fenceParams: readonly unknown[],
  snapshotParams: readonly unknown[],
): Promise<readonly DbQueryMeta[]> {
  // R1.16.1 (C1) + R1.17: ONE combined whole-result gate shared by EVERY
  // statement — the catalog-mapping gate and the candidate-basis gate
  // (each trivial `1 = 1` with zero extra params when its list is empty:
  // byte-identical legacy behavior).
  const gate = combinedResultGate(input);
  return executor.batch([
    {
      sql: `INSERT INTO stories (id, story_key, status, trust_status, content_type,
                                  priority, confidence, working_headline,
                                  first_seen_at, last_evidence_at, version, created_at, updated_at)
            SELECT ?, ?, 'discovered', 'unknown', 'industry', 50, 0, ?, ?, ?, 1, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM stories WHERE id = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${gate.sql}`,
      params: [
        input.story.id,
        input.story.storyKey,
        input.story.workingHeadline,
        input.story.createdAt,
        input.story.createdAt,
        input.story.createdAt,
        input.story.createdAt,
        input.story.id,
        ...fenceParams,
        ...snapshotParams,
        ...gate.params,
      ],
    },
    {
      sql: `INSERT INTO claims (id, story_id, claim_type, subject, predicate, object_text,
                                 confidence, status, created_at, updated_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM claims WHERE id = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${gate.sql}`,
      params: [
        input.claim.id,
        input.claim.storyId,
        input.claim.claimType,
        input.claim.subject,
        input.claim.predicate,
        input.claim.objectText,
        input.claim.confidence,
        input.claim.status,
        input.claim.createdAt,
        input.claim.createdAt,
        input.claim.id,
        ...fenceParams,
        ...snapshotParams,
        ...gate.params,
      ],
    },
    {
      sql: `INSERT INTO evidence (id, claim_id, source_item_id, stance, confidence, excerpt, created_at)
            SELECT ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM evidence WHERE id = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${gate.sql}`,
      params: [
        input.evidence.id,
        input.evidence.claimId,
        input.evidence.sourceItemId,
        input.evidence.stance,
        input.evidence.confidence,
        input.evidence.excerpt,
        input.evidence.createdAt,
        input.evidence.id,
        ...fenceParams,
        ...snapshotParams,
        ...gate.params,
      ],
    },
    {
      sql: `INSERT INTO ai_runs (id, task, provider, model, prompt_version, input_hash, status,
                                  latency_ms, input_tokens, output_tokens, error_code,
                                  error_message, created_at, completed_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM ai_runs WHERE id = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${gate.sql}`,
      params: [
        input.aiRun.id,
        input.aiRun.task,
        input.aiRun.provider,
        input.aiRun.model,
        input.aiRun.promptVersion,
        input.aiRun.inputHash,
        input.aiRun.status,
        input.aiRun.latencyMs,
        input.aiRun.inputTokens,
        input.aiRun.outputTokens,
        input.aiRun.errorCode,
        input.aiRun.errorMessage,
        input.aiRun.createdAt,
        input.aiRun.completedAt,
        input.aiRun.id,
        ...fenceParams,
        ...snapshotParams,
        ...gate.params,
      ],
    },
    {
      sql: `INSERT INTO drafts (id, story_id, status, language, layout, title, document_json,
                                 facts_json, warnings_json, ai_run_id, version, created_by,
                                 created_at, updated_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM drafts WHERE id = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${gate.sql}`,
      params: [
        input.draft.id,
        input.draft.storyId,
        input.draft.status,
        input.draft.language,
        input.draft.layout,
        input.draft.title,
        input.draft.documentJson,
        input.draft.factsJson,
        input.draft.warningsJson,
        input.draft.aiRunId,
        input.draft.version,
        input.draft.createdBy,
        input.draft.createdAt,
        input.draft.createdAt,
        input.draft.id,
        ...fenceParams,
        ...snapshotParams,
        ...gate.params,
      ],
    },
    {
      // The processed flip is guarded DIRECTLY on the same row: the exact
      // snapshot identity (source_id + content_hash) must still hold.
      sql: `UPDATE source_items
              SET processing_status = 'processed'
            WHERE id = ?
              AND source_id = ?
              AND content_hash = ?
              AND processing_status IN ('new', 'queued')
              AND ${FENCE_PREDICATE}
              AND ${gate.sql}`,
      params: [
        input.snapshot.sourceItemId,
        ...snapshotParams.slice(1),
        ...fenceParams,
        ...gate.params,
      ],
    },
    // R1.13: the NEW story's fingerprints — same batch, same fences, same
    // snapshot predicate. A fingerprint row can never outlive the draft it
    // belongs to: any predicate failure no-ops the WHOLE batch.
    ...input.fingerprints.map((fingerprint) => ({
      sql: `INSERT INTO story_fingerprints (story_id, kind, value, created_at)
            SELECT ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM story_fingerprints
                                WHERE kind = ? AND value = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${gate.sql}`,
      params: [
        input.draft.storyId,
        fingerprint.kind,
        fingerprint.value,
        input.draft.createdAt,
        fingerprint.kind,
        fingerprint.value,
        ...fenceParams,
        ...snapshotParams,
        ...gate.params,
      ],
    })),
    // R1.16: the controlled-alias mention links — same batch, same fences,
    // same snapshot predicate, PLUS the per-pair alias-mapping validity
    // predicate (R1.16.1 defense-in-depth: the whole result is ALSO gated
    // on the same validity for every relied mapping). A mention link can
    // never outlive the draft it belongs to: any predicate failure no-ops
    // the WHOLE batch.
    ...input.entityMentions.map((mention) =>
      entityMentionStatement(input, mention, fenceParams, snapshotParams, gate),
    ),
    // R1.17: the event-relation adjudication ai_runs rows — same batch,
    // same fences, same snapshot predicate, same whole-result gate. The
    // decision runs settle atomically WITH the ledger that references
    // them; a predicate failure leaves NO orphan run behind.
    ...(input.eventRelationAiRuns ?? []).map((run) =>
      eventRelationRunStatement(input, run, fenceParams, snapshotParams, gate),
    ),
    // Phase 79 (B1): other real draft attempts — after the relation rows so
    // every existing meta index is unchanged, before the anchor.
    ...(input.draftAttemptAiRuns ?? []).map((run) =>
      eventRelationRunStatement(input, run, fenceParams, snapshotParams, gate),
    ),
    // R1.15: the exact-content group anchor — LAST, deliberately unguarded
    // across stories: a live cross-story owner trips the PRIMARY KEY and
    // aborts the whole transaction (typed contentTaken for the caller).
    exactContentAnchorStatement(input, fenceParams, snapshotParams, gate),
  ]);
}

/**
 * Per-statement classification of a successful batch (or the one
 * classification read for a zero-effect batch — write protection itself
 * always happened entirely inside SQL).
 */
async function classifyCommitMetas(
  metas: readonly DbQueryMeta[],
  input: EditorialCommitInput,
  fenceParams: readonly unknown[],
  snapshotParams: readonly unknown[],
  executor: DbExecutor,
): Promise<EditorialCommitResult> {
  const storyInserted = (metas[0]?.changes ?? 0) > 0;
  const draftInserted = (metas[4]?.changes ?? 0) > 0;
  const sourceItemProcessed = (metas[5]?.changes ?? 0) > 0;
  const relationRuns = input.eventRelationAiRuns ?? [];
  // Indices 6..6+n are the story-scoped fingerprints; then the R1.16
  // mention links; then the R1.17 relation ai_runs rows; the LAST meta is
  // the exact-content anchor (not part of any inserted count).
  const fingerprintsInserted = metas
    .slice(6, 6 + input.fingerprints.length)
    .reduce((total, meta) => total + (meta?.changes ?? 0), 0);
  const mentionsStart = 6 + input.fingerprints.length;
  const entityMentionsInserted = metas
    .slice(mentionsStart, mentionsStart + input.entityMentions.length)
    .reduce((total, meta) => total + (meta?.changes ?? 0), 0);
  const relationRunsStart = mentionsStart + input.entityMentions.length;
  const eventRelationRunsInserted = metas
    .slice(relationRunsStart, relationRunsStart + relationRuns.length)
    .reduce((total, meta) => total + (meta?.changes ?? 0), 0);
  if (draftInserted) {
    return {
      draftInserted,
      storyInserted,
      sourceItemProcessed,
      fingerprintsInserted,
      entityMentionsInserted,
      eventRelationRunsInserted,
      eventRelationBasisChanged: false,
      catalogChanged: false,
      contentTaken: false,
      fenceLost: false,
      snapshotChanged: false,
    };
  }

  // Zero draft effects: ONE classification read decides which predicate
  // failed (write protection already happened entirely inside SQL — this
  // read only picks the typed outcome for the zero-effect batch).
  // R1.16.1 (C1): the SAME read evaluates the catalog-mapping gate
  // (mappings_hold); R1.17 adds the candidate-basis gate (bases_hold) so
  // an invalidated evaluated basis gets its OWN typed outcome instead of
  // hiding inside the fence/snapshot/catalog classes.
  const basisGate = eventRelationBasisGate(input);
  const catalogGate = catalogMappingGate(input);
  const classification = await executor.first<{
    fence_holds: number;
    snapshot_holds: number;
    mappings_hold: number;
    bases_hold: number;
  }>({
    sql: `SELECT EXISTS (SELECT 1 FROM jobs
                          WHERE id = ? AND status = 'claimed' AND attempts = ?
                            AND lease_until IS NOT NULL AND lease_until > ?) AS fence_holds,
                 EXISTS (SELECT 1 FROM source_items
                          WHERE id = ? AND source_id = ? AND content_hash = ?) AS snapshot_holds,
                 ${input.entityMentions.length === 0 ? '1' : `(${catalogGate.sql})`} AS mappings_hold,
                 ${(input.eventRelationBases ?? []).length === 0 ? '1' : `(${basisGate.sql})`} AS bases_hold`,
    params: [...fenceParams, ...snapshotParams, ...catalogGate.params, ...basisGate.params],
  });
  const fenceHolds = (classification?.fence_holds ?? 0) === 1;
  const snapshotHolds = (classification?.snapshot_holds ?? 0) === 1;
  const mappingsHold = (classification?.mappings_hold ?? 0) === 1;
  const basesHold = (classification?.bases_hold ?? 0) === 1;
  if (fenceHolds && snapshotHolds && !mappingsHold) {
    // The fence and the snapshot are intact but at least ONE relied alias
    // mapping was deleted, remapped, or given a second owner inside the
    // lookup→commit window: the catalog gate zeroed EVERY statement —
    // zero effects, zero orphans, no draft/report claiming links that did
    // not persist. DISTINCT typed outcome (R1.16.1, C1): the caller
    // re-resolves against the CURRENT catalog (one fresh SQL lookup, NO
    // new provider call) and only then retries.
    return {
      draftInserted,
      storyInserted,
      sourceItemProcessed,
      fingerprintsInserted: 0,
      entityMentionsInserted: 0,
      eventRelationRunsInserted: 0,
      eventRelationBasisChanged: false,
      catalogChanged: true,
      contentTaken: false,
      fenceLost: false,
      snapshotChanged: false,
    };
  }
  if (fenceHolds && snapshotHolds && mappingsHold && !basesHold) {
    // The fence, snapshot, and catalog mappings are intact but at least
    // ONE candidate basis the relation decision evaluated was mutated,
    // deleted, or version-changed inside the lookup→commit window: the
    // basis gate zeroed EVERY statement — zero stale decision, zero
    // partial editorial effects. DISTINCT typed outcome (R1.17): the
    // caller records its REAL provider runs honestly (charged, never
    // refunded) and hands the bounded engine retry — the next generation
    // re-decides against the CURRENT bases.
    return {
      draftInserted,
      storyInserted,
      sourceItemProcessed,
      fingerprintsInserted: 0,
      entityMentionsInserted: 0,
      eventRelationRunsInserted: 0,
      eventRelationBasisChanged: true,
      catalogChanged: false,
      contentTaken: false,
      fenceLost: false,
      snapshotChanged: false,
    };
  }
  if (fenceHolds && !snapshotHolds) {
    // The job fence held but the source snapshot is gone: the R1.11.1
    // commit-time change — zero editorial effects, distinct typed outcome.
    return {
      draftInserted,
      storyInserted,
      sourceItemProcessed,
      fingerprintsInserted: 0,
      entityMentionsInserted: 0,
      eventRelationRunsInserted: 0,
      eventRelationBasisChanged: false,
      catalogChanged: false,
      contentTaken: false,
      fenceLost: false,
      snapshotChanged: true,
    };
  }
  // Stale generation (fence lost), or the impossible all-hold case (a
  // pre-existing non-ready draft with this deterministic id — no such
  // path exists; conservatively reported as a lost fence, bounded by the
  // engine's own attempt budget).
  return {
    draftInserted,
    storyInserted,
    sourceItemProcessed,
    fingerprintsInserted: 0,
    entityMentionsInserted: 0,
    eventRelationRunsInserted: 0,
    eventRelationBasisChanged: false,
    catalogChanged: false,
    contentTaken: false,
    fenceLost: true,
    snapshotChanged: false,
  };
}

/** The reuse-target validity predicate (R1.15; R1.15.1 — Posidon P2): the
 * story the reuse attaches to must STILL exist and STILL own a usable ready
 * draft at the pipeline's draft version WHOSE EXACT DOCUMENT BYTES are the
 * basis the equality was verified against (`rd.document_json = ?`) AND
 * whose ORIGINAL reference row — located through the story's own
 * source_report provenance — still carries the content_hash identity that
 * was really compared (`ri.id = ? AND ri.content_hash = ?`). ALL evaluated
 * INSIDE the atomic batch on EVERY reuse artifact: a reference mutated
 * between the verification and the commit (or a draft document that changed
 * at all) makes the WHOLE batch write NOTHING with the distinct typed
 * `targetInvalid` outcome — the compared basis is carried into SQL, never
 * re-read in JavaScript. */
const REUSE_TARGET_PREDICATE = `EXISTS (SELECT 1 FROM stories rs
                                  WHERE rs.id = ?
                                    AND EXISTS (SELECT 1 FROM drafts rd
                                                 WHERE rd.story_id = rs.id
                                                   AND rd.status = 'ready'
                                                   AND rd.version = ?
                                                   AND rd.document_json = ?
                                                   AND EXISTS (SELECT 1 FROM claims rc
                                                                JOIN evidence re
                                                                  ON re.claim_id = rc.id
                                                                JOIN source_items ri
                                                                  ON ri.id = re.source_item_id
                                                               WHERE rc.story_id = rs.id
                                                                 AND rc.claim_type = 'source_report'
                                                                 AND ri.id = ?
                                                                 AND ri.content_hash = ?)))`;

/** Input of the R1.15 fenced REUSE commit. */
export interface EditorialReuseCommitInput {
  /** Ownership fence: the durable job id. */
  readonly jobId: string;
  /** Ownership fence: the claimed generation (jobs.attempts). */
  readonly generation: number;
  /** Ownership fence: the "now" the lease freshness is judged against. */
  readonly fenceNowMs: number;
  /** Snapshot identity of the REUSING item (read and verified by the
   * handler) — evaluated inside the batch on EVERY statement. */
  readonly snapshot: {
    readonly sourceItemId: string;
    readonly sourceId: string;
    readonly contentHash: string;
  };
  /** The verified reuse target: the story whose usable ready draft will
   * serve this item's exact content. R1.15.1: the comparison basis is
   * carried INTO the SQL predicate — the EXACT document bytes the equality
   * was verified against, and the ORIGINAL reference row identity (item id
   * + content_hash AS READ at verification time). A mutation of either
   * between the verification and this batch produces ZERO effects. */
  readonly target: {
    readonly storyId: string;
    readonly draftVersion: number;
    /** The verified draft's document_json — the immutable basis bytes. */
    readonly documentJson: string;
    /** The story's ORIGINAL reference item id (the snapshot the draft was
     * built from, per the draft's own document record). */
    readonly referenceItemId: string;
    /** The reference row's content_hash AS READ at verification. */
    readonly referenceContentHash: string;
  };
  /** The reusing item's OWN source_report claim (its own provenance —
   * deterministic per (story, item); the old draft's claims are never
   * reattributed). */
  readonly claim: {
    readonly id: string;
    readonly storyId: string;
    readonly claimType: string;
    readonly subject: string;
    readonly predicate: string;
    readonly objectText: string;
    readonly confidence: number;
    readonly status: string;
    readonly createdAt: number;
  };
  /** The reusing item's OWN mentions evidence. */
  readonly evidence: {
    readonly id: string;
    readonly claimId: string;
    readonly sourceItemId: string;
    readonly stance: string;
    readonly confidence: number;
    readonly excerpt: string;
    readonly createdAt: number;
  };
}

/** Typed outcome of the R1.15 fenced reuse commit. */
export interface EditorialReuseCommitResult {
  /** The claim AND evidence rows landed by THIS batch (the durable
   * provenance relation exists). */
  readonly attached: boolean;
  /** The reusing item's processing_status moved to 'processed' by this
   * batch (reported honestly; the relation never precedes it). */
  readonly sourceItemProcessed: boolean;
  /** The deterministic claim already existed — the relation was already
   * durably established (defensive replay branch; SQL-proven). */
  readonly alreadyAttached: boolean;
  /** Zero effects: the caller lost ownership (stale generation). */
  readonly fenceLost: boolean;
  /** Zero effects: the reusing item's snapshot changed mid-flight. */
  readonly snapshotChanged: boolean;
  /** Zero effects: the target story/usable draft no longer holds — the
   * caller retries; the next generation's lookup re-decides honestly. */
  readonly targetInvalid: boolean;
}

/**
 * THE R1.15 fenced REUSE commit: the reusing item's own source_report
 * claim + mentions evidence + its processed flip — ONE atomic batch, EVERY
 * statement carrying the job fence, the reusing item's snapshot predicate,
 * AND the reuse-target validity predicate (the target's usable ready draft
 * must still exist INSIDE the batch). NO draft, NO story, NO ai_runs row,
 * NO fingerprint is written here: the reused result belongs to the target
 * story and is never rewritten; a reuse makes NO provider call, so NO
 * ai_runs row is fabricated. A failure anywhere rolls the WHOLE batch back
 * (no orphan relation, no fake processed).
 */
export async function commitEditorialReuse(
  executor: DbExecutor,
  input: EditorialReuseCommitInput,
): Promise<EditorialReuseCommitResult> {
  const fenceParams = [input.jobId, input.generation, input.fenceNowMs];
  const snapshotParams = [
    input.snapshot.sourceItemId,
    input.snapshot.sourceId,
    input.snapshot.contentHash,
  ];
  const targetParams = [
    input.target.storyId,
    input.target.draftVersion,
    input.target.documentJson,
    input.target.referenceItemId,
    input.target.referenceContentHash,
  ];

  const metas = await executor.batch([
    {
      sql: `INSERT INTO claims (id, story_id, claim_type, subject, predicate, object_text,
                                 confidence, status, created_at, updated_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM claims WHERE id = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${REUSE_TARGET_PREDICATE}`,
      params: [
        input.claim.id,
        input.claim.storyId,
        input.claim.claimType,
        input.claim.subject,
        input.claim.predicate,
        input.claim.objectText,
        input.claim.confidence,
        input.claim.status,
        input.claim.createdAt,
        input.claim.createdAt,
        input.claim.id,
        ...fenceParams,
        ...snapshotParams,
        ...targetParams,
      ],
    },
    {
      sql: `INSERT INTO evidence (id, claim_id, source_item_id, stance, confidence, excerpt, created_at)
            SELECT ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM evidence WHERE id = ?)
               AND ${FENCE_PREDICATE}
               AND ${SNAPSHOT_PREDICATE}
               AND ${REUSE_TARGET_PREDICATE}`,
      params: [
        input.evidence.id,
        input.evidence.claimId,
        input.evidence.sourceItemId,
        input.evidence.stance,
        input.evidence.confidence,
        input.evidence.excerpt,
        input.evidence.createdAt,
        input.evidence.id,
        ...fenceParams,
        ...snapshotParams,
        ...targetParams,
      ],
    },
    {
      // The processed flip is guarded DIRECTLY on the reusing item's row
      // AND on the target's continued validity — the relation and the
      // processed status land (or not) TOGETHER.
      sql: `UPDATE source_items
              SET processing_status = 'processed'
            WHERE id = ?
              AND source_id = ?
              AND content_hash = ?
              AND processing_status IN ('new', 'queued')
              AND ${FENCE_PREDICATE}
              AND ${REUSE_TARGET_PREDICATE}`,
      params: [
        input.snapshot.sourceItemId,
        ...snapshotParams.slice(1),
        ...fenceParams,
        ...targetParams,
      ],
    },
  ]);

  const claimInserted = (metas[0]?.changes ?? 0) > 0;
  const evidenceInserted = (metas[1]?.changes ?? 0) > 0;
  const sourceItemProcessed = (metas[2]?.changes ?? 0) > 0;
  if (claimInserted && evidenceInserted) {
    return {
      attached: true,
      sourceItemProcessed,
      alreadyAttached: false,
      fenceLost: false,
      snapshotChanged: false,
      targetInvalid: false,
    };
  }

  // Zero (or partial) effects: ONE classification read decides WHICH
  // predicate produced the no-op — the guards themselves never left SQL.
  const classification = await executor.first<{
    fence_holds: number;
    snapshot_holds: number;
    target_holds: number;
    claim_exists: number;
  }>({
    sql: `SELECT EXISTS (SELECT 1 FROM jobs
                          WHERE id = ? AND status = 'claimed' AND attempts = ?
                            AND lease_until IS NOT NULL AND lease_until > ?) AS fence_holds,
                 EXISTS (SELECT 1 FROM source_items
                          WHERE id = ? AND source_id = ? AND content_hash = ?) AS snapshot_holds,
                 ${REUSE_TARGET_PREDICATE} AS target_holds,
                 EXISTS (SELECT 1 FROM claims WHERE id = ?) AS claim_exists`,
    params: [...fenceParams, ...snapshotParams, ...targetParams, input.claim.id],
  });
  const fenceHolds = (classification?.fence_holds ?? 0) === 1;
  const snapshotHolds = (classification?.snapshot_holds ?? 0) === 1;
  const targetHolds = (classification?.target_holds ?? 0) === 1;
  const claimExists = (classification?.claim_exists ?? 0) === 1;
  if (claimExists) {
    // The durable relation already exists (defensive replay branch; the
    // handler's pre-commit attachment check makes this unreachable in the
    // real flow). Honest success: the work IS durably done.
    return {
      attached: false,
      sourceItemProcessed,
      alreadyAttached: true,
      fenceLost: false,
      snapshotChanged: false,
      targetInvalid: false,
    };
  }
  if (!fenceHolds) {
    return {
      attached: false,
      sourceItemProcessed: false,
      alreadyAttached: false,
      fenceLost: true,
      snapshotChanged: false,
      targetInvalid: false,
    };
  }
  if (!snapshotHolds) {
    return {
      attached: false,
      sourceItemProcessed: false,
      alreadyAttached: false,
      fenceLost: false,
      snapshotChanged: true,
      targetInvalid: false,
    };
  }
  if (!targetHolds) {
    return {
      attached: false,
      sourceItemProcessed: false,
      alreadyAttached: false,
      fenceLost: false,
      snapshotChanged: false,
      targetInvalid: true,
    };
  }
  // Unreachable conservative default (a pre-existing evidence row without
  // its claim, etc.) — reported as a lost fence, bounded by the engine's
  // own attempt budget; no partial state can exist either way.
  return {
    attached: false,
    sourceItemProcessed: false,
    alreadyAttached: false,
    fenceLost: true,
    snapshotChanged: false,
    targetInvalid: false,
  };
}

/**
 * Combined panel (§5/§10) — the drafts-by-status counts for the Drafts &
 * Queue counts line and the Stats screen. One GROUP BY read; a status
 * absent from the result is zero. The drafts CHECK vocabulary is fixed,
 * but an unknown status can only come from a hand-edited database — it
 * contributes to `total` only and never crashes the render.
 */
export interface DraftStatusCounts {
  readonly ready: number;
  readonly approved: number;
  readonly approvalRequired: number;
  readonly rejected: number;
  readonly total: number;
}

export async function countDraftsByStatus(executor: DbExecutor): Promise<DraftStatusCounts> {
  const { rows } = await executor.query<{ readonly status: string; readonly total: number }>({
    sql: `SELECT status, COUNT(*) AS total FROM drafts GROUP BY status`,
    params: [],
  });
  let ready = 0;
  let approved = 0;
  let approvalRequired = 0;
  let rejected = 0;
  let total = 0;
  for (const row of rows) {
    const count =
      typeof row.total === 'number' && Number.isInteger(row.total) && row.total > 0 ? row.total : 0;
    total += count;
    if (row.status === 'ready') {
      ready = count;
    } else if (row.status === 'approved' || row.status === 'auto_approved') {
      approved += count;
    } else if (row.status === 'approval_required') {
      approvalRequired = count;
    } else if (row.status === 'rejected') {
      rejected = count;
    }
  }
  return { ready, approved, approvalRequired, rejected, total };
}

/**
 * Combined panel (§10) — the D1 totals for the Stats screen. Four scalar
 * sub-selects in one read; a row of zeros is returned only when the
 * tables are genuinely empty.
 */
export interface EditorialTotals {
  readonly stories: number;
  readonly drafts: number;
  readonly claims: number;
  readonly sourceItems: number;
}

export async function countEditorialTotals(executor: DbExecutor): Promise<EditorialTotals> {
  const row = await executor.first<{
    readonly stories: number;
    readonly drafts: number;
    readonly claims: number;
    readonly sourceItems: number;
  }>({
    sql: `SELECT
            (SELECT COUNT(*) FROM stories) AS stories,
            (SELECT COUNT(*) FROM drafts) AS drafts,
            (SELECT COUNT(*) FROM claims) AS claims,
            (SELECT COUNT(*) FROM source_items) AS sourceItems`,
    params: [],
  });
  if (row === null) {
    return { stories: 0, drafts: 0, claims: 0, sourceItems: 0 };
  }
  const safe = (value: unknown): number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
  return {
    stories: safe(row.stories),
    drafts: safe(row.drafts),
    claims: safe(row.claims),
    sourceItems: safe(row.sourceItems),
  };
}
