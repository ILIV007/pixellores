/**
 * Phase 66 (owner order Dec 7, order 3e) — the overnight flood: EVERY
 * auto publication scored 80, and 80 is P1 (75–89), and P1 is NOT
 * quiet-gated (the blueprint pin), so 9 posts went out 00:40–05:01 on
 * Dec 7, ~30 minutes apart. The score now follows the draft's own
 * category emoji (the Gemini Soul form, prompt v4 — 🚨 is reserved for
 * genuinely breaking news): only 🚨 stays P1 and publishes through the
 * night; every other category drops to P2 (55–60), which the quiet
 * gate (01:00–08:30 Tehran) holds until morning, spaced by the
 * anti-robot gap. A rumor (🔴) or a record (🏆) gains nothing from a
 * 3am post — it still lands first thing in the morning, fresh.
 * ADR-0098: unknown/missing emoji is P2 — a missing label must not
 * earn breaking-news latency (the 06:20 out-of-window post class).
 */
export const AUTO_PUBLISH_PRIORITY_P1 = 80;
export const AUTO_PUBLISH_PRIORITY_P2 = 60;

export function autoPriorityScoreForCategory(categoryEmoji: string | null | undefined): number {
  switch (categoryEmoji) {
    case '🚨':
      return AUTO_PUBLISH_PRIORITY_P1;
    case '🔴':
    case '🏆':
    case '🎮':
    case '🟢':
    case '🔵':
      return AUTO_PUBLISH_PRIORITY_P2;
    default:
      return AUTO_PUBLISH_PRIORITY_P2;
  }
}
