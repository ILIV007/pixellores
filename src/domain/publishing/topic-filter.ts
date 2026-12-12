/**
 * Deterministic topic / discount filter (ADR-0086 §7, owner orders
 * 2026-11-28 17:56 + 20:05 (h)): discount/deal/off-topic items are
 * rejected with a NAMED reason (`off_topic_discount`) BEFORE any AI
 * work — at intake (`enqueueEditorialPrepareDraft`) and again pre-gate
 * (the auto-gate, before claims counting). PURE: no I/O, no provider
 * calls, deterministic over the input text. The refusal carries the
 * matched pattern KEY (never source text), so it stays log-safe.
 *
 * SCOPE (deliberate): deal/commerce language + a small household-product
 * denylist — the observed junk class (the toaster: an Amazon Black
 * Friday discount post). It is NOT a general topic classifier: a
 * non-gaming post with no commerce language is outside its scope and
 * stays the substance gate's / human review's problem.
 *
 * Deliberate NON-matches (false-positive guards):
 * - «sales» is never matched — only the word «sale» (`\bsale\b`):
 *   sales FIGURES («GTA 6 sales hit $3.79B») are legitimate news.
 * - No standalone «black friday» / «cyber monday» pattern: a «Black
 *   Friday sales record» story is legitimate sales-figures news; the
 *   deal words around a sale are the signal, not the event name.
 * - «free» / «رایگان» never matches, and %-off excludes 100: «100%
 *   off» is how FREE games are described — a free-game announcement is
 *   a YES pillar, never filtered.
 */

/** One matchable pattern: a stable key + a test over the text. */
interface TopicPattern {
  readonly key: string;
  readonly test: (text: string) => boolean;
}

/** Deal/commerce language, tested over title + excerpt + claim texts. */
const DEAL_PATTERNS: readonly TopicPattern[] = [
  { key: 'discount', test: (text) => /discount/i.test(text) },
  // 1–99% off (or «N percent off»); 100% off is a FREE game, never a deal.
  {
    key: 'percent_off',
    test: (text) => /\b(?:[1-9]|[1-9]\d)\s*(?:%|percent|per\s+cent)\s*off/i.test(text),
  },
  { key: 'coupon', test: (text) => /coupon/i.test(text) },
  { key: 'promo_code', test: (text) => /promo\s*code/i.test(text) },
  // The word «sale» only — «sales» (figures) never matches.
  { key: 'sale', test: (text) => /\bsale\b/i.test(text) },
  { key: 'price_drop', test: (text) => /price\s+(drop|cut|slash)/i.test(text) },
  { key: 'price_off', test: (text) => /\$\s?\d+\s*off/i.test(text) },
  { key: 'takhfif', test: (text) => /تخفیف|حراج/.test(text) },
];

/** Title-only patterns: in a title, these words almost always mean commerce. */
const TITLE_PATTERNS: readonly TopicPattern[] = [
  { key: 'deal', test: (title) => /\bdeals?\b/i.test(title) },
  // Household products that are never gaming news (the toaster class).
  {
    key: 'non_gaming_product',
    test: (title) =>
      /\b(toaster|toaster oven|blender|microwave|vacuum( cleaner)?|air fryer|coffee maker|kettle|hair dryer|dishwasher|washing machine|refrigerator|fridge|e[- ]?bike|electric bike|electric scooter)\b/i.test(
        title,
      ),
  },
];

/**
 * Entertainment-vertical off-topic (ADR-0088 §2 stage 1): TV/film-only
 * stories on a gaming channel. Narrow by construction: a bare
 * season/episode NEVER matches (a game's Season 2 is gaming news —
 * "Dispatch Season 2 announced" stays); only a recap OF a season or
 * episode, a red-carpet premiere, or a box-office figure matches.
 * Tested over title + excerpt + claim texts, like the deal patterns.
 */
const ENTERTAINMENT_PATTERNS: readonly TopicPattern[] = [
  {
    key: 'tv_recap',
    test: (text) => /\brecap\b/i.test(text) && /\b(season|episode)\b/i.test(text),
  },
  { key: 'red_carpet', test: (text) => /red carpet/i.test(text) },
  { key: 'box_office', test: (text) => /box office/i.test(text) },
];

