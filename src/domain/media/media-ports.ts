/**
 * Phase 7.3 — the MEDIA UPLOAD PORTS (the ADR-0042 §6 seam discipline
 * applied to the media path): the upload/cleanup service is REAL code,
 * and the FOUR seams below are its ONLY artificial pieces in tests.
 *
 * THE SEAMS (and what is REAL around them):
 * - `MediaFetchPort` — the rights-cleared byte fetcher (the real adapter
 *   will enforce the mrp1 transport rules + streaming caps; tests fake
 *   it; the REAL fetch is a live surface, BLOCKED_LIVE).
 * - `MediaStoragePort` — the R2 temporary object store (put / head /
 *   delete). The REAL R2 binding is a live Cloudflare surface
 *   (BLOCKED_LIVE, Posidon only); tests fake it.
 * - `MediaLedgerStore` — the DURABLE media state over migration 0007's
 *   two tables (`media_usage` + `media_staging`). The D1-backed adapter
 *   (`src/adapters/db/media-store.ts`) is REAL and the integration tests
 *   drive it over real workerd D1 — this port exists so the service can
 *   also be unit-tested in isolation.
 * - `TelegramMediaPort` — the media-group send that produces Telegram
 *   file_ids (the real adapter wraps the Bot API client's media-group
 *   send; the tests fake it; the LIVE send is BLOCKED_LIVE).
 *
 * NOTHING in this file performs I/O. The service consumes the ports in
 * the documented order: reuse resolution → rights decision → fetch →
 * stage (rtp1 lifecycle) → media-group send → ledger save → R2 delete.
 * Every failure is typed and recoverable-by-policy; nothing is
 * auto-resent (the R1.21 discipline).
 */

import type { MediaRightsInputV1, MediaRightsDecisionV1 } from './media-rights';
import type { MediaAssetRecordV1, MediaAssetTypeV1, MediaRightsStatusV1 } from './media-usage';

export interface MediaFetchRequestV1 {
  readonly canonicalUrl: string;
  /** The rights decision that authorized THIS fetch (provenance, echoed to the port). */
  readonly rightsDecision: MediaRightsDecisionV1;
  /** The mrp1 transport contract the real adapter must enforce. */
  readonly maxBytes: number;
}

export type MediaFetchResultV1 =
  | { ok: true; bytes: Uint8Array; contentType: string; byteLength: number; contentHash: string }
  | { ok: false; reason: 'fetch_failed' | 'fetch_over_bound' | 'fetch_content_type_mismatch' };

export interface MediaFetchPort {
  fetch(request: MediaFetchRequestV1): Promise<MediaFetchResultV1>;
}

