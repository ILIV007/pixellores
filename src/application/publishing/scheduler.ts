/**
 * Phase 8.2 — the DURABLE publication scheduler (the application
 * composition). The engine that turns the 8.1 pure policy layer (psp1) into
 * durable, reconciled sends over the blueprint-approved `publications`
 * outbox (schema 6 — consumed, zero DDL; ADR-0058).
 *
 * THE ADR-0032 GATE (the reason this slice exists): before autonomous
 * channel publishing is enabled, publishing needs a duplicate mitigation and
 * reconciliation layer with stronger at-most-once protection than raw
 * webhook responses. This engine delivers it:
 *
 *  - the per-candidate decision is made INSIDE the claimed section (fresh
 *    history every time — the policy always sees the current world);
 *  - the send is preceded by the EVIDENCE CHECK (`publication_messages`): a
 *    recorded delivery from a crashed earlier generation heals the row to
 *    `published` WITHOUT a second send — the recorded sub-window of the
 *    ambiguous window is CLOSED;
 *  - the message record (with the exact-bytes content hash) is written
 *    BEFORE the terminal — a crash between the two is healed by the next
 *    generation's evidence check;
 *  - the ledger's UNIQUE(chat_id, message_id) rejects a reused/forged
 *    message id — the honest outcome is `uncertain`, never a claimed
 *    published;
 *  - an uncertain outcome is NEVER auto-resent and never asserts
 *    proved-non-delivery (the machine has no such transition);
 *  - the retry family is bounded: only PROVED non-delivery with the
 *    server's retry_after (429) retries, on the SAME row with the SAME
 *    idempotency key, bounded by the blueprint §7 budget (3 normal / 5 P0)
 *    enforced AT the claim boundary.
 *
 * The LIVE surfaces stay BLOCKED_LIVE (Posidon only): the transport is
 * injected by the caller — nothing in this module can reach the network by
 * itself. A gate enabled WITHOUT a transport is a LOUD misconfiguration
 * (zero writes); a gate disabled makes the whole scan DECISION-ONLY
 * (zero durable writes — observation, not simulation).
 *
 * THE ALBUM WIRING (ADR-0060, the V4 carry): the send path consumes the
 * durable album content documents (the 7.3/7.4 contracts) through the
 * dedicated `PublicationMediaGroupTransport` seam — file_id-only (the
 * attachments array is always empty at send time), the send identity key
 * re-derived from the SAME shared derivation the upload path pins, the
 * ledger binding fail-closed BEFORE any send, the per-ordinal delivery +
 * usage records after the shape-gated reply. The gate carried over INTACT:
 * the evidence heal is shape-blind, the uncertain family is never
 * auto-resent, 429 retries on the same row through the same classifier.
 * The gate-ON scan WITHOUT the media seam is a LOUD misconfiguration
 * (zero writes) ONLY when an album is due — a text-only deployment keeps
 * working, and the text path's byte-level behavior is unchanged.
 *
 * The story-layer inputs (the same-game cooldown keys, the event-driven
 * bypass) are carried: no durable story-layer mapping exists yet, so the
 * context provider defaults them CONSERVATIVELY (no bypass, no cooldown
 * rule, relatedness derived from the durable story identity alone).
 */

import type { DbExecutor } from '../../adapters/db/db-executor';
import { AppError } from '../../shared/errors/app-error';
import type { Clock } from '../../shared/time/clock';
import type { Logger } from '../../observability/logger';
import {
  claimPublication,
  countDuePublications,
  countPublishedSince,
  findPublicationById,
  listDuePublications,
  listFailedPublications,
  listPublicationMediaUsages,
  listPublicationMessages,
  listRecentPublishedHistory,
  markClaimedDeadLetter,
  markClaimedFailed,
  markClaimedPublished,
  markClaimedRetryWait,
  markClaimedSendStarted,
  markClaimedUncertain,
  markWaitingPublicationDeadLetter,
  parkExpiredPublishingUncertain,
  reclaimExpiredClaims,
  healFailedToPublished,
  healClaimedToPublished,
  recordPublicationMediaUsages,
  recordPublicationMessage,
  readPhotoLessBudgetWindow,
  releaseClaimed,
  type PublicationRow,
} from '../../adapters/db/publication-outbox-store';
import { classifySendOutcome } from '../../domain/publishing/send-outcome';
import {
  FRESHNESS_MAX_AGE_MS,
  isDraftStale,
  readDraftClaimDatePhrases,
} from '../../domain/publishing/draft-freshness';
import { recordQualityRejection } from '../../adapters/db/near-dup-store';
import {
  checkPublishGate,
  recordOwnerPublication,
  recordPublication,
} from '../../adapters/db/publishing-settings-store';
import {
  POLICY_DEFER_REEVALUATE_MS,
  planReleaseAfterScheduleDecision,
  planRetryAfterProvedFailure,
} from '../../domain/publishing/outbox-lifecycle';
import {
  classifyPriority,
  type PublicationPriorityClass,
} from '../../domain/publishing/priority-classes';
import {
  decidePhotoLessAction,
  type PhotoLessAction,
} from '../../domain/publishing/photo-less-policy';
import { planPublicationTime } from '../../domain/publishing/publication-schedule';
import {
  isInPublishWindow,
  publishWindowStartMs,
  resolvePacingSlot,
  type PublishPriority,
} from '../../domain/publishing/publishing-settings';
import type { MixCategory } from '../../domain/publishing/anti-robot';
import {
  renderEditorialPostCaption,
  renderEditorialPostText,
  trailerLinkFromDocumentJson,
} from '../../domain/admin-post/editorial-post-render';
import { contentTextHash } from '../../domain/publishing/publication-identity';
import { readRewriteStatus } from '../../domain/editorial/mapper';
import { findSourceItemRawJson, findStoryReferenceItems } from '../../adapters/db/editorial-store';
import {
  dedupeImageUrls,
  extractAnimationUrlFromRawJson,
  extractImageUrlsFromRawJson,
  extractTrailerLinkFromRawJson,
  extractVideoUrlFromRawJson,
  isPlayStationBlogUrl,
  imageUrlHost,
  requiresVideoFromRawJson,
} from '../../domain/media/image-url';
import { categoriesFromRawJson, classifyEditorial } from '../../domain/publishing/topic-filter';
import { evaluateAutoPublishGate } from '../../domain/publishing/auto-gate';
import {
  createRichTextEnvelope,
  type RichTextEnvelope,
} from '../../domain/telegram/rich-text-envelope';
import {
  discriminateAlbumDocument,
  deriveAlbumSendPlan,
  evaluateAlbumDeliveryEvidence,
  type AlbumSendPlanV1,
} from '../../domain/media/album-send-plan';
import type { MediaAssetStore, MediaGroupSendInputV1 } from '../../domain/media/media-ports';
import type { TelegramMediaGroupItemInput } from '../../adapters/telegram/bot-api-client';
import { isPublishableRightsStatus } from '../../domain/media/media-usage';
import { POST_ALBUM_MAX_ITEMS } from '../../domain/media/post-album';
import { extractImagePromptInput } from '../../domain/ai/image-prompt';
import type { ImageGenerationServicePort } from '../../domain/ai/image-types';
import { mapContentTypeToMixCategory, scanJitterForCandidate } from './scheduler-policy';
import {
  pinChannelPost,
  readPostManagementSettings,
} from '../../adapters/db/post-management-store';
import { randomToken } from '../../domain/admin-post/fingerprint';

/** The channel transport seam (the ONLY artificial piece in tests). */
export interface PublicationChannelTransport {
  sendMessageRich(input: {
    readonly chatId: number | string;
    readonly content: {
      readonly kind: string;
      readonly text: string;
      readonly entities: readonly unknown[];
    };
  }): Promise<{ readonly messageId: number }>;
  /**
   * ADR-0068: the single-photo send (optional — a transport without it
   * keeps the old text-only behavior). The caption is a REQUIRED-kind
   * 'caption' envelope; the photo is a file_id or a bounded https URL.
   * The reply carries the photo's file_id when Telegram returns one.
   */
  sendPhotoRich?: (input: {
    readonly chatId: number | string;
    readonly photo: string;
    readonly caption?: {
      readonly kind: string;
      readonly text: string;
      readonly entities: readonly unknown[];
    };
  }) => Promise<{ readonly messageId: number; readonly photoFileId?: string }>;
  /**
   * ADR-0071: the editorial multi-photo album (optional — a transport
   * without it degrades a multi-photo post to the single-photo path with
   * the FIRST photo, never to a failure). One media group of 2..4 photos;
   * the caption rides the FIRST item only (the client's house invariant);
   * each item's media is a file_id or a bounded https URL, the same
   * reference shape `sendPhotoRich` takes. The reply carries one message
   * per item, IN ORDINAL ORDER, each with the returned file_id when
   * Telegram returns one.
   */
  sendMediaGroupRich?: (input: {
    readonly chatId: number | string;
    readonly items: readonly {
      readonly type: 'photo';
      readonly media: string;
      readonly caption?: {
        readonly kind: string;
        readonly text: string;
        readonly entities: readonly unknown[];
      };
    }[];
  }) => Promise<readonly PublicationSentMediaGroupMessage[]>;
  /**
   * ADR-0072: the generated-image send (optional — a transport without
   * it keeps the old behavior: a no-photo post goes out as text). The
   * photo is fresh BYTES uploaded as multipart; the caption is a
   * REQUIRED-kind 'caption' envelope. The reply carries the photo's
   * file_id when Telegram returns one.
   */
  sendVideoRich?: (input: {
    readonly chatId: number | string;
    readonly video: string;
    readonly caption?: {
      readonly kind: string;
      readonly text: string;
      readonly entities: readonly unknown[];
    };
  }) => Promise<{ readonly messageId: number; readonly videoFileId?: string }>;
  sendPhotoBytesRich?: (input: {
    readonly chatId: number | string;
    readonly photo: { readonly bytes: Uint8Array; readonly contentType: string };
    readonly caption?: {
      readonly kind: string;
      readonly text: string;
      readonly entities: readonly unknown[];
    };
  }) => Promise<{ readonly messageId: number; readonly photoFileId?: string }>;
}

/** ONE message of a media-group reply, IN ORDINAL ORDER (the ADR-0060 seam). */
export interface PublicationSentMediaGroupMessage {
  readonly messageId: number;
  /** The returned file_id when the reply carries one; the ledger never requires it. */
  readonly fileId?: string;
}

/**
 * THE ALBUM WIRING SEAM (ADR-0060): the media-group send the album send
 * path consumes. The input IS the A5 `MediaGroupSendInputV1` contract
 * (items + the fresh-bytes attachments — which the send-time album always
 * leaves EMPTY, the file_id-only rule) extended with the re-derived send
 * identity key (the A4 scaffold consumed at the send boundary). Failures
 * THROW — the album path classifies them through the SAME sop1 classifier
 * as the text path (one honest outcome vocabulary).
 */
export interface PublicationMediaGroupSendInputV1 extends MediaGroupSendInputV1 {
  /** The versioned send identity re-derived from the durable document. */
  readonly sendIdentityKey: string;
}

export interface PublicationMediaGroupTransport {
  sendMediaGroup(
    input: PublicationMediaGroupSendInputV1,
  ): Promise<readonly PublicationSentMediaGroupMessage[]>;
}

export interface StoryLayerContext {
  /** Is the candidate related to the previous send? (durable default: same story). */
  readonly related: boolean;
  /** The explicit story-layer event-driven flag (carried: default false). */
  readonly eventDriven: boolean;
  /** The same-game cooldown context (carried: no durable game-key mapping yet). */
  readonly sameGame: {
    readonly gameKey: string | null;
    readonly lastPublishMs: number | null;
    readonly meaningfulUpdate: boolean;
  } | null;
}

export type PolicyContextResult =
  | { readonly ok: true; readonly context: StoryLayerContext }
  | { readonly ok: false; readonly reason: 'provider_failed' };

/**
 * The story-layer context seam. The SHIPPED default derives `related` from
 * the durable story identity (the candidate's story is the last published
 * story) and defaults the carried inputs conservatively; the carried real
 * provider (the story-layer game keys and event flags) replaces it when the
 * producing pipeline exists.
 */
export interface PublicationPolicyContextProvider {
  buildContext(input: {
    readonly storyId: string;
    readonly nowMs: number;
  }): Promise<PolicyContextResult>;
}

export function createStoriesPolicyContextProvider(
  executor: DbExecutor,
): PublicationPolicyContextProvider {
  return {
    async buildContext(input) {
      try {
        const lastPublished = await executor.first<{
          readonly story_id: string;
        }>({
          sql: `SELECT story_id FROM publications
                WHERE status = 'published' AND published_at IS NOT NULL AND published_at <= ?
                ORDER BY published_at DESC LIMIT 1`,
          params: [input.nowMs],
        });
        return {
          ok: true,
          context: {
            related: lastPublished !== null && lastPublished.story_id === input.storyId,
            eventDriven: false,
            sameGame: null,
          },
        };
      } catch {
        return { ok: false, reason: 'provider_failed' };
      }
    },
  };
}

const RECONCILIATION_LIMIT = 25;
const DEFAULT_SCAN_LIMIT = 10;
const MAX_LAYOUT_HISTORY = 64;
const MAX_CATEGORY_HISTORY = 512;
const MIX_WINDOW_MS = 168 * 3_600_000;
const PUBLISH_LEASE_MS = 60_000;
/**
 * THE IN-FLIGHT SEND LEASE (the independent review d65d811 P1-1 fix): the
 * lease EXTENSION written durably at the send-started marker — far longer
 * than any honest Bot API send, so a healthy in-flight send is never
 * reclaimed mid-flight; a generation that dies inside the window parks in
 * the ambiguous family after the extension expires (bounded recovery),
 * never an auto-resend.
 */
const SEND_IN_FLIGHT_LEASE_MS = 600_000;
const MAX_DESTINATION_LENGTH = 256;

export interface ScanDetail {
  readonly publicationId: string;
  readonly draftId: string;
  readonly outcome:
    | 'sent'
    | 'healed_from_evidence'
    | 'failed_unconfirmed'
    | 'retry_scheduled'
    | 'failed_hold'
    | 'dead_lettered'
    | 'deferred_time'
    | 'deferred_policy'
    | 'decision_only'
    | 'not_claimable'
    | 'fence_rejected'
    | 'policy_input_invalid';
  readonly dueAtMs?: number;
  readonly code?: string;
  readonly priorityClass?: string;
}

export interface SchedulerScanReport {
  readonly scannedAtMs: number;
  readonly gateEnabled: boolean;
  readonly decisionOnly: boolean;
  /**
   * The LOUD misconfiguration family: 'transport_absent' = the send gate
   * enabled without the text transport; 'media_transport_absent' = the gate
   * enabled, the text transport present, but an ALBUM publication is due
   * while the media-group seam is absent. Both write NOTHING.
   */
  readonly misconfigured: false | 'transport_absent' | 'media_transport_absent';
  readonly dueCount: number;
  readonly processed: number;
  readonly reclaimed: number;
  /**
   * The ambiguous in-flight windows parked this scan (the send-started
   * generations whose extended lease expired without a terminal — the
   * `send_may_have_started` family; NEVER auto-resent, healed only by
   * recorded evidence or the human dispositions).
   */
  readonly uncertainParked: number;
  readonly uncertaintyHealed: number;
  readonly details: readonly ScanDetail[];
}

interface DraftRead {
  readonly id: string;
  readonly status: string;
  readonly layout: string;
  readonly document_json: string;
}

function storyLayerOf(
  row: PublicationRow,
  provider: PublicationPolicyContextProvider,
  nowMs: number,
) {
  return provider.buildContext({ storyId: row.story_id, nowMs });
}

/**
 * ADR-0085 — the Bot API client shape the shared publication transport
 * needs: the rich send methods only (structural, so the cron and webhook
 * entrypoints can pass the same client without a concrete import). The
 * media-group items are the CLIENT's own shape (`url` vs `fileId`) —
 * the adapter maps the scheduler's bare `media` string into it.
 */
export interface BotApiRichPublicationClient {
  readonly sendMessageRich: (input: {
    readonly chatId: number | string;
    readonly content: RichTextEnvelope;
  }) => Promise<{ readonly messageId: number }>;
  readonly sendPhotoRich: (input: {
    readonly chatId: number | string;
    readonly photo: string;
    readonly caption?: RichTextEnvelope;
  }) => Promise<{ readonly messageId: number; readonly photoFileId?: string }>;
  readonly sendMediaGroupRich: (input: {
    readonly chatId: number | string;
    readonly items: readonly TelegramMediaGroupItemInput[];
  }) => Promise<readonly PublicationSentMediaGroupMessage[]>;
  readonly sendPhotoBytesRich: (input: {
    readonly chatId: number | string;
    readonly photo: { readonly bytes: Uint8Array; readonly contentType: string };
    readonly caption?: RichTextEnvelope;
  }) => Promise<{ readonly messageId: number; readonly photoFileId?: string }>;
  readonly sendVideoRich?: (input: {
    readonly chatId: number | string;
    readonly video: string;
    readonly caption?: RichTextEnvelope;
  }) => Promise<{ readonly messageId: number; readonly videoFileId?: string }>;
}

