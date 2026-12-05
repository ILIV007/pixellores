/**
 * Telegram Login Widget verification (ADR-0081).
 *
 * The official algorithm, exactly:
 *   1. Build the data-check-string from every received field EXCEPT `hash`,
 *      sorted alphabetically by key, joined as `key=value` lines (`\n`).
 *   2. The HMAC key is SHA-256 of the bot token (bytes, not hex).
 *   3. HMAC-SHA-256 of the data-check-string, hex-encoded, compared with
 *      the received `hash` through the timing-safe helper.
 *   4. `auth_date` must be within 24h (and not more than 5 min in the
 *      future — clock skew, not trust).
 *
 * Pure: no I/O, no logging of values. Rejection reasons are stable codes
 * only — never the received values.
 */
import { timingSafeEqualStrings } from '../../shared/security/timing-safe';

/** Login Widget auth data, exactly as the widget's `onTelegramAuth` sends it. */
export interface TelegramLoginData {
  readonly id: unknown;
  readonly first_name: unknown;
  readonly last_name?: unknown;
  readonly username?: unknown;
  readonly photo_url?: unknown;
  readonly auth_date: unknown;
  readonly hash: unknown;
}

export interface TelegramLoginUser {
  readonly id: number;
  readonly firstName: string;
  readonly lastName?: string;
  readonly username?: string;
  readonly photoUrl?: string;
}

export type TelegramLoginVerification =
  | { readonly kind: 'verified'; readonly user: TelegramLoginUser }
  | { readonly kind: 'rejected'; readonly reason: 'bad_shape' | 'bad_hash' | 'stale' };

/** The widget's auth data is usable for 24h; 5 min of future skew is tolerated. */
export const TELEGRAM_LOGIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const TELEGRAM_LOGIN_FUTURE_SKEW_MS = 5 * 60 * 1000;

const MAX_FIRST_NAME_LENGTH = 128;
const MAX_LAST_NAME_LENGTH = 128;
const MAX_USERNAME_LENGTH = 64;
const MAX_PHOTO_URL_LENGTH = 512;

function isNonEmptyBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isOptionalBoundedString(value: unknown, maxLength: number): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= maxLength);
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(keyBytes: ArrayBuffer, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return toHex(signature);
}

/**
 * Verify one Login Widget payload against the bot token. Returns the
 * verified user (id + display fields) or a stable rejection reason.
 * Never throws on malformed input — every shape failure is `bad_shape`.
 */
export async function verifyTelegramLogin(
  data: TelegramLoginData,
  botToken: string,
  nowMs: number,
): Promise<TelegramLoginVerification> {
  if (typeof botToken !== 'string' || botToken.length === 0) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  if (
    typeof data.id !== 'number' ||
    !Number.isSafeInteger(data.id) ||
    data.id <= 0 ||
    !isNonEmptyBoundedString(data.first_name, MAX_FIRST_NAME_LENGTH) ||
    !isOptionalBoundedString(data.last_name, MAX_LAST_NAME_LENGTH) ||
    !isOptionalBoundedString(data.username, MAX_USERNAME_LENGTH) ||
    !isOptionalBoundedString(data.photo_url, MAX_PHOTO_URL_LENGTH) ||
    typeof data.auth_date !== 'number' ||
    !Number.isSafeInteger(data.auth_date) ||
    typeof data.hash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(data.hash)
  ) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  if (typeof data.photo_url === 'string' && !data.photo_url.startsWith('https://')) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  const authDateMs = data.auth_date * 1000;
  if (
    authDateMs > nowMs + TELEGRAM_LOGIN_FUTURE_SKEW_MS ||
    nowMs - authDateMs > TELEGRAM_LOGIN_MAX_AGE_MS
  ) {
    return { kind: 'rejected', reason: 'stale' };
  }

  // The data-check-string: every field except `hash`, `key=value` per
  // line, keys sorted alphabetically. Values are stringified exactly as
  // Telegram sends them (numbers as decimal, strings verbatim).
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(data)) {
    if (key === 'hash' || value === undefined) {
      continue;
    }
    entries.push([key, String(value)]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join('\n');

  const tokenKey = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(botToken));
  const expectedHash = await hmacSha256Hex(tokenKey, dataCheckString);
  if (!(await timingSafeEqualStrings(expectedHash, data.hash))) {
    return { kind: 'rejected', reason: 'bad_hash' };
  }

  return {
    kind: 'verified',
    user: {
      id: data.id,
      firstName: data.first_name,
      ...(typeof data.last_name === 'string' && data.last_name.length > 0
        ? { lastName: data.last_name }
        : {}),
      ...(typeof data.username === 'string' && data.username.length > 0
        ? { username: data.username }
        : {}),
      ...(typeof data.photo_url === 'string' && data.photo_url.length > 0
        ? { photoUrl: data.photo_url }
        : {}),
    },
  };
}