export interface MediaStoragePutInputV1 {
  readonly objectKey: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export type MediaStorageResultV1 =
  { ok: true } | { ok: false; reason: 'storage_unavailable' | 'storage_rejected' };

export interface MediaStoragePort {
  /** Stage the object under its key (the rtp1 'staged' write). */
  put(input: MediaStoragePutInputV1): Promise<MediaStorageResultV1>;
  /** Delete the object (the retention/after-save cleanup). Missing = ok. */
  delete(objectKey: string): Promise<MediaStorageResultV1>;
}

/**
 * A URL-only asset row (ADR-0068 — media by hotlink, no R2): the
 * source article's image, referenced by canonical URL, never staged
 * in R2 and with no file_id until its first successful send.
 */
export interface UrlAssetInsertV1 {
  readonly id: string;
  readonly type: MediaAssetTypeV1;
  readonly canonicalUrl: string;
  /** The source item the URL came from (the durable provenance link). */
  readonly sourceItemId: string;
  readonly rightsStatus: MediaRightsStatusV1;
  /** The image host (the attribution echo — D1 only, never rendered). */
  readonly attribution?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * A generated-image asset row (ADR-0072, migration 0012): the image the
 * Workers AI adapter produced, stored as a ledger row with NO canonical
 * URL and NO R2 object — the content hash is the identity and the ai_*
 * fields are the durable provenance. Rights are always 'official'
 * (first-party generated content); status is 'validated' until the
 * first send saves the file_id (markUploaded -> 'uploaded').
 */
export interface GeneratedAssetInsertV1 {
  readonly id: string;
  readonly sha256Hex: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly aiProvider: string;
  readonly aiModel: string;
  readonly aiPrompt: string;
  /** The seed actually used, or null when the model takes none. */
  readonly aiSeed: number | null;
  /**
   * Phase 66 (order 3d) — the source item the image was generated for:
   * the REUSE key (a later attempt for the same item re-sends the
   * uploaded asset instead of regenerating). Absent = unlinked (a
   * story with no reference item); such a row can never be reused.
   */
  readonly sourceItemId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * The DURABLE media state over the BLUEPRINT-APPROVED `media_assets`
 * table (migration 0001 — NO parallel tables; ADR-0056). The D1-backed
 * adapter (`src/adapters/db/media-asset-store.ts`) is REAL and the
 * integration tests drive it over real workerd D1 — this port exists so
 * the service can also be unit-tested in isolation.
 */
export interface MediaAssetStore {
  /** All asset rows for the given URLs (bounded IN-list read). */
  findAssetsByUrls(urls: readonly string[]): Promise<readonly MediaAssetRecordV1[]>;
  /** All asset rows for the given content hashes (bounded IN-list read). */
  findAssetsByHashes(hashes: readonly string[]): Promise<readonly MediaAssetRecordV1[]>;
  /** All rows still HOLDING an R2 object whose deadline has passed (bounded). */
  findExpiredAssets(nowMs: number, limit: number): Promise<readonly MediaAssetRecordV1[]>;
  /**
   * Insert ONE URL-only asset row (ADR-0068): status 'validated',
   * no R2 object, no file_id, no deadline. Idempotent per canonical
   * URL: an existing row for the URL is `already_exists`, never a
   * second row.
   */
  insertUrlAsset(
    input: UrlAssetInsertV1,
  ): Promise<
    { ok: true; kind: 'inserted' | 'already_exists' } | { ok: false; reason: 'asset_write_failed' }
  >;
  /**
   * Insert ONE generated-image asset row (ADR-0072): status
   * 'validated', rights 'official', no canonical URL, no R2 object,
   * no file_id — the ai_* provenance rides the migration-0012 columns.
   */
  insertGeneratedAsset(
    input: GeneratedAssetInsertV1,
  ): Promise<{ ok: true } | { ok: false; reason: 'asset_write_failed' }>;
  /**
   * Phase 66 (order 3d) — the REUSE lookup: the newest 'uploaded'
   * generated asset for one source item (its telegram file_id is
   * saved), or null when the item has no reusable generation. Only
   * 'uploaded' rows qualify: a 'validated' row's bytes are gone (never
   * stored in R2), so it cannot be re-sent. The caller re-sends the
   * returned file_id as a 'photo' plan instead of generating fresh.
   */
  findGeneratedAssetBySourceItem(
    sourceItemId: string,
  ): Promise<{ readonly id: string; readonly telegramFileId: string } | null>;
  /** Insert ONE staged candidate row (status 'candidate', r2_key set, deadline set). */
  insertAsset(
    record: MediaAssetRecordV1,
    mime: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'asset_write_failed' }>;
  /** The successful-send transition: file_id saved, R2 object cleared, status 'uploaded'. */
  markUploaded(
    id: string,
    fileId: string,
    updatedAtMs: number,
  ): Promise<{ ok: true } | { ok: false; reason: 'asset_write_failed' }>;
  /** The failed-send transition: status 'failed' (the R2 object stays for the backstop). */
  markFailed(
    id: string,
    updatedAtMs: number,
  ): Promise<{ ok: true } | { ok: false; reason: 'asset_write_failed' }>;
  /** The retention-cleanup transition: object cleared, status 'expired' (the ledger value stays). */
  clearExpired(
    id: string,
    updatedAtMs: number,
  ): Promise<{ ok: true } | { ok: false; reason: 'asset_write_failed' }>;
}

export interface MediaGroupItemWireV1 {
  readonly type: 'photo' | 'video';
  /**
   * The Telegram reference: an existing file_id (reuse) OR an attach://
   * id (fresh upload). Absent only when `url` carries the item (the
   * ADR-0072 editorial album: a validated URL asset not yet sent —
   * the client already supports direct-URL media-group items).
   * Exactly ONE of `media` / `url` is present per item.
   */
  readonly media?: string;
  /** A direct https URL (the ADR-0068 hotlink form, for editorial albums). */
  readonly url?: string;
  /** The caption — present ONLY on the ordinal-0 item (the house invariant). */
  readonly caption?: { readonly text: string; readonly entities: readonly unknown[] };
}

/**
 * THE 7.4 A5 FIX: the typed FRESH-BYTES attachment mapping. A wire item
 * that says `attach://item-N` MUST have its bytes carried here under ref
 * `item-N` — the real multipart adapter can build the actual request from
 * this input alone (the old contract carried no bytes at all, so no real
 * request could ever be constructed from it).
 */
export interface MediaGroupAttachmentV1 {
  /** The attach ref WITHOUT the `attach://` prefix (e.g. `item-0`). */
  readonly ref: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface MediaGroupSendInputV1 {
  readonly chatId: string;
  readonly items: readonly MediaGroupItemWireV1[];
  /** Exactly the fresh items' bytes; reuse items ride NONE. */
  readonly attachments: readonly MediaGroupAttachmentV1[];
}

export type MediaGroupSendResultV1 =
  | { ok: true; fileIds: readonly string[] }
  | {
      ok: false;
      reason: 'send_failed' | 'send_rejected';
      /**
       * THE 7.4 A4 FIX (the sop1 honesty at the media seam):
       * `proved_non_delivery` = the request was NOT accepted (429/4xx);
       * `uncertain` = the request MAY have been processed (timeout/
       * network/5xx/unknown shape). ABSENT = uncertain (no false
       * certainty for a shape the port does not classify).
       */
      certainty?: 'proved_non_delivery' | 'uncertain';
      /** The stable error code (never a raw provider message). */
      code?: string;
    };

export interface TelegramMediaPort {
  /**
   * Send ONE media group (2..10 items; caption rides ordinal 0 ONLY) and
   * return the per-item file_ids IN ORDINAL ORDER — the upload path's
   * sole source of fresh file_ids. The fresh bytes travel INSIDE the
   * input (the A5 contract). (The REAL adapter wraps the client's
   * sendMediaGroupRich; tests fake it; the LIVE send is BLOCKED_LIVE.)
   */
  sendMediaGroup(input: MediaGroupSendInputV1): Promise<MediaGroupSendResultV1>;
}

export interface MediaUploadRightsPort {
  /** The 7.2 total rights decision (mrp1) — the service never re-implements it. */
  decide(input: MediaRightsInputV1): MediaRightsDecisionV1;
}
