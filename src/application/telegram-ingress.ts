/**
 * Telegram ingress pipeline (Phase 2A, corrected by ADR-0027, lifecycle
 * completed by ADR-0030/0031/0032, FINAL CORRECTION v1.2.3: generation-fenced
 * ownership and honest terminal-transition acknowledgement).
 *
 * Orchestrates, for one verified and parsed Update:
 *   1. durable claim by update_id — SIX claim outcomes (ADR-0030/0031):
 *        claimed (new, lease set, generation 1) | reclaimed_retryable
 *        (failed-retryable -> claimed) | reclaimed_stale (expired-lease ->
 *        claimed) — each won by exactly one concurrent caller and each
 *        CARRYING ITS CLAIM GENERATION (attempt_count, the fencing token) |
 *        already_processed (terminal, ack) | permanently_failed (terminal,
 *        ack, never re-executed) | in_flight (an ACTIVE lease is held
 *        elsewhere). Duplicates of PROCESSED updates are acknowledged
 *        WITHOUT reprocessing; in-flight claims are NOT acknowledged as
 *        success (safe 503 semantics so Telegram keeps redelivering until
 *        the lease resolves); a FAILED row is atomically reclaimable when
 *        retryable, or terminal when permanent, so a temporary failure can
 *        never permanently lose an update and a permanent failure can never
 *        execute twice.
 *   2. routing of the claimed update (command/authorization contracts are
 *      wired by their owning slices) producing TYPED actions (send_message /
 *      denied / answer_callback / set_admin_ui_language / noop). An
 *      authorization DENIAL is a successfully handled action, never a
 *      processing failure.
 *   2b. ADMIN UI LANGUAGE (Phase 2B correction, v1.2.5, ADR-0034; write
 *      ordering corrected in v1.2.6, ADR-0035): for an
 *      AUTHORIZED actor the pipeline loads the actor's durable admin UI
 *      language preference (existing `settings` table, per-admin key
 *      namespace; English default) and passes it to the router so every
 *      response is rendered in the sender's own language. This preference is
 *      presentation-only — it never touches editorial/channel language. A
 *      `set_admin_ui_language` action persists the choice FIRST through the
 *      store FENCED BY THE MESSAGE'S TELEGRAM-ASSIGNED ORDER METADATA
 *      `(date, message_id)` (an older retried message can never overwrite a
 *      newer choice — and update_id is deliberately NOT the order: Telegram
 *      may randomize it after a week idle; local arrival time would let an
 *      old retry win); the fence outcome decides which pre-composed
 *      confirmation is sent. A storage failure propagates as a retryable
 *      failure and never produces a false successful confirmation.
 *   3. a GENERATION-FENCED terminal transition (final correction v1.2.3):
 *      the pipeline retains the generation returned by the claim and passes
 *      it to EVERY terminal transition, so a stale Worker resuming after a
 *      newer reclaim can never mutate the newer owner's claim (a fenced
 *      transition returns false — never an overwrite).
 *   4. FAILURE CLASSIFICATION (ADR-0031):
 *        - RETRYABLE failures (Telegram timeout/network/429/5xx, database
 *          and service-unavailability, unknown internal errors) mark the row
 *          `failed` with failure_class='retryable' (lease cleared) and
 *          PROPAGATE a safe AppError with HTTP 503 semantics — the webhook
 *          does NOT answer 200, so Telegram redelivers and the failed row is
 *          reclaimed (exactly one concurrent reclaim wins).
 *        - PERMANENT failures (Telegram 4xx client errors, configuration
 *          errors, deterministic internal rejections) mark the row `failed`
 *          with failure_class='permanent' (lease cleared) and are
 *          ACKNOWLEDGED with 200 — no infinite retry loop, and the persisted
 *          class makes the row TERMINAL: reclaim is impossible, every later
 *          delivery observes permanently_failed without executing.
 *        - If even the failure marking fails (throws OR is rejected by the
 *          fence), the row stays `claimed` with a lease; the original 503
 *          still propagates, and after lease expiry a later delivery
 *          reclaims the abandoned claim (reclaimed_stale, ADR-0030).
 *   5. TERMINAL-TRANSITION ACKNOWLEDGEMENT DISCIPLINE (final correction
 *      v1.2.3): HTTP 200 is emitted ONLY after a terminal state is durably
 *      persisted.
 *        - processed: the fenced transition returning true is the ONLY path
 *          to the `processed` outcome and its success log; a rejected
 *          transition (stale owner) or a storage error produces safe
 *          retryable 503 semantics — never a false-success 200, even though
 *          the outbound action may already have executed.
 *        - permanent failure: the 200 acknowledgement happens only after
 *          failure_class='permanent' is DURABLY stored; persistence that
 *          returns false or throws is a storage/service availability failure
 *          (regardless of the original failure class) and answers 503.
 *        - Logging distinguishes terminal_transition_succeeded,
 *          terminal_transition_rejected (stale_owner), and
 *          terminal_transition_failed (storage_error) with stable fields.
 *   6. MISSING OUTBOUND CLIENT: a noop action completes safely without a
 *      Bot API client (offline mode). An OUTBOUND action (send_message /
 *      denied / answer_callback) without a client is a retryable
 *      `service_unavailable` — never silently skipped-and-acked, so the
 *      absence of BOT_TOKEN can never falsely produce successful processing.
 *
 * DELIVERY GUARANTEE — HONEST WORDING (ADR-0032): this pipeline provides
 * DURABLE AT-LEAST-ONCE PROCESSING with duplicate suppression BEFORE
 * execution, plus BOUNDED DUPLICATE RISK for ambiguous external side
 * effects. Exactly-once DATABASE claim ownership does NOT imply exactly-once
 * TELEGRAM MESSAGE DELIVERY: if Telegram accepts a sendMessage but the Worker
 * loses the response or the processed transition fails, the next delivery may
 * send the same message again (Telegram's Bot API offers no
 * application-provided idempotency key). The durable claim makes every
 * EXECUTION DECISION a single winner; it cannot make an external side effect
 * retractable. Publishing-side duplicate mitigation and reconciliation are a
 * recorded roadmap requirement before autonomous channel publishing is
 * enabled.
 *
 * The claim happens FIRST and is durable in D1 — there is no in-memory-only
 * deduplication and KV is never the authority (ADR-0025). Concurrent
 * duplicate deliveries produce exactly one execution winner; losers see the
 * existing row's state.
 *
 * Logging discipline: only update_id (the idempotency key), stable event
 * names, status words, action types, and role names are logged. Telegram
 * payload fields (text, chat ids, user ids, callback data) never become
 * log fields.
 */