/**
 * ADR-0085 — ONE Bot API → publication-transport adapter, shared by the
 * cron tick and the webhook's panel (the READY Send Now path). The cron
 * previously inlined the same ~50 lines; the webhook needs the identical
 * mapping for `publishOne`. The media split (https URL vs bare file_id)
 * is the client's own contract, carried over verbatim from the cron's
 * inline adapter.
 */
export function createBotApiPublicationTransport(
  botApi: BotApiRichPublicationClient,
): PublicationChannelTransport {
  return {
    async sendMessageRich(input) {
      return botApi.sendMessageRich({
        chatId: input.chatId,
        content: input.content as RichTextEnvelope,
      });
    },
    async sendPhotoRich(input) {
      return botApi.sendPhotoRich({
        chatId: input.chatId,
        photo: input.photo,
        caption: input.caption as RichTextEnvelope | undefined,
      });
    },
    async sendMediaGroupRich(input) {
      // The media reference splits the same way the client splits it
      // for sendPhoto (https:// → URL, else file_id); the caption rides
      // the FIRST item only (the client's house invariant — a caption
      // anywhere else fails typed with zero fetch calls).
      const items = input.items.map((item, ordinal) => ({
        type: 'photo' as const,
        ...(item.media.startsWith('https://') ? { url: item.media } : { fileId: item.media }),
        ...(ordinal === 0 && item.caption !== undefined
          ? { caption: item.caption as RichTextEnvelope | undefined }
          : {}),
      }));
      return botApi.sendMediaGroupRich({ chatId: input.chatId, items });
    },
    ...(botApi.sendVideoRich
      ? {
          async sendVideoRich(input: {
            chatId: number | string;
            video: string;
            caption?: { kind: string; text: string; entities: readonly unknown[] };
          }) {
            return botApi.sendVideoRich!({
              chatId: input.chatId,
              video: input.video,
              caption: input.caption as RichTextEnvelope | undefined,
            });
          },
        }
      : {}),
    async sendPhotoBytesRich(input) {
      return botApi.sendPhotoBytesRich({
        chatId: input.chatId,
        photo: input.photo,
        caption: input.caption as RichTextEnvelope | undefined,
      });
    },
  };
}

/** ADR-0085 — the `publishOne` result: the scan detail plus the channel message id. */
export interface PublishOneResult {
  readonly detail: ScanDetail;
  readonly channelMessageId?: number;
}

