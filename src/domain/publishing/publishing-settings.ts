/**
 * Publishing settings — the PURE domain for the Telegram admin panel
 * (slice 3: mode toggle + adjustable daily cap + event mode).
 *
 * DESIGN_2026-11-15.md §9.2/§9.3/§10.2/§10.6, MERGE_MAP_FREDY_AIADMIN.md §8:
 * - ONE mode setting with four values; default is direct (`auto`).
 * - Daily cap 6–18 (default 15), adjustable from the panel; a cap change
 *   takes effect from the NEXT Tehran day, never retroactively mid-day.
 * - Event mode lifts the cap and shortens the min gap (8–15 min) with a
 *   MANDATORY end: owner turns it off, or auto-off after 6 hours, or
 *   auto-off after 2 hours with no fresh P0 — whichever comes first.
 * - Only owner and chief_editor may change mode/cap/event.
 *
 * BOUNDARY: pure — no I/O, no clock, no Telegram types. The D1 store
 * (`src/adapters/db/publishing-settings-store.ts`) owns persistence; the
 * panel service owns rendering. The SAME input ALWAYS yields the SAME
 * answer.
 */
import { tehranBudgetDay, tehranDayStartMs } from '../../shared/time/tehran-day';
import type { AdminRole } from '../../admin/roles';

/** The four publishing modes (DESIGN §10.2). */
export const PUBLISH_MODES = ['auto', 'safe-auto', 'approval', 'paused'] as const;

export type PublishMode = (typeof PUBLISH_MODES)[number];

export function isPublishMode(value: string): value is PublishMode {
  return (PUBLISH_MODES as readonly string[]).includes(value);
}

/** Default mode is direct (owner decision): scheduled + direct, no preview. */
export const DEFAULT_PUBLISH_MODE: PublishMode = 'auto';

/** Daily cap bounds (DESIGN §9.2): the cap is FREE-FORM (owner order
 * 2026-12-07 ~11:51) — the admins type any number they want, no preset
 * list, no clamp. The only bound is a positive safe integer (0 is not
 * a cap — `paused` is how posting stops). `DEFAULT_DAILY_CAP` is the
 * fixed-cap fallback stored when AUTO is off. */
export const DEFAULT_DAILY_CAP = 15;
export const MIN_DAILY_CAP = 1;

export function isValidDailyCap(value: number): boolean {
  return Number.isSafeInteger(value) && value >= MIN_DAILY_CAP;
}

/**
 * AUTO CAP — SUPERSEDED (owner order 2026-12-07, ADR-0097 §5): AUTO
 * is now UNLIMITED — there is no auto cap, so the [6, 12] clamp no
 * longer binds anything. `computeAutoCap` is retained (pure, tested)
 * for back-compat only; no enforcement path calls it anymore.
 * The cron's `refreshAutoCap` returns Infinity in AUTO mode instead.
 */
export const AUTO_CAP_FLOOR = 6;
export const AUTO_CAP_CEILING = 12;

export function computeAutoCap(freshCount: number): number {
  const count = Math.max(0, Math.floor(freshCount));
  return Math.min(AUTO_CAP_CEILING, Math.max(AUTO_CAP_FLOOR, count));
}

/**
 * The daily cap record: the configured cap PLUS the cap that was effective
 * when the change was made, so a mid-day change can never rewrite today.
 * `changedTehranDate` is the Asia/Tehran calendar date of the last change
 * ('' when the cap was never changed — the default record).
 *
 * ADR-0092 §3 (AUTO cap): `auto` selects the adaptive mode (DEFAULT
 * true). When auto, `autoCap` is the cap the cron computed for
 * `autoCapDate` (the Tehran date it was computed for) from the
 * fresh-news count; `cap` is kept as the last FIXED cap (the fallback
 * before the cron computes today's autoCap, and the value restored
 * when the owner switches back to a fixed cap). When auto is false,
 * the fixed-cap rule below applies exactly as before.
 */
export interface DailyCapRecord {
  readonly cap: number;
  readonly previousCap: number;
  readonly changedTehranDate: string;
  readonly auto: boolean;
  readonly autoCap: number;
  readonly autoCapDate: string;
}

export function defaultDailyCapRecord(): DailyCapRecord {
  return {
    cap: DEFAULT_DAILY_CAP,
    previousCap: DEFAULT_DAILY_CAP,
    changedTehranDate: '',
    auto: true,
    autoCap: AUTO_CAP_FLOOR,
    autoCapDate: '',
  };
}

/**
 * The cap in force on a Tehran date. AUTO (the DEFAULT): NO LIMIT —
 * `Number.POSITIVE_INFINITY` (owner order 2026-12-07, ADR-0097 §5).
 * The number of posts follows the volume of QUALITY fresh news; the
 * quality gates (pre-filter, substance bar, 48h gate) do the
 * filtering, not a count. FIXED: on the day of the change the OLD cap
 * still applies; from the next Tehran day the new cap applies.
 * Callers that display the cap must render Infinity as "no limit"
 * (see `formatDailyCap` in the panel strings); callers that persist
 * it must never store it (see `nextDailyCapRecord`).
 */