import type { DbExecutor } from '../adapters/db/db-executor';
import {
  claimTelegramUpdate,
  markTelegramUpdateFailed,
  markTelegramUpdateProcessed,
  type TelegramUpdateFailureClass,
} from '../adapters/telegram/update-claims';
import { TelegramApiError } from '../adapters/telegram/bot-api-client';
import type { ParsedUpdate } from '../adapters/telegram/update-parser';
import type { ActorResolution, AuthorizationService } from '../admin/authorization';
import type { CommandRouter, TelegramAction } from '../admin/command-router';
import {
  escapeTelegramHtml,
  isSafeTelegramHtml,
  type TelegramSafeHtml,
} from '../admin/telegram-html';
import type { AdminUiLanguage } from '../admin/ui-language';
import { createAdminUiLanguageStore } from '../adapters/db/admin-ui-language-store';
import type {
  TelegramBotApiClient,
  TelegramRichBlock,
  TelegramRichTextClient,
} from '../adapters/telegram/bot-api-client';
import { AppError, toAppError, type AppErrorCode } from '../shared/errors/app-error';
import type { Clock } from '../shared/time/clock';
import type { Logger } from '../observability/logger';
import type { EditorialReviewService } from './editorial/draft-review-view';
import type { AdminQueueViewService } from './publishing/queue-view-service';
import type { AdminQueueDispositionService } from './publishing/queue-disposition-service';
import type { AdminStoryViewService } from './publishing/story-view-service';
import type { AdminPostButtons, AdminPostService } from './admin-post/admin-post-service';
import type { InboundPipelineService } from './inbound/inbound-pipeline-service';
import type { AdminAlbumCaptureService } from './media/album-capture-service';
import type { AdminManageService } from './admin-manage/admin-manage-service';
import type { AdminPanelService } from './admin-panel/admin-panel-service';
import type { ReadyPostService } from './admin-panel/ready-post-service';
import type { PostManagementService } from './publishing/post-management-service';
import { ADMIN_PANEL_STRINGS } from '../admin/panel-strings';
import { QUEUE_CANCEL_TOKEN_ACTION } from '../domain/publishing/queue-disposition';
import { ADMIN_QUEUE_STRINGS } from '../admin/queue-strings';
import type { PostContentDocument } from '../domain/admin-post/post-content';

export type TelegramUpdateOutcome = 'processed' | 'duplicate' | 'failed';

/** How a processing failure must be handled at the lifecycle boundary. */
export type ProcessingFailureClass = TelegramUpdateFailureClass;

/**
 * AppError codes that describe DETERMINISTIC conditions: retrying the same
 * delivery cannot succeed, so the update is marked failed (failure_class =
 * 'permanent' — TERMINAL, ADR-0031) and acknowledged (200) to avoid an
 * infinite redelivery loop.
 *
 * Everything else — database and service-availability codes, and any
 * UNKNOWN error shape — is classified RETRYABLE by default (fail-safe
 * toward redelivery): a transient outage must never permanently lose an
 * update. The cost of a wrong retryable guess is bounded (durable claims
 * prevent double execution decisions and Telegram's redelivery window is
 * finite); the cost of a wrong permanent guess is permanent update loss.
 */
const PERMANENT_APP_ERROR_CODES: ReadonlySet<AppErrorCode> = new Set([
  'bad_request',
  'unauthorized',
  'not_found',
  'method_not_allowed',
  'payload_too_large',
  'unsupported_media_type',
  'config_invalid',
  // Deliberate deterministic rejections (e.g. a failed Telegram-safe HTML
  // gate) throw this code — retrying cannot change the outcome.
  'internal_error',
]);

/**
 * Classify a processing failure. A denied command is NOT a failure — the
 * router returns a typed `denied` action for it, which executes normally.
 */
export function classifyProcessingFailure(error: unknown): ProcessingFailureClass {
  if (error instanceof TelegramApiError) {
    // The Bot API client already carries the authoritative classification:
    // timeout/network/429/5xx retryable; 4xx and malformed responses permanent.
    return error.retryable ? 'retryable' : 'permanent';
  }
  if (error instanceof AppError) {
    return PERMANENT_APP_ERROR_CODES.has(error.code) ? 'permanent' : 'retryable';
  }
  // Unknown thrown values (driver errors not yet mapped, runtime faults)
  // default to retryable — bounded redelivery instead of permanent loss.
  return 'retryable';
}

