/**
 * Telegram Bot API client boundary (Phase 2A).
 *
 * A small typed client over HTTPS POST calls to api.telegram.org:
 * - injectable fetch implementation (tests NEVER touch the network);
 * - strict timeout via AbortSignal (single attempt — NO automatic retries,
 *   hence no retry storm; callers decide policy from the error class);
 * - `redirect: "manual"` on every request — redirects are NEVER followed;
 *   any 3xx is a retryable network error without exposing Location, the
 *   token or the request URL (live-compatibility correction, ADR-0033);
 * - BOUNDED response reading (shared bounded-stream reader): an early,
 *   untrusted Content-Length check plus a strict byte cap enforced while
 *   streaming (the stream is CANCELLED once the cap is crossed) — the full
 *   response is never buffered before the limit is applied. Applied to the
 *   success path AND the error/429 payload path; response bodies are never
 *   logged;
 * - Telegram errors mapped into stable application error codes with an
 *   explicit retryable/permanent classification;
 * - `retry_after` parsed SAFELY (integer seconds 1..3600) when provided;
 * - request/response bodies and the BOT_TOKEN are NEVER logged — logs carry
 *   the method name and a stable code only, and error messages are authored
 *   constants (raw Telegram descriptions are inspected for classification
 *   and otherwise discarded);
 * - runtime Telegram-safe HTML gate: `sendMessage`/`editMessageText`
 *   re-validate their text with `isSafeTelegramHtml` even though the type
 *   is branded — a forged cast cannot bypass the runtime boundary;
 * - HTML parse mode is set by the callers via the typed inputs; MarkdownV2
 *   is deliberately not implemented (blueprint: HTML is the safe default).
 */
import { isSafeTelegramHtml, type TelegramSafeHtml } from '../../admin/telegram-html';
import {
  createRichTextEnvelope,
  richTextEntitiesWire,
  type RichTextEnvelope,
  type RichTextKind,
} from '../../domain/telegram/rich-text-envelope';
import { AppError } from '../../shared/errors/app-error';
import {
  BoundedReadError,
  decodeUtf8Strict,
  parseContentLengthHeader,
  readStreamBounded,
} from '../../shared/http/bounded-reader';
import type { Logger } from '../../observability/logger';

export type TelegramApiErrorCode =
  | 'telegram_timeout'
  | 'telegram_network_error'
  | 'telegram_rate_limited'
  | 'telegram_server_error'
  | 'telegram_unauthorized'
  | 'telegram_forbidden'
  | 'telegram_not_found'
  | 'telegram_bad_request'
  | 'telegram_response_invalid';

/**
 * Retryability classification:
 * - retryable:   timeout, network failure, 429 rate limit, 5xx server error
 *   (a later phase may act on these with a bounded policy — this client
 *   itself never retries);
 * - permanent:   4xx client errors (including bad token / forbidden chat)
 *   and malformed responses.
 */
const ERROR_MESSAGES: Readonly<Record<TelegramApiErrorCode, string>> = {
  telegram_timeout: 'Telegram API timeout',
  telegram_network_error: 'Telegram API network failure',
  telegram_rate_limited: 'Telegram API rate limited',
  telegram_server_error: 'Telegram API server error',
  telegram_unauthorized: 'Telegram API rejected the bot token',
  telegram_forbidden: 'Telegram API forbidden for this target',
  telegram_not_found: 'Telegram API target not found',
  telegram_bad_request: 'Telegram API rejected the request',
  telegram_response_invalid: 'Telegram API returned an invalid response',
};

/** Phase 82: CLOSED safe detail from a Telegram description — the raw
 * text (which can carry URLs/ids/content) never leaves this boundary;
 * unknown descriptions stay undetailed rather than stored. */
