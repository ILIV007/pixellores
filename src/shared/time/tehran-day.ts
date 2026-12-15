/**
 * Budget-day helper (Phase 4 — ADR-0038 §6).
 *
 * The budget day is the CALENDAR DATE in Asia/Tehran. Iran has had NO
 * daylight saving time since 2022, so the civil offset is the FIXED
 * UTC+03:30 — computed arithmetically (no Intl dependency, no DST table,
 * unit-tested at day boundaries including Tehran midnight).
 */

/** Tehran fixed offset in minutes (UTC+03:30, no DST since 2022). */
export const TEHRAN_OFFSET_MINUTES = 3 * 60 + 30;

/** 'YYYY-MM-DD' for an epoch-ms timestamp in Asia/Tehran. */
export function tehranBudgetDay(nowMs: number): string {
  const shifted = new Date(nowMs + TEHRAN_OFFSET_MINUTES * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Phase 92: 'YYYY-MM-DD' in UTC — Cloudflare's free-neuron day resets
 * at 00:00 UTC, so the neuron ceilings bucket HERE, not Tehran. The
 * Dec 14 proof: Tehran ledger 4,239 vs Analytics (UTC) 5,067 — the
 * ~828 gap was the 20:30-22:25 UTC evening calls the Tehran bucket
 * had already rolled into Dec 15. Attempt caps stay Tehran. */
export function utcBudgetDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Milliseconds until the NEXT Tehran midnight (ADR-0070 §5): the
 * retry-after for a quota_denied rewrite — the budget resets at the
 * Tehran-day boundary, so no same-day retry can succeed. Always in
 * (0, 24h]: at exactly midnight the next boundary is a full day away.
 */
export function msUntilNextTehranMidnight(nowMs: number): number {
  const dayMs = 24 * 60 * 60 * 1000;
  const shiftedMs = nowMs + TEHRAN_OFFSET_MINUTES * 60 * 1000;
  const intoDayMs = ((shiftedMs % dayMs) + dayMs) % dayMs;
  const remaining = dayMs - intoDayMs;
  return remaining > 0 ? remaining : dayMs;
}

/** ADR-0100: budget-parked jobs resume 07:00 Tehran of the NEXT budget
 * day (window open), never 00:05 — and never the same budget day, so a
 * park cannot re-deny and burn an attempt. */
export function msUntilNextBudgetResume(nowMs: number): number {
  return msUntilNextTehranMidnight(nowMs) + 7 * 60 * 60 * 1000;
}

/** Epoch ms of the start of the Tehran calendar day containing nowMs. */
export function tehranDayStartMs(nowMs: number): number {
  const dayMs = 24 * 60 * 60 * 1000;
  const shiftedMs = nowMs + TEHRAN_OFFSET_MINUTES * 60 * 1000;
  const intoDayMs = ((shiftedMs % dayMs) + dayMs) % dayMs;
  return nowMs - intoDayMs;
}

/**
 * ADR-0085 — the Asia/Tehran wall-clock time, HH:MM (24h). Arithmetic
 * like the rest of this module (no Intl dependency).
 */
export function tehranTimeHHMM(nowMs: number): string {
  const shifted = new Date(nowMs + TEHRAN_OFFSET_MINUTES * 60 * 1000);
  const hours = String(shifted.getUTCHours()).padStart(2, '0');
  const minutes = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

/**
 * Phase 80 — parse a Tehran wall-clock `YYYY-MM-DDTHH:MM` (the web
 * panel's datetime-local value, read as Tehran time whatever the
 * browser's own zone is) to epoch ms. Fixed +03:30 like the rest of
 * this module; a rollover date (Feb 31) or any other shape is null.
 */
export function parseTehranLocalMinute(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (m === null) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const utcMs = Date.UTC(y, mo - 1, d, h, mi);
  const back = new Date(utcMs);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d ||
    back.getUTCHours() !== h ||
    back.getUTCMinutes() !== mi
  )
    return null;
  return utcMs - TEHRAN_OFFSET_MINUTES * 60 * 1000;
}