/**
 * Phase 62 (ADR-0091) — Telegram Web App `initData` verification.
 *
 * The SAME HMAC-SHA-256 scheme as the Login Widget (key = SHA-256 of
 * the bot token), but the data-check-string is built from the initData
 * QUERY STRING itself: every `key=value` pair except `hash`, sorted
 * alphabetically, joined with `\n` — the `user` value stays the raw
 * JSON string Telegram sent, NOT re-expanded into fields. The `user`
 * JSON is parsed only AFTER the hash verifies. `auth_date` freshness
 * uses the same 24 h / 5-min-skew bounds as the widget.
 */
export type TelegramWebAppInitDataVerification =
  | { readonly kind: 'verified'; readonly user: TelegramLoginUser }
  | { readonly kind: 'rejected'; readonly reason: 'bad_shape' | 'bad_hash' | 'stale' };

export async function verifyTelegramWebAppInitData(
  initData: string,
  botToken: string,
  nowMs: number,
): Promise<TelegramWebAppInitDataVerification> {
  if (typeof botToken !== 'string' || botToken.length === 0) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  if (typeof initData !== 'string' || initData.length === 0 || initData.length > 8192) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  const hash = params.get('hash');
  const authDateRaw = params.get('auth_date');
  const userRaw = params.get('user');
  if (
    hash === null ||
    !/^[0-9a-f]{64}$/.test(hash) ||
    authDateRaw === null ||
    !/^\d+$/.test(authDateRaw) ||
    userRaw === null ||
    userRaw.length === 0
  ) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  const authDateMs = Number(authDateRaw) * 1000;
  if (
    authDateMs > nowMs + TELEGRAM_LOGIN_FUTURE_SKEW_MS ||
    nowMs - authDateMs > TELEGRAM_LOGIN_MAX_AGE_MS
  ) {
    return { kind: 'rejected', reason: 'stale' };
  }
  // The data-check-string: every pair except `hash`, sorted by key.
  const entries: [string, string][] = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join('\n');
  const tokenKey = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(botToken));
  const expectedHash = await hmacSha256Hex(tokenKey, dataCheckString);
  if (!(await timingSafeEqualStrings(expectedHash, hash))) {
    return { kind: 'rejected', reason: 'bad_hash' };
  }
  // The hash verified — now parse the user JSON.
  let user: unknown;
  try {
    user = JSON.parse(userRaw);
  } catch {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  if (!isRecord(user)) return { kind: 'rejected', reason: 'bad_shape' };
  const id = user['id'];
  const firstName = user['first_name'];
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !isNonEmptyBoundedString(firstName, MAX_FIRST_NAME_LENGTH)
  ) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  const lastName = user['last_name'];
  const username = user['username'];
  const photoUrl = user['photo_url'];
  if (
    !isOptionalBoundedString(lastName, MAX_LAST_NAME_LENGTH) ||
    !isOptionalBoundedString(username, MAX_USERNAME_LENGTH) ||
    !isOptionalBoundedString(photoUrl, MAX_PHOTO_URL_LENGTH) ||
    (typeof photoUrl === 'string' && !photoUrl.startsWith('https://'))
  ) {
    return { kind: 'rejected', reason: 'bad_shape' };
  }
  return {
    kind: 'verified',
    user: {
      id,
      firstName,
      ...(typeof lastName === 'string' && lastName.length > 0 ? { lastName } : {}),
      ...(typeof username === 'string' && username.length > 0 ? { username } : {}),
      ...(typeof photoUrl === 'string' && photoUrl.length > 0 ? { photoUrl } : {}),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