export function telegramErrorDetail(description: unknown): string | undefined {
  if (typeof description !== 'string') return undefined;
  const d = description.toLowerCase();
  const table: readonly (readonly [RegExp, string])[] = [
    [/caption is too long/, 'caption_too_long'],
    [/message is too long|text is too long/, 'message_too_long'],
    [/can't parse|parse entities|entities/, 'entities_invalid'],
    [/failed to get http url|wrong type of the web page|url content/, 'media_url_unfetchable'],
    [/wrong file identifier|file_id|file reference/, 'file_id_invalid'],
    [/photo.*dimension|dimension.*photo|image.*dimension/, 'photo_dimensions'],
    [/file is too big|too large/, 'file_too_big'],
    [/chat not found/, 'chat_not_found'],
    [/not enough rights|no rights|chat_write_forbidden/, 'no_rights'],
    [/blocked|kicked|deactivated/, 'bot_blocked'],
    [/message to (edit|delete|pin) not found|message_id_invalid/, 'message_not_found'],
    [/message is not modified/, 'not_modified'],
    [/media group|album/, 'media_group_invalid'],
    [/video/, 'video_invalid'],
    [/photo|image/, 'photo_invalid'],
    [/button|reply markup|inline keyboard/, 'markup_invalid'],
    [/unsupported/, 'unsupported'],
    [/too many requests|flood/, 'flood'],
  ];
  return table.find(([re]) => re.test(d))?.[1];
}

export class TelegramApiError extends Error {
  readonly code: TelegramApiErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly detail?: string;

  constructor(
    code: TelegramApiErrorCode,
    options: {
      readonly httpStatus?: number;
      readonly retryAfterMs?: number;
      readonly detail?: string;
      readonly cause?: unknown;
    } = {},
  ) {
    super(ERROR_MESSAGES[code], { cause: options.cause });
    this.name = 'TelegramApiError';
    this.code = code;
    this.retryable =
      code === 'telegram_timeout' ||
      code === 'telegram_network_error' ||
      code === 'telegram_rate_limited' ||
      code === 'telegram_server_error';
    this.httpStatus = options.httpStatus;
    this.retryAfterMs = options.retryAfterMs;
    this.detail = options.detail;
  }
}

export interface TelegramSentMessage {
  readonly messageId: number;
  /**
   * ADR-0068: the largest-variant file_id of a sent photo, when the
   * response carries one (sendPhoto only). Absent = the response had
   * no usable photo variant — the ledger never requires it.
   */
  readonly photoFileId?: string;
  readonly videoFileId?: string;
}

/**
 * One inline-keyboard button (Phase 62 — Web App entry): either the
 * existing opaque callback (`a:<token>` contract) or a Telegram Web App
 * launch (`web_app: {url}`). A button is exactly one of the two — a
 * web_app button never carries callback_data, and a callback button
 * never carries a URL.
 */
export type TelegramInlineButton =
  | { readonly text: string; readonly callbackData: string }
  | { readonly text: string; readonly webAppUrl: string };

export type TelegramInlineKeyboard = ReadonlyArray<ReadonlyArray<TelegramInlineButton>>;

/** Wire form of one inline-keyboard row (callback_data | web_app). */
export function toTelegramInlineKeyboard(
  keyboard: TelegramInlineKeyboard,
): ReadonlyArray<ReadonlyArray<Record<string, unknown>>> {
  return keyboard.map((row) =>
    row.map((button) =>
      'webAppUrl' in button
        ? { text: button.text, web_app: { url: button.webAppUrl } }
        : { text: button.text, callback_data: button.callbackData },
    ),
  );
}

export interface TelegramSendMessageInput {
  /**
   * Numeric chat id, or an operator-configured @username target (Telegram
   * resolves usernames server-side; never user input).
   */
  readonly chatId: number | string;
  readonly text: TelegramSafeHtml;
  readonly disableLinkPreview?: boolean;
  /**
   * R1.20-R: optional inline keyboard for CONTROL messages (admin post
   * preview/status buttons). Absent = identical payload as before. Callback
   * data strings are the opaque `a:<token>` contract only.
   */
  readonly replyMarkup?: {
    readonly inline_keyboard: TelegramInlineKeyboard;
  };
}

export interface TelegramEditMessageInput {
  /**
   * Numeric chat id, or an operator-configured @username target (Telegram
   * resolves usernames server-side; never user input).
   */
  readonly chatId: number | string;
  readonly messageId: number;
  readonly text: TelegramSafeHtml;
  /**
   * Panel v2 in-place navigation: the edited message keeps its inline
   * keyboard (a screen change replaces text + buttons together).
   * Absent = identical payload as before (text only).
   */
  readonly replyMarkup?: {
    readonly inline_keyboard: TelegramInlineKeyboard;
  };
}

export interface TelegramAnswerCallbackInput {
  readonly callbackQueryId: string;
  readonly text?: string;
}

// -------------------------------------------------------------------------
// R1.19 — separate typed entity-based transport (the rich-text capability).
//
// Direct entity payloads use EXACT `text` + `entities` (or `caption` +
// `caption_entities`) with NO `parse_mode` property — the two output modes
// are distinct typed operations on the SAME client factory, so an ambiguous
// or raw-invalid combination is impossible by construction. Every input is
// RE-VALIDATED at runtime (the branded envelope type alone is compile-time;
// a forged cast cannot bypass the boundary), and any rejection happens
// BEFORE fetch: zero network calls for invalid content. custom_emoji output
// requires an explicit trusted eligibility capability; without it the send
// fails typed (custom_emoji_not_eligible) — never dropped silently, never a
// pretend formatting success. Retaining a custom-emoji id is NOT a claim of
// delivery or rendering; Telegram's bot/chat capabilities decide that.
// -------------------------------------------------------------------------

export type TelegramRichContentErrorReason =
  'kind_mismatch' | 'invalid_content' | 'custom_emoji_not_eligible';

/** Typed pre-fetch rejection for entity-based output (never reaches fetch). */
export class TelegramRichContentError extends Error {
  readonly reason: TelegramRichContentErrorReason;

  constructor(reason: TelegramRichContentErrorReason) {
    super(`Telegram rich content rejected: ${reason}`);
    this.name = 'TelegramRichContentError';
    this.reason = reason;
  }
}

export interface TelegramSendRichInput {
  /**
   * Numeric chat id, or an operator-configured @username target (Telegram
   * resolves usernames server-side; never user input).
   */
  readonly chatId: number | string;
  /** kind must be 'text' — a caption envelope fails typed before fetch. */
  readonly content: RichTextEnvelope;
  /** Existing documented policy: link previews disabled by default. */
  readonly disableLinkPreview?: boolean;
  /**
   * Panel v2 READY posts: the optional inline keyboard for a rich send
   * (Cancel / Send Now on the READY post). Absent = identical payload as
   * before. Callback data strings are the opaque `a:<token>` contract only.
   */
  readonly replyMarkup?: {
    readonly inline_keyboard: TelegramInlineKeyboard;
  };
  /**
   * Explicit trusted capability authorizing custom_emoji OUTPUT for this
   * send. Default/absent = restricted: any custom_emoji entity fails typed
   * with ZERO fetch calls.
   */
  readonly customEmojiEligible?: boolean;
}

// -------------------------------------------------------------------------
// Phase 62 (ADR-0091) — Bot API 10.1 `sendRichMessage` blocks transport.
//
// The panel renders its screens as rich blocks (heading, blockquote,
// table, details, divider) instead of plain HTML. The block shapes are
// the Bot API 10.1 `rich_message` dialect, proven live by the Void Ads
// posts (Dec 5): `is_rtl` is OMITTED (auto-detect), text is a plain
// string or typed spans, list items carry BLOCKS (not text), and the
// `buttons` block is URL-only — panel navigation stays in
// `reply_markup` (callback buttons), never in a `buttons` block.
// -------------------------------------------------------------------------

/** One inline span inside a rich block's text. */
export type TelegramRichBlockSpan =
  | { readonly type: 'bold'; readonly text: string }
  | { readonly type: 'italic'; readonly text: string }
  | { readonly type: 'code'; readonly text: string }
  | { readonly type: 'url'; readonly text: string; readonly url: string };

/** A rich block's text: a plain string or a list of typed spans. */
export type TelegramRichBlockText = string | readonly TelegramRichBlockSpan[];

/**
 * One Bot API 10.1 rich block. Only the shapes the panel uses are
 * typed; anything else is a compile-time error, not a runtime surprise.
 */
export type TelegramRichBlock =
  | { readonly type: 'heading'; readonly text: TelegramRichBlockText; readonly size?: number }
  | { readonly type: 'paragraph'; readonly text: TelegramRichBlockText }
  | { readonly type: 'blockquote'; readonly blocks: readonly TelegramRichBlock[] }
  | { readonly type: 'expandable_blockquote'; readonly blocks: readonly TelegramRichBlock[] }
  | {
      readonly type: 'details';
      readonly summary: string;
      readonly blocks: readonly TelegramRichBlock[];
    }
  | {
      readonly type: 'table';
      readonly cells: readonly (readonly {
        readonly text: TelegramRichBlockText;
        readonly is_header?: boolean;
      }[])[];
      readonly is_bordered?: boolean;
      readonly is_striped?: boolean;
    }
  | { readonly type: 'divider' }
  | {
      readonly type: 'list';
      readonly items: readonly { readonly blocks: readonly TelegramRichBlock[] }[];
      readonly ordered?: boolean;
    };

/** Bot API 10.1 `sendRichMessage`: blocks + the panel's inline keyboard. */
export interface TelegramSendRichBlocksInput {
  readonly chatId: number | string;
  readonly blocks: readonly TelegramRichBlock[];
  readonly replyMarkup?: {
    readonly inline_keyboard: TelegramInlineKeyboard;
  };
}

/** Bot API 10.1 rich edit: `editMessageText` carrying `rich_message`. */
export interface TelegramEditRichBlocksInput {
  readonly chatId: number | string;
  readonly messageId: number;
  readonly blocks: readonly TelegramRichBlock[];
  readonly replyMarkup?: {
    readonly inline_keyboard: TelegramInlineKeyboard;
  };
}

/**
 * R1.21 — the SINGLE-media sends. The media is referenced by its Telegram
 * file_id (opaque, already bounded upstream) — or, since ADR-0068, by a
 * bounded https URL the Bot API fetches itself (the source-article
 * hotlink path); the caption is a REQUIRED-kind 'caption' envelope or
 * absent (a media post without a caption is valid). A caption envelope
 * here is carried as `caption` + `caption_entities` with NO parse_mode;
 * there is no text field and no text entities on a media send — kind
 * mismatches fail typed BEFORE fetch.
 */
export interface TelegramSendPhotoRichInput {
  readonly chatId: number | string;
  /**
   * ADR-0068: a Telegram file_id of the photo (opaque reference) OR a
   * bounded https URL (the Bot API fetches it — the hotlink path).
   * A URL is never logged and never interpreted beyond this gate.
   */
  readonly photo: string;
  /** kind must be 'caption'. Absent = the photo is sent without a caption. */
  readonly caption?: RichTextEnvelope;
  readonly customEmojiEligible?: boolean;
}

/**
 * ADR-0072: the GENERATED-image photo send (sendPhoto, no parse_mode).
 * The photo is fresh BYTES (a Workers AI image), uploaded as multipart
 * — there is no file_id and no URL yet. The 10 MB Bot API upload bound
 * is enforced at this boundary, before any fetch.
 */
export interface TelegramSendPhotoBytesRichInput {
  readonly chatId: number | string;
  readonly photo: {
    readonly bytes: Uint8Array;
    /** An image/* content type (flux returns image/jpeg). */
    readonly contentType: string;
  };
  /** kind must be 'caption'. Absent = the photo is sent without a caption. */
  readonly caption?: RichTextEnvelope;
  readonly customEmojiEligible?: boolean;
}

export interface TelegramSendVideoRichInput {
  readonly chatId: number | string;
  /** File_id, or (Phase 70) a bounded https direct-video URL Telegram fetches. */
  readonly video: string;
  /** kind must be 'caption'. Absent = the video is sent without a caption. */
  readonly caption?: RichTextEnvelope;
  readonly customEmojiEligible?: boolean;
}

/**
 * Phase 7.3 — the MEDIA-GROUP send (sendMediaGroup, the album transport):
 * 2..10 items, EACH carrying EXACTLY ONE media reference (an existing
 * file_id — the reuse path; a direct https URL — the direct-URL path; or
 * an attach upload — the staged-bytes multipart path), and a caption
 * envelope that is LEGAL ONLY ON THE FIRST ITEM (the house invariant: the
 * album caption rides ordinal 0 and nowhere else — a caption on any other
 * item fails typed BEFORE any fetch). NO parse_mode anywhere.
 */
export interface TelegramMediaGroupItemInput {
  readonly type: 'photo' | 'video';
  /** An existing Telegram file_id (the reuse path). */
  readonly fileId?: string;
  /** A direct https URL (the direct-URL path; Telegram fetches it). */
  readonly url?: string;
  /** A staged upload: the attach reference + its bytes (the multipart path). */
  readonly attach?: {
    readonly ref: string;
    readonly bytes: Uint8Array;
    readonly contentType: string;
  };
  /** kind must be 'caption'. LEGAL ONLY on the FIRST item of the group. */
  readonly caption?: RichTextEnvelope;
}

export interface TelegramSendMediaGroupRichInput {
  readonly chatId: number | string;
  /** 2..10 items (the Bot API media-group bound; blueprint §14 step 7). */
  readonly items: readonly TelegramMediaGroupItemInput[];
  readonly customEmojiEligible?: boolean;
}

/** ONE message of a media-group reply: its id + the returned media file_id. */
export interface TelegramSentMediaGroupMessage {
  readonly messageId: number;
  /** photo = the LARGEST variant's file_id; video = the video's file_id. */
  readonly fileId?: string;
}

export interface TelegramEditRichInput {
  /**
   * Numeric chat id, or an operator-configured @username target (Telegram
   * resolves usernames server-side; never user input).
   */
  readonly chatId: number | string;
  readonly messageId: number;
  /** kind must be 'text'. */
  readonly content: RichTextEnvelope;
  readonly customEmojiEligible?: boolean;
}

export interface TelegramEditCaptionRichInput {
  /**
   * Numeric chat id, or an operator-configured @username target (Telegram
   * resolves usernames server-side; never user input).
   */
  readonly chatId: number | string;
  readonly messageId: number;
  /** kind must be 'caption'. */
  readonly content: RichTextEnvelope;
  readonly customEmojiEligible?: boolean;
}

/**
 * The cohesive entity-based capability returned by the SAME client factory
 * implementation. Kept SEPARATE from `TelegramBotApiClient` so every
 * existing consumer/fake of the admin HTML surface stays untouched.
 */
export interface TelegramRichTextClient {
  sendMessageRich(input: TelegramSendRichInput): Promise<TelegramSentMessage>;
  /** Phase 62 (ADR-0091): Bot API 10.1 `sendRichMessage` blocks send. */
  sendRichMessageBlocks(input: TelegramSendRichBlocksInput): Promise<TelegramSentMessage>;
  /** Phase 62 (ADR-0091): Bot API 10.1 rich edit (`editMessageText` + `rich_message`). */
  editRichMessageBlocks(input: TelegramEditRichBlocksInput): Promise<boolean>;
  /** R1.21: the single-photo channel/preview send (sendPhoto, no parse_mode). */
  sendPhotoRich(input: TelegramSendPhotoRichInput): Promise<TelegramSentMessage>;
  /** ADR-0072: the generated-image photo send (sendPhoto multipart upload, no parse_mode). */
  sendPhotoBytesRich(input: TelegramSendPhotoBytesRichInput): Promise<TelegramSentMessage>;
  /** R1.21: the single-video channel/preview send (sendVideo, no parse_mode). */
  sendVideoRich(input: TelegramSendVideoRichInput): Promise<TelegramSentMessage>;
  /** Phase 7.3: the album media-group send (sendMediaGroup, no parse_mode). */
  sendMediaGroupRich(
    input: TelegramSendMediaGroupRichInput,
  ): Promise<readonly TelegramSentMediaGroupMessage[]>;
  editMessageTextRich(input: TelegramEditRichInput): Promise<boolean>;
  editMessageCaptionRich(input: TelegramEditCaptionRichInput): Promise<boolean>;
}

/**
 * Slice 4 — the delete capability for inbound in-place edits (delete +
 * re-send when the edited shape no longer fits). Kept SEPARATE from
 * `TelegramBotApiClient` so every existing consumer/fake stays untouched.
 */
export interface TelegramMessageDeleteClient {
  deleteMessage(input: {
    readonly chatId: number | string;
    readonly messageId: number;
  }): Promise<boolean>;
}

/**
 * Slice 6 — the pin capability for post management (DESIGN §10.7: the
 * bot pins/unpins its own channel posts; P0 auto-pin). Kept SEPARATE
 * from `TelegramBotApiClient` so every existing consumer/fake stays
 * untouched. Pinning a channel message needs the bot to be a channel
 * administrator with post rights (verified live for @pixellores:
 * administrator, can_post_messages + can_manage_chat).
 */
export interface TelegramPinClient {
  pinChatMessage(input: {
    readonly chatId: number | string;
    readonly messageId: number;
  }): Promise<boolean>;
  unpinChatMessage(input: {
    readonly chatId: number | string;
    readonly messageId: number;
  }): Promise<boolean>;
}

/** The bot's persistent Menu Button (bottom-left, next to the input). */
export interface TelegramMenuButton {
  readonly type: 'default' | 'commands' | 'web_app';
  readonly text?: string;
  readonly webAppUrl?: string;
}

export interface TelegramBotApiClient {
  getMe(): Promise<{ readonly id: number; readonly username?: string }>;
  sendMessage(input: TelegramSendMessageInput): Promise<TelegramSentMessage>;
  editMessageText(input: TelegramEditMessageInput): Promise<boolean>;
  answerCallbackQuery(input: TelegramAnswerCallbackInput): Promise<void>;
  /**
   * ADR-0092 §5 — set the persistent Menu Button (bottom-left). Omit
   * `chatId` to set the default for all chats. A `web_app` button
   * opens the URL as a Telegram Web App.
   */
  setChatMenuButton(input: {
    readonly chatId?: number | string;
    readonly menuButton: TelegramMenuButton;
  }): Promise<boolean>;
  /** Read the persistent Menu Button back (verify the set). */
  getChatMenuButton(input?: {
    readonly chatId?: number | string;
  }): Promise<TelegramMenuButton | null>;
}

export const DEFAULT_TELEGRAM_API_TIMEOUT_MS = 10_000;
/** Bot API photo-upload bound (10.3): a photo upload is at most 10 MB. */
export const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** Strict byte cap on any single Telegram API response (stream-enforced). */
export const MAX_TELEGRAM_RESPONSE_BYTES = 1_000_000;
/** Conservative retry_after bound: 1 second .. 1 hour. */
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 3600;

export interface BotApiClientOptions {
  /** Bot token — used ONLY in the request URL; never logged or echoed. */
  readonly botToken: string;
  /** Injectable fetch (default: global fetch). Tests pass a fake. */
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return undefined;
  }
  return value >= min && value <= max ? value : undefined;
}