export interface TelegramIngressDeps {
  readonly executor: DbExecutor;
  readonly authorization: AuthorizationService;
  readonly commandRouter: CommandRouter;
  /** Optional: absent (no BOT_TOKEN) means offline mode — noop actions
   *  complete; outbound actions fail as retryable service_unavailable.
   *  R1.20-R: the combined client factory also carries the rich-text
   *  methods; a legacy client without them keeps working for every legacy
   *  action, and admin-post PREVIEW sends fail honestly without them. */
  readonly botApi?: TelegramBotApiClient & Partial<TelegramRichTextClient>;
  /**
   * R1.18 (ADR-0046): the injected read-only editorial review service that
   * executes the typed `drafts_list` / `drafts_detail` actions the router
   * emits while the `ADMIN_REVIEW_ENABLED` gate is ON. The router itself
   * NEVER queries D1; when this service is absent, such an action fails
   * retryably (honest service_unavailable — never silently skipped).
   */
  readonly editorialReview?: EditorialReviewService;
  /**
   * Phase 9A: the injected read-only publication-queue view service that
   * executes the typed `queue_view` action the router emits while the
   * `ADMIN_QUEUE_ENABLED` gate is ON. The router NEVER queries D1; when
   * the service is absent the action fails retryably (honest
   * service_unavailable — never silently skipped).
   */
  readonly adminQueueView?: AdminQueueViewService;
  /**
   * Phase 9C: the injected write-capable queue disposition service that
   * executes the typed `queue_detail` action and the
   * `queue.cancel_publication` token callbacks the dispatcher routes. The
   * router NEVER queries D1; when the service is absent the action fails
   * retryably (honest service_unavailable — never silently skipped).
   */
  readonly adminQueueDisposition?: AdminQueueDispositionService;
  /**
   * Phase 9D: the injected album-capture service that executes the typed
   * `album_capture_command` / `album_capture_media` actions the router
   * emits while the `ADMIN_ALBUM_CAPTURE_ENABLED` gate is ON. The router
   * NEVER queries D1; when the service is absent the action fails
   * retryably (honest service_unavailable — never silently skipped).
   */
  readonly albumCapture?: AdminAlbumCaptureService;
  /**
   * Phase 9B: the injected read-only story view service that executes the
   * typed `story_view` action the router emits while the
   * `ADMIN_STORY_ENABLED` gate is ON. The router NEVER queries D1; when
   * the service is absent the action fails retryably (honest
   * service_unavailable — never silently skipped).
   */
  readonly adminStoryView?: AdminStoryViewService;
  /**
   * R1.20-R: the injected admin post pipeline service that executes the
   * typed `admin_post_*` actions the router emits while the
   * `ADMIN_POST_ENABLED` gate is ON. Absent = retryable wiring failure,
   * never a silent skip.
   */
  readonly adminPost?: AdminPostService;
  /**
   * Slice 4: the injected inbound AI-admin pipeline service that owns the
   * `inbound.*` token callbacks (approval previews) the dispatcher routes.
   * It is also the delegate of `adminPost.capture` when no capture session
   * is open — the wiring lives in the admin-post service, not here. Absent
   * = retryable wiring failure, never a silent skip.
   */
  readonly inbound?: InboundPipelineService;
  /**
   * Issue #8: the injected owner-only admin management service that
   * executes the typed `admin_manage_*` actions the router emits while
   * the `ADMIN_MANAGE_ENABLED` gate is ON, and the `admins.*` token
   * callbacks the dispatcher routes. Absent = retryable wiring failure,
   * never a silent skip.
   */
  readonly adminManage?: AdminManageService;
  /**
   * Slice 3: the injected admin panel service that executes the typed
   * `panel_start` / `panel_main` / `panel_screen` actions the router
   * emits while the `ADMIN_PANEL_ENABLED` gate is ON, and the `panel.*`
   * token callbacks the dispatcher routes. Absent = retryable wiring
   * failure, never a silent skip. Settings only — it never sends a post.
   */
  readonly adminPanel?: AdminPanelService;
  /**
   * ADR-0085 — the injected READY-post sender that delivers the
   * `ready_post` results the panel service returns (Manual trigger in
   * approval mode, Manual dry run). Absent = the honest unavailable
   * toast; the publication still publishes on the next tick.
   */
  readonly readyPost?: ReadyPostService;
  /**
   * Slice 6: the injected post-management service that owns the
   * `panel.*` posts callbacks and the in-place edit capture the
   * dispatcher routes. Absent = the edit capture is never checked
   * (a text message falls through to the admin-post capture as
   * before) — never a silent skip of the panel itself.
   */
  readonly postManagement?: PostManagementService;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface TelegramIngress {
  /**
   * Run the durable lifecycle for one parsed update.
   * Resolves with a terminal outcome (`processed` | `duplicate` | `failed`)
   * — or REJECTS with an AppError (HTTP 503 semantics) when processing
   * failed retryably, when the update is still in-flight under an active
   * claim lease, or when the terminal transition could not be durably
   * persisted — so the caller never acknowledges a lost, ambiguous, or
   * unpersisted update with a false success.
   */
  processUpdate(update: ParsedUpdate): Promise<TelegramUpdateOutcome>;
}

export function createTelegramIngress(deps: TelegramIngressDeps): TelegramIngress {
  const {
    executor,
    authorization,
    commandRouter,
    botApi,
    editorialReview,
    adminQueueView,
    adminQueueDisposition,
    adminStoryView,
    albumCapture,
    adminPost,
    adminManage,
    adminPanel,
    readyPost,
    postManagement,
    inbound,
    clock,
    logger,
  } = deps;

  /**
   * Per-admin admin-UI-language store over the EXISTING settings table,
   * built on the same executor as every other D1 access in this pipeline
   * (always wired — no separate dependency to forget).
   */
  const adminUiLanguageStore = createAdminUiLanguageStore(executor);

  /**
   * An outbound action REQUIRES a client: without one the action is not
   * silently skipped — it fails retryably so the update is not falsely
   * marked processed (BOT_TOKEN absence never fakes success).
   */
  function requireBotApi(actionType: string): TelegramBotApiClient {
    if (botApi === undefined) {
      logger.warn('telegram.action.outbound_unavailable', { action: actionType });
      throw new AppError('service_unavailable');
    }
    return botApi;
  }

  async function sendSafely(
    chatId: number,
    text: TelegramSafeHtml,
    actionType: string,
    buttons?: AdminPostButtons,
  ): Promise<void> {
    const client = requireBotApi(actionType);
    // Defense-in-depth: only builder-composed text may reach the Bot API.
    if (!isSafeTelegramHtml(text)) {
      logger.error('telegram.action.html_rejected', { action: actionType });
      throw new AppError('internal_error');
    }
    await client.sendMessage({
      chatId,
      text,
      ...(buttons !== undefined && buttons.length > 0
        ? { replyMarkup: { inline_keyboard: buttons } }
        : {}),
    });
  }

  /**
   * Phase 62 (ADR-0091) — send a panel reply as rich blocks when the
   * screen provides them, falling back to the HTML `text` when it does
   * not (or when the client lacks the blocks method — a fake, or an
   * older deployment). The fallback is the SAME screen, not a downgrade.
   */
  async function sendPanelReply(
    chatId: number,
    text: TelegramSafeHtml,
    actionType: string,
    buttons?: AdminPostButtons,
    richBlocks?: readonly TelegramRichBlock[],
  ): Promise<void> {
    if (richBlocks !== undefined && richBlocks.length > 0) {
      try {
        const rich = requireRichApi(actionType);
        if (typeof rich.sendRichMessageBlocks === 'function') {
          await rich.sendRichMessageBlocks({
            chatId,
            blocks: richBlocks,
            ...(buttons !== undefined && buttons.length > 0
              ? { replyMarkup: { inline_keyboard: buttons } }
              : {}),
          });
          return;
        }
      } catch {
        logger.warn('telegram.action.panel_rich_unavailable', { action: actionType });
      }
    }
    await sendSafely(chatId, text, actionType, buttons);
  }

  /** The rich-text transport methods (R1.19) for admin-post preview sends. */
  function requireRichApi(actionType: string): TelegramRichTextClient {
    if (botApi === undefined || botApi.sendMessageRich === undefined) {
      logger.warn('telegram.action.rich_unavailable', { action: actionType });
      throw new AppError('service_unavailable');
    }
    return botApi as TelegramRichTextClient;
  }

  /**
   * R1.21: deliver ONE stored version to the preview chat in its EXACT
   * stored shape — the same dispatch the channel send uses, through the same
   * client. A media version whose client lacks the media capability fails
   * retryably (honest unavailability — never a textified downgrade).
   */
  async function sendAdminPostContent(
    rich: TelegramRichTextClient,
    chatId: number,
    content: PostContentDocument,
  ): Promise<void> {
    if (content.media === 'photo' || content.media === 'video') {
      if (content.fileId === undefined) {
        logger.error('telegram.action.preview_media_invalid', { media: content.media });
        throw new AppError('internal_error');
      }
      if (content.media === 'photo' && typeof rich.sendPhotoRich !== 'function') {
        logger.warn('telegram.action.rich_media_unavailable', { media: 'photo' });
        throw new AppError('service_unavailable');
      }
      if (content.media === 'video' && typeof rich.sendVideoRich !== 'function') {
        logger.warn('telegram.action.rich_media_unavailable', { media: 'video' });
        throw new AppError('service_unavailable');
      }
      if (content.media === 'photo') {
        await rich.sendPhotoRich({
          chatId,
          photo: content.fileId,
          ...(content.caption !== undefined ? { caption: content.caption } : {}),
        });
        return;
      }
      await rich.sendVideoRich({
        chatId,
        video: content.fileId,
        ...(content.caption !== undefined ? { caption: content.caption } : {}),
      });
      return;
    }
    if (content.text === undefined) {
      logger.error('telegram.action.preview_content_invalid');
      throw new AppError('internal_error');
    }
    await rich.sendMessageRich({ chatId, content: content.text });
  }

  /** Execute one admin-post service action and deliver its outbound result. */
  async function executeAdminPost(
    action:
      | Extract<TelegramAction, { readonly type: 'admin_post_start' }>
      | Extract<TelegramAction, { readonly type: 'admin_post_capture' }>
      | Extract<TelegramAction, { readonly type: 'admin_post_preview' }>
      | Extract<TelegramAction, { readonly type: 'admin_post_status' }>
      | Extract<TelegramAction, { readonly type: 'admin_post_cancel' }>
      | Extract<TelegramAction, { readonly type: 'admin_post_from_editorial' }>
      | Extract<TelegramAction, { readonly type: 'admin_post_callback' }>,
  ): Promise<void> {
    if (
      action.type === 'admin_post_capture' &&
      action.kind === 'message' &&
      action.hasText &&
      postManagement !== undefined
    ) {
      // Slice 6 — an open in-place edit capture consumes the admin's next
      // text message INSTEAD of the admin-post capture: the edit completes
      // through the post-management service and the message never becomes
      // a new post. No capture (or an expired one) falls through to the
      // exact admin-post path below.
      const capture = await postManagement.peekEditCapture({
        telegramUserId: action.telegramUserId,
      });
      if (capture !== null) {
        const outcome = await postManagement.completeEdit({
          telegramUserId: action.telegramUserId,
          role: action.role,
          text: action.text ?? '',
        });
        const strings = ADMIN_PANEL_STRINGS[action.uiLanguage];
        const reply =
          outcome.kind === 'edited'
            ? strings.callbackEditDone
            : outcome.kind === 'invalid_text'
              ? strings.callbackEditInvalidText
              : outcome.kind === 'edit_failed_retryable'
                ? strings.callbackEditFailedRetryable
                : strings.callbackEditFailed;
        await sendSafely(action.chatId, escapeTelegramHtml(reply), 'post_management_edit_reply');
        return;
      }
    }

    if (adminPost === undefined) {
      logger.warn('telegram.action.admin_post_unavailable', { action: action.type });
      throw new AppError('service_unavailable');
    }

    if (action.type === 'admin_post_callback') {
      // Slice 4: an `inbound.*` token (approval preview) can arrive here
      // when only the admin-post gate is on — the router sends every `a:`
      // callback to the admin-post service unless a dispatcher gate
      // (panel/queue/admins) is on. Pre-read the token's server-side
      // action (no consume) and hand inbound tokens to the inbound
      // service; every other token keeps the exact R1.20-R admin-post
      // path below, including its invalid-token wording.
      const tokenRow = await executor.first<{ readonly action: string }>({
        sql: 'SELECT action FROM admin_action_tokens WHERE id = ?',
        params: [action.token],
      });
      if (tokenRow !== null && tokenRow.action.startsWith('inbound.')) {
        if (inbound === undefined) {
          logger.warn('telegram.action.inbound_unavailable', { action: action.type });
          throw new AppError('service_unavailable');
        }
        const inboundResult = await inbound.handleCallback({
          telegramUserId: action.telegramUserId,
          role: action.role,
          uiLanguage: action.uiLanguage,
          token: action.token,
        });
        await requireBotApi('admin_post_callback').answerCallbackQuery({
          callbackQueryId: action.callbackQueryId,
          text: inboundResult.callbackText,
        });
        return;
      }
      const result = await adminPost.handleCallback({
        telegramUserId: action.telegramUserId,
        role: action.role,
        uiLanguage: action.uiLanguage,
        token: action.token,
      });
      if (result.kind === 'answer') {
        await requireBotApi('admin_post_callback').answerCallbackQuery({
          callbackQueryId: action.callbackQueryId,
          text: result.callbackText,
        });
      }
      return;
    }

    const result = await (async () => {
      switch (action.type) {
        case 'admin_post_start':
          return adminPost.startSession({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            updateId: action.updateId,
          });
        case 'admin_post_capture':
          return adminPost.capture({
            chatId: action.chatId,
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            updateId: action.updateId,
            kind: action.kind,
            sourceMessageId: action.sourceMessageId,
            text: action.text,
            hasText: action.hasText,
            richText: action.richText,
            media: action.media,
            richCaption: action.richCaption,
            inMediaGroup: action.inMediaGroup,
            hasMediaAttachment: action.hasMediaAttachment,
          });
        case 'admin_post_preview':
          return adminPost.preview({
            chatId: action.chatId,
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            updateId: action.updateId,
            draftId: action.draftId,
          });
        case 'admin_post_status':
          return adminPost.status({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            draftId: action.draftId,
          });
        case 'admin_post_cancel':
          return adminPost.cancel({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
          });
        case 'admin_post_from_editorial':
          return adminPost.createFromEditorial({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            updateId: action.updateId,
            editorialDraftId: action.editorialDraftId,
          });
      }
    })();
    if (result === undefined || result.kind === 'answer' || result.kind === 'none') {
      return;
    }

    switch (result.kind) {
      case 'reply':
        await sendSafely(action.chatId, result.text, 'admin_post_reply', result.buttons);
        return;
      case 'preview': {
        // CONTROL/CONTENT SEPARATION: the content message is the EXACT
        // stored version (R1.21: text+entities for text posts, sendPhoto/
        // sendVideo + caption envelope for single-media posts — NO parse_mode
        // anywhere); the control message (label + buttons) travels separately
        // so the content text and its UTF-16 offsets are never altered by
        // admin surface data.
        // Slice 4: a classic-decided preview carries `classicText` instead —
        // it renders as classic HTML so the preview shows the exact form
        // that will be published.
        if (result.classicText !== undefined) {
          await sendSafely(action.chatId, result.classicText, 'admin_post_preview_classic');
        } else {
          const rich = requireRichApi('admin_post_preview');
          await sendAdminPostContent(rich, action.chatId, result.content);
        }
        for (const part of result.continuations ?? []) {
          if ('classicText' in part) {
            await sendSafely(action.chatId, part.classicText, 'admin_post_preview_classic');
          } else {
            await sendAdminPostContent(
              requireRichApi('admin_post_preview'),
              action.chatId,
              part.content,
            );
          }
        }
        await sendSafely(action.chatId, result.control, 'admin_post_control', result.buttons);
        return;
      }
    }
  }

  /** Execute one admin-manage service action and deliver its outbound result. */
  async function executeAdminManage(
    action:
      | Extract<TelegramAction, { readonly type: 'admin_manage_list' }>
      | Extract<TelegramAction, { readonly type: 'admin_manage_add' }>
      | Extract<TelegramAction, { readonly type: 'admin_manage_remove' }>
      | Extract<TelegramAction, { readonly type: 'admin_manage_role' }>,
  ): Promise<void> {
    if (adminManage === undefined) {
      logger.warn('telegram.action.admin_manage_unavailable', { action: action.type });
      throw new AppError('service_unavailable');
    }
    const result = await (async () => {
      switch (action.type) {
        case 'admin_manage_list':
          return adminManage.list({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
          });
        case 'admin_manage_add':
          return adminManage.requestAdd({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            targetUserId: action.targetUserId,
            targetRole: action.targetRole,
          });
        case 'admin_manage_remove':
          return adminManage.requestRemove({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            targetUserId: action.targetUserId,
          });
        case 'admin_manage_role':
          return adminManage.requestRole({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
            targetUserId: action.targetUserId,
            targetRole: action.targetRole,
          });
      }
    })();
    await sendSafely(action.chatId, result.text, 'admin_manage_reply', result.buttons);
  }

  /** Execute one admin-panel service action and deliver its outbound result. */
  async function executeAdminPanel(
    action:
      | Extract<TelegramAction, { readonly type: 'panel_main' }>
      | Extract<TelegramAction, { readonly type: 'panel_screen' }>
      | Extract<TelegramAction, { readonly type: 'panel_set_cap' }>
      | Extract<TelegramAction, { readonly type: 'panel_start' }>,
  ): Promise<void> {
    if (adminPanel === undefined) {
      logger.warn('telegram.action.admin_panel_unavailable', { action: action.type });
      throw new AppError('service_unavailable');
    }
    const result =
      action.type === 'panel_start'
        ? await adminPanel.start({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: action.uiLanguage,
          })
        : action.type === 'panel_main'
          ? await adminPanel.main({
              telegramUserId: action.telegramUserId,
              role: action.role,
              uiLanguage: action.uiLanguage,
            })
          : action.type === 'panel_set_cap'
            ? await adminPanel.setCap({
                telegramUserId: action.telegramUserId,
                role: action.role,
                uiLanguage: action.uiLanguage,
                cap: action.cap,
              })
            : await adminPanel.screen({
                telegramUserId: action.telegramUserId,
                role: action.role,
                uiLanguage: action.uiLanguage,
                screen: action.screen,
              });
    const buttons = result.buttons as AdminPostButtons | undefined;
    await sendPanelReply(
      action.chatId,
      result.text,
      'admin_panel_reply',
      buttons,
      result.richBlocks,
    );
  }

  /**
   * ADR-0085 — edit a message in place (panel navigation + READY-post
   * outcomes). Best-effort by design: the common failure is the no-op
   * "message is not modified" on a Refresh with no changes, which is
   * exactly correct to swallow — the caller still answers the
   * callback, so the tap never hangs. Returns false on any failure
   * (the caller degrades to the toast only).
   */
  async function editPanelMessage(
    chatId: number,
    messageId: number,
    text: TelegramSafeHtml,
    buttons?: AdminPostButtons,
    richBlocks?: readonly TelegramRichBlock[],
  ): Promise<boolean> {
    // Phase 62 (ADR-0091): a rich screen edits via the blocks variant;
    // a missing method or a failed edit falls back to the HTML edit.
    if (richBlocks !== undefined && richBlocks.length > 0) {
      try {
        const rich = requireRichApi('panel_callback_edit');
        if (typeof rich.editRichMessageBlocks === 'function') {
          return await rich.editRichMessageBlocks({
            chatId,
            messageId,
            blocks: richBlocks,
            ...(buttons !== undefined && buttons.length > 0
              ? { replyMarkup: { inline_keyboard: buttons } }
              : {}),
          });
        }
      } catch {
        logger.warn('telegram.action.panel_callback_edit_failed', {
          action: 'panel_callback_edit',
        });
      }
    }
    const client = requireBotApi('panel_callback_edit');
    if (!isSafeTelegramHtml(text)) {
      logger.error('telegram.action.html_rejected', { action: 'panel_callback_edit' });
      return false;
    }
    try {
      return await client.editMessageText({
        chatId,
        messageId,
        text,
        ...(buttons !== undefined && buttons.length > 0
          ? { replyMarkup: { inline_keyboard: buttons } }
          : {}),
      });
    } catch {
      logger.warn('telegram.action.panel_callback_edit_failed', {
        action: 'panel_callback_edit',
      });
      return false;
    }
  }

  /** Execute a routed action against the injected Bot API client. */
  async function executeAction(action: TelegramAction): Promise<void> {
    switch (action.type) {
      case 'noop':
        return;
      case 'send_message':
        await sendSafely(action.chatId, action.text, 'send_message', action.buttons);
        return;
      case 'denied':
        await sendSafely(action.chatId, action.text, 'denied');
        return;
      case 'answer_callback':
        await requireBotApi('answer_callback').answerCallbackQuery({
          callbackQueryId: action.callbackQueryId,
        });
        return;
      case 'drafts_list': {
        // R1.18 read-only review: the query happens in the injected service;
        // a missing service is a retryable wiring failure, never a silent
        // skip-and-ack and never a fabricated empty reply.
        if (editorialReview === undefined) {
          logger.warn('telegram.action.review_unavailable', { action: action.type });
          throw new AppError('service_unavailable');
        }
        const view = await editorialReview.draftsList(action.uiLanguage);
        await sendSafely(action.chatId, view, 'drafts_list');
        return;
      }
      case 'drafts_detail': {
        if (editorialReview === undefined) {
          logger.warn('telegram.action.review_unavailable', { action: action.type });
          throw new AppError('service_unavailable');
        }
        const view = await editorialReview.draftsDetail(action.draftId, action.uiLanguage);
        await sendSafely(action.chatId, view, 'drafts_detail');
        return;
      }
      case 'queue_view': {
        // Phase 9A read-only queue: the reads happen in the injected
        // service; a missing service is a retryable wiring failure, never
        // a silent skip and never a fabricated empty reply.
        if (adminQueueView === undefined) {
          logger.warn('telegram.action.queue_unavailable', { action: action.type });
          throw new AppError('service_unavailable');
        }
        const view = await adminQueueView.queueView(action.uiLanguage);
        await sendSafely(action.chatId, view, 'queue_view');
        return;
      }
      case 'story_view': {
        // Phase 9B read-only story surface: the reads happen in the
        // injected service; a missing service is a retryable wiring
        // failure, never a silent skip and never a fabricated empty reply.
        if (adminStoryView === undefined) {
          logger.warn('telegram.action.story_unavailable', { action: action.type });
          throw new AppError('service_unavailable');
        }
        const view = await adminStoryView.storyView(action.storyId, action.uiLanguage);
        await sendSafely(action.chatId, view, 'story_view');
        return;
      }
      case 'queue_detail': {
        // Phase 9C write-capable queue disposition: the read + the button
        // mint happen in the injected service (the mint is DURABLE before
        // the message is sent); a missing service is a retryable wiring
        // failure, never a silent skip and never a fabricated reply.
        if (adminQueueDisposition === undefined) {
          logger.warn('telegram.action.queue_disposition_unavailable', {
            action: action.type,
          });
          throw new AppError('service_unavailable');
        }
        const detail = await adminQueueDisposition.queueDetail({
          telegramUserId: action.telegramUserId,
          publicationId: action.publicationId,
          role: action.role,
          uiLanguage: action.uiLanguage,
        });
        const buttons = detail.buttons as AdminPostButtons | undefined;
        await sendSafely(action.chatId, detail.text, 'queue_detail', buttons);
        return;
      }
      case 'album_capture_command': {
        // Phase 9D album capture: the fenced session writes happen in the
        // injected service (evidence gathering — NEVER a send path); a
        // missing service is a retryable wiring failure, never a silent
        // skip and never a fabricated reply.
        if (albumCapture === undefined) {
          logger.warn('telegram.action.album_capture_unavailable', { action: action.type });
          throw new AppError('service_unavailable');
        }
        const view = await albumCapture.albumCaptureCommand({
          telegramUserId: action.telegramUserId,
          role: action.role,
          storyId: action.storyId,
          disposition: action.disposition,
          uiLanguage: action.uiLanguage,
        });
        await sendSafely(action.chatId, view.text, 'album_capture_command');
        return;
      }
      case 'album_capture_media': {
        // Phase 9D album capture: ONE media-group member; the service
        // checks the actor's active session and appends under the fence.
        if (albumCapture === undefined) {
          logger.warn('telegram.action.album_capture_unavailable', { action: action.type });
          throw new AppError('service_unavailable');
        }
        const view = await albumCapture.albumCaptureMedia({
          telegramUserId: action.telegramUserId,
          role: action.role,
          mediaKind: action.mediaKind,
          fileId: action.fileId,
          captionText: action.captionText,
          uiLanguage: action.uiLanguage,
        });
        await sendSafely(action.chatId, view.text, 'album_capture_media');
        return;
      }
      case 'action_token_callback': {
        // Phase 9C: the ACTION-AWARE token dispatcher. The token's
        // server-side action is PRE-READ (no consume): the owning service
        // executes its own full consume/validate flow, a foreign/future
        // token is answered honestly with NOTHING consumed, and a missing
        // owning service is the honest retryable wiring failure.
        const tokenRow = await executor.first<{ readonly action: string }>({
          sql: 'SELECT action FROM admin_action_tokens WHERE id = ?',
          params: [action.token],
        });
        const ui = action.uiLanguage;
        const answerInvalid = async (): Promise<void> => {
          await requireBotApi('action_token_callback').answerCallbackQuery({
            callbackQueryId: action.callbackQueryId,
            text: ADMIN_QUEUE_STRINGS[ui].callbackInvalidToken,
          });
        };
        if (tokenRow === null) {
          await answerInvalid();
          return;
        }
        if (tokenRow.action === QUEUE_CANCEL_TOKEN_ACTION) {
          if (adminQueueDisposition === undefined) {
            logger.warn('telegram.action.queue_disposition_unavailable', {
              action: action.type,
            });
            throw new AppError('service_unavailable');
          }
          const result = await adminQueueDisposition.handleCallback({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: ui,
            token: action.token,
          });
          await requireBotApi('action_token_callback').answerCallbackQuery({
            callbackQueryId: action.callbackQueryId,
            text: result.callbackText,
          });
          return;
        }
        if (tokenRow.action.startsWith('admin_post.')) {
          // The admin-post service owns these tokens; its own
          // consume/validate flow is UNCHANGED. Absent service = the
          // honest retryable wiring failure (the token is NOT consumed
          // through the queue path).
          if (adminPost === undefined) {
            logger.warn('telegram.action.admin_post_unavailable', { action: action.type });
            throw new AppError('service_unavailable');
          }
          await executeAdminPost({
            type: 'admin_post_callback',
            callbackQueryId: action.callbackQueryId,
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: ui,
            token: action.token,
          });
          return;
        }
        if (tokenRow.action.startsWith('inbound.')) {
          // Slice 4: the inbound pipeline service owns these tokens
          // (approval previews); its own consume/validate flow applies
          // (the token is NOT consumed through any other path). Absent
          // service = the honest retryable wiring failure.
          if (inbound === undefined) {
            logger.warn('telegram.action.inbound_unavailable', { action: action.type });
            throw new AppError('service_unavailable');
          }
          const result = await inbound.handleCallback({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: ui,
            token: action.token,
          });
          await requireBotApi('action_token_callback').answerCallbackQuery({
            callbackQueryId: action.callbackQueryId,
            text: result.callbackText,
          });
          return;
        }
        if (tokenRow.action.startsWith('admins.')) {
          // Issue #8: the admin-manage service owns these tokens; its
          // own consume/validate flow applies (the token is NOT consumed
          // through any other path). Absent service = the honest
          // retryable wiring failure.
          if (adminManage === undefined) {
            logger.warn('telegram.action.admin_manage_unavailable', {
              action: action.type,
            });
            throw new AppError('service_unavailable');
          }
          const result = await adminManage.handleCallback({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: ui,
            token: action.token,
          });
          await requireBotApi('action_token_callback').answerCallbackQuery({
            callbackQueryId: action.callbackQueryId,
            text: result.callbackText,
          });
          return;
        }
        if (tokenRow.action.startsWith('panel.')) {
          // ADR-0085 — the admin-panel service owns these tokens; its
          // own consume/validate flow applies (the token is NOT consumed
          // through any other path). Absent service = the honest
          // retryable wiring failure. Delivery is IN-PLACE: a `reply`
          // result edits the panel message (text + buttons together) —
          // an edit failure is swallowed with a warn (usually the no-op
          // "not modified") and the callback is still answered. An
          // `asNewMessage` reply goes out as a fresh message instead. A
          // `ready_post` result is mediated to the READY-post sender.
          // An `edit_message` result edits the READY message itself.
          if (adminPanel === undefined) {
            logger.warn('telegram.action.admin_panel_unavailable', {
              action: action.type,
            });
            throw new AppError('service_unavailable');
          }
          const result = await adminPanel.handleCallback({
            telegramUserId: action.telegramUserId,
            role: action.role,
            uiLanguage: ui,
            token: action.token,
            callbackMeta: {
              ...(action.messageId !== undefined ? { messageId: action.messageId } : {}),
              ...(action.messageDateMs !== undefined
                ? { messageDateMs: action.messageDateMs }
                : {}),
              ...(action.updateId !== undefined ? { updateId: action.updateId } : {}),
            },
          });
          const panelBotApi = requireBotApi('action_token_callback');
          if (result.kind === 'answer') {
            await panelBotApi.answerCallbackQuery({
              callbackQueryId: action.callbackQueryId,
              text: result.callbackText,
            });
            return;
          }
          if (result.kind === 'ready_post') {
            // The READY preview goes out through the injected sender; a
            // missing sender is the honest unavailable toast (the
            // publication still publishes on the next tick — nothing is
            // lost).
            if (readyPost === undefined) {
              await panelBotApi.answerCallbackQuery({
                callbackQueryId: action.callbackQueryId,
                text: ADMIN_PANEL_STRINGS[ui].callbackReadyUnavailable,
              });
              return;
            }
            const sent =
              result.dryRun === true
                ? await readyPost.sendDryRunPreview({
                    draftId: result.draftId,
                    strings: ADMIN_PANEL_STRINGS[ui],
                    nowMs: clock.now(),
                  })
                : await readyPost.sendReadyPost({
                    publicationId: result.publicationId,
                    mode: result.mode,
                    strings: ADMIN_PANEL_STRINGS[ui],
                    nowMs: clock.now(),
                  });
            const toast =
              sent.kind === 'sent'
                ? ADMIN_PANEL_STRINGS[ui].callbackManualPreviewSent
                : sent.kind === 'failed'
                  ? ADMIN_PANEL_STRINGS[ui].callbackReadySendFailed
                  : sent.reason === 'render_failed'
                    ? ADMIN_PANEL_STRINGS[ui].callbackReviewUnavailable
                    : ADMIN_PANEL_STRINGS[ui].callbackReadyNotFound;
            await panelBotApi.answerCallbackQuery({
              callbackQueryId: action.callbackQueryId,
              text: toast,
            });
            return;
          }
          if (result.kind === 'edit_message') {
            // An edit of the READY message (not the panel message): a
            // missing chat id degrades to the toast only — the tap's
            // effect already happened; the message stays live.
            if (action.chatId !== undefined) {
              const buttons = result.buttons as AdminPostButtons | undefined;
              await editPanelMessage(action.chatId, result.messageId, result.text, buttons);
            }
            await panelBotApi.answerCallbackQuery({
              callbackQueryId: action.callbackQueryId,
              ...(result.toast !== undefined ? { text: result.toast } : {}),
            });
            return;
          }
          if (
            result.asNewMessage === true ||
            action.chatId === undefined ||
            action.messageId === undefined
          ) {
            if (action.chatId !== undefined) {
              const buttons = result.buttons as AdminPostButtons | undefined;
              await sendPanelReply(
                action.chatId,
                result.text,
                'panel_callback_reply',
                buttons,
                result.richBlocks,
              );
            }
          } else {
            const buttons = result.buttons as AdminPostButtons | undefined;
            await editPanelMessage(
              action.chatId,
              action.messageId,
              result.text,
              buttons,
              result.richBlocks,
            );
          }
          await panelBotApi.answerCallbackQuery({
            callbackQueryId: action.callbackQueryId,
            ...(result.toast !== undefined ? { text: result.toast } : {}),
          });
          return;
        }
        // A foreign/future action: the honest invalid answer with NOTHING
        // consumed — a token can never be burned by the wrong service.
        await answerInvalid();
        return;
      }
      case 'set_admin_ui_language': {
        // PERSIST FIRST, confirm second: a storage failure below throws
        // before any confirmation can exist, so the admin is never told a
        // choice was saved when it was not (honest acknowledgement).
        // ORDERING (v1.2.6, ADR-0035): the fence uses the changing message's
        // TELEGRAM-ASSIGNED order metadata — server date + message_id —
        // carried by the action. The local clock is deliberately NOT used:
        // an old retried message ARRIVES later, so arrival time is no order,
        // and update_id is only the durable dedup boundary (ADR-0025).
        const outcome = await adminUiLanguageStore.savePreference({
          telegramUserId: action.telegramUserId,
          language: action.language,
          updateId: action.updateId,
          changedAtMs: action.changedAtMs,
          messageId: action.messageId,
        });
        logger.info('telegram.action.ui_language_result', { outcome: outcome.kind });
        const text = outcome.kind === 'saved' ? action.savedText : action.staleText;
        await sendSafely(action.chatId, text, 'set_admin_ui_language');
        return;
      }
      case 'admin_post_start':
      case 'admin_post_capture':
      case 'admin_post_preview':
      case 'admin_post_status':
      case 'admin_post_cancel':
      case 'admin_post_from_editorial':
      case 'admin_post_callback':
        await executeAdminPost(action);
        return;
      case 'admin_manage_list':
      case 'admin_manage_add':
      case 'admin_manage_remove':
      case 'admin_manage_role':
        await executeAdminManage(action);
        return;
      case 'panel_main':
      case 'panel_screen':
      case 'panel_set_cap':
      case 'panel_start':
        await executeAdminPanel(action);
        return;
    }
  }

  /**
   * The failure path: classify the error, persist the terminal failed state
   * (FENCED by the owning generation), and answer honestly (final correction
   * v1.2.3):
   * - persisted retryable  -> propagate safe 503 (Telegram redelivers);
   * - persisted permanent  -> resolve 'failed' (HTTP 200 semantics) — ONLY
   *                          after the terminal classification is durably
   *                          stored;
   * - persistence rejected (stale owner) or thrown (storage error) -> safe
   *   503 REGARDLESS of the original failure class: a failure to persist the
   *   terminal transition is a storage/service availability failure, and an
   *   unpersisted terminal state is never acknowledged. The row remains
   *   protected by its current lease and can later be stale-reclaimed
   *   (ADR-0030).
   */
  async function handleProcessingFailure(
    updateId: number,
    expectedAttemptCount: number,
    error: unknown,
  ): Promise<TelegramUpdateOutcome> {
    const failureClass = classifyProcessingFailure(error);
    logger.warn('telegram.update.failed', {
      updateId,
      errorCode: toAppError(error).code,
      retryable: failureClass === 'retryable',
    });

    let persisted: boolean;
    try {
      persisted = await markTelegramUpdateFailed(
        executor,
        updateId,
        expectedAttemptCount,
        clock.now(),
        failureClass,
      );
    } catch (markError) {
      // Storage error while persisting the terminal transition: the row
      // stays `claimed` WITH ITS LEASE (observable); after lease expiry a
      // later delivery atomically reclaims the abandoned claim
      // (reclaimed_stale — ADR-0030). Never let a marking failure mask the
      // original error, and never acknowledge an unpersisted state.
      logger.warn('telegram.update.terminal_transition_failed', {
        updateId,
        transition: 'failed',
        reason: 'storage_error',
        errorCode: toAppError(markError).code,
      });
      throw new AppError('service_unavailable', { cause: error });
    }
    if (!persisted) {
      // FENCE REJECTED the transition: a newer generation owns the claim.
      // This stale owner must never mutate or acknowledge it.
      logger.warn('telegram.update.terminal_transition_rejected', {
        updateId,
        transition: 'failed',
        reason: 'stale_owner',
      });
      throw new AppError('service_unavailable', { cause: error });
    }
    logger.info('telegram.update.terminal_transition_succeeded', {
      updateId,
      transition: 'failed',
      failureClass,
    });

    if (failureClass === 'retryable') {
      // Propagate 503 semantics: the webhook MUST NOT answer 200, so
      // Telegram redelivers and the failed row is reclaimed then.
      throw new AppError('service_unavailable', { cause: error });
    }
    // Permanent (ADR-0031), now DURABLY persisted: acknowledge to avoid an
    // infinite retry loop. TERMINAL: reclaim is impossible and later
    // deliveries observe permanently_failed without executing.
    return 'failed';
  }

  async function processUpdate(update: ParsedUpdate): Promise<TelegramUpdateOutcome> {
    let claim: Awaited<ReturnType<typeof claimTelegramUpdate>>;
    try {
      claim = await claimTelegramUpdate(executor, update.updateId, clock.now());
    } catch (error) {
      // Transient claim failure: the update was NOT durably claimed, so
      // nothing is marked and Telegram's redelivery will retry. The mapped
      // AppError surfaces as a safe 5xx via the worker error path.
      logger.warn('telegram.update.claim_failed', { errorCode: toAppError(error).code });
      throw error;
    }

    switch (claim.kind) {
      case 'already_processed':
        // Terminal success: a safe, successful duplicate (200).
        logger.info('telegram.update.duplicate', {
          updateId: update.updateId,
          existingStatus: 'processed',
        });
        return 'duplicate';
      case 'in_flight':
        // An ACTIVE lease is held by another delivery. This is deliberately
        // NOT acknowledged as a successful duplicate: if the lease holder
        // dies before completing, Telegram must KEEP redelivering until the
        // lease expires and the abandoned claim is reclaimable (ADR-0030).
        // A 200 here could stop redelivery and permanently lose the update.
        logger.warn('telegram.update.in_flight', { updateId: update.updateId });
        throw new AppError('service_unavailable');
      case 'permanently_failed':
        // Terminal failure (ADR-0031): acknowledge WITHOUT executing — the
        // action must never run again for this update.
        logger.info('telegram.update.permanently_failed', { updateId: update.updateId });
        return 'failed';
      case 'claimed':
      case 'reclaimed_retryable':
      case 'reclaimed_stale':
        // This delivery owns the execution decision.
        break;
    }

    // THE CLAIM GENERATION (attempt_count) is the FENCING TOKEN (final
    // correction v1.2.3): every terminal transition below is guarded by it,
    // so this Worker can never mutate a claim that a newer generation has
    // reclaimed in the meantime.
    const generation = claim.attemptCount;

    logger.info('telegram.update.claimed', {
      updateId: update.updateId,
      reclaimed: claim.kind !== 'claimed',
      reclaimedStale: claim.kind === 'reclaimed_stale',
      attempt: generation,
    });

    // Route and execute the action. A failure here goes to the fenced
    // failure path; the processed transition below happens ONLY after the
    // action executed successfully.
    const fromUserId = update.kind === 'unsupported' ? undefined : update.fromUserId;
    let actor: ActorResolution;
    let action: TelegramAction;
    try {
      actor =
        update.kind === 'unsupported'
          ? { kind: 'unauthorized' }
          : await authorization.resolveActor(update.fromUserId);
      // Admin UI language (ADR-0034): resolve the AUTHORIZED sender's own
      // durable preference before routing — presentation only, never
      // editorial. A preference-storage failure is a retryable processing
      // failure (fail-safe toward redelivery), never a silent English
      // fallback and never an authorization denial.
      let uiLanguage: AdminUiLanguage | undefined;
      if (actor.kind === 'authorized' && fromUserId !== undefined) {
        const preference = await adminUiLanguageStore.findPreference(fromUserId);
        uiLanguage = preference?.language;
      }
      action = commandRouter.route(update, actor, uiLanguage);
      await executeAction(action);
    } catch (error) {
      return handleProcessingFailure(update.updateId, generation, error);
    }

    // Successful execution: the processed transition MUST be durably
    // persisted before ANY success acknowledgement (final correction v1.2.3).
    let marked: boolean;
    try {
      marked = await markTelegramUpdateProcessed(
        executor,
        update.updateId,
        generation,
        clock.now(),
      );
    } catch (markError) {
      // Storage error: the terminal state is UNKNOWN — the row stays
      // claimed under its lease and remains recoverable after expiry
      // (ADR-0030). Safe retryable 503; never a false-success 200, even
      // though the outbound action may already have executed.
      logger.warn('telegram.update.terminal_transition_failed', {
        updateId: update.updateId,
        transition: 'processed',
        reason: 'storage_error',
        errorCode: toAppError(markError).code,
      });
      throw new AppError('service_unavailable', { cause: markError });
    }
    if (!marked) {
      // FENCE REJECTED the transition: a newer generation owns the claim.
      // The outbound action may already have executed — the honest answer is
      // still safe retryable 503, and the success log is NEVER emitted.
      logger.warn('telegram.update.terminal_transition_rejected', {
        updateId: update.updateId,
        transition: 'processed',
        reason: 'stale_owner',
      });
      throw new AppError('service_unavailable');
    }

    logger.info('telegram.update.terminal_transition_succeeded', {
      updateId: update.updateId,
      transition: 'processed',
    });
    logger.info('telegram.update.processed', {
      updateId: update.updateId,
      action: action.type,
      noopReason: action.type === 'noop' ? action.reason : undefined,
      authorized: actor.kind === 'authorized',
      role: actor.kind === 'authorized' ? actor.role : undefined,
    });
    return 'processed';
  }

  return { processUpdate };
}