export type TopicClassification =
  | { readonly kind: 'ok' }
  | { readonly kind: 'off_topic_discount'; readonly matched: string }
  | { readonly kind: 'off_topic_entertainment'; readonly matched: string };

/**
 * Classify one item/draft by its text. Checks in a FIXED order, so the
 * reported pattern key is deterministic for the same input. The FIRST
 * match wins — one key is enough to name the refusal.
 */
export function categoriesFromRawJson(rawJson: string | null | undefined): string[] {
  if (!rawJson || rawJson.length > 16384) return [];
  try {
    const c = (JSON.parse(rawJson) as Record<string, unknown>)['categories'];
    return Array.isArray(c) ? c.filter((x): x is string => typeof x === 'string').slice(0, 12) : [];
  } catch {
    return [];
  }
}
export function classifyTopicText(input: {
  readonly title: string;
  readonly excerpt?: string;
  readonly claimTexts?: readonly string[];
  readonly canonicalUrl?: string | null;
  readonly categories?: readonly string[];
}): TopicClassification {
  // Phase 68: URL slug + feed categories — post 54's deal wording lived only in URL.
  const url = (() => {
    try {
      return new URL(input.canonicalUrl ?? '');
    } catch {
      return null;
    }
  })();
  const slug = (url ? decodeURIComponent(url.pathname) : '').replace(/[-_/]+/g, ' ');
  const cats = (input.categories ?? []).map((c) => c.toLowerCase().trim());
  if (cats.some((c) => /^(deals?|commerce|shopping|discounts?|affiliate)$/.test(c)))
    return { kind: 'off_topic_discount', matched: 'category_deal' };
  if (
    cats.some((c) => /^(movies?|tv|television|film|entertainment)$/.test(c)) &&
    !cats.some((c) => /game|gaming|esports/.test(c))
  )
    return { kind: 'off_topic_entertainment', matched: 'category_entertainment' };
  for (const pattern of [...TITLE_PATTERNS, ...DEAL_PATTERNS])
    if (slug && pattern.test(slug))
      return { kind: 'off_topic_discount', matched: `url_${pattern.key}` };
  const title = input.title;
  for (const pattern of TITLE_PATTERNS) {
    if (pattern.test(title)) {
      return { kind: 'off_topic_discount', matched: pattern.key };
    }
  }
  const joined = [title, input.excerpt ?? '', ...(input.claimTexts ?? [])].join('\n');
  for (const pattern of DEAL_PATTERNS) {
    if (pattern.test(joined)) {
      return { kind: 'off_topic_discount', matched: pattern.key };
    }
  }
  // IGN's games feed mixes entertainment in, with no categories and every
  // article under /articles. shortcut: bounded screen-subject signals in
  // the title/slug/lead, rescued by an explicit gaming subject; upgrade if
  // IGN ever exposes a section/category. Ambiguous screen items can leak.
  if (url && /(^|\.)ign\.com$/i.test(url.hostname)) {
    const subject = `${title}\n${slug}`;
    const lead = `${subject}\n${(input.excerpt ?? '').slice(0, 600)}`;
    const gaming =
      /\b(games?|gaming|gameplay|dlc|patch|expansion|ps[45]|playstation|xbox|nintendo|switch|steam|players?|rpg|arpg|fps|mmo|esports?)\b/i.test(
        subject,
      );
    const screen =
      /\b(movie|film|tv series|television series|limited series|screenplay|box office|red carpet|netflix|prime video|hulu|hbo|peacock)\b|disney\+|paramount\+|apple tv\+/i.test(
        lead,
      ) ||
      (/\bseason \d+\b/i.test(lead) && /\b(premiere|episodes?|finale)\b/i.test(lead)) ||
      (/\b(marvel|dc|star wars)\b/i.test(lead) &&
        /\b(teaser|trailer|premiere|cast|casting|director)\b/i.test(lead)) ||
      (/\b(actor|actress)\b/i.test(lead) &&
        /\b(cast|casting|premiere|role|starring|series)\b/i.test(lead));
    if (screen && !gaming) return { kind: 'off_topic_entertainment', matched: 'ign_screen' };
  }
  for (const pattern of ENTERTAINMENT_PATTERNS) {
    if (pattern.test(joined)) {
      return { kind: 'off_topic_entertainment', matched: pattern.key };
    }
  }
  return { kind: 'ok' };
}