export function createPublicationScheduler(deps: {
  readonly executor: DbExecutor;
  readonly destination: string;
  readonly transport?: PublicationChannelTransport;
  /**
   * The album send seam (ADR-0060). OPTIONAL so a text-only deployment
   * keeps working, but the pair rule below makes it impossible to hold a
   * send-capable media seam without the ledger it binds to.
   */
  readonly mediaTransport?: PublicationMediaGroupTransport;
  /**
   * The ledger the album binding is verified against — REQUIRED with
   * the media seam. ADR-0068: it ALSO serves the single-photo path
   * (URL-asset insert + file_id save), so it may exist WITHOUT the
   * media seam; the media seam still requires it (pair rule below).
   * ADR-0072: it ALSO serves the generated-image path (generated-asset
   * insert + file_id save).
   */
  readonly mediaAssets?: Pick<
    MediaAssetStore,
    | 'findAssetsByUrls'
    | 'insertUrlAsset'
    | 'insertGeneratedAsset'
    | 'findGeneratedAssetBySourceItem'
    | 'markUploaded'
  >;
  /**
   * ADR-0072 — the image-generation service (OPTIONAL: without it, a
   * no-photo post goes out as text, exactly as before). The service
   * owns its own budget/breaker/books; the scheduler only consumes
   * its typed outcome and never calls a provider itself.
   */
  readonly imageGeneration?: ImageGenerationServicePort;
  /**
   * Slice 6 — the P0 auto-pin seam. OPTIONAL: without it, a sent P0 is
   * never pinned (the panel toggle alone cannot pin). When present, a
   * terminally-sent P0 publication pins its FIRST channel message
   * through this transport + the durable pin ledger, best-effort: a
   * pin failure is logged and the outcome stays `sent` — a pin never
   * fails a publication.
   */
  readonly autoPin?: {
    readonly pin: (input: {
      readonly chatId: number | string;
      readonly messageId: number;
    }) => Promise<boolean>;
  };
  /**
   * ADR-0094 — the Soul-rewrite requirement at the send terminal.
   * OPTIONAL, default off (today's behavior): true while
   * AI_GEMINI_REWRITE_ENABLED is on — a draft whose Soul rewrite has
   * not landed is NEVER sent raw from ANY route (the scheduler is the
   * ONLY sender, so this closes the human-approval path AND a direct
   * D1-written publication row). The auto bridge already guarantees
   * rewritten drafts; this is the backstop for the rest.
   */
  readonly rewriteRequired?: boolean;
  readonly sendGate: { readonly enabled: boolean };
  readonly contextProvider: PublicationPolicyContextProvider;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly scanLimit?: number;
}) {
  const destination = deps.destination;
  if (
    typeof destination !== 'string' ||
    destination.length === 0 ||
    destination.length > MAX_DESTINATION_LENGTH
  ) {
    throw new AppError('config_invalid');
  }
  // THE PAIR RULE (fail-closed): a media-group seam without the ledger it
  // binds to is a construction-time misconfiguration — the wiring can
  // never half-exist. ADR-0068: the ledger MAY exist without the seam
  // (the single-photo path uses the ledger alone); the reverse is still
  // forbidden.
  if (deps.mediaTransport !== undefined && deps.mediaAssets === undefined) {
    throw new AppError('config_invalid');
  }
  const scanLimit = Math.max(1, Math.min(64, Math.floor(deps.scanLimit ?? DEFAULT_SCAN_LIMIT)));

  /**
   * Slice 6 — the P0 auto-pin AFTER a terminal `sent`: the panel toggle
   * is the authority (OFF ⇒ skip silently), the priority class must be
   * P0 (score >= 90), and the pin is best-effort — ANY failure is
   * logged and swallowed, never thrown into the send path (a pin never
   * fails a publication, and a healed/re-sent publication re-pins
   * idempotently through the ledger's already-pinned no-op).
   */
  async function maybeAutoPinP0(input: {
    readonly publicationId: string;
    readonly priority: number;
    readonly messageId: number;
    readonly nowMs: number;
  }): Promise<void> {
    if (deps.autoPin === undefined) {
      return;
    }
    try {
      const classified = classifyPriority(input.priority);
      if (!classified.ok || classified.value.class !== 'P0') {
        return;
      }
      const settings = await readPostManagementSettings(deps.executor);
      if (!settings.autoPinP0Enabled) {
        return;
      }
      const pinned = await deps.autoPin.pin({
        chatId: destination,
        messageId: input.messageId,
      });
      if (!pinned) {
        deps.logger.warn('publication.scheduler.auto_pin_failed');
        return;
      }
      await pinChannelPost(deps.executor, {
        id: `pin:${randomToken()}`,
        channelMessageId: input.messageId,
        postRefType: 'publication',
        postRefId: input.publicationId,
        pinnedBy: 0,
        nowMs: input.nowMs,
      });
    } catch (error) {
      deps.logger.warn('publication.scheduler.auto_pin_failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * THE LEDGER BINDING + THE SEND-TIME RIGHTS GATE (the ADR-0060 binding,
   * extended by the independent review d65d811 P1-3 fix): every plan item
   * must resolve to an UPLOADED ledger asset whose telegram_file_id matches
   * the document AND whose DURABLE rights echo is an affirmative clearance
   * (PUBLICATION_MEDIA_RIGHTS_V1). The rights are re-read from the ledger
   * HERE — at the moment of use and publication: a `blocked` revocation or
   * a never-cleared `unknown` fails closed BEFORE any transport effect (a
   * source being "official" was never, by itself, a republish license —
   * the gate trusts the honest durable echo, never the source's name).
   */
  async function resolveAlbumLedgerBindings(plan: AlbumSendPlanV1): Promise<
    | {
        readonly ok: true;
        readonly bindings: readonly { readonly ordinal: number; readonly mediaAssetId: string }[];
      }
    | {
        readonly ok: false;
        readonly reason: 'ledger_binding_unresolved' | 'media_rights_not_publishable';
      }
  > {
    if (deps.mediaAssets === undefined) {
      // Unreachable on the gate-ON album path (the LOUD per-shape
      // misconfiguration check runs before any claim); typed for safety.
      return { ok: false, reason: 'ledger_binding_unresolved' };
    }
    const assets = await deps.mediaAssets.findAssetsByUrls(
      plan.items.map((item) => item.canonicalUrl),
    );
    const bindings: { readonly ordinal: number; readonly mediaAssetId: string }[] = [];
    for (const item of plan.items) {
      const match = assets.find(
        (asset) =>
          asset.canonicalUrl === item.canonicalUrl &&
          asset.telegramFileId === item.media &&
          asset.status === 'uploaded',
      );
      if (match === undefined) {
        return { ok: false, reason: 'ledger_binding_unresolved' };
      }
      if (!isPublishableRightsStatus(match.rightsStatus)) {
        return { ok: false, reason: 'media_rights_not_publishable' };
      }
      bindings.push({ ordinal: item.ordinal, mediaAssetId: match.id });
    }
    return { ok: true, bindings };
  }

  /**
   * The album binding dead-letter shared by the send and evidence paths —
   * a document the ledger cannot vouch for (or the rights gate refuses)
   * never reaches a transport.
   */
  async function deadLetterAlbumBinding(
    row: PublicationRow,
    generation: number,
    code: 'ledger_binding_unresolved' | 'media_rights_not_publishable',
    nowMs: number,
  ): Promise<ScanDetail> {
    const deadLetter = await markClaimedDeadLetter(deps.executor, {
      publicationId: row.id,
      generation,
      errorCode: code,
      nowMs,
    });
    return deadLetter.kind === 'written'
      ? { publicationId: row.id, draftId: row.draft_id, outcome: 'dead_lettered', code }
      : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
  }

  /** The bounded PK draft read (the shape discriminator's input). */
  async function readDraftOf(draftId: string): Promise<DraftRead | null> {
    return deps.executor.first<DraftRead>({
      sql: `SELECT id, status, layout, document_json FROM drafts WHERE id = ?`,
      params: [draftId],
    });
  }

  /**
   * THE ALBUM EVIDENCE VERDICT (the independent review d65d811 P1-2 fix,
   * DEEPENED by the independent review a279e13 finding 1): the
   * completeness proof is evaluated over the PLAN's ordinal count — a
   * partial witness parks uncertain and NEVER heals, NEVER re-sends — AND
   * the per-ordinal usage bindings must match the plan-resolved assets
   * EXACTLY: a swapped/foreign binding parks `album_usage_mismatch`, the
   * evidence stays intact, nothing is rewritten, nothing is re-sent. The
   * expected bindings come from the SAME ledger resolution the send path
   * uses — so the rights gate re-reads the durable echo HERE, at the
   * verification/heal moment, exactly as it does at the send moment.
   * Returns the action the caller must take.
   */
  async function evaluateAlbumEvidenceAction(
    row: PublicationRow,
    plan: AlbumSendPlanV1,
    messages: readonly { readonly ordinal: number; readonly chat_id: string }[],
    nowMs: number,
  ): Promise<
    | { readonly action: 'heal' }
    | { readonly action: 'park'; readonly code: string }
    | {
        readonly action: 'dead_letter';
        readonly code: 'ledger_binding_unresolved' | 'media_rights_not_publishable';
      }
  > {
    // THE PLAN-RESOLVED EXPECTATION (the a279e13 fix): the bindings the
    // ledger must show are derived from the plan + the ledger AT THIS
    // moment — unresolved provenance or a non-publishable rights echo
    // (blocked/unknown) dead-letters BEFORE any heal, the F3 gate at the
    // verification moment.
    const binding = await resolveAlbumLedgerBindings(plan);
    if (!binding.ok) {
      return { action: 'dead_letter', code: binding.reason };
    }
    const usages = await listPublicationMediaUsages(deps.executor, row.id);
    const verdict = evaluateAlbumDeliveryEvidence({
      expectedOrdinals: plan.items.length,
      destination,
      messages: messages.map((message) => ({ ordinal: message.ordinal, chatId: message.chat_id })),
      boundUsageOrdinals: usages.map((usage) => usage.ordinal),
      boundUsages: usages.map((usage) => ({
        ordinal: usage.ordinal,
        mediaAssetId: usage.media_asset_id,
      })),
      expectedBindings: binding.bindings,
    });
    if (verdict.kind === 'complete') {
      return { action: 'heal' };
    }
    if (verdict.reason === 'usage_binding_mismatch') {
      // The durable usages CONTRADICT the plan (a swap, a foreign asset,
      // a malformed row): the recorded evidence may not match what the
      // channel actually received. Park for the human dispositions — the
      // records AND the wrong bindings stay EXACTLY as recorded (never
      // rewritten into a story), ZERO sends, never auto-resent.
      return { action: 'park', code: 'album_usage_mismatch' };
    }
    if (verdict.reason === 'unbound_usages') {
      // Every ordinal is PROVEN and every bound usage MATCHES the plan —
      // the missing piece is the durable usage binding itself. Reconcile
      // it from the resolved expectation (the honest rebinding); a
      // binding write failure parks uncertain.
      try {
        const written = await recordPublicationMediaUsages(deps.executor, {
          publicationId: row.id,
          usages: binding.bindings,
          nowMs,
        });
        if (written.kind !== 'recorded') {
          return { action: 'park', code: 'usage_record_rejected' };
        }
      } catch {
        return { action: 'park', code: 'usage_record_failed' };
      }
      return { action: 'heal' };
    }
    // A PARTIAL or foreign-destination proof: the ambiguous family — the
    // recorded ordinals may already be in the channel; a re-send would
    // duplicate them. Park for the human dispositions, records intact.
    return { action: 'park', code: 'album_evidence_incomplete' };
  }

  /**
   * ADR-0072 — the EDITORIAL-album evidence verdict: the same
   * completeness proof as the album-document path, but the expectation
   * is RE-DERIVED, not read from a durable document — the editorial
   * photos are re-resolved NOW (same deterministic resolution the send
   * path used: reference items ordered by id, ledger state re-read),
   * and the expected bindings are the resolved asset ids per ordinal.
   * A resolution that no longer yields an album of exactly the recorded
   * message count proves nothing: park, never heal on a changed
   * expectation. (A generated single photo heals through the text
   * branch — one message, one usage — exactly like a source photo.)
   */
  async function evaluateEditorialAlbumEvidenceAction(
    row: PublicationRow,
    messages: readonly { readonly ordinal: number; readonly chat_id: string }[],
    nowMs: number,
  ): Promise<{ readonly action: 'heal' } | { readonly action: 'park'; readonly code: string }> {
    const resolved = await resolveEditorialPhotoAssets({ row, nowMs });
    if (resolved.kind === 'none' || resolved.items.length !== messages.length) {
      return { action: 'park', code: 'album_evidence_incomplete' };
    }
    const usages = await listPublicationMediaUsages(deps.executor, row.id);
    const expectedBindings = resolved.items.map((item, ordinal) => ({
      ordinal,
      mediaAssetId: item.assetId,
    }));
    const verdict = evaluateAlbumDeliveryEvidence({
      expectedOrdinals: resolved.items.length,
      destination,
      messages: messages.map((message) => ({
        ordinal: message.ordinal,
        chatId: message.chat_id,
      })),
      boundUsageOrdinals: usages.map((usage) => usage.ordinal),
      boundUsages: usages.map((usage) => ({
        ordinal: usage.ordinal,
        mediaAssetId: usage.media_asset_id,
      })),
      expectedBindings,
    });
    if (verdict.kind === 'complete') {
      return { action: 'heal' };
    }
    if (verdict.reason === 'usage_binding_mismatch') {
      return { action: 'park', code: 'album_usage_mismatch' };
    }
    if (verdict.reason === 'unbound_usages') {
      // Every ordinal is PROVEN and every bound usage MATCHES — the
      // missing piece is the durable usage binding itself. Reconcile
      // it from the resolved expectation; a binding write failure
      // parks uncertain.
      try {
        const written = await recordPublicationMediaUsages(deps.executor, {
          publicationId: row.id,
          usages: expectedBindings,
          nowMs,
        });
        if (written.kind !== 'recorded') {
          return { action: 'park', code: 'usage_record_rejected' };
        }
      } catch {
        return { action: 'park', code: 'usage_record_failed' };
      }
      return { action: 'heal' };
    }
    return { action: 'park', code: 'album_evidence_incomplete' };
  }

  async function reconcileFailedWithEvidence(nowMs: number): Promise<number> {
    const parked = await listFailedPublications(deps.executor, {
      limit: RECONCILIATION_LIMIT,
    });
    let healed = 0;
    for (const row of parked) {
      const messages = await listPublicationMessages(deps.executor, row.id);
      if (messages.length === 0) {
        continue;
      }
      // THE SHAPE-AWARE HEAL (the d65d811 P1-2 fix): the proof must match
      // the content shape — a text publication proves with its ONE record
      // to THIS destination; an album proves only with EVERY ordinal to
      // THIS destination AND the usages bound (the unbound-usages family
      // reconciles its binding here, then heals). Anything else stays
      // parked for the human dispositions (never auto-resent).
      const draft = await readDraftOf(row.draft_id);
      if (!draft) {
        continue;
      }
      if (discriminateAlbumDocument(draft.document_json) === 'album') {
        const planned = await deriveAlbumSendPlan({
          documentJson: draft.document_json,
          destination,
        });
        if (!planned.ok) {
          continue;
        }
        const action = await evaluateAlbumEvidenceAction(row, planned.plan, messages, nowMs);
        if (action.action !== 'heal') {
          continue;
        }
      } else if (messages.length > 1) {
        // ADR-0072: a text document with several recorded messages may
        // be a completed editorial album — heal only on the full
        // ordinal+usage proof, never on a partial witness.
        const action = await evaluateEditorialAlbumEvidenceAction(row, messages, nowMs);
        if (action.action !== 'heal') {
          continue;
        }
      } else if (messages.length !== 1 || messages[0]!.chat_id !== destination) {
        // ADR-0071: a multi-record ledger may be an editorial album's
        // proof — heal it only on the exact ordinal set + bound usages.
        const albumAction = await evaluateEditorialAlbumEvidence({ row, messages, nowMs });
        if (albumAction.action !== 'heal') {
          continue;
        }
      }
      const outcome = await healFailedToPublished(deps.executor, {
        publicationId: row.id,
        nowMs,
      });
      if (outcome.kind === 'healed') {
        healed += 1;
        deps.logger.info('publication_scheduler.evidence_healed', { publicationId: row.id });
      }
    }
    return healed;
  }

  /**
   * ADR-0076 — the due scan's mix-category pool, computed ONCE per
   * scan from the loaded due rows (one bounded DISTINCT query over
   * their story ids): the category cap can only shape a mix when the
   * pool holds another category. A failure throws — the scan fails
   * closed with zero sends, like an unreadable published history.
   */
  async function duePoolCategories(
    rows: readonly PublicationRow[],
  ): Promise<ReadonlySet<MixCategory>> {
    const storyIds = [...new Set(rows.map((row) => row.story_id))];
    if (storyIds.length === 0) return new Set<MixCategory>();
    const placeholders = storyIds.map(() => '?').join(',');
    const found = await deps.executor.query<{ content_type: string }>({
      sql: `SELECT DISTINCT content_type FROM stories WHERE id IN (${placeholders})`,
      params: storyIds,
    });
    const pool = new Set<MixCategory>();
    for (const entry of found.rows) {
      const mapped = mapContentTypeToMixCategory(entry.content_type);
      if (mapped.ok) pool.add(mapped.category);
    }
    return pool;
  }

  /**
   * ADR-0078 — the due scan's layout pool, computed ONCE per scan from
   * the loaded due rows (one bounded DISTINCT query over their draft
   * ids): the layout run cap can only protect variety when the pool
   * holds another layout. A failure throws — the scan fails closed
   * with zero sends, like an unreadable published history.
   */
  async function duePoolLayouts(rows: readonly PublicationRow[]): Promise<ReadonlySet<string>> {
    const draftIds = [...new Set(rows.map((row) => row.draft_id))];
    if (draftIds.length === 0) return new Set<string>();
    const placeholders = draftIds.map(() => '?').join(',');
    const found = await deps.executor.query<{ layout: string }>({
      sql: `SELECT DISTINCT layout FROM drafts WHERE id IN (${placeholders})`,
      params: draftIds,
    });
    const pool = new Set<string>();
    for (const entry of found.rows) {
      pool.add(entry.layout);
    }
    return pool;
  }

  /**
   * ADR-0079 §3.3/§3.5 — the due scan's story-source map, computed ONCE
   * per scan from the loaded due rows (one bounded query over their story
   * ids, mirroring `duePoolLayouts`): each story's PRIMARY reference
   * source item (first by id — the story's anchor source, the same item
   * the bridge reads) with its source's trust priority, its publication
   * instant, and its negative-cache identity. The map feeds three
   * rules: the send-time freshness gate (published_at), the P1
   * source-priority tiebreak, and the fairness slot (provider). A story
   * with no reference items is ABSENT from the map — the freshness gate
   * skips it (no evidence to judge) and the ordering treats it as
   * lowest priority. A failure throws — the scan fails closed with zero
   * sends, like an unreadable published history.
   */
  interface DueStorySource {
    readonly sourceId: string;
    readonly sourcePriority: number;
    readonly publishedAtMs: number | null;
    readonly sourceItemId: string;
    readonly contentHash: string;
  }

  async function resolveDueStorySources(
    rows: readonly PublicationRow[],
  ): Promise<ReadonlyMap<string, DueStorySource>> {
    const storyIds = [...new Set(rows.map((row) => row.story_id))];
    if (storyIds.length === 0) return new Map<string, DueStorySource>();
    const placeholders = storyIds.map(() => '?').join(',');
    const found = await deps.executor.query<{
      story_id: string;
      source_id: string;
      source_priority: number;
      published_at_ms: number | null;
      source_item_id: string;
      content_hash: string;
    }>({
      sql: `SELECT c.story_id AS story_id, si.source_id AS source_id,
                   s.priority AS source_priority, si.published_at AS published_at_ms,
                   si.id AS source_item_id, si.content_hash AS content_hash
              FROM claims c
              JOIN evidence e ON e.claim_id = c.id
              JOIN source_items si ON si.id = e.source_item_id
              JOIN sources s ON s.id = si.source_id
             WHERE c.story_id IN (${placeholders}) AND c.claim_type = 'source_report'
             ORDER BY c.story_id ASC, si.id ASC`,
      params: storyIds,
    });
    const map = new Map<string, DueStorySource>();
    for (const entry of found.rows) {
      if (map.has(entry.story_id)) continue;
      map.set(entry.story_id, {
        sourceId: entry.source_id,
        sourcePriority: entry.source_priority,
        publishedAtMs: entry.published_at_ms,
        sourceItemId: entry.source_item_id,
        contentHash: entry.content_hash,
      });
    }
    return map;
  }

  /**
   * ADR-0079 §3.5c — the P1 source-priority tiebreak. The store's
   * ORDER BY (priority DESC, created_at ASC) still governs which rows
   * enter the scan window; WITHIN the window, two P1 rows on the same
   * priority score order by their source's trust priority (PS Blog 80
   * above editorial 60), then oldest enqueue (ADR-0105). The tiebreak applies ONLY
   * within P1: the send priority class encodes WHEN a post may send,
   * and copying source priority into other classes' order would demote
   * them by trust instead of by class. A row with no mapped source
   * sorts as the lowest priority (-1). Pure — the window property is
   * documented: a row outside the scan window is reached on a later
   * tick, never reordered into this one.
   */
  function orderDueRowsForTick(
    rows: readonly PublicationRow[],
    sources: ReadonlyMap<string, DueStorySource>,
  ): PublicationRow[] {
    return [...rows].sort((a, b) => {
      // Phase 80: a due owner-scheduled row takes the tick first (cap
      // must not be consumed ahead of the ordered time).
      const aSched = a.id.startsWith('pub:scheduled:');
      const bSched = b.id.startsWith('pub:scheduled:');
      if (aSched !== bSched) return aSched ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      const aClass = classifyPriority(a.priority);
      const bClass = classifyPriority(b.priority);
      if (aClass.ok && bClass.ok && aClass.value.class === 'P1' && bClass.value.class === 'P1') {
        const aSource = sources.get(a.story_id)?.sourcePriority ?? -1;
        const bSource = sources.get(b.story_id)?.sourcePriority ?? -1;
        if (aSource !== bSource) return bSource - aSource;
      }
      if (a.created_at !== b.created_at) return a.created_at - b.created_at; // ADR-0105
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  /**
   * ADR-0079 §3.5a — the fairness slot (cap 1/tick). After the
   * priority-ordered selection, at least one slot goes to the
   * highest-priority due row from a DIFFERENT provider than the rows
   * already selected. The tick sends at most one row in the steady state
   * (the gap floor defers the rest once the first sends), so the slot
   * PROMOTES that row to the front of the processing order: it takes
   * the tick's send and the displaced rows defer on the gap. The
   * promoted provider's due set drains one row per send-tick, so the
   * inversion is bounded by that queue's depth — and a P0 first row is
   * never displaced (breaking news keeps its slot).
   *
   * PRECEDENCE (§3.5a vs §3.5c — the two rules would otherwise fight):
   * the slot rescues a LOWER-class row only. When the best
   * different-provider row is the SAME class as the first row, the
   * tiebreak already orders it fairly (by source priority) and it
   * rotates in on a later tick by the gap — it cannot starve, so no
   * promotion fires and the tiebreak's order stands. Only a row the
   * priority order would starve behind a higher class (the §4 case: a
   * P2 from provider B behind nine P1s from provider A) is promoted.
   * Without this scoping the slot would defeat the tiebreak wherever
   * the top two rows differ in provider — the tiebreak would never
   * change an outcome.
   */
  function applyFairnessSlot(
    rows: readonly PublicationRow[],
    sources: ReadonlyMap<string, DueStorySource>,
  ): PublicationRow[] {
    if (rows.length < 2) return [...rows];
    const first = rows[0]!;
    if (first.id.startsWith('pub:scheduled:')) return [...rows]; // Phase 80
    const firstClass = classifyPriority(first.priority);
    if (!firstClass.ok || firstClass.value.class === 'P0') return [...rows];
    const firstProvider = sources.get(first.story_id)?.sourceId;
    if (firstProvider === undefined) return [...rows];
    const classRank = (priorityClass: string): number => {
      if (priorityClass === 'P0') return 0;
      if (priorityClass === 'P1') return 1;
      if (priorityClass === 'P2') return 2;
      return 3;
    };
    const firstRank = classRank(firstClass.value.class);
    const candidateIndex = rows.findIndex((row, index) => {
      if (index === 0) return false;
      const provider = sources.get(row.story_id)?.sourceId;
      if (provider === undefined || provider === firstProvider) return false;
      // The rescue fires only for a LOWER class (see the precedence
      // note above); a same-class row rotates in by the tiebreak.
      const candidateClass = classifyPriority(row.priority);
      return candidateClass.ok && classRank(candidateClass.value.class) > firstRank;
    });
    if (candidateIndex === -1) return [...rows];
    const candidate = rows[candidateIndex]!;
    return [candidate, ...rows.slice(0, candidateIndex), ...rows.slice(candidateIndex + 1)];
  }

  /**
   * ADR-0079 §3.6c — record one successful channel publication in
   * today's Tehran bucket (the cap's counter). Best-effort and AFTER
   * the delivery proof: a counter failure is logged and never un-sends
   * the post. P0 increments ONLY the bypass counter (never the cap).
   * Deliberately NOT called on the evidence-heal path: a healed row was
   * sent by a crashed generation, and the heal cannot tell whether that
   * generation already counted it — counting there could double-count
   * one post, while missing it under-counts a rare crash by one.
   */
  async function recordPublicationCounted(row: PublicationRow, nowMs: number): Promise<void> {
    try {
      // ADR-0097 §3 — closes the ADR-0084 honest gap (PR #51 counting
      // asymmetry): owner/human rows (approval_mode 'approval') count
      // in the separate owner bucket, never in the counted bucket.
      // Before this, one owner send through the scheduler consumed a
      // counted unit and could push `counted` over the cap, deferring
      // autonomous rows until the reset. Autonomous rows keep the
      // existing rule (P0 increments only the bypass counter).
      if (row.approval_mode !== 'auto' && row.approval_mode !== 'safe_auto') {
        await recordOwnerPublication(deps.executor, { nowMs });
        return;
      }
      const classified = classifyPriority(row.priority);
      await recordPublication(deps.executor, {
        isP0: classified.ok && classified.value.class === 'P0',
        nowMs,
      });
    } catch {
      deps.logger.warn('publication.scheduler.publication_count_failed');
    }
  }

  async function buildPolicyDecision(
    row: PublicationRow,
    draft: DraftRead,
    nowMs: number,
    poolCategories: ReadonlySet<MixCategory>,
    poolLayouts: ReadonlySet<string>,
    tick?: {
      readonly waitingCount: number;
      readonly sourcePublishedAtMs: number | null;
      readonly cache: { history?: Awaited<ReturnType<typeof listRecentPublishedHistory>> };
    },
  ): Promise<
    | {
        readonly ok: true;
        readonly decision: ReturnType<typeof planPublicationTime>;
        readonly priorityClass: string;
      }
    | { readonly ok: false; readonly code: string }
  > {
    const contentRow = await deps.executor.first<{ readonly content_type: string }>({
      sql: `SELECT content_type FROM stories WHERE id = ?`,
      params: [row.story_id],
    });
    if (!contentRow || typeof contentRow.content_type !== 'string') {
      return { ok: false, code: 'policy_input_invalid' };
    }
    const mapped = mapContentTypeToMixCategory(contentRow.content_type);
    if (!mapped.ok) {
      return { ok: false, code: 'unknown_content_type' };
    }
    const layer = await storyLayerOf(row, deps.contextProvider, nowMs);
    if (!layer.ok) {
      return { ok: false, code: 'policy_provider_failed' };
    }
    // ADR-0098: one history read per tick (cleared after a send), not per row.
    const history =
      tick?.cache.history ??
      (await listRecentPublishedHistory(deps.executor, {
        nowMs,
        limit: MAX_CATEGORY_HISTORY,
      }));
    if (tick) tick.cache.history = history;
    const trail = history.slice(-MAX_LAYOUT_HISTORY);
    const recentLayouts = trail.map((entry) => entry.layout);
    const recentCategories: { readonly category: MixCategory; readonly atMs: number }[] = [];
    for (const entry of history) {
      if (entry.publishedAtMs < nowMs - MIX_WINDOW_MS) {
        continue;
      }
      const entryMapped = mapContentTypeToMixCategory(entry.contentType);
      if (entryMapped.ok) {
        recentCategories.push({ category: entryMapped.category, atMs: entry.publishedAtMs });
      }
      // A history row of an unknown future content type is skipped: the
      // trail stays usable; the candidate's own unknown type fails loud.
    }
    const lastEntry = trail.length > 0 ? trail[trail.length - 1] : undefined;
    let previousSend: {
      readonly atMs: number;
      readonly related: boolean;
      readonly priorityClass: PublicationPriorityClass;
    } | null = null;
    if (lastEntry) {
      const classified = classifyPriority(lastEntry.priority);
      if (classified.ok) {
        previousSend = {
          atMs: lastEntry.publishedAtMs,
          related: layer.context.related,
          priorityClass: classified.value.class,
        };
      }
    }
    const jitter = scanJitterForCandidate({
      candidateId: row.id,
      priorityScore: row.priority,
      hasPreviousSend: previousSend !== null,
      related: layer.context.related,
    });
    if (!jitter.ok) {
      return { ok: false, code: 'invalid_score' };
    }
    const decision = planPublicationTime({
      schemaVersion: 1,
      nowMs,
      category: mapped.category,
      candidateLayout: draft.layout,
      priorityScore: row.priority,
      jitterMs: jitter.jitterMs,
      // Slice 9: the P1 latency runs from the publication's enqueue
      // instant (row.created_at), a FIXED past event — never from the
      // scan instant, which would re-apply the latency on every scan and
      // make a P1 row undeferrable-forever (each scan deferred it to
      // now + jitter again while the stored scheduled_at went unread).
      latencyAnchorMs: row.created_at,
      previousSend,
      recentLayouts,
      recentCategories,
      sameGame: layer.context.sameGame,
      eventDriven: layer.context.eventDriven,
      // ADR-0076 — the pool holds an alternative for this row iff it
      // contains a mix category OTHER than the row's own.
      alternativeCategoryAvailable: [...poolCategories].some(
        (poolCategory) => poolCategory !== mapped.category,
      ),
      // ADR-0078 — the pool holds an alternative for this row iff it
      // contains a layout OTHER than the row's own.
      alternativeLayoutAvailable: [...poolLayouts].some(
        (poolLayout) => poolLayout !== draft.layout,
      ),
      waitingCount: tick?.waitingCount ?? 0,
      sourcePublishedAtMs: tick?.sourcePublishedAtMs ?? null,
    });
    return { ok: true, decision, priorityClass: jitter.priorityClass };
  }

  /**
   * ADR-0068 + ADR-0071 — the editorial photo resolution (the photos are
   * resolved BEFORE the send-started marker, so every failure here
   * degrades to the text send with the row still claimable):
   *   draft → story → up to EDITORIAL_ALBUM_MAX_PHOTOS reference source
   *   items → each stored `raw_json.imageUrls` (Order 6: ALL of one
   *   item's article-page photos, distinct URLs, source order — a
   *   story whose source article has several photos carries them all)
   *   → per URL the `media_assets` row by canonical URL (an
   *   uploaded row reuses its file_id; a validated row sends by URL; no
   *   row → one URL asset is inserted, validated /
   *   attribution_required) → the send-time rights gate → the caption
   *   from `renderEditorialPostCaption` (ADR-0071: the SAME v3 form as
   *   the text render, deterministically TRIMMED to the 1024-unit
   *   caption cap — an over-long caption NO LONGER degrades to text;
   *   the photo is kept and the trim is logged).
   * One usable photo → the single-photo plan (ADR-0068, unchanged).
   * Two or more → ONE media-group album (the caption rides the FIRST
   * photo only) — unless the transport has no media-group seam, in
   * which case the album degrades to the single-photo plan with the
   * FIRST photo (logged, never a failure). A URL that fails its own
   * resolution (rights, ledger) is SKIPPED fail-soft — it never kills
   * the usable photos; only when NO URL resolves does the plan degrade
   * to text, with the FIRST failure's reason. ADR-0072 extends it: a
   * `none` plan with reason `photo_no_image` / `photo_no_source_item`
   * (no source photo exists at all) lets the caller try the
   * generated-image path — a refused/unusable real photo is never
   * replaced by a generated one. A missing seam, a missing image, an
   * unusable ledger row, or a refused rights echo all degrade to text
   * — never a dead-letter, never a throw: the photos are an
   * enhancement, the post is the requirement.
   */
  /** The owner-ordered editorial album bound (2026-11-22): at most 4 source photos in one media group. */
  const EDITORIAL_ALBUM_MAX_PHOTOS = 4;

  type EditorialPhotoItem = {
    /** The Telegram reference: a file_id or a bounded https URL. */
    readonly photo: string;
    readonly assetId: string;
    /** True when the send rides the URL (a file_id is saved after). */
    readonly sentByUrl: boolean;
  };

  type EditorialPhotoPlan =
    | { readonly kind: 'none'; readonly reason: string }
    | {
        readonly kind: 'photo';
        readonly photo: string;
        readonly caption: RichTextEnvelope;
        readonly assetId: string;
        /** True when the send rides the URL (a file_id is saved after). */
        readonly sentByUrl: boolean;
      }
    | {
        readonly kind: 'video';
        readonly photo: string;
        readonly caption: RichTextEnvelope;
        readonly assetId: string;
        readonly sentByUrl: boolean;
      }
    | {
        readonly kind: 'album';
        readonly items: readonly EditorialPhotoItem[];
        readonly caption: RichTextEnvelope;
      }
    | {
        readonly kind: 'generated';
        readonly bytes: Uint8Array;
        readonly contentType: string;
        readonly caption: RichTextEnvelope;
        readonly assetId: string;
        /**
         * Always true: the send rides fresh bytes, never a file_id —
         * so the returned file_id is saved after (same transition as
         * a URL send).
         */
        readonly sentByUrl: true;
      };

  /**
   * Resolve ONE source image URL to a sendable ledger asset (the
   * ADR-0068 per-URL logic, factored out for the multi-photo path):
   * uploaded-with-file_id wins, validated rides by URL, no row inserts
   * one URL asset. Returns the asset or the typed refusal reason.
   */
  async function resolveOneEditorialPhotoAsset(input: {
    readonly imageUrl: string;
    readonly sourceItemId: string;
    readonly nowMs: number;
    readonly type?: 'photo' | 'video';
  }): Promise<
    | { readonly ok: true; readonly item: EditorialPhotoItem }
    | { readonly ok: false; readonly reason: string }
  > {
    const assets = await deps.mediaAssets!.findAssetsByUrls([input.imageUrl]);
    const candidates = assets.filter(
      (asset) => asset.canonicalUrl === input.imageUrl && asset.type === (input.type ?? 'photo'),
    );
    const usable = candidates.filter(
      (asset) =>
        isPublishableRightsStatus(asset.rightsStatus) &&
        ((asset.status === 'uploaded' && asset.telegramFileId !== undefined) ||
          asset.status === 'validated'),
    );
    let asset =
      usable.find((candidate) => candidate.status === 'uploaded') ??
      usable.find((candidate) => candidate.status === 'validated');
    if (asset === undefined) {
      if (candidates.some((candidate) => !isPublishableRightsStatus(candidate.rightsStatus))) {
        return { ok: false, reason: 'photo_rights_not_publishable' };
      }
      if (candidates.length > 0) {
        // A ledger row owns this URL in another lifecycle (e.g. an
        // R2-staged candidate) — the photo path never forks it.
        return { ok: false, reason: 'photo_ledger_row_unusable' };
      }
      const created = await deps.mediaAssets!.insertUrlAsset({
        id: `mda:${randomToken()}`,
        type: input.type ?? 'photo',
        canonicalUrl: input.imageUrl,
        sourceItemId: input.sourceItemId,
        rightsStatus: 'attribution_required',
        attribution: imageUrlHost(input.imageUrl) ?? undefined,
        createdAt: input.nowMs,
        updatedAt: input.nowMs,
      });
      if (!created.ok) {
        return { ok: false, reason: 'photo_ledger_write_failed' };
      }
      const reRead = await deps.mediaAssets!.findAssetsByUrls([input.imageUrl]);
      asset = reRead.find(
        (candidate) =>
          candidate.canonicalUrl === input.imageUrl &&
          isPublishableRightsStatus(candidate.rightsStatus) &&
          candidate.status === 'validated',
      );
      if (asset === undefined) {
        return { ok: false, reason: 'photo_ledger_write_failed' };
      }
    }
    const sentByUrl = asset.telegramFileId === undefined;
    return {
      ok: true,
      item: {
        photo: asset.telegramFileId ?? input.imageUrl,
        assetId: asset.id,
        sentByUrl,
      },
    };
  }

  /**
   * Order 6 — ONE story's photo candidates, shared by the send path
   * and the evidence path (they MUST agree, or a multi-photo album
   * could send but never heal): every distinct image URL of every
   * reference item, in reference-item order then stored order — one
   * item contributes ALL of its article-page photos, not just its
   * first. The album cap (POST_ALBUM_MAX_ITEMS) is applied by the
   * callers over USABLE photos, never here: a rights-blocked URL is
   * skipped, never counted, so a later usable photo still makes the
   * album. A URL's `sourceItemId` is its FIRST contributing item (the
   * ledger row the send-time insert binds to).
   */
  interface EditorialPhotoCandidate {
    readonly url: string;
    readonly sourceItemId: string;
  }

  async function collectEditorialPhotoCandidates(
    sourceItems: readonly { readonly id: string }[],
  ): Promise<readonly EditorialPhotoCandidate[]> {
    const all: EditorialPhotoCandidate[] = [];
    for (const sourceItem of sourceItems) {
      const rawJson = await findSourceItemRawJson(deps.executor, sourceItem.id);
      if (rawJson === null) continue;
      for (const url of extractImageUrlsFromRawJson(rawJson))
        all.push({ url, sourceItemId: sourceItem.id });
    }
    // Phase 70: normalized + file-name dedup ACROSS items too (was exact).
    const keep = new Set(
      dedupeImageUrls(
        all.map((c) => c.url),
        Number.MAX_SAFE_INTEGER,
      ),
    );
    const seen = new Set<string>();
    return all.filter((c) => keep.has(c.url) && !seen.has(c.url) && seen.add(c.url));
  }

  /**
   * Resolve the story's source photos (no caption — the evidence path
   * reuses this): up to POST_ALBUM_MAX_ITEMS items, in reference-item
   * order. A refused/unusable item is SKIPPED with a debug log (the
   * rest of the album still sends); the `none` reason names the
   * first failure class seen when nothing usable remains.
   */
  async function resolveEditorialPhotoAssets(input: {
    readonly row: PublicationRow;
    readonly nowMs: number;
  }): Promise<
    | { readonly kind: 'items'; readonly items: readonly EditorialPhotoItem[] }
    | { readonly kind: 'none'; readonly reason: string }
  > {
    // The resolution needs the LEDGER only — which transport seam the
    // plan rides (single photo / album / generated) is the caller's
    // decision; a missing seam degrades there, never here.
    if (deps.mediaAssets === undefined) {
      return { kind: 'none', reason: 'photo_seam_absent' };
    }
    try {
      const sourceItems = await findStoryReferenceItems(
        deps.executor,
        input.row.story_id,
        POST_ALBUM_MAX_ITEMS,
      );
      if (sourceItems.length === 0) {
        return { kind: 'none', reason: 'photo_no_source_item' };
      }
      // Order 6 — the candidates are ALL distinct URLs of ALL
      // reference items (one item, several photos); the album stops
      // at POST_ALBUM_MAX_ITEMS USABLE photos, so a refused URL
      // never consumes a slot a later usable photo could take.
      const candidates = await collectEditorialPhotoCandidates(sourceItems);
      const items: EditorialPhotoItem[] = [];
      let firstReason: string | null = null;
      for (const candidate of candidates) {
        if (items.length >= POST_ALBUM_MAX_ITEMS) break;
        const resolved = await resolveOneEditorialPhotoAsset({
          imageUrl: candidate.url,
          sourceItemId: candidate.sourceItemId,
          nowMs: input.nowMs,
        });
        if (!resolved.ok) {
          if (firstReason === null) {
            firstReason = resolved.reason;
          }
          deps.logger.debug('publication.scheduler.photo_item_skipped', {
            reason: resolved.reason,
          });
          continue;
        }
        items.push(resolved.item);
      }
      if (items.length > 0) {
        return { kind: 'items', items };
      }
      if (candidates.length === 0) {
        return { kind: 'none', reason: 'photo_no_image' };
      }
      return { kind: 'none', reason: firstReason ?? 'photo_ledger_row_unusable' };
    } catch {
      // A D1 failure degrades to text — the publication must never
      // fail because its photo lookup did.
      return { kind: 'none', reason: 'photo_resolution_failed' };
    }
  }
  async function resolveEditorialPhoto(input: {
    readonly row: PublicationRow;
    readonly documentJson: string;
    readonly nowMs: number;
  }): Promise<EditorialPhotoPlan> {
    // Phase 70/84 send boundary: a trailer subject needs a direct MP4
    // or the source article's own YouTube link (document link
    // cross-checked against the item's raw_json — model prose or a
    // foreign document value never qualifies). A PlayStation gameplay
    // loop never satisfies it; unlabelled, it may still carry a post
    // that has no album (under two source photos).
    if (deps.mediaAssets !== undefined) {
      try {
        const refs = await findStoryReferenceItems(
          deps.executor,
          input.row.story_id,
          POST_ALBUM_MAX_ITEMS,
        );
        const trailer = refs.some(
          (r) =>
            requiresVideoFromRawJson(r.raw_json) ??
            classifyEditorial({
              title: r.title,
              canonicalUrl: r.canonical_url,
              categories: categoriesFromRawJson(r.raw_json),
            }).requiresVideo,
        );
        const videoPlan = async (
          ref: (typeof refs)[number],
          url: string,
        ): Promise<EditorialPhotoPlan | null> => {
          if (deps.transport?.sendVideoRich === undefined) return null;
          const asset = await resolveOneEditorialPhotoAsset({
            imageUrl: url,
            sourceItemId: ref.id,
            nowMs: input.nowMs,
            type: 'video',
          });
          const cap = renderEditorialPostCaption(input.documentJson);
          return asset.ok && cap.ok
            ? {
                kind: 'video',
                photo: asset.item.photo,
                caption: cap.envelope,
                assetId: asset.item.assetId,
                sentByUrl: asset.item.sentByUrl,
              }
            : null;
        };
        const direct = refs.find(
          (r) => !isPlayStationBlogUrl(r.canonical_url) && extractVideoUrlFromRawJson(r.raw_json),
        );
        const docLink = trailerLinkFromDocumentJson(input.documentJson);
        const linked =
          docLink !== null &&
          refs.some((r) => extractTrailerLinkFromRawJson(r.raw_json) === docLink);
        if (trailer && direct) {
          const plan = await videoPlan(direct, extractVideoUrlFromRawJson(direct.raw_json)!);
          if (plan) return plan;
          if (!linked) return { kind: 'none', reason: 'trailer_video_missing' };
        } else if (trailer && !linked) {
          return { kind: 'none', reason: 'trailer_video_missing' };
        }
        const loopRef = refs.find(
          (r) =>
            extractAnimationUrlFromRawJson(r.raw_json) ??
            (isPlayStationBlogUrl(r.canonical_url) ? extractVideoUrlFromRawJson(r.raw_json) : null),
        );
        const photoCount = dedupeImageUrls(
          refs.flatMap((r) => extractImageUrlsFromRawJson(r.raw_json)),
          Number.MAX_SAFE_INTEGER,
        ).length;
        if (loopRef && photoCount < 2) {
          const plan = await videoPlan(
            loopRef,
            (extractAnimationUrlFromRawJson(loopRef.raw_json) ??
              extractVideoUrlFromRawJson(loopRef.raw_json))!,
          );
          if (plan) return plan;
        }
      } catch {
        return { kind: 'none', reason: 'photo_resolution_failed' };
      }
    }
    const resolved = await resolveEditorialPhotoAssets(input);
    if (resolved.kind === 'none') {
      return resolved;
    }
    try {
      // ADR-0071: the caption is the SAME v3 form, trimmed to the
      // 1024-unit cap by the caption render — an over-long caption keeps
      // the photo (trimmed, logged) instead of degrading to text. The
      // failure here is near-unreachable (the text render already
      // proved the same document) but stays a typed text fallback.
      const captionRender = renderEditorialPostCaption(input.documentJson);
      if (!captionRender.ok) {
        return { kind: 'none', reason: 'photo_caption_invalid' };
      }
      if (captionRender.trimmed) {
        deps.logger.debug('publication.scheduler.caption_trimmed', {
          reason: 'caption_over_1024_units',
        });
      }
      // The resolver already collected the usable items (distinct URLs,
      // source order, at most POST_ALBUM_MAX_ITEMS); the plan is the
      // same photo/album shape the inline resolver built.
      const items = resolved.items;
      if (items.length === 1) {
        const item = items[0]!;
        return {
          kind: 'photo',
          photo: item.photo,
          caption: captionRender.envelope,
          assetId: item.assetId,
          sentByUrl: item.sentByUrl,
        };
      }
      if (deps.transport?.sendMediaGroupRich === undefined) {
        // No media-group seam: the album degrades to the single-photo
        // plan with the FIRST photo — the post still carries a photo.
        deps.logger.debug('publication.scheduler.photo_album_degraded', {
          reason: 'media_group_seam_absent',
        });
        const item = items[0]!;
        return {
          kind: 'photo',
          photo: item.photo,
          caption: captionRender.envelope,
          assetId: item.assetId,
          sentByUrl: item.sentByUrl,
        };
      }
      return { kind: 'album', items, caption: captionRender.envelope };
    } catch {
      // A D1 failure degrades to text — the publication must never
      // fail because its photo lookup did.
      return { kind: 'none', reason: 'photo_resolution_failed' };
    }
  }

  /**
   * The READ-ONLY editorial album re-derivation (the evidence path):
   * the same URL collection + the same usable-asset predicate as the
   * send path, but WITHOUT inserting URL assets — a heal-time write
   * would invent provenance. An unresolvable URL (a missing ledger row,
   * a non-publishable rights echo) makes the proof underivable, never
   * a guess: the caller parks.
   */
  async function resolveEditorialAlbumBindings(input: {
    readonly row: PublicationRow;
  }): Promise<
    | { readonly ok: true; readonly items: readonly EditorialPhotoItem[] }
    | { readonly ok: false; readonly reason: string }
  > {
    if (deps.mediaAssets === undefined) {
      return { ok: false, reason: 'photo_seam_absent' };
    }
    const sourceItems = await findStoryReferenceItems(
      deps.executor,
      input.row.story_id,
      EDITORIAL_ALBUM_MAX_PHOTOS,
    );
    // Order 6 — the SAME candidate list the send path uses (all
    // distinct URLs of all reference items, one item contributing
    // several photos), so the re-derived album is the album the send
    // path would build from the ledger as it stands now.
    const candidates = await collectEditorialPhotoCandidates(sourceItems);
    if (candidates.length === 0) {
      return { ok: false, reason: 'photo_no_image' };
    }
    const assets = await deps.mediaAssets.findAssetsByUrls(
      candidates.map((candidate) => candidate.url),
    );
    const items: EditorialPhotoItem[] = [];
    for (const candidate of candidates) {
      if (items.length >= EDITORIAL_ALBUM_MAX_PHOTOS) break;
      const imageUrl = candidate.url;
      const usable = assets.filter(
        (asset) =>
          asset.canonicalUrl === imageUrl &&
          isPublishableRightsStatus(asset.rightsStatus) &&
          ((asset.status === 'uploaded' && asset.telegramFileId !== undefined) ||
            asset.status === 'validated'),
      );
      const asset =
        usable.find((candidateAsset) => candidateAsset.status === 'uploaded') ??
        usable.find((candidateAsset) => candidateAsset.status === 'validated');
      if (asset === undefined) {
        // A URL the send path SKIPPED (no ledger row, a revoked
        // rights echo) is skipped here too — the proof re-derives
        // the first usable photos in order, exactly as the send
        // path resolves them. Only when NOTHING usable remains is
        // the proof underivable.
        continue;
      }
      items.push({
        photo: asset.telegramFileId ?? imageUrl,
        assetId: asset.id,
        sentByUrl: asset.telegramFileId === undefined,
      });
    }
    if (items.length === 0) {
      return { ok: false, reason: 'album_evidence_underivable' };
    }
    return { ok: true, items };
  }

  /**
   * THE EDITORIAL ALBUM EVIDENCE VERDICT (ADR-0071 — the d65d811 P1-2
   * shape-aware proof, applied to the editorial album): a media-group
   * send is ONE Telegram acceptance, so the proof is the EXACT ordinal
   * set {0..N-1} over the re-derived album size N, all to THIS
   * destination, AND the per-ordinal usage bindings matching the
   * re-derived assets EXACTLY. A partial witness parks uncertain (the
   * recorded ordinals may already be in the channel — a re-send would
   * duplicate them); a swapped/foreign binding parks `album_usage_
   * mismatch`; the unbound-usages family reconciles its binding here,
   * then heals. A ledger that is NOT an album's proof at all (a single
   * ordinal-0 record, a foreign record) is `not_album` — the caller's
   * existing single-record / anomalous-shape handling decides.
   * The re-derivation is deterministic (source order + ledger rows),
   * so a drift between the send-time album and now (a late-arriving
   * source item, a revoked rights echo) parks conservatively for the
   * human dispositions — never a heal on a guess.
   */
  async function evaluateEditorialAlbumEvidence(input: {
    readonly row: PublicationRow;
    readonly messages: readonly { readonly ordinal: number; readonly chat_id: string }[];
    readonly nowMs: number;
  }): Promise<
    | { readonly action: 'heal' }
    | { readonly action: 'park'; readonly code: string }
    | { readonly action: 'not_album' }
  > {
    const looksAlbum =
      input.messages.length > 1 || input.messages.some((message) => message.ordinal > 0);
    if (!looksAlbum) {
      return { action: 'not_album' };
    }
    const bindings = await resolveEditorialAlbumBindings({ row: input.row });
    if (!bindings.ok || bindings.items.length < 2) {
      // The story no longer resolves to an album — the recorded set
      // cannot be the album this proof needs.
      return { action: 'park', code: 'album_evidence_incomplete' };
    }
    const expectedBindings = bindings.items.map((item, ordinal) => ({
      ordinal,
      mediaAssetId: item.assetId,
    }));
    const usages = await listPublicationMediaUsages(deps.executor, input.row.id);
    const verdict = evaluateAlbumDeliveryEvidence({
      expectedOrdinals: bindings.items.length,
      destination,
      messages: input.messages.map((message) => ({
        ordinal: message.ordinal,
        chatId: message.chat_id,
      })),
      boundUsageOrdinals: usages.map((usage) => usage.ordinal),
      boundUsages: usages.map((usage) => ({
        ordinal: usage.ordinal,
        mediaAssetId: usage.media_asset_id,
      })),
      expectedBindings,
    });
    if (verdict.kind === 'complete') {
      return { action: 'heal' };
    }
    if (verdict.reason === 'usage_binding_mismatch') {
      // The durable usages CONTRADICT the re-derived album (a swap, a
      // foreign asset): the recorded evidence may not match what the
      // channel actually received. Park for the human dispositions —
      // the records AND the wrong bindings stay EXACTLY as recorded
      // (never rewritten), ZERO sends, never auto-resent.
      return { action: 'park', code: 'album_usage_mismatch' };
    }
    if (verdict.reason === 'unbound_usages') {
      // Every ordinal is PROVEN and every bound usage MATCHES the
      // re-derived album — the missing piece is the durable usage
      // binding itself. Reconcile it from the resolved expectation
      // (the honest rebinding); a binding write failure parks
      // uncertain.
      try {
        const written = await recordPublicationMediaUsages(deps.executor, {
          publicationId: input.row.id,
          usages: expectedBindings,
          nowMs: input.nowMs,
        });
        if (written.kind !== 'recorded') {
          return { action: 'park', code: 'usage_record_rejected' };
        }
      } catch {
        return { action: 'park', code: 'usage_record_failed' };
      }
      return { action: 'heal' };
    }
    return { action: 'park', code: 'album_evidence_incomplete' };
  }

  /**
   * THE EDITORIAL ALBUM SEND (ADR-0071): one media group of 2..4 photos,
   * the v3 caption on the FIRST photo only, mirroring the durable-album
   * path's (ADR-0060) discipline:
   *  - the response shape gate runs BEFORE any ledger write (the A2
   *    lesson): one message per item, in ordinal order, each id usable;
   *  - the delivery records land per ordinal with the FULL-text hash on
   *    ordinal 0 ONLY (ADR-0071: the ledger hash stays the full-text
   *    hash — the correction engine re-renders the stored document and
   *    compares against it); a rejected record parks the row uncertain
   *    — never a claimed published, never a re-send;
   *  - a URL send's returned file_id is saved best-effort (a ledger
   *    failure here never un-sends the post);
   *  - the usage binding lands AFTER the delivery proof and BEFORE the
   *    terminal: a failure parks uncertain and the NEXT scan's evidence
   *    check heals from the recorded messages (the binding can never
   *    orphan a proof);
   *  - transport failures classify through the SAME sop1 classifier as
   *    the text path (429 retryable with the 60s floor, 4xx hold, the
   *    rest uncertain and never auto-resent).
   * The media-group call is ONE Telegram acceptance — the evidence check
   * heals from the exact ordinal set (see evaluateEditorialAlbumEvidence).
   */
  async function sendEditorialAlbum(input: {
    readonly row: PublicationRow;
    readonly generation: number;
    readonly album: Extract<EditorialPhotoPlan, { readonly kind: 'album' }>;
    readonly textHash: string;
    readonly nowMs: number;
  }): Promise<ScanDetail> {
    const { row, generation, album, textHash, nowMs } = input;
    if (deps.transport?.sendMediaGroupRich === undefined) {
      // Unreachable: the resolver only plans an album when the seam
      // exists. The typed guard keeps the send honest under any cast.
      throw new AppError('config_invalid');
    }
    let sentMessages: readonly PublicationSentMediaGroupMessage[];
    try {
      sentMessages = await deps.transport.sendMediaGroupRich({
        chatId: destination,
        items: album.items.map((item, ordinal) => ({
          type: 'photo' as const,
          media: item.photo,
          ...(ordinal === 0 ? { caption: album.caption } : {}),
        })),
      });
    } catch (error) {
      const outcome = classifySendOutcome(error);
      if (outcome.kind === 'uncertain') {
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: outcome.code,
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: outcome.code,
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      if (outcome.retryable) {
        const retryPlan = planRetryAfterProvedFailure({
          attempts: generation,
          maxAttempts: row.max_attempts,
          retryAfterMs: outcome.retryAfterMs,
          nowMs,
        });
        if (retryPlan.ok && retryPlan.action === 'retry_wait') {
          const marked = await markClaimedRetryWait(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: outcome.code,
            runAfterMs: retryPlan.runAfterMs,
            nowMs,
          });
          return marked.kind === 'written'
            ? {
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'retry_scheduled',
                code: outcome.code,
              }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
        }
        const deadLetter = await markClaimedDeadLetter(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'attempt_budget_spent',
          nowMs,
        });
        return deadLetter.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'dead_lettered',
              code: 'attempt_budget_spent',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      // Phase 70: proved non-delivery bad_request (one invalid photo can
      // kill a group) -> try each photo alone; uncertain stops at once.
      if (outcome.code.startsWith('telegram_bad_request') && deps.transport.sendPhotoRich) {
        for (const item of album.items) {
          try {
            const one = await deps.transport.sendPhotoRich({
              chatId: destination,
              photo: item.photo,
              caption: album.caption,
            });
            if (!Number.isInteger(one.messageId) || one.messageId <= 0) break;
            const rec = await recordPublicationMessage(deps.executor, {
              publicationId: row.id,
              chatId: destination,
              messageId: one.messageId,
              textHash,
              nowMs,
              ordinal: 0,
            });
            if (rec.kind === 'duplicate_message') break;
            try {
              if (item.sentByUrl && one.photoFileId)
                await deps.mediaAssets?.markUploaded(item.assetId, one.photoFileId, nowMs);
              await recordPublicationMediaUsages(deps.executor, {
                publicationId: row.id,
                usages: [{ ordinal: 0, mediaAssetId: item.assetId }],
                nowMs,
              });
            } catch {
              deps.logger.warn('publication.scheduler.photo_ledger_save_failed');
            }
            const term = await markClaimedPublished(deps.executor, {
              publicationId: row.id,
              generation,
              nowMs,
            });
            if (term.kind === 'written') await recordPublicationCounted(row, nowMs);
            return term.kind === 'written'
              ? { publicationId: row.id, draftId: row.draft_id, outcome: 'sent' }
              : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
          } catch (e) {
            const o = classifySendOutcome(e);
            if (o.kind === 'uncertain') {
              const m = await markClaimedUncertain(deps.executor, {
                publicationId: row.id,
                generation,
                errorCode: o.code,
                nowMs,
              });
              return m.kind === 'written'
                ? {
                    publicationId: row.id,
                    draftId: row.draft_id,
                    outcome: 'failed_unconfirmed',
                    code: o.code,
                  }
                : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
            }
            if (!o.code.startsWith('telegram_bad_request')) break;
          }
        }
      }
      const marked = await markClaimedFailed(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: outcome.code,
        nowMs,
      });
      return marked.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'failed_hold',
            code: outcome.code,
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // THE RESPONSE SHAPE GATE — before ANY ledger write (the A2 lesson).
    const shapeValid =
      Array.isArray(sentMessages) &&
      sentMessages.length === album.items.length &&
      sentMessages.every(
        (message) => Number.isInteger(message?.messageId) && message.messageId > 0,
      );
    if (!shapeValid) {
      const marked = await markClaimedUncertain(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'response_media_group_shape_invalid',
        nowMs,
      });
      return marked.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'failed_unconfirmed',
            code: 'response_media_group_shape_invalid',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // THE PER-ORDINAL DELIVERY RECORDS — the at-most-once ledger.
    for (let ordinal = 0; ordinal < sentMessages.length; ordinal += 1) {
      const message = sentMessages[ordinal]!;
      const recorded = await recordPublicationMessage(deps.executor, {
        publicationId: row.id,
        chatId: destination,
        messageId: message.messageId,
        textHash: ordinal === 0 ? textHash : null,
        nowMs,
        ordinal,
      });
      if (recorded.kind === 'duplicate_message') {
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'delivery_record_rejected',
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: 'delivery_record_rejected',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
    }
    // A URL send's returned file_id is saved for reuse (best-effort: a
    // ledger failure here never un-sends the post).
    try {
      if (deps.mediaAssets !== undefined) {
        for (let ordinal = 0; ordinal < sentMessages.length; ordinal += 1) {
          const item = album.items[ordinal]!;
          const message = sentMessages[ordinal]!;
          if (item.sentByUrl && message.fileId !== undefined) {
            await deps.mediaAssets.markUploaded(item.assetId, message.fileId, nowMs);
          }
        }
      }
    } catch {
      deps.logger.warn('publication.scheduler.photo_ledger_save_failed');
    }
    // THE USAGE BINDING — after the delivery proof, before the terminal;
    // a failure parks the row uncertain and the NEXT scan's evidence
    // check heals from the recorded messages.
    try {
      const usages = await recordPublicationMediaUsages(deps.executor, {
        publicationId: row.id,
        usages: album.items.map((item, ordinal) => ({
          ordinal,
          mediaAssetId: item.assetId,
        })),
        nowMs,
      });
      if (usages.kind === 'duplicate_usage') {
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'usage_record_rejected',
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: 'usage_record_rejected',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
    } catch {
      const marked = await markClaimedUncertain(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'usage_record_failed',
        nowMs,
      });
      return marked.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'failed_unconfirmed',
            code: 'usage_record_failed',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // THE TERMINAL — fenced by the claim's attempts generation.
    const terminal = await markClaimedPublished(deps.executor, {
      publicationId: row.id,
      generation,
      nowMs,
    });
    if (terminal.kind === 'written') {
      // ADR-0079 §3.6c — the delivery proof lands here: count the
      // publication in today's Tehran bucket (the daily cap's counter).
      // Best-effort, like the pin below.
      await recordPublicationCounted(row, nowMs);
      // Slice 6 — a terminally-sent P0 album pins its FIRST message
      // (toggle-gated, best-effort: never fails the publication).
      const firstMessage = sentMessages[0];
      if (firstMessage !== undefined) {
        await maybeAutoPinP0({
          publicationId: row.id,
          priority: row.priority,
          messageId: firstMessage.messageId,
          nowMs,
        });
      }
    }
    return terminal.kind === 'written'
      ? { publicationId: row.id, draftId: row.draft_id, outcome: 'sent' }
      : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
  }

  /**
   * ADR-0072 — the generated-image resolution, tried ONLY when the
   * editorial photo resolution found no source photo at all
   * (`photo_no_image` / `photo_no_source_item`):
   *   draft document → headline + category emoji → REUSE check (Phase
   *   66 order 3d: an already-uploaded generation for the same source
   *   item re-sends by file_id — Japan got 3 generations, 2 unused)
   *   → image service (own budget/breaker/books) → generated bytes →
   *   ONE generated ledger row (validated / official / ai_* provenance,
   *   linked to the source item for the next attempt's reuse) → the
   *   rendered text as a `caption` envelope. Phase 66 (owner order
   *   Dec 7): NO AI-made label anywhere in a published post — the
   *   caption is the rendered text exactly. Every failure degrades to
   *   text — never a dead-letter, never a throw.
   */
  async function resolveGeneratedImage(input: {
    readonly draft: DraftRead;
    readonly storyId: string;
    readonly render: { readonly envelope: RichTextEnvelope; readonly text: string };
    readonly nowMs: number;
  }): Promise<EditorialPhotoPlan> {
    if (
      deps.imageGeneration === undefined ||
      deps.transport?.sendPhotoBytesRich === undefined ||
      deps.mediaAssets === undefined
    ) {
      return { kind: 'none', reason: 'image_seam_absent' };
    }
    // Phase 66 (owner order Dec 7): NO AI-made label anywhere in a
    // published post — the caption is the rendered text exactly. The
    // envelope is validated FIRST — a post whose text cannot fit the
    // 1024-unit caption cap must never spend image budget on a
    // generation it cannot carry.
    const captionText = input.render.text;
    const caption = createRichTextEnvelope({
      kind: 'caption',
      text: captionText,
      entities: input.render.envelope.entities,
    });
    if (!caption.ok) {
      return { kind: 'none', reason: 'image_caption_invalid' };
    }
    const promptInput = extractImagePromptInput(input.draft.document_json);
    if (promptInput === null) {
      return { kind: 'none', reason: 'image_prompt_invalid' };
    }
    // Phase 66 order 3d — REUSE before generation: the story's first
    // reference item is the draft's source item; an already-uploaded
    // generation for it re-sends by file_id (a 'photo' plan with
    // sentByUrl false — the file_id is already saved, nothing to
    // re-record). A lookup failure degrades to generation, never to a
    // refusal: reuse is an optimization, not a gate.
    let sourceItemId: string | undefined;
    try {
      const referenceItems = await findStoryReferenceItems(deps.executor, input.storyId, 1);
      sourceItemId = referenceItems[0]?.id;
      // The reuse plan rides the file_id seam — without it the send
      // would degrade to text, so no reuse is attempted.
      if (sourceItemId !== undefined && deps.transport.sendPhotoRich !== undefined) {
        const reused = await deps.mediaAssets.findGeneratedAssetBySourceItem(sourceItemId);
        if (reused !== null) {
          deps.logger.debug('publication.scheduler.image_reused', { assetId: reused.id });
          return {
            kind: 'photo',
            photo: reused.telegramFileId,
            caption: caption.envelope,
            assetId: reused.id,
            sentByUrl: false,
          };
        }
      }
    } catch {
      deps.logger.debug('publication.scheduler.image_reuse_lookup_failed');
    }
    const outcome = await deps.imageGeneration.generateImage(promptInput);
    if (outcome.kind !== 'generated') {
      deps.logger.debug('publication.scheduler.image_fallback', { reason: outcome.reason });
      return { kind: 'none', reason: `image_${outcome.reason}` };
    }
    const image = outcome.image;
    const assetId = `mda:${randomToken()}`;
    const inserted = await deps.mediaAssets.insertGeneratedAsset({
      id: assetId,
      sha256Hex: image.sha256Hex,
      mimeType: image.contentType,
      byteLength: image.bytes.byteLength,
      aiProvider: 'workers-ai',
      aiModel: image.modelId,
      aiPrompt: image.prompt,
      aiSeed: image.seed,
      sourceItemId,
      createdAt: input.nowMs,
      updatedAt: input.nowMs,
    });
    if (!inserted.ok) {
      return { kind: 'none', reason: 'image_ledger_write_failed' };
    }
    return {
      kind: 'generated',
      bytes: image.bytes,
      contentType: image.contentType,
      caption: caption.envelope,
      assetId,
      sentByUrl: true,
    };
  }

  /**
   * ADR-0084 — the cap refusal for ONE claimed autonomous row: consult
   * the daily publication gate (`checkPublishGate` — the same gate the
   * admin panel enforces) BEFORE any send; on refusal — or on a
   * gate-read failure, which refuses too (fail closed) — RELEASE the
   * claim with the attempt restored and report a policy deferral, so
   * the row re-evaluates 10 minutes later like every policy deferral
   * and is never lost or dead-lettered for a cap that resets at Tehran
   * midnight. Returns null when the gate allows the send.
   *
   * The P0 bypass is the gate's own rule (blueprint: no daily cap for
   * P0); an unclassified score never earns it — it rides as 'normal'
   * and consumes the cap. Unreachable for rows that passed enqueue +
   * policy validation, which already classify the score.
   */
  async function refuseIfCapReached(
    row: PublicationRow,
    generation: number,
    nowMs: number,
    bypassPacing = false,
  ): Promise<ScanDetail | null> {
    const classified = classifyPriority(row.priority);
    const priority: PublishPriority =
      classified.ok && classified.value.class === 'P0'
        ? 'p0'
        : classified.ok && classified.value.class === 'P1'
          ? 'p1'
          : 'normal';
    let code: string | null = null;
    let gateCap: number | null = null;
    let eventActive = false;
    try {
      const gate = await checkPublishGate(deps.executor, { priority, nowMs });
      gateCap = gate.cap;
      eventActive = gate.eventActive;
      if (!gate.decision.allowed) {
        code = gate.decision.reason;
        deps.logger.warn('publication.scheduler.cap_reached', {
          publicationId: row.id,
          cap: gate.cap,
          counted: gate.counted,
        });
      }
    } catch {
      code = 'cap_check_failed';
      deps.logger.warn('publication.scheduler.cap_check_failed', {
        publicationId: row.id,
      });
    }
    // ADR-0097 §6 — capped-day pacing: the gate allowed the send, but
    // a FINITE cap is in force, so this post waits for its random slot
    // in the posting window (never back-to-back until the quota is
    // spent). P0 never waits (breaking news can't wait for a slot);
    // unlimited AUTO has no slots (resolvePacingSlot answers due).
    // The release below is the same 10-minute re-evaluate as a cap
    // refusal — the row retries at its slot, never lost.
    if (
      code === null &&
      !bypassPacing &&
      !eventActive && // ADR-0098: an event bypasses capped slots too
      priority !== 'p0' &&
      gateCap !== null &&
      Number.isFinite(gateCap)
    ) {
      try {
        const publishedInWindow = await countPublishedSince(deps.executor, {
          sinceMs: publishWindowStartMs(nowMs),
        });
        const pacing = resolvePacingSlot({
          cap: gateCap,
          nowMs,
          publishedInWindow,
        });
        if (!pacing.due) {
          code = 'pacing_wait';
          deps.logger.warn('publication.scheduler.pacing_wait', {
            publicationId: row.id,
            cap: gateCap,
            publishedInWindow,
            slotMs: pacing.slotMs,
          });
        }
      } catch {
        code = 'cap_check_failed';
        deps.logger.warn('publication.scheduler.cap_check_failed', {
          publicationId: row.id,
        });
      }
    }
    if (code === null) return null;
    const release = planReleaseAfterScheduleDecision({ dueAtMs: null, nowMs });
    if (!release.ok) {
      throw new AppError('internal_error');
    }
    const written = await releaseClaimed(deps.executor, {
      publicationId: row.id,
      generation,
      runAfterMs: release.runAfterMs,
      scheduledAtMs: release.scheduledAtMs,
      nowMs,
    });
    return written.kind === 'written'
      ? { publicationId: row.id, draftId: row.draft_id, outcome: 'deferred_policy', code }
      : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
  }

  async function sendClaimed(
    row: PublicationRow,
    generation: number,
    draft: DraftRead,
    nowMs: number,
    bypassPacing = false,
  ): Promise<ScanDetail> {
    if (deps.transport === undefined) {
      // Unreachable: the gate-ON path validated the transport before any
      // claim. The typed guard keeps the send honest under any cast.
      throw new AppError('config_invalid');
    }
    // ADR-0094 — SOUL REWRITE AT THE SEND TERMINAL (owner order Dec 6):
    // while the rewrite flag is on, a draft whose Soul rewrite has not
    // landed is NEVER sent raw. The claim releases to a 10-minute
    // retry-wait (`rewrite_pending`) — the human-approval sweeper
    // ensures the rewrite job exists for the draft, so the next pass
    // re-resolves after the rewrite lands — and the attempt budget
    // bounds it: a spent budget dead-letters at the claim boundary
    // instead. This runs BEFORE the cap check and the send-started
    // marker, so no network effect ever happens for a raw post, and it
    // covers BOTH send entries (the scan and `publishOne`) because
    // both funnel through here. Album content documents carry no
    // editorial rewrite block and are exempt (they have no Soul
    // rewrite concept — the discriminator, not a guess).
    if (
      deps.rewriteRequired === true &&
      discriminateAlbumDocument(draft.document_json) !== 'album' &&
      readRewriteStatus(draft.document_json) !== 'rewritten'
    ) {
      const retryPlan = planRetryAfterProvedFailure({
        attempts: generation,
        maxAttempts: row.max_attempts,
        retryAfterMs: POLICY_DEFER_REEVALUATE_MS,
        nowMs,
      });
      if (retryPlan.ok && retryPlan.action === 'retry_wait') {
        const marked = await markClaimedRetryWait(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'rewrite_pending',
          runAfterMs: retryPlan.runAfterMs,
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'retry_scheduled',
              code: 'rewrite_pending',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      const deadLetter = await markClaimedDeadLetter(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'attempt_budget_spent',
        nowMs,
      });
      return deadLetter.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'dead_lettered',
            code: 'attempt_budget_spent',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // ADR-0084 — the daily publication cap binds HERE, at the send
    // terminal (the scheduler is the ONLY sender): an autonomous
    // (auto / safe_auto) row sends ONLY while today's counted
    // publications are under the cap from settings.publishing.daily_cap.
    // The panel's checkPublishGate was the only caller before — the
    // scheduler never consulted it, so the cap never bound a send.
    // Owner/human rows (approval_mode 'approval') stay cap-exempt:
    // their posts count in the separate daily_posts_owner bucket (PR
    // #36), never in the counted bucket this gate reads.
    if (row.approval_mode === 'auto' || row.approval_mode === 'safe_auto') {
      const capRefusal = await refuseIfCapReached(row, generation, nowMs, bypassPacing);
      if (capRefusal !== null) return capRefusal;
    }
    // The pre-send evidence check: a recorded delivery from a crashed
    // earlier generation heals WITHOUT a second send (the ADR-0032 gate).
    // THE SHAPE-AWARE PROOF (the d65d811 P1-2 fix): the heal asserts the
    // COMPLETE delivery — a text publication proves with its ONE record to
    // THIS destination; an album proves only with EVERY ordinal recorded
    // here AND the usages bound. A partial album witness parks uncertain
    // (the recorded ordinals may already be in the channel — a re-send
    // would duplicate them); it is NEVER healed on a non-empty ledger and
    // NEVER auto-resent.
    const messages = await listPublicationMessages(deps.executor, row.id);
    if (messages.length > 0) {
      if (discriminateAlbumDocument(draft.document_json) === 'album') {
        const planned = await deriveAlbumSendPlan({
          documentJson: draft.document_json,
          destination,
        });
        if (!planned.ok) {
          const code = `album_content_invalid:${planned.reason}`;
          const deadLetter = await markClaimedDeadLetter(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: code,
            nowMs,
          });
          return deadLetter.kind === 'written'
            ? { publicationId: row.id, draftId: row.draft_id, outcome: 'dead_lettered', code }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
        }
        const action = await evaluateAlbumEvidenceAction(row, planned.plan, messages, nowMs);
        if (action.action === 'dead_letter') {
          return deadLetterAlbumBinding(row, generation, action.code, nowMs);
        }
        if (action.action === 'park') {
          const marked = await markClaimedUncertain(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: action.code,
            nowMs,
          });
          return marked.kind === 'written'
            ? {
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'failed_unconfirmed',
                code: action.code,
              }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
        }
      } else if (messages.length > 1) {
        // ADR-0072: a text document with several recorded messages is
        // either a completed EDITORIAL album (several real photos sent
        // as one media group) — healed by the same ordinal+usage proof
        // as album documents — or a ledger anomaly. Either way: never
        // a re-send; a park keeps the records for the human dispositions.
        const action = await evaluateEditorialAlbumEvidenceAction(row, messages, nowMs);
        if (action.action === 'park') {
          const marked = await markClaimedUncertain(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: action.code,
            nowMs,
          });
          return marked.kind === 'written'
            ? {
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'failed_unconfirmed',
                code: action.code,
              }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
        }
        // Heal: falls through to healClaimedToPublished below.
      } else if (messages.length !== 1 || messages[0]!.chat_id !== destination) {
        // ADR-0071: a multi-record ledger may be an editorial album's
        // proof — evaluate it shape-aware before parking. An exact album
        // proof falls through to the shared heal below; anything else
        // parks uncertain for the human reconciliation, never re-sends.
        const albumAction = await evaluateEditorialAlbumEvidence({ row, messages, nowMs });
        if (albumAction.action !== 'heal') {
          const code =
            albumAction.action === 'park' ? albumAction.code : 'evidence_shape_anomalous';
          const marked = await markClaimedUncertain(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: code,
            nowMs,
          });
          return marked.kind === 'written'
            ? {
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'failed_unconfirmed',
                code,
              }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
        }
      }
      const healed = await healClaimedToPublished(deps.executor, {
        publicationId: row.id,
        generation,
        nowMs,
      });
      return healed.kind === 'written'
        ? { publicationId: row.id, draftId: row.draft_id, outcome: 'healed_from_evidence' }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // THE ALBUM BRANCH (ADR-0060): a durable album content document routes
    // to the media-group send path; EVERYTHING else (a text document, an
    // unparseable string, an oversized string) keeps the text path's exact
    // prior-phase behavior — the discriminator never guesses.
    if (discriminateAlbumDocument(draft.document_json) === 'album') {
      const planned = await deriveAlbumSendPlan({
        documentJson: draft.document_json,
        destination,
      });
      if (!planned.ok) {
        const code = `album_content_invalid:${planned.reason}`;
        const deadLetter = await markClaimedDeadLetter(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: code,
          nowMs,
        });
        return deadLetter.kind === 'written'
          ? { publicationId: row.id, draftId: row.draft_id, outcome: 'dead_lettered', code }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      return sendClaimedAlbum(row, generation, draft, nowMs, planned.plan);
    }
    const render = renderEditorialPostText(draft.document_json);
    if (!render.ok) {
      const deadLetter = await markClaimedDeadLetter(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: `render_failed:${render.reason}`,
        nowMs,
      });
      return deadLetter.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'dead_lettered',
            code: `render_failed:${render.reason}`,
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    const hash = await contentTextHash(render.text);
    if (!hash.ok) {
      const deadLetter = await markClaimedDeadLetter(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'content_hash_failed',
        nowMs,
      });
      return deadLetter.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'dead_lettered',
            code: 'content_hash_failed',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // ADR-0068: the photo is resolved BEFORE the send-started marker —
    // a photo miss degrades to the text send with the row still
    // claimable (the resolver never throws; every reason is logged).
    // ADR-0072: a generated image is attempted ONLY when no source photo exists.
    // Order 3 (owner order 2026-12-06) — the PHOTO-LESS BUDGET gates
    // that attempt and the text fallback: slot 1 ('regen_first') tries
    // generation and falls back to the photo-less slot when it fails (a
    // provider failure never kills the post); slot 2 ('photo_less')
    // sends as text with no generation attempt; an exhausted budget
    // ('retry') keeps the ADR-0086 §5 retry below. Any other no-photo
    // reason (rights / ledger / seam) never consults the budget — it
    // keeps today's retry. A budget-read failure fails closed: the
    // budget reads as exhausted, never as a free slot.
    let photo = await resolveEditorialPhoto({ row, documentJson: draft.document_json, nowMs });
    let photoLessAllowed = false;
    if (photo.kind === 'none') {
      deps.logger.debug('publication.scheduler.photo_fallback', { reason: photo.reason });
      if (photo.reason === 'photo_no_image' || photo.reason === 'photo_no_source_item') {
        let action: PhotoLessAction = 'retry';
        try {
          const budget = await readPhotoLessBudgetWindow(deps.executor, { nowMs });
          action = decidePhotoLessAction(budget);
        } catch {
          deps.logger.warn('publication.scheduler.photo_less_budget_failed', {
            publicationId: row.id,
          });
          action = 'retry';
        }
        if (action === 'regen_first') {
          const generated = await resolveGeneratedImage({
            draft,
            storyId: row.story_id,
            render,
            nowMs,
          });
          if (generated.kind === 'none') {
            deps.logger.debug('publication.scheduler.image_fallback', {
              reason: generated.reason,
            });
            photoLessAllowed = true;
          } else {
            photo = generated;
          }
        } else if (action === 'photo_less') {
          photoLessAllowed = true;
        }
      }
    }
    // ADR-0086 §5 — PHOTO-MANDATORY AT SEND (owner order 2026-11-28):
    // a post with NO photo (source + generated both resolved to `none`)
    // is NEVER sent as text — UNLESS Order 3 (2026-12-06) allows it:
    // `photoLessAllowed` means the photo-less budget had a free slot
    // (regen-first fell back, or the slot-2 text send). The claim is
    // released to a 10-minute retry-wait (`photo_missing`) — the next
    // pass re-resolves the photo (an og:image may have arrived since) —
    // and the attempt budget bounds it: a spent budget dead-letters at
    // the claim boundary instead. This runs BEFORE the send-started
    // marker, so no network effect ever happens for a photo-less post
    // outside its budget slot.
    //
    // SCOPE: the refusal applies only when the photo resolution
    // actually ran — i.e. the media seam is wired (production cron
    // ALWAYS wires it, so the rule always bites in production). A
    // seam-less scheduler (`photo_seam_absent`) cannot look for photos
    // at all — it keeps its text-send contract instead of bricking
    // every send in a configuration that never had photos.
    if (photo.kind === 'none' && photo.reason === 'trailer_video_missing') {
      const dead = await markClaimedDeadLetter(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'trailer_video_missing',
        nowMs,
      });
      return dead.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'dead_lettered',
            code: 'trailer_video_missing',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    if (photo.kind === 'none' && photo.reason !== 'photo_seam_absent' && !photoLessAllowed) {
      const retryPlan = planRetryAfterProvedFailure({
        attempts: generation,
        maxAttempts: row.max_attempts,
        retryAfterMs: POLICY_DEFER_REEVALUATE_MS,
        nowMs,
      });
      if (retryPlan.ok && retryPlan.action === 'retry_wait') {
        const marked = await markClaimedRetryWait(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'photo_missing',
          runAfterMs: retryPlan.runAfterMs,
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'retry_scheduled',
              code: 'photo_missing',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      const deadLetter = await markClaimedDeadLetter(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'attempt_budget_spent',
        nowMs,
      });
      return deadLetter.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'dead_lettered',
            code: 'attempt_budget_spent',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // THE DURABLE SEND-STARTED MARKER (the d65d811 P1-1 fix): the last
    // write BEFORE any network effect — the machine's `mark_send_started`
    // (claimed -> publishing) with the in-flight lease extension. From
    // here the row can only exit through THIS generation's fenced
    // terminals: a concurrent scan can neither claim nor reclaim it, so a
    // lease expiry mid-flight can never become a second send. A generation
    // that dies inside the window parks in the `send_may_have_started`
    // family (the ambiguous window — held for the human dispositions,
    // healed only by recorded evidence).
    const started = await markClaimedSendStarted(deps.executor, {
      publicationId: row.id,
      generation,
      nowMs,
      leaseMs: SEND_IN_FLIGHT_LEASE_MS,
    });
    if (started.kind !== 'marked') {
      return { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    try {
      // ADR-0071: the editorial album rides its own send (one media
      // group, caption on the first photo) — the single-photo/text
      // flow below is untouched.
      if (photo.kind === 'album') {
        return sendEditorialAlbum({
          row,
          generation,
          album: photo,
          textHash: hash.hash,
          nowMs,
        });
      }
      // The two sends share one result shape (the photo send adds
      // the optional file_id); the annotation keeps the union honest
      // for the ledger save below.
      const sent: {
        readonly messageId: number;
        readonly photoFileId?: string;
        readonly videoFileId?: string;
      } =
        photo.kind === 'video' && deps.transport.sendVideoRich !== undefined
          ? await deps.transport.sendVideoRich({
              chatId: destination,
              video: photo.photo,
              caption: photo.caption,
            })
          : photo.kind === 'photo' && deps.transport.sendPhotoRich !== undefined
            ? await deps.transport.sendPhotoRich({
                chatId: destination,
                photo: photo.photo,
                caption: photo.caption,
              })
            : photo.kind === 'generated' && deps.transport.sendPhotoBytesRich !== undefined
              ? await deps.transport.sendPhotoBytesRich({
                  chatId: destination,
                  photo: { bytes: photo.bytes, contentType: photo.contentType },
                  caption: photo.caption,
                })
              : await deps.transport.sendMessageRich({
                  chatId: destination,
                  content: render.envelope,
                });
      if (!Number.isInteger(sent.messageId) || sent.messageId <= 0) {
        // A response without a usable message id proves nothing: uncertain,
        // and NOTHING is recorded (the ledger never records a guess).
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'response_message_id_invalid',
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: 'response_message_id_invalid',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      const recorded = await recordPublicationMessage(deps.executor, {
        publicationId: row.id,
        chatId: destination,
        messageId: sent.messageId,
        textHash: hash.hash,
        nowMs,
      });
      if (recorded.kind === 'duplicate_message') {
        // The ledger rejected the response's message id (reused/forged or a
        // racing generation): the honest outcome is uncertain — never a
        // claimed published, never a re-send.
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'delivery_record_rejected',
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: 'delivery_record_rejected',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      const terminal = await markClaimedPublished(deps.executor, {
        publicationId: row.id,
        generation,
        nowMs,
      });
      if (terminal.kind === 'written') {
        // ADR-0068/0070: after the delivery proof — a URL/bytes send
        // saves its returned file_id for reuse, and the usage row
        // records the photo on this publication. Best-effort: a ledger
        // failure here never un-sends the post (the next send
        // re-resolves by URL and the evidence check still heals from
        // the recorded message).
        if (photo.kind === 'photo' || photo.kind === 'generated' || photo.kind === 'video') {
          try {
            if (
              photo.sentByUrl &&
              (sent.photoFileId ?? sent.videoFileId) !== undefined &&
              deps.mediaAssets !== undefined
            ) {
              await deps.mediaAssets.markUploaded(
                photo.assetId,
                (sent.photoFileId ?? sent.videoFileId)!,
                nowMs,
              );
            }
            // The usage row records the photo on this publication;
            // 'duplicate_usage' is the idempotent absorption (a
            // re-run of the same terminal never writes twice).
            await recordPublicationMediaUsages(deps.executor, {
              publicationId: row.id,
              usages: [{ ordinal: 0, mediaAssetId: photo.assetId }],
              nowMs,
            });
          } catch {
            deps.logger.warn('publication.scheduler.photo_ledger_save_failed');
          }
        }
        // Slice 6 — a terminally-sent P0 pins itself (toggle-gated,
        // best-effort: never fails the publication).
        await maybeAutoPinP0({
          publicationId: row.id,
          priority: row.priority,
          messageId: sent.messageId,
          nowMs,
        });
        // ADR-0079 §3.6c — the delivery proof lands here: count the
        // publication in today's Tehran bucket (the daily cap's
        // counter). Best-effort, like the photo ledger above.
        await recordPublicationCounted(row, nowMs);
      }
      return terminal.kind === 'written'
        ? { publicationId: row.id, draftId: row.draft_id, outcome: 'sent' }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    } catch (error) {
      const outcome = classifySendOutcome(error);
      if (outcome.kind === 'uncertain') {
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: outcome.code,
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: outcome.code,
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      if (outcome.retryable) {
        const plan = planRetryAfterProvedFailure({
          attempts: generation,
          maxAttempts: row.max_attempts,
          retryAfterMs: outcome.retryAfterMs,
          nowMs,
        });
        if (plan.ok && plan.action === 'retry_wait') {
          const marked = await markClaimedRetryWait(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: outcome.code,
            runAfterMs: plan.runAfterMs,
            nowMs,
          });
          return marked.kind === 'written'
            ? {
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'retry_scheduled',
                code: outcome.code,
              }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
        }
        const deadLetter = await markClaimedDeadLetter(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'attempt_budget_spent',
          nowMs,
        });
        return deadLetter.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'dead_lettered',
              code: 'attempt_budget_spent',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      const marked = await markClaimedFailed(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: outcome.code,
        nowMs,
      });
      return marked.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'failed_hold',
            code: outcome.code,
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
  }

  /**
   * THE ALBUM SEND PATH (ADR-0060): the outbox claim consumes the durable
   * album content document through the media-group seam, with the ADR-0032
   * gate carried over INTACT:
   *  - the plan derivation is typed and BEFORE any effect — a document the
   *    strict reader refuses dead-letters with ZERO transport calls;
   *  - the LEDGER BINDING is fail-closed: every item must resolve to an
   *    UPLOADED asset whose telegram_file_id matches the document — a
   *    document the ledger cannot vouch for is dead-lettered BEFORE any
   *    send (the send identity is never accepted on faith);
   *  - the send is file_id-only (the attachments array is empty by
   *    construction — the fresh-bytes contract belongs to the upload path);
   *  - the response shape gate runs BEFORE any ledger write (the A2
   *    lesson): one message per item, in ordinal order, each id usable;
   *  - the delivery records land per ordinal with the caption hash on
   *    ordinal 0 ONLY; a rejected record parks the row uncertain — never a
   *    claimed published, never a re-send;
   *  - the usage binding lands AFTER the delivery proof: a failure parks
   *    uncertain and the NEXT scan's evidence check heals from the
   *    recorded messages — a binding failure can never orphan a proof;
   *  - transport failures classify through the SAME sop1 classifier as the
   *    text path (429 retryable with the 60s floor, 4xx hold, the rest
   *    uncertain and never auto-resent).
   */
  async function sendClaimedAlbum(
    row: PublicationRow,
    generation: number,
    draft: DraftRead,
    nowMs: number,
    plan: AlbumSendPlanV1,
  ): Promise<ScanDetail> {
    if (deps.mediaTransport === undefined || deps.mediaAssets === undefined) {
      // Unreachable: the gate-ON path validated the media seam before any
      // claim (and derived the plan), and the constructor pair rule keeps
      // the seam + ledger tied.
      throw new AppError('config_invalid');
    }
    // 2. The caption hash — the ordinal-0 delivery record's content anchor.
    let captionHash: string | null = null;
    if (plan.caption !== undefined) {
      const hash = await contentTextHash(plan.caption.text);
      if (!hash.ok) {
        const deadLetter = await markClaimedDeadLetter(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'album_caption_hash_failed',
          nowMs,
        });
        return deadLetter.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'dead_lettered',
              code: 'album_caption_hash_failed',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      captionHash = hash.hash;
    }
    // 3. THE LEDGER BINDING + THE SEND-TIME RIGHTS GATE — before ANY
    // transport effect. The rights are re-read from the ledger HERE (the
    // d65d811 P1-3 fix): a blocked revocation or an unknown never-cleared
    // state dead-letters typed with ZERO transport calls.
    const binding = await resolveAlbumLedgerBindings(plan);
    if (!binding.ok) {
      return deadLetterAlbumBinding(row, generation, binding.reason, nowMs);
    }
    const bindings = binding.bindings;
    // 4. THE DURABLE SEND-STARTED MARKER (the d65d811 P1-1 fix) — the same
    // in-flight guard as the text path: claimed -> publishing, the lease
    // extended; a mid-flight lease expiry can never become a second send.
    const started = await markClaimedSendStarted(deps.executor, {
      publicationId: row.id,
      generation,
      nowMs,
      leaseMs: SEND_IN_FLIGHT_LEASE_MS,
    });
    if (started.kind !== 'marked') {
      return { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // 5. THE SEND — one media group, file_id-only, identity consumed.
    let sentMessages: readonly PublicationSentMediaGroupMessage[];
    try {
      sentMessages = await deps.mediaTransport.sendMediaGroup({
        chatId: destination,
        items: plan.items.map((item) => ({
          type: item.type,
          media: item.media,
          ...(item.ordinal === 0 && plan.caption !== undefined ? { caption: plan.caption } : {}),
        })),
        attachments: plan.attachments,
        sendIdentityKey: plan.sendIdentityKey,
      });
    } catch (error) {
      const outcome = classifySendOutcome(error);
      if (outcome.kind === 'uncertain') {
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: outcome.code,
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: outcome.code,
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      if (outcome.retryable) {
        const retryPlan = planRetryAfterProvedFailure({
          attempts: generation,
          maxAttempts: row.max_attempts,
          retryAfterMs: outcome.retryAfterMs,
          nowMs,
        });
        if (retryPlan.ok && retryPlan.action === 'retry_wait') {
          const marked = await markClaimedRetryWait(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: outcome.code,
            runAfterMs: retryPlan.runAfterMs,
            nowMs,
          });
          return marked.kind === 'written'
            ? {
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'retry_scheduled',
                code: outcome.code,
              }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
        }
        const deadLetter = await markClaimedDeadLetter(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'attempt_budget_spent',
          nowMs,
        });
        return deadLetter.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'dead_lettered',
              code: 'attempt_budget_spent',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
      const marked = await markClaimedFailed(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: outcome.code,
        nowMs,
      });
      return marked.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'failed_hold',
            code: outcome.code,
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // 6. THE RESPONSE SHAPE GATE — before ANY ledger write (the A2 lesson).
    const shapeValid =
      Array.isArray(sentMessages) &&
      sentMessages.length === plan.items.length &&
      sentMessages.every(
        (message) => Number.isInteger(message?.messageId) && message.messageId > 0,
      );
    if (!shapeValid) {
      // A reply without one usable id per ordinal proves nothing: uncertain,
      // and NOTHING is recorded (the ledger never records a guess).
      const marked = await markClaimedUncertain(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'response_media_group_shape_invalid',
        nowMs,
      });
      return marked.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'failed_unconfirmed',
            code: 'response_media_group_shape_invalid',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // 7. THE PER-ORDINAL DELIVERY RECORDS — the at-most-once ledger.
    for (let ordinal = 0; ordinal < sentMessages.length; ordinal += 1) {
      const message = sentMessages[ordinal]!;
      const recorded = await recordPublicationMessage(deps.executor, {
        publicationId: row.id,
        chatId: destination,
        messageId: message.messageId,
        textHash: ordinal === 0 ? captionHash : null,
        nowMs,
        ordinal,
      });
      if (recorded.kind === 'duplicate_message') {
        // The ledger rejected the response's message id (reused/forged or a
        // racing generation): the honest outcome is uncertain — the records
        // already written stay (the evidence heal governs), never a re-send.
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'delivery_record_rejected',
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: 'delivery_record_rejected',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
    }
    // 8. THE USAGE BINDING — after the delivery proof; a failure parks the
    // row uncertain and the NEXT scan's evidence check heals from the
    // recorded messages (the binding can never orphan a proof).
    try {
      const usages = await recordPublicationMediaUsages(deps.executor, {
        publicationId: row.id,
        usages: bindings,
        nowMs,
      });
      if (usages.kind === 'duplicate_usage') {
        const marked = await markClaimedUncertain(deps.executor, {
          publicationId: row.id,
          generation,
          errorCode: 'usage_record_rejected',
          nowMs,
        });
        return marked.kind === 'written'
          ? {
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'failed_unconfirmed',
              code: 'usage_record_rejected',
            }
          : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
      }
    } catch {
      const marked = await markClaimedUncertain(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'usage_record_failed',
        nowMs,
      });
      return marked.kind === 'written'
        ? {
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'failed_unconfirmed',
            code: 'usage_record_failed',
          }
        : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
    }
    // 9. THE TERMINAL — fenced by the claim's attempts generation.
    const terminal = await markClaimedPublished(deps.executor, {
      publicationId: row.id,
      generation,
      nowMs,
    });
    if (terminal.kind === 'written') {
      // ADR-0079 §3.6c — the delivery proof lands here: count the
      // publication in today's Tehran bucket (the daily cap's counter).
      // Best-effort, like the pin below.
      await recordPublicationCounted(row, nowMs);
      // Slice 6 — a terminally-sent P0 album pins its FIRST message
      // (toggle-gated, best-effort: never fails the publication).
      const firstMessage = sentMessages[0];
      if (firstMessage !== undefined) {
        await maybeAutoPinP0({
          publicationId: row.id,
          priority: row.priority,
          messageId: firstMessage.messageId,
          nowMs,
        });
      }
    }
    return terminal.kind === 'written'
      ? { publicationId: row.id, draftId: row.draft_id, outcome: 'sent' }
      : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
  }

  /** The claim plus the boundary budget dead-letter (the ADR-0037 lesson). */
  async function claimPublicationSafe(
    row: PublicationRow,
    nowMs: number,
  ): Promise<
    | { readonly kind: 'claimed'; readonly generation: number }
    | { readonly kind: 'not_claimable' }
    | { readonly kind: 'dead_lettered' }
  > {
    const claimed = await claimPublication(deps.executor, {
      publicationId: row.id,
      nowMs,
      leaseMs: PUBLISH_LEASE_MS,
    });
    if (claimed.kind === 'claimed') {
      return claimed;
    }
    // Not claimable: either a raced winner or the budget is spent. A
    // waiting row with a spent budget dead-letters AT the boundary —
    // without re-execution, without burning anything.
    const boundary = await markWaitingPublicationDeadLetter(deps.executor, {
      publicationId: row.id,
      nowMs,
    });
    return boundary.kind === 'dead_lettered'
      ? { kind: 'dead_lettered' }
      : { kind: 'not_claimable' };
  }

  /**
   * ADR-0085 — the send-time freshness gate, shared by the tick scan and
   * `publishOne`: a stale row goes `dead_letter` with the stale reason
   * code (the existing terminal path, no new status) + a
   * quality_rejections row for the draft. The dead-letter writes FIRST
   * (the terminal disposition); the rejection row is best-effort after
   * it — a rejection-write failure is logged and never resurrects the
   * row. A story with no mapped source skips the check (no evidence to
   * judge). Returns the detail when the row was dead-lettered, null
   * when it is fresh (or has no source).
   */
  async function deadLetterIfStale(input: {
    readonly row: PublicationRow;
    readonly generation: number;
    readonly draft: DraftRead;
    readonly storySource: DueStorySource | undefined;
    readonly nowMs: number;
  }): Promise<ScanDetail | null> {
    const { row, generation, draft, storySource, nowMs } = input;
    if (storySource === undefined) return null;
    const freshness = isDraftStale({
      sourcePublishedAtMs: storySource.publishedAtMs,
      claimDatePhrases: readDraftClaimDatePhrases(draft.document_json),
      nowMs,
      maxAgeMs: FRESHNESS_MAX_AGE_MS,
    });
    if (!freshness.stale) return null;
    const written = await markClaimedDeadLetter(deps.executor, {
      publicationId: row.id,
      generation,
      errorCode: 'stale',
      nowMs,
    });
    if (written.kind === 'written') {
      try {
        await recordQualityRejection(deps.executor, {
          id: `qr:stale:${row.draft_id}`,
          fingerprint: `stale:${storySource.contentHash}`,
          reason: freshness.reason,
          sourceItemId: storySource.sourceItemId,
          nowMs,
        });
      } catch {
        deps.logger.warn('publication.scheduler.stale_rejection_unrecorded', {
          publicationId: row.id,
        });
      }
      return {
        publicationId: row.id,
        draftId: row.draft_id,
        outcome: 'dead_lettered',
        code: 'stale',
      };
    }
    return { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
  }

  /**
   * Phase 76 — the send-time content re-check, AUTO rows only: a draft
   * auto-approved under older rules re-runs today's gate (evidence
   * floor) plus the source re-classification, so an old thin composer
   * or minor-interview row dead-letters before any send. Scoped to the
   * content refusals: other verdicts were the bridge's call and the
   * send path keeps its own guards. Human-approved rows never enter
   * here, and `publishOne` (Send Now) does not call it at all.
   */
  async function deadLetterIfAutoContentRejected(input: {
    readonly row: PublicationRow;
    readonly generation: number;
    readonly draft: DraftRead;
    readonly nowMs: number;
  }): Promise<ScanDetail | null> {
    const { row, generation, draft, nowMs } = input;
    if (
      draft.status !== 'auto_approved' ||
      (row.approval_mode !== 'auto' && row.approval_mode !== 'safe_auto')
    ) {
      return null;
    }
    const reference = (await findStoryReferenceItems(deps.executor, row.story_id, 1))[0];
    const verdict = evaluateAutoPublishGate(
      draft.document_json,
      reference === undefined
        ? undefined
        : {
            title: reference.title,
            excerpt: reference.body_excerpt ?? undefined,
            canonicalUrl: reference.canonical_url,
            categories: categoriesFromRawJson(reference.raw_json),
          },
    );
    const code =
      verdict.kind === 'refused' &&
      (verdict.reason === 'thin_evidence' ||
        verdict.reason === 'off_topic_source' ||
        verdict.reason === 'insufficient_evidence_declared' ||
        verdict.reason === 'repetitive_rewrite' ||
        verdict.reason === 'spoiler_not_isolated')
        ? verdict.reason
        : verdict.kind === 'requires_review' && verdict.reason === 'off_topic_discount'
          ? verdict.reason
          : null;
    if (code === null) return null;
    const written = await markClaimedDeadLetter(deps.executor, {
      publicationId: row.id,
      generation,
      errorCode: code,
      nowMs,
    });
    deps.logger.warn('publication.scheduler.auto_content_rejected', {
      publicationId: row.id,
      reason: code,
    });
    return written.kind === 'written'
      ? { publicationId: row.id, draftId: row.draft_id, outcome: 'dead_lettered', code }
      : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' };
  }

  /**
   * ADR-0085 — the owner-ordered immediate send (panel READY Send Now,
   * Manual Post, draft Publish in approval mode). It reuses the tick's
   * own path: claim → eligibility → freshness → `sendClaimed` (cap
   * check + evidence heal inside). It SKIPS the policy timing decision
   * — the owner ordered it NOW — but keeps claim + cap + evidence
   * heal, so a double-tap or a racing tick cannot double-send (the
   * claim fence is the guard either way). Only a waiting row
   * (pending/retry_wait) may be claimed here; anything else is a
   * no-op `not_claimable`.
   */
  async function publishOne(input: { readonly publicationId: string }): Promise<PublishOneResult> {
    // The scheduler's injected clock is the single time source (the scan
    // uses it too) — a direct Date.now() would break the fixed-clock
    // tests and drift from the claim/send timestamps.
    const nowMs = deps.clock.now();
    const row = await findPublicationById(deps.executor, input.publicationId);
    if (row === null) {
      return {
        detail: {
          publicationId: input.publicationId,
          draftId: '',
          outcome: 'not_claimable',
        },
      };
    }
    if (row.status !== 'pending' && row.status !== 'retry_wait') {
      return {
        detail: { publicationId: row.id, draftId: row.draft_id, outcome: 'not_claimable' },
      };
    }
    const claim = await claimPublicationSafe(row, nowMs);
    if (claim.kind !== 'claimed') {
      return {
        detail: {
          publicationId: row.id,
          draftId: row.draft_id,
          outcome: claim.kind === 'dead_lettered' ? 'dead_lettered' : 'not_claimable',
          code: claim.kind === 'dead_lettered' ? 'attempt_budget_spent' : undefined,
        },
      };
    }
    const generation = claim.generation;
    const draft = await deps.executor.first<DraftRead>({
      sql: `SELECT id, status, layout, document_json FROM drafts WHERE id = ?`,
      params: [row.draft_id],
    });
    if (!draft || (draft.status !== 'approved' && draft.status !== 'auto_approved')) {
      const written = await markClaimedDeadLetter(deps.executor, {
        publicationId: row.id,
        generation,
        errorCode: 'eligibility_lost',
        nowMs,
      });
      return {
        detail:
          written.kind === 'written'
            ? {
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'dead_lettered',
                code: 'eligibility_lost',
              }
            : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' },
      };
    }
    const storySources = await resolveDueStorySources([row]);
    const stale = await deadLetterIfStale({
      row,
      generation,
      draft,
      storySource: storySources.get(row.story_id),
      nowMs,
    });
    if (stale !== null) return { detail: stale };
    // ADR-0098: manual publishOne bypasses pacing (cap/claim still bind).
    const detail = await sendClaimed(row, generation, draft, nowMs, true);
    const channelMessageId =
      detail.outcome === 'sent' || detail.outcome === 'healed_from_evidence'
        ? (await listPublicationMessages(deps.executor, row.id))[0]?.message_id
        : undefined;
    return { detail, channelMessageId };
  }

  return {
    /** One bounded scan round: reconcile, reclaim, decide, (maybe) send. */
    async scanDuePublications(): Promise<SchedulerScanReport> {
      const nowMs = deps.clock.now();
      const gateEnabled = deps.sendGate.enabled === true;

      // The misconfiguration is LOUD and writes NOTHING: an enablement
      // without a transport can never silently stand in for a real send.
      if (gateEnabled && deps.transport === undefined) {
        deps.logger.error('publication_scheduler.misconfigured', {
          reason: 'transport_absent',
        });
        return {
          scannedAtMs: nowMs,
          gateEnabled: true,
          decisionOnly: false,
          misconfigured: 'transport_absent',
          dueCount: 0,
          processed: 0,
          reclaimed: 0,
          uncertainParked: 0,
          uncertaintyHealed: 0,
          details: [],
        };
      }

      // THE MEDIA MISCONFIGURATION CHECK (ADR-0060, the same LOUD
      // zero-write class): a due ALBUM publication with no media-group seam
      // can never silently stand in for a real send. The probe is a bounded
      // read of the due drafts' documents; a text-only deployment (no album
      // due) is unaffected — the text path keeps working without the media
      // seam. Nothing has been written at this point: zero writes.
      if (gateEnabled && deps.mediaTransport === undefined) {
        const dueProbe = await listDuePublications(deps.executor, { nowMs, limit: scanLimit });
        let albumDue = false;
        for (const row of dueProbe) {
          const document = await deps.executor.first<{ readonly document_json: string }>({
            sql: `SELECT document_json FROM drafts WHERE id = ?`,
            params: [row.draft_id],
          });
          if (document && discriminateAlbumDocument(document.document_json) === 'album') {
            albumDue = true;
            break;
          }
        }
        if (albumDue) {
          deps.logger.error('publication_scheduler.misconfigured', {
            reason: 'media_transport_absent',
          });
          return {
            scannedAtMs: nowMs,
            gateEnabled: true,
            decisionOnly: false,
            misconfigured: 'media_transport_absent',
            dueCount: await countDuePublications(deps.executor, { nowMs }),
            processed: 0,
            reclaimed: 0,
            uncertainParked: 0,
            uncertaintyHealed: 0,
            details: [],
          };
        }
      }

      // Phase A (the d65d811 P1-1 fix, ORDER MATTERS): the ambiguous
      // in-flight windows park FIRST — the send-started generations whose
      // EXTENDED lease expired without a terminal become failed
      // (`send_may_have_started`) for the human dispositions. The same
      // reconciliation family as the heal below: it asserts the honest
      // UNKNOWN, never a send decision; the parked rows are NEVER
      // auto-resent (a parked 'failed' row is outside the claim WHERE
      // forever), and their recorded evidence heals in Phase A2 — the SAME
      // scan, the honest sequence.
      const uncertainParked = (await parkExpiredPublishingUncertain(deps.executor, { nowMs }))
        .parked;

      // Phase A2: the evidence reconciliation — runs in BOTH modes: the
      // heal asserts a recorded PROOF (the delivery happened), never a
      // send decision; an observe-only scan still reconciles the ledger's
      // facts.
      const uncertaintyHealed = await reconcileFailedWithEvidence(nowMs);

      if (!gateEnabled) {
        // DECISION-ONLY observation: zero SEND-path durable writes. The due
        // rows are read and the policy decisions computed and reported —
        // nothing is claimed, nothing is sent, no deferral is recorded.
        const due = await listDuePublications(deps.executor, { nowMs, limit: scanLimit });
        // ADR-0076 — the due scan's mix pool (one query for the loop).
        const poolCategories = await duePoolCategories(due);
        // ADR-0078 — the due scan's layout pool (one query for the loop).
        const poolLayouts = await duePoolLayouts(due);
        // ADR-0079 §3.3/§3.5 — the due scan's story-source map (one query
        // for the loop) + the P1 source-priority tiebreak order. The
        // fairness slot does NOT apply here: nothing is selected for
        // sending in decision-only mode, so there is no slot to fill.
        const storySources = await resolveDueStorySources(due);
        const orderedDue = orderDueRowsForTick(due, storySources);
        const dueCount = await countDuePublications(deps.executor, { nowMs });
        const historyCache: { history?: Awaited<ReturnType<typeof listRecentPublishedHistory>> } =
          {};
        const details: ScanDetail[] = [];
        for (const row of orderedDue) {
          const draft = await deps.executor.first<DraftRead>({
            sql: `SELECT id, status, layout, document_json FROM drafts WHERE id = ?`,
            params: [row.draft_id],
          });
          if (!draft) {
            details.push({
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'decision_only',
              code: 'draft_not_found',
            });
            continue;
          }
          // ADR-0079 §3.3 — the send-time freshness gate, REPORTED here
          // (zero writes in decision-only mode): a stale due row is
          // named `stale` in the scan report instead of being decided.
          const storySource = storySources.get(row.story_id);
          if (storySource !== undefined) {
            const freshness = isDraftStale({
              sourcePublishedAtMs: storySource.publishedAtMs,
              claimDatePhrases: readDraftClaimDatePhrases(draft.document_json),
              nowMs,
              maxAgeMs: FRESHNESS_MAX_AGE_MS,
            });
            if (freshness.stale) {
              details.push({
                publicationId: row.id,
                draftId: row.draft_id,
                outcome: 'decision_only',
                code: 'stale',
              });
              continue;
            }
          }
          const decision = await buildPolicyDecision(
            row,
            draft,
            nowMs,
            poolCategories,
            poolLayouts,
            {
              waitingCount: dueCount,
              sourcePublishedAtMs: storySources.get(row.story_id)?.publishedAtMs ?? null,
              cache: historyCache,
            },
          );
          if (!decision.ok) {
            details.push({
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'decision_only',
              code: decision.code,
            });
            continue;
          }
          if (!decision.decision.ok) {
            details.push({
              publicationId: row.id,
              draftId: row.draft_id,
              outcome: 'decision_only',
              code: decision.decision.reason,
              priorityClass: decision.priorityClass,
            });
            continue;
          }
          details.push({
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'decision_only',
            dueAtMs:
              decision.decision.outcome === 'schedule' ? decision.decision.dueAtMs : undefined,
            priorityClass: decision.priorityClass,
          });
        }
        return {
          scannedAtMs: nowMs,
          gateEnabled: false,
          decisionOnly: true,
          misconfigured: false,
          dueCount,
          processed: details.length,
          reclaimed: 0,
          uncertainParked,
          uncertaintyHealed,
          details,
        };
      }

      // Phase B: the stale-lease reclaim (attempts preserved; the next
      // generation's evidence check closes the recorded window).
      const reclaimed = (await reclaimExpiredClaims(deps.executor, { nowMs })).reclaimed;
      // Phase C: the due scan.
      const dueCount = await countDuePublications(deps.executor, { nowMs });
      const due = await listDuePublications(deps.executor, { nowMs, limit: scanLimit });
      // ADR-0076 — the due scan's mix pool (one query for the loop).
      const poolCategories = await duePoolCategories(due);
      // ADR-0078 — the due scan's layout pool (one query for the loop).
      const poolLayouts = await duePoolLayouts(due);
      // ADR-0079 §3.3/§3.5 — the due scan's story-source map (one query
      // for the loop), the P1 source-priority tiebreak order, and the
      // fairness slot (cap 1/tick): the tick's processing order is the
      // priority order with the best different-provider row promoted to
      // the front.
      const storySources = await resolveDueStorySources(due);
      const tickOrder = applyFairnessSlot(orderDueRowsForTick(due, storySources), storySources);
      const historyCache: { history?: Awaited<ReturnType<typeof listRecentPublishedHistory>> } = {};
      const details: ScanDetail[] = [];
      for (const row of tickOrder) {
        const claim = await claimPublicationSafe(row, nowMs);
        if (claim.kind === 'dead_lettered') {
          details.push({
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'dead_lettered',
            code: 'attempt_budget_spent',
          });
          continue;
        }
        if (claim.kind === 'not_claimable') {
          details.push({
            publicationId: row.id,
            draftId: row.draft_id,
            outcome: 'not_claimable',
          });
          continue;
        }
        const generation = claim.generation;
        const draft = await deps.executor.first<DraftRead>({
          sql: `SELECT id, status, layout, document_json FROM drafts WHERE id = ?`,
          params: [row.draft_id],
        });
        if (!draft) {
          const written = await markClaimedDeadLetter(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: 'eligibility_lost',
            nowMs,
          });
          details.push(
            written.kind === 'written'
              ? {
                  publicationId: row.id,
                  draftId: row.draft_id,
                  outcome: 'dead_lettered',
                  code: 'eligibility_lost',
                }
              : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' },
          );
          continue;
        }
        if (draft.status !== 'approved' && draft.status !== 'auto_approved') {
          const written = await markClaimedDeadLetter(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: 'eligibility_lost',
            nowMs,
          });
          details.push(
            written.kind === 'written'
              ? {
                  publicationId: row.id,
                  draftId: row.draft_id,
                  outcome: 'dead_lettered',
                  code: 'eligibility_lost',
                }
              : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' },
          );
          continue;
        }
        // ADR-0079 §3.3 — the send-time freshness gate, for rows ALREADY
        // enqueued (shared with `publishOne` — see `deadLetterIfStale`).
        const stale = await deadLetterIfStale({
          row,
          generation,
          draft,
          storySource: storySources.get(row.story_id),
          nowMs,
        });
        if (stale !== null) {
          details.push(stale);
          continue;
        }
        const contentRejected = await deadLetterIfAutoContentRejected({
          row,
          generation,
          draft,
          nowMs,
        });
        if (contentRejected !== null) {
          details.push(contentRejected);
          continue;
        }
        // Phase 80 — an owner-SCHEDULED row (`pub:scheduled:`) is due
        // only at its run_after (the claim enforced that), and like
        // publishOne it skips the timing policy (gap/mix/pacing would
        // move it off the ordered time); claim, freshness, Soul, cap
        // and evidence guards above/inside sendClaimed still bind.
        // Outside the posting window it falls through to the policy,
        // whose window gate defers it — a night Force tick or a cap
        // retry landing in 02:00-07:00 Tehran never sends at night.
        if (row.id.startsWith('pub:scheduled:') && isInPublishWindow(nowMs)) {
          const sent = await sendClaimed(row, generation, draft, nowMs, true);
          if (sent.outcome === 'sent' || sent.outcome === 'healed_from_evidence') {
            historyCache.history = undefined;
          }
          details.push(sent);
          continue;
        }
        const decision = await buildPolicyDecision(row, draft, nowMs, poolCategories, poolLayouts, {
          waitingCount: dueCount,
          sourcePublishedAtMs: storySources.get(row.story_id)?.publishedAtMs ?? null,
          cache: historyCache,
        });
        if (!decision.ok) {
          const written = await markClaimedDeadLetter(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: decision.code,
            nowMs,
          });
          details.push(
            written.kind === 'written'
              ? {
                  publicationId: row.id,
                  draftId: row.draft_id,
                  outcome: 'dead_lettered',
                  code: decision.code,
                }
              : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' },
          );
          continue;
        }
        if (!decision.decision.ok) {
          // A typed psp1 input failure on a validated score is a policy
          // data bug: loud, terminal, never a silent release loop.
          const written = await markClaimedDeadLetter(deps.executor, {
            publicationId: row.id,
            generation,
            errorCode: decision.decision.reason,
            nowMs,
          });
          details.push(
            written.kind === 'written'
              ? {
                  publicationId: row.id,
                  draftId: row.draft_id,
                  outcome: 'dead_lettered',
                  code: decision.decision.reason,
                }
              : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' },
          );
          continue;
        }
        if (decision.decision.outcome === 'defer') {
          const release = planReleaseAfterScheduleDecision({ dueAtMs: null, nowMs });
          if (!release.ok) {
            throw new AppError('internal_error');
          }
          const written = await releaseClaimed(deps.executor, {
            publicationId: row.id,
            generation,
            runAfterMs: release.runAfterMs,
            scheduledAtMs: release.scheduledAtMs,
            nowMs,
          });
          details.push(
            written.kind === 'written'
              ? { publicationId: row.id, draftId: row.draft_id, outcome: 'deferred_policy' }
              : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' },
          );
          continue;
        }
        if (decision.decision.dueAtMs > nowMs) {
          const release = planReleaseAfterScheduleDecision({
            dueAtMs: decision.decision.dueAtMs,
            nowMs,
          });
          if (!release.ok) {
            throw new AppError('internal_error');
          }
          const written = await releaseClaimed(deps.executor, {
            publicationId: row.id,
            generation,
            runAfterMs: release.runAfterMs,
            scheduledAtMs: release.scheduledAtMs,
            nowMs,
          });
          details.push(
            written.kind === 'written'
              ? {
                  publicationId: row.id,
                  draftId: row.draft_id,
                  outcome: 'deferred_time',
                  dueAtMs: decision.decision.dueAtMs,
                }
              : { publicationId: row.id, draftId: row.draft_id, outcome: 'fence_rejected' },
          );
          continue;
        }
        const sent = await sendClaimed(row, generation, draft, nowMs);
        if (sent.outcome === 'sent' || sent.outcome === 'healed_from_evidence') {
          historyCache.history = undefined; // next row must see this send
        }
        details.push(sent);
      }
      return {
        scannedAtMs: nowMs,
        gateEnabled: true,
        decisionOnly: false,
        misconfigured: false,
        dueCount,
        processed: details.length,
        reclaimed,
        uncertainParked,
        uncertaintyHealed,
        details,
      };
    },

    /** ADR-0085 — the owner-ordered immediate send (see `publishOne`). */
    publishOne,
  };
}

/** ADR-0085 — the scheduler handle the panel and cron entrypoints share. */
export type PublicationScheduler = ReturnType<typeof createPublicationScheduler>;