export function effectiveDailyCap(record: DailyCapRecord, tehranDate: string): number {
  if (record.auto === true) {
    return Number.POSITIVE_INFINITY;
  }
  return record.changedTehranDate === tehranDate ? record.previousCap : record.cap;
}

/**
 * The record after changing the cap on `todayTehranDate`: today's effective
 * cap becomes the new record's `previousCap`, so today keeps its cap and
 * tomorrow picks the new one up. A second change on the same day keeps the
 * same `previousCap` (today's effective cap) — the day is never rewritten.
 * Switching to a fixed cap turns AUTO off; the stored autoCap/autoCapDate
 * are kept (they are restored if the owner switches back to AUTO).
 */
export function nextDailyCapRecord(
  record: DailyCapRecord,
  newCap: number,
  todayTehranDate: string,
): DailyCapRecord {
  return {
    cap: newCap,
    // ADR-0097 §5: AUTO has NO cap (Infinity), which can never be
    // stored — a switch from AUTO keeps the last FIXED cap as today's
    // effective cap (tomorrow picks the new one up, as always).
    previousCap: record.auto === true ? record.cap : effectiveDailyCap(record, todayTehranDate),
    changedTehranDate: todayTehranDate,
    auto: false,
    autoCap: record.autoCap,
    autoCapDate: record.autoCapDate,
  };
}

/**
 * ADR-0092 §3 — the record after switching to AUTO on
 * `todayTehranDate`. The fixed `cap` is kept as the fallback / the
 * value restored when switching back to fixed. ADR-0097 §5 (owner
 * order 2026-12-07): AUTO is now NO LIMIT — the `autoCap` argument
 * is vestigial (the panel passes the floor; it is stored but never
 * enforced — `effectiveDailyCap` returns Infinity while auto is on).
 */
export function nextAutoCapRecord(
  record: DailyCapRecord,
  autoCap: number,
  todayTehranDate: string,
): DailyCapRecord {
  return {
    cap: record.cap,
    previousCap: record.previousCap,
    changedTehranDate: record.changedTehranDate,
    auto: true,
    autoCap,
    autoCapDate: todayTehranDate,
  };
}

/**
 * ADR-0092 §3 — the record after the cron refreshes today's AUTO cap.
 * Only the autoCap/autoCapDate move; the fixed cap and the AUTO flag
 * are untouched. A refresh for a date that is not today is a no-op
 * for the caller (the cron only ever refreshes today).
 */
export function refreshAutoCapRecord(
  record: DailyCapRecord,
  autoCap: number,
  todayTehranDate: string,
): DailyCapRecord {
  return {
    cap: record.cap,
    previousCap: record.previousCap,
    changedTehranDate: record.changedTehranDate,
    auto: record.auto,
    autoCap,
    autoCapDate: todayTehranDate,
  };
}