function safeRetryAfterMs(value: unknown): number | undefined {
  const seconds = safeInteger(value, MIN_RETRY_AFTER_SECONDS, MAX_RETRY_AFTER_SECONDS);
  return seconds === undefined ? undefined : seconds * 1000;
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function classifyHttpStatus(status: number): TelegramApiErrorCode {
  if (status >= 300 && status < 400) return 'telegram_network_error';
  if (status === 429) return 'telegram_rate_limited';
  if (status >= 500) return 'telegram_server_error';
  if (status === 401) return 'telegram_unauthorized';
  if (status === 403) return 'telegram_forbidden';
  if (status === 404) return 'telegram_not_found';
  return 'telegram_bad_request';
}

/**
 * Read a Telegram response body under the strict byte cap (ADR-0028):
 * - declared Content-Length is checked early when present, but never
 *   trusted as the only check;
 * - the body is STREAMED with the byte limit — reading stops and the stream
 *   is cancelled as soon as the cap is crossed (the full body is never
 *   buffered first);
 * - decoding is strict UTF-8 (malformed sequences are response-invalid);
 * - mid-stream transport failures are network errors (retryable).
 * Content is never logged; only stable error codes leave this boundary.
 */
async function readResponseBounded(response: Response): Promise<string> {
  const declared = parseContentLengthHeader(
    response.headers.get('content-length'),
    MAX_TELEGRAM_RESPONSE_BYTES,
  );
  if (declared.kind === 'invalid' || declared.kind === 'oversized') {
    throw new TelegramApiError('telegram_response_invalid');
  }
  try {
    const bytes = await readStreamBounded(response.body, MAX_TELEGRAM_RESPONSE_BYTES);
    return decodeUtf8Strict(bytes);
  } catch (error) {
    if (error instanceof BoundedReadError) {
      if (error.reason === 'stream_read_failed') {
        throw new TelegramApiError('telegram_network_error', { cause: error });
      }
      throw new TelegramApiError('telegram_response_invalid', { cause: error });
    }
    throw error;
  }
}

export function createBotApiClient(
  options: BotApiClientOptions,
): TelegramBotApiClient & TelegramRichTextClient & TelegramMessageDeleteClient & TelegramPinClient {
  const { botToken, logger } = options;
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TELEGRAM_API_TIMEOUT_MS;

  // The token lives ONLY here; the URL is never logged, stored, or embedded
  // in error objects.
  const baseUrl = `https://api.telegram.org/bot${botToken}/`;

  async function callMethod<T>(
    method: string,
    payload: Record<string, unknown>,
    parseResult: (result: unknown) => T | null,
    formBody?: FormData,
  ): Promise<T> {
    logger?.debug('telegram.api.request', { method });

    let response: Response;
    try {
      response = await fetchImpl(baseUrl + method, {
        method: 'POST',
        // The JSON transport (every existing method) declares its content
        // type; the multipart transport (sendMediaGroup attach uploads,
        // Phase 7.3) lets the runtime set the multipart boundary — the
        // content-type header MUST stay absent there.
        headers: formBody === undefined ? { 'content-type': 'application/json' } : {},
        body: formBody ?? JSON.stringify(payload),
        // Observe and reject 3xx ourselves; never follow a redirect or
        // read/log Location. This preserves the token boundary on live
        // Cloudflare fetch, including runtimes that reject error mode.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const code: TelegramApiErrorCode = isAbortLike(error)
        ? 'telegram_timeout'
        : 'telegram_network_error';
      logger?.warn('telegram.api.error', { method, code });
      throw new TelegramApiError(code, { cause: error });
    }

    if (response.status !== 200) {
      const code = classifyHttpStatus(response.status);
      const err = await readErrorEnvelope(response);
      logger?.warn('telegram.api.error', { method, code, detail: err.detail });
      throw new TelegramApiError(code, {
        httpStatus: response.status,
        retryAfterMs: code === 'telegram_rate_limited' ? err.retryAfterMs : undefined,
        detail: err.detail,
      });
    }

    // 2xx: parse the bounded JSON envelope { ok, result, ... }.
    const text = await readResponseBounded(response);
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      logger?.warn('telegram.api.error', { method, code: 'telegram_response_invalid' });
      throw new TelegramApiError('telegram_response_invalid');
    }
    if (!isRecord(envelope) || typeof envelope['ok'] !== 'boolean') {
      logger?.warn('telegram.api.error', { method, code: 'telegram_response_invalid' });
      throw new TelegramApiError('telegram_response_invalid');
    }
    if (!envelope['ok']) {
      // ok:false with HTTP 200: classify by the embedded error_code if any;
      // a missing code defaults to the conservative permanent bad_request
      // (this client never retries, so no transient guess is needed).
      const status = safeInteger(envelope['error_code'], 100, 599) ?? 400;
      const code = classifyHttpStatus(status);
      const parameters = isRecord(envelope['parameters']) ? envelope['parameters'] : undefined;
      const retryAfterMs =
        code === 'telegram_rate_limited'
          ? safeRetryAfterMs(parameters?.['retry_after'])
          : undefined;
      const detail = telegramErrorDetail(envelope['description']);
      logger?.warn('telegram.api.error', { method, code, detail });
      throw new TelegramApiError(code, { httpStatus: status, retryAfterMs, detail });
    }

    const parsed = parseResult(envelope['result']);
    if (parsed === null) {
      logger?.warn('telegram.api.error', { method, code: 'telegram_response_invalid' });
      throw new TelegramApiError('telegram_response_invalid');
    }
    return parsed;
  }

  /** Bounded 429/error payload read — failures only mean "no retry_after". */
  async function readErrorEnvelope(
    response: Response,
  ): Promise<{ retryAfterMs?: number; detail?: string }> {
    try {
      const text = await readResponseBounded(response);
      const body: unknown = JSON.parse(text);
      if (!isRecord(body)) return {};
      const parameters = isRecord(body['parameters']) ? body['parameters'] : undefined;
      return {
        retryAfterMs: safeRetryAfterMs(parameters?.['retry_after']),
        detail: telegramErrorDetail(body['description']),
      };
    } catch {
      // An unreadable/unbounded error payload never masks the classified
      // status error; retry_after is best-effort and stays bounded.
      return {};
    }
  }

  /**
   * RUNTIME safety gate (ADR-0029): the branded type is compile-time only.
   * A forged cast must be rejected here — before any fetch is made — as a
   * deterministic internal error (permanent, no retry).
   */
  function requireSafeHtml(text: TelegramSafeHtml): TelegramSafeHtml {
    if (!isSafeTelegramHtml(text)) {
      throw new AppError('internal_error');
    }
    return text;
  }

  function parseSentMessage(result: unknown): TelegramSentMessage | null {
    const messageId = isRecord(result)
      ? safeInteger(result['message_id'], 1, Number.MAX_SAFE_INTEGER)
      : undefined;
    return messageId === undefined ? null : { messageId };
  }

  /**
   * ADR-0068: the sendPhoto reply parser — the message_id plus the
   * LARGEST photo variant's file_id when the response carries one.
   * A response without a usable message id is invalid (null); a
   * response without a photo variant is still a sent message — the
   * file_id is the ledger's reuse value, never a send requirement.
   */
  function parseSentPhotoMessage(result: unknown): TelegramSentMessage | null {
    const base = parseSentMessage(result);
    if (base === null || !isRecord(result)) return null;
    const photo = result['photo'];
    if (!Array.isArray(photo)) return base;
    const photoFileId = largestPhotoFileIdFromWire(photo);
    return photoFileId === undefined ? base : { ...base, photoFileId };
  }

  /** Bounded non-throwing file_id shape check (the media-group parser). */
  function isBoundedFileIdWire(value: unknown): value is string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false;
    if (new TextEncoder().encode(value).byteLength > 1024) return false;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code <= 0x20 || code >= 0x7f) return false;
    }
    return true;
  }

  /** The LARGEST photo variant's file_id (bounded area math, ties keep the later entry). */
  function largestPhotoFileIdFromWire(photo: readonly unknown[]): string | undefined {
    let best: { readonly area: number; readonly fileId: string } | undefined;
    for (const entry of photo) {
      if (!isRecord(entry)) continue;
      const width = safeInteger(entry['width'], 1, 100000);
      const height = safeInteger(entry['height'], 1, 100000);
      const fileId = entry['file_id'];
      if (width === undefined || height === undefined || !isBoundedFileIdWire(fileId)) continue;
      const area = width * height;
      if (best === undefined || area >= best.area) best = { area, fileId };
    }
    return best?.fileId;
  }

  /**
   * The media-group reply parser: an array of 2..10 messages, each with a
   * message_id and (for a media message) the returned file_id — photo =
   * the LARGEST variant, video = the video's file_id. A malformed entry
   * fails the WHOLE parse (the response is invalid — never guessed).
   */
  function parseMediaGroupResult(result: unknown): TelegramSentMediaGroupMessage[] | null {
    if (!Array.isArray(result) || result.length < 2 || result.length > 10) return null;
    const messages: TelegramSentMediaGroupMessage[] = [];
    for (const entry of result) {
      const message = parseSentMessage(entry);
      if (message === null || !isRecord(entry)) return null;
      let fileId: string | undefined;
      const photo = entry['photo'];
      const video = entry['video'];
      if (Array.isArray(photo)) {
        fileId = largestPhotoFileIdFromWire(photo);
        if (fileId === undefined) return null;
      } else if (isRecord(video)) {
        const videoFileId = video['file_id'];
        if (!isBoundedFileIdWire(videoFileId)) return null;
        fileId = videoFileId;
      } else {
        return null; // a media-group reply message carries its media
      }
      messages.push({ messageId: message.messageId, fileId });
    }
    return messages;
  }

  /**
   * RUNTIME file_id gate (R1.21): the media reference is an opaque string —
   * bounded, printable ASCII, never a URL and never interpreted. A malformed
   * reference is a typed pre-fetch rejection (permanent; nothing was sent).
   */
  function requireFileId(fileId: string): string {
    if (
      typeof fileId !== 'string' ||
      fileId.length === 0 ||
      fileId.length > 256 ||
      new TextEncoder().encode(fileId).byteLength > 1024
    ) {
      throw new TelegramRichContentError('invalid_content');
    }
    for (let index = 0; index < fileId.length; index += 1) {
      const code = fileId.charCodeAt(index);
      if (code <= 0x20 || code >= 0x7f) {
        throw new TelegramRichContentError('invalid_content');
      }
    }
    return fileId;
  }

  /**
   * ADR-0068: the single-photo reference gate — a file_id (the R1.21
   * shape above) OR a bounded https URL (the hotlink path: the Bot
   * API fetches it). The URL bound is 2048 chars (the
   * `media_assets.canonical_url` bound); a URL-shaped reference that
   * is not https (http://, ftp://, ...) is never a file_id and is
   * rejected typed, before any fetch.
   */
  function requireMediaReference(reference: string): string {
    if (typeof reference !== 'string' || reference.length === 0) {
      throw new TelegramRichContentError('invalid_content');
    }
    if (reference.startsWith('https://')) {
      if (reference.length > 2048) {
        throw new TelegramRichContentError('invalid_content');
      }
      for (let index = 0; index < reference.length; index += 1) {
        const code = reference.charCodeAt(index);
        if (code <= 0x20 || code >= 0x7f) {
          throw new TelegramRichContentError('invalid_content');
        }
      }
      return reference;
    }
    if (reference.includes('://')) {
      // A URL-shaped reference that is not https (http, ftp, ...) is
      // never a file_id — the Bot API would fail it server-side, so
      // it is rejected typed here, before any fetch.
      throw new TelegramRichContentError('invalid_content');
    }
    return requireFileId(reference);
  }

  /**
   * RUNTIME rich-content gate: the branded envelope type is compile-time
   * only, so the value's OWN fields are re-validated through the domain
   * validator before any fetch. A forged/malformed value fails typed with
   * ZERO fetch calls; a valid envelope of the WRONG kind fails
   * kind_mismatch; custom_emoji output without the explicit capability
   * fails custom_emoji_not_eligible. The canonical re-validated value is
   * what actually reaches the payload — nothing unvalidated is forwarded.
   */
  function requireRichContent(
    content: RichTextEnvelope,
    expectedKind: RichTextKind,
    customEmojiEligible: boolean,
  ): RichTextEnvelope {
    const candidate = content as unknown;
    const validated = isRecord(candidate)
      ? createRichTextEnvelope({
          kind: candidate['kind'],
          text: candidate['text'],
          entities: candidate['entities'],
        })
      : { ok: false as const, reason: 'invalid_kind' as const };
    if (!validated.ok) {
      throw new TelegramRichContentError('invalid_content');
    }
    if (validated.envelope.kind !== expectedKind) {
      throw new TelegramRichContentError('kind_mismatch');
    }
    if (
      !customEmojiEligible &&
      validated.envelope.entities.some((entity) => entity.type === 'custom_emoji')
    ) {
      throw new TelegramRichContentError('custom_emoji_not_eligible');
    }
    return validated.envelope;
  }

  /**
   * Phase 62 (ADR-0091) — validate Bot API 10.1 rich blocks BEFORE any
   * fetch: a bounded block count, bounded text per block, and only the
   * typed shapes. A malformed block fails typed with ZERO network calls.
   * The wire shape is the blocks verbatim (no `is_rtl` — auto-detect).
   */
  function requireRichBlocks(blocks: readonly TelegramRichBlock[]): readonly TelegramRichBlock[] {
    if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > 480) {
      throw new TelegramRichContentError('invalid_content');
    }
    const checkText = (text: TelegramRichBlockText): void => {
      const plain = typeof text === 'string' ? text : text.map((span) => span.text).join('');
      if (plain.length === 0 || plain.length > 4096) {
        throw new TelegramRichContentError('invalid_content');
      }
      if (Array.isArray(text)) {
        for (const span of text) {
          if (
            (span.type === 'url' &&
              (typeof span.url !== 'string' || !span.url.startsWith('https://'))) ||
            span.text.length === 0
          ) {
            throw new TelegramRichContentError('invalid_content');
          }
        }
      }
    };
    const checkBlock = (block: TelegramRichBlock): void => {
      switch (block.type) {
        case 'heading':
        case 'paragraph':
          checkText(block.text);
          return;
        case 'blockquote':
        case 'expandable_blockquote':
          if (block.blocks.length === 0) throw new TelegramRichContentError('invalid_content');
          block.blocks.forEach(checkBlock);
          return;
        case 'details':
          if (block.summary.length === 0 || block.blocks.length === 0) {
            throw new TelegramRichContentError('invalid_content');
          }
          block.blocks.forEach(checkBlock);
          return;
        case 'table': {
          if (block.cells.length === 0) throw new TelegramRichContentError('invalid_content');
          const width = block.cells[0]?.length ?? 0;
          if (width === 0) throw new TelegramRichContentError('invalid_content');
          for (const row of block.cells) {
            if (row.length !== width) throw new TelegramRichContentError('invalid_content');
            row.forEach((cell) => checkText(cell.text));
          }
          return;
        }
        case 'divider':
          return;
        case 'list':
          if (block.items.length === 0) throw new TelegramRichContentError('invalid_content');
          for (const item of block.items) {
            if (item.blocks.length === 0) throw new TelegramRichContentError('invalid_content');
            item.blocks.forEach(checkBlock);
          }
          return;
        default:
          throw new TelegramRichContentError('invalid_content');
      }
    };
    blocks.forEach(checkBlock);
    return blocks;
  }

  return {
    async getMe() {
      return callMethod('getMe', {}, (result) => {
        if (!isRecord(result)) return null;
        const id = safeInteger(result['id'], 1, Number.MAX_SAFE_INTEGER);
        if (id === undefined) return null;
        const username = result['username'];
        if (typeof username !== 'string' || username === '') {
          return { id };
        }
        return { id, username };
      });
    },

    async setChatMenuButton(input) {
      const menuButton: Record<string, unknown> = { type: input.menuButton.type };
      if (input.menuButton.text !== undefined) {
        menuButton['text'] = input.menuButton.text;
      }
      if (input.menuButton.type === 'web_app' && input.menuButton.webAppUrl !== undefined) {
        menuButton['web_app'] = { url: input.menuButton.webAppUrl };
      }
      return callMethod(
        'setChatMenuButton',
        {
          ...(input.chatId !== undefined ? { chat_id: input.chatId } : {}),
          menu_button: menuButton,
        },
        (result) => (result === true ? true : null),
      );
    },

    async getChatMenuButton(input) {
      return callMethod(
        'getChatMenuButton',
        {
          ...(input?.chatId !== undefined ? { chat_id: input.chatId } : {}),
        },
        (result) => {
          if (!isRecord(result)) return null;
          const type = result['type'];
          if (type !== 'default' && type !== 'commands' && type !== 'web_app') return null;
          const text = result['text'];
          const webApp = result['web_app'];
          return {
            type,
            ...(typeof text === 'string' && text !== '' ? { text } : {}),
            ...(isRecord(webApp) && typeof webApp['url'] === 'string'
              ? { webAppUrl: webApp['url'] as string }
              : {}),
          };
        },
      );
    },

    async sendMessage(input) {
      return callMethod(
        'sendMessage',
        {
          chat_id: input.chatId,
          text: requireSafeHtml(input.text),
          parse_mode: 'HTML',
          disable_web_page_preview: input.disableLinkPreview ?? true,
          ...(input.replyMarkup !== undefined
            ? {
                reply_markup: {
                  inline_keyboard: toTelegramInlineKeyboard(input.replyMarkup.inline_keyboard),
                },
              }
            : {}),
        },
        parseSentMessage,
      );
    },

    async editMessageText(input) {
      return callMethod(
        'editMessageText',
        {
          chat_id: input.chatId,
          message_id: input.messageId,
          text: requireSafeHtml(input.text),
          parse_mode: 'HTML',
          ...(input.replyMarkup !== undefined
            ? {
                reply_markup: {
                  inline_keyboard: toTelegramInlineKeyboard(input.replyMarkup.inline_keyboard),
                },
              }
            : {}),
        },
        (result) => {
          // Telegram answers `true` or the edited Message.
          if (result === true || parseSentMessage(result) !== null) {
            return true;
          }
          return null;
        },
      );
    },

    async answerCallbackQuery(input) {
      await callMethod(
        'answerCallbackQuery',
        {
          callback_query_id: input.callbackQueryId,
          ...(input.text !== undefined ? { text: input.text } : {}),
        },
        (result) => (result === true ? true : null),
      );
    },

    // ---- Slice 4: delete (inbound edit re-send path) --------------------
    async deleteMessage(input) {
      return callMethod(
        'deleteMessage',
        {
          chat_id: input.chatId,
          message_id: input.messageId,
        },
        (result) => (result === true ? true : null),
      );
    },

    // ---- Slice 6: pin / unpin (post management) ------------------------
    async pinChatMessage(input) {
      return callMethod(
        'pinChatMessage',
        {
          chat_id: input.chatId,
          message_id: input.messageId,
        },
        (result) => (result === true ? true : null),
      );
    },

    async unpinChatMessage(input) {
      return callMethod(
        'unpinChatMessage',
        {
          chat_id: input.chatId,
          message_id: input.messageId,
        },
        (result) => (result === true ? true : null),
      );
    },

    // ---- R1.19: direct entity-based transport (NO parse_mode anywhere) --
    async sendMessageRich(input) {
      const content = requireRichContent(input.content, 'text', input.customEmojiEligible === true);
      return callMethod(
        'sendMessage',
        {
          chat_id: input.chatId,
          text: content.text,
          entities: richTextEntitiesWire(content.entities),
          disable_web_page_preview: input.disableLinkPreview ?? true,
          ...(input.replyMarkup !== undefined
            ? {
                reply_markup: {
                  inline_keyboard: toTelegramInlineKeyboard(input.replyMarkup.inline_keyboard),
                },
              }
            : {}),
        },
        parseSentMessage,
      );
    },

    // ---- Phase 62 (ADR-0091): Bot API 10.1 `sendRichMessage` blocks ----
    async sendRichMessageBlocks(input) {
      const blocks = requireRichBlocks(input.blocks);
      return callMethod(
        'sendRichMessage',
        {
          chat_id: input.chatId,
          rich_message: { blocks },
          ...(input.replyMarkup !== undefined
            ? {
                reply_markup: {
                  inline_keyboard: toTelegramInlineKeyboard(input.replyMarkup.inline_keyboard),
                },
              }
            : {}),
        },
        parseSentMessage,
      );
    },

    async editRichMessageBlocks(input) {
      const blocks = requireRichBlocks(input.blocks);
      return callMethod(
        'editMessageText',
        {
          chat_id: input.chatId,
          message_id: input.messageId,
          rich_message: { blocks },
          ...(input.replyMarkup !== undefined
            ? {
                reply_markup: {
                  inline_keyboard: toTelegramInlineKeyboard(input.replyMarkup.inline_keyboard),
                },
              }
            : {}),
        },
        (result) => {
          // Telegram answers `true` or the edited Message.
          if (result === true || parseSentMessage(result) !== null) {
            return true;
          }
          return null;
        },
      );
    },

    // ---- R1.21: single-media sends (file_id + caption envelope) --------
    // ADR-0068: sendPhoto also accepts a bounded https URL (hotlink) —
    // the reference gate above decides which shape it is.
    async sendPhotoRich(input) {
      // Reference re-checked at the boundary (bounded printable ASCII
      // file_id, or a bounded https URL): a malformed reference fails
      // typed with ZERO fetch calls.
      const photo = requireMediaReference(input.photo);
      const caption =
        input.caption === undefined
          ? undefined
          : requireRichContent(input.caption, 'caption', input.customEmojiEligible === true);
      return callMethod(
        'sendPhoto',
        {
          chat_id: input.chatId,
          photo,
          ...(caption !== undefined
            ? {
                caption: caption.text,
                caption_entities: richTextEntitiesWire(caption.entities),
              }
            : {}),
        },
        parseSentPhotoMessage,
      );
    },

    async sendVideoRich(input) {
      const video = requireMediaReference(input.video);
      const caption =
        input.caption === undefined
          ? undefined
          : requireRichContent(input.caption, 'caption', input.customEmojiEligible === true);
      return callMethod(
        'sendVideo',
        {
          chat_id: input.chatId,
          video,
          ...(caption !== undefined
            ? {
                caption: caption.text,
                caption_entities: richTextEntitiesWire(caption.entities),
              }
            : {}),
        },
        (result) => {
          const b = parseSentMessage(result);
          if (b === null || !isRecord(result)) return b;
          const f = isRecord(result['video']) ? result['video']['file_id'] : undefined;
          return isBoundedFileIdWire(f) ? { ...b, videoFileId: f } : b;
        },
      );
    },

    // ---- ADR-0072: the generated-image photo send (multipart upload) ----
    async sendPhotoBytesRich(input) {
      // The bytes are validated at the boundary (non-empty, image/*,
      // within the Bot API 10 MB upload bound): a malformed upload fails
      // typed with ZERO fetch calls. The multipart transport lets the
      // runtime set the boundary — no content-type header is declared.
      const bytes = input.photo?.bytes;
      const contentType = input.photo?.contentType;
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength === 0 ||
        bytes.byteLength > TELEGRAM_PHOTO_MAX_BYTES ||
        typeof contentType !== 'string' ||
        !contentType.startsWith('image/')
      ) {
        throw new TelegramRichContentError('invalid_content');
      }
      const caption =
        input.caption === undefined
          ? undefined
          : requireRichContent(input.caption, 'caption', input.customEmojiEligible === true);
      const form = new FormData();
      form.append('chat_id', String(input.chatId));
      form.append(
        'photo',
        new Blob([bytes], { type: contentType }),
        contentType === 'image/png' ? 'photo.png' : 'photo.jpg',
      );
      if (caption !== undefined) {
        form.append('caption', caption.text);
        form.append('caption_entities', JSON.stringify(richTextEntitiesWire(caption.entities)));
      }
      return callMethod(
        'sendPhoto',
        { chat_id: input.chatId, photo: '' },
        parseSentPhotoMessage,
        form,
      );
    },

    // ---- Phase 7.3: the album media-group send (sendMediaGroup) --------
    async sendMediaGroupRich(input) {
      // Bounded group: 2..10 items (the Bot API bound; blueprint §14 step 7).
      if (!Array.isArray(input.items) || input.items.length < 2 || input.items.length > 10) {
        throw new TelegramRichContentError('invalid_content');
      }
      const mediaWire: Record<string, unknown>[] = [];
      const attachments = new Map<
        string,
        { readonly bytes: Uint8Array; readonly contentType: string }
      >();
      for (let index = 0; index < input.items.length; index += 1) {
        const item = input.items[index]!;
        // The house invariant AT THE TRANSPORT BOUNDARY: a caption is legal
        // ONLY on the ordinal-0 item — anything else fails typed with ZERO
        // fetch calls (the 7.1 no-separation layer, extended).
        if (index !== 0 && item.caption !== undefined) {
          throw new TelegramRichContentError('invalid_content');
        }
        // EXACTLY ONE reference per item.
        const referenceCount =
          (item.fileId !== undefined ? 1 : 0) +
          (item.url !== undefined ? 1 : 0) +
          (item.attach !== undefined ? 1 : 0);
        if (referenceCount !== 1) {
          throw new TelegramRichContentError('invalid_content');
        }
        let mediaRef: string;
        if (item.fileId !== undefined) {
          mediaRef = requireFileId(item.fileId);
        } else if (item.url !== undefined) {
          // The direct-URL path: https-only, bounded (the client boundary is
          // conservative; the FULL transport rules live in the 7.2 policy).
          const url = item.url;
          if (typeof url !== 'string' || !url.startsWith('https://') || url.length > 2048) {
            throw new TelegramRichContentError('invalid_content');
          }
          mediaRef = url;
        } else if (item.attach !== undefined) {
          const ref = item.attach.ref;
          if (
            typeof ref !== 'string' ||
            ref.length === 0 ||
            ref.length > 64 ||
            !/^[A-Za-z0-9_-]+$/.test(ref)
          ) {
            throw new TelegramRichContentError('invalid_content');
          }
          if (!(item.attach.bytes instanceof Uint8Array) || item.attach.bytes.byteLength === 0) {
            throw new TelegramRichContentError('invalid_content');
          }
          if (typeof item.attach.contentType !== 'string' || item.attach.contentType.length === 0) {
            throw new TelegramRichContentError('invalid_content');
          }
          mediaRef = `attach://${ref}`;
          attachments.set(ref, { bytes: item.attach.bytes, contentType: item.attach.contentType });
        } else {
          throw new TelegramRichContentError('invalid_content');
        }
        const caption =
          index === 0 && item.caption !== undefined
            ? requireRichContent(item.caption, 'caption', input.customEmojiEligible === true)
            : undefined;
        mediaWire.push({
          type: item.type === 'video' ? 'video' : 'photo',
          media: mediaRef,
          ...(caption !== undefined
            ? {
                caption: caption.text,
                caption_entities: richTextEntitiesWire(caption.entities),
              }
            : {}),
        });
      }

      if (attachments.size === 0) {
        // The JSON transport: file_id/URL references only (the reuse path
        // and the direct-URL path).
        return callMethod(
          'sendMediaGroup',
          { chat_id: input.chatId, media: JSON.stringify(mediaWire) },
          parseMediaGroupResult,
        );
      }

      // The multipart transport (the staged-bytes upload path): the runtime
      // sets the multipart boundary — no content-type header is declared.
      const form = new FormData();
      form.append('chat_id', String(input.chatId));
      form.append('media', JSON.stringify(mediaWire));
      for (const [ref, file] of attachments) {
        form.append(ref, new Blob([file.bytes], { type: file.contentType }), ref);
      }
      return callMethod(
        'sendMediaGroup',
        { chat_id: input.chatId, media: '' },
        parseMediaGroupResult,
        form,
      );
    },

    async editMessageTextRich(input) {
      const content = requireRichContent(input.content, 'text', input.customEmojiEligible === true);
      return callMethod(
        'editMessageText',
        {
          chat_id: input.chatId,
          message_id: input.messageId,
          text: content.text,
          entities: richTextEntitiesWire(content.entities),
        },
        (result) => {
          // Telegram answers `true` or the edited Message.
          if (result === true || parseSentMessage(result) !== null) {
            return true;
          }
          return null;
        },
      );
    },

    async editMessageCaptionRich(input) {
      const content = requireRichContent(
        input.content,
        'caption',
        input.customEmojiEligible === true,
      );
      return callMethod(
        'editMessageCaption',
        {
          chat_id: input.chatId,
          message_id: input.messageId,
          caption: content.text,
          caption_entities: richTextEntitiesWire(content.entities),
        },
        (result) => {
          if (result === true || parseSentMessage(result) !== null) {
            return true;
          }
          return null;
        },
      );
    },
  };
}