/** 'YYYY-MM-DD' of the Tehran day after the given Tehran date. */
export function nextTehranDate(tehranDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(tehranDate);
  if (match === null) {
    throw new Error('invalid Tehran date');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const next = new Date(Date.UTC(year, month - 1, day) + 24 * 60 * 60 * 1000);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/** 'YYYY-MM-DD' Tehran date for an epoch-ms instant. */
export function tehranDateOf(nowMs: number): string {
  return tehranBudgetDay(nowMs);
}

/** How event mode was turned on: by hand from the panel, or by a real P0. */
export type EventTrigger = 'manual' | 'auto';

/**
 * The event-mode record. `lastP0AtMs` is the last fresh-P0 instant (the
 * start instant when the event began with no P0 yet): the 2-hour idle
 * auto-off counts from it, so a manual event with no P0 at all still ends
 * after 2 hours — the mandatory end has no silent exception.
 */
export interface EventModeRecord {
  readonly active: boolean;
  readonly startedAtMs: number;
  /** Telegram user id that started the event; 0 = the system (auto P0). */
  readonly startedBy: number;
  readonly trigger: EventTrigger;
  readonly lastP0AtMs: number;
}

export function inactiveEventRecord(): EventModeRecord {
  return { active: false, startedAtMs: 0, startedBy: 0, trigger: 'manual', lastP0AtMs: 0 };
}

/** Event auto-off: 6 hours after the start, whatever happens. */
export const EVENT_AUTO_OFF_MS = 6 * 60 * 60 * 1000;
/** Event auto-off: 2 hours with no fresh P0. */
export const EVENT_IDLE_OFF_MS = 2 * 60 * 60 * 1000;

export type EventResolution =
  | { readonly active: true }
  | { readonly active: false; readonly ended: 'off' | 'timeout' | 'idle' };

/**
 * Resolve a stored event record at `nowMs`. A stored-active event ends the
 * moment either deadline passes — whichever comes first. The resolution is
 * LAZY (no cron owns it): callers persist the expiry when they observe it.
 */
export function resolveEventState(record: EventModeRecord | null, nowMs: number): EventResolution {
  if (record === null || !record.active) {
    return { active: false, ended: 'off' };
  }
  if (nowMs - record.startedAtMs >= EVENT_AUTO_OFF_MS) {
    return { active: false, ended: 'timeout' };
  }
  if (nowMs - record.lastP0AtMs >= EVENT_IDLE_OFF_MS) {
    return { active: false, ended: 'idle' };
  }
  return { active: true };
}

/** Publishing priority classes (DESIGN §10.2 + blueprint anti-robot rules). */
export type PublishPriority = 'normal' | 'p1' | 'p0';

export type PublishGateDecision =
  | { readonly allowed: true; readonly bypass: boolean; readonly p0: boolean }
  | { readonly allowed: false; readonly reason: 'paused' | 'cap_reached' };

/**
 * The publish gate — the ONE decision every publish path asks BEFORE
 * sending. `todayCounted` counts only publications that consume the cap
 * (non-P0); P0 bypasses the cap and is marked in stats instead.
 *
 * - paused: NOTHING publishes — not even a P0 (DESIGN §10.2).
 * - event active: the cap is lifted for every priority.
 * - P0 outside an event: publishes past the cap (`bypass: true`).
 * - otherwise the cap binds: at the cap, the item waits for tomorrow.
 */
export function evaluatePublishGate(input: {
  readonly mode: PublishMode;
  readonly eventActive: boolean;
  /** Publications already counted against today's cap (non-P0 only). */
  readonly todayCounted: number;
  readonly cap: number;
  readonly priority: PublishPriority;
}): PublishGateDecision {
  if (input.mode === 'paused') {
    return { allowed: false, reason: 'paused' };
  }
  if (input.eventActive) {
    return { allowed: true, bypass: false, p0: input.priority === 'p0' };
  }
  if (input.priority === 'p0') {
    return { allowed: true, bypass: true, p0: true };
  }
  if (input.todayCounted >= input.cap) {
    return { allowed: false, reason: 'cap_reached' };
  }
  return { allowed: true, bypass: false, p0: false };
}

/**
 * Minimum gap between posts, in minutes (blueprint anti-robot rules +
 * DESIGN §9.2: event 8–15 min). The minimum of each range is the gate:
 * normal 25 min, P1 8 min; in an event the normal gap shortens to 15 min.
 */
export function minGapMinutes(input: {
  readonly eventActive: boolean;
  readonly priority: PublishPriority;
}): number {
  if (input.priority !== 'normal') {
    return 8;
  }
  return input.eventActive ? 15 : 25;
}

/**
 * CAPPED-DAY PACING (ADR-0097 §6, owner order 2026-12-07): when a
 * finite cap IS set, that day's posts are spread at RANDOM times
 * across the whole posting window (07:00–02:00 Tehran, 19h) — never
 * back-to-back until the quota is spent. The slots are derived
 * deterministically from (window start, cap) with a seeded PRNG, so
 * every tick agrees on the same schedule with NO storage: the k-th
 * publication of the window takes slot k. Unlimited AUTO never
 * paces (there is no quota to spread); P0 never waits (breaking
 * news can't wait for a slot) — both are the caller's call, this
 * module only answers "is the next slot due yet".
 */

/** Posting window: 07:00 Tehran to 02:00 next day (19 hours). */
export const PUBLISH_WINDOW_START_HOUR_TEHRAN = 7;
export const PUBLISH_WINDOW_MS = 19 * 60 * 60 * 1000;
/**
 * Slot generation is bounded (a free-form cap can be absurd — 10^9
 * slots would be a CPU DoS in the Worker). Beyond this many posts a
 * day the AI budget binds first anyway, so extra slots are moot; an
 * index past the generated slots resolves as due.
 */
export const MAX_PACING_SLOTS = 256;

/**
 * The start of the posting window containing `nowMs`: the latest
 * 07:00 Tehran at or before `nowMs`. (00:00–07:00 belongs to the
 * window that started yesterday 07:00; 02:00–07:00 is past that
 * window's end, so its slots are all due — pacing never blocks
 * outside the window.)
 */
export function publishWindowStartMs(nowMs: number): number {
  const dayStart = tehranDayStartMs(nowMs);
  const windowStart = dayStart + PUBLISH_WINDOW_START_HOUR_TEHRAN * 60 * 60 * 1000;
  return nowMs >= windowStart ? windowStart : windowStart - 24 * 60 * 60 * 1000;
}

/** FNV-1a 32-bit hash — the seed for the slot PRNG (pure, stable). */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (const ch of input) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32 — small deterministic PRNG (no Math.random: every tick
 * must agree on the same slots). */
function mulberry32(seed: number): () => number {
  let a = seed;
  return (): number => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The day's publish slots (absolute ms, sorted ascending): `cap`
 * uniform-random offsets across the 19h window, seeded by
 * (window start, cap). Same inputs → same slots, forever.
 */
export function dailyPublishSlots(cap: number, windowStartMs: number): readonly number[] {
  const count = Math.min(Math.max(0, Math.floor(cap)), MAX_PACING_SLOTS);
  const rand = mulberry32(fnv1a32(`${windowStartMs}:${cap}`));
  // ADR-0098 stratified: one random slot per equal stratum — uniform
  // random could cluster half the cap into an hour and leave gaps.
  return Array.from({ length: count }, (_, index) =>
    Math.floor(windowStartMs + ((index + rand()) * PUBLISH_WINDOW_MS) / count),
  );
}

/** ADR-0098 owner window: [07:00, 02:00 next day) Tehran, P1/P2/P3. */
export function isInPublishWindow(nowMs: number): boolean {
  return nowMs < publishWindowStartMs(nowMs) + PUBLISH_WINDOW_MS;
}

/** Start of the window containing nowMs, or the next one when outside. */
export function currentOrNextPublishWindowStartMs(nowMs: number): number {
  const start = publishWindowStartMs(nowMs);
  return isInPublishWindow(nowMs) ? start : start + 24 * 60 * 60 * 1000;
}

/**
 * ADR-0098 backlog-aware P2/P3 gap, NO count cap: Q due-waiting rows,
 * R minutes left in the window. Q < 3 keeps the base anti-robot gap;
 * otherwise G = clamp(R / (Q + 4), 25, 75) minutes (the +4 leaves room
 * for news still arriving), with deterministic channel-slot jitter of
 * +/-10% derived from the candidate jitter, floored at 25 minutes.
 * Carryover is honest: what does not fit today stays queued tomorrow
 * (freshness gates still apply), never a burst at the window end.
 */
export function backlogPacingGapMs(input: {
  readonly nowMs: number;
  readonly waitingCount: number;
  readonly baseGapMs: number;
  readonly jitterMs: number;
}): number {
  if (input.waitingCount < 3) return input.baseGapMs;
  const start = currentOrNextPublishWindowStartMs(input.nowMs);
  const remainingMinutes = (start + PUBLISH_WINDOW_MS - Math.max(input.nowMs, start)) / 60_000;
  const gapMinutes = Math.min(75, Math.max(25, remainingMinutes / (input.waitingCount + 4)));
  const position = Math.min(1, Math.max(0, (input.jitterMs - 25 * 60_000) / (20 * 60_000)));
  return Math.max(25 * 60_000, Math.round(gapMinutes * 60_000 * (0.9 + position * 0.2)));
}

/**
 * Is the next publication due under capped-day pacing? `cap` is the
 * effective cap (Infinity = unlimited AUTO → always due, no pacing);
 * `publishedInWindow` counts cap-consuming publications since the
 * window start. Returns the slot instant the next post waits for
 * (null when no slot applies).
 */
export function resolvePacingSlot(input: {
  readonly cap: number;
  readonly nowMs: number;
  readonly publishedInWindow: number;
}): { readonly due: boolean; readonly slotMs: number | null } {
  if (!Number.isFinite(input.cap)) {
    return { due: true, slotMs: null };
  }
  const slots = dailyPublishSlots(input.cap, publishWindowStartMs(input.nowMs));
  if (input.publishedInWindow >= slots.length) {
    return { due: true, slotMs: null };
  }
  const slotMs = slots[input.publishedInWindow]!;
  return { due: input.nowMs >= slotMs, slotMs };
}

/**
 * Who may change mode/cap/event: owner and chief_editor ONLY. Enforced in
 * the panel service (defense in depth: router + callback time). This is a
 * ROLE check, not a blueprint permission: `roles.ts` mirrors the approved
 * admin map verbatim and the map carries no publishing-settings permission
 * — the owner/chief_editor rule is the slice-3 contract, not a map change.
 */
export function canChangePublishingSettings(role: AdminRole): boolean {
  return role === 'owner' || role === 'chief_editor';
}

/**
 * ADR-0097 §5 (owner order 2026-12-07 ~11:51): the daily-cap NUMBER
 * is an admin action — any bot admin except the read-only `viewer`
 * may set it (or clear it back to AUTO/no-limit). Mode/event stay
 * under `canChangePublishingSettings` (owner/chief_editor only).
 */
export function canSetDailyCap(role: AdminRole): boolean {
  return role !== 'viewer';
}
