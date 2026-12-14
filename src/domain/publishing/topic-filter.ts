/**
 * Explainable editorial classifier (ADR-0099). One deterministic, pre-AI
 * decision at drain/DLQ/enqueue/bridge: gaming-first lanes, a bounded
 * game-adjacent geek-culture lane, or reject. Eligibility depends only on
 * stored content signals, so boundaries with different metadata agree;
 * trust/photo/text/coverage/freshness change score, never invent relevance.
 * RSS has no views/comments and none are inferred.
 *
 * Free games and sales figures remain news: «free»/100% off and «sales»
 * never match commerce patterns. Trailer eligibility only sets
 * `requiresVideo`; provider, substance, fact and media gates still apply.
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

export type EditorialLane = 'core_gaming' | 'industry' | 'geek_culture' | 'reject';
export interface EditorialClassification {
  readonly lane: EditorialLane;
  readonly score: number;
  readonly reason: string;
  readonly hardReject: boolean;
  readonly commerce: boolean;
  readonly requiresVideo: boolean;
}
export interface EditorialClassifierInput {
  readonly title: string;
  readonly excerpt?: string;
  readonly claimTexts?: readonly string[];
  readonly canonicalUrl?: string | null;
  readonly categories?: readonly string[];
  readonly trustTier?: number;
  readonly hasPhoto?: boolean;
  readonly coverageSources?: number;
  readonly publishedAtMs?: number;
  readonly nowMs?: number;
}

export function categoriesFromRawJson(rawJson: string | null | undefined): string[] {
  if (!rawJson || rawJson.length > 16384) return [];
  try {
    const c = (JSON.parse(rawJson) as Record<string, unknown>)['categories'];
    return Array.isArray(c) ? c.filter((x): x is string => typeof x === 'string').slice(0, 12) : [];
  } catch {
    return [];
  }
}

const GAMING =
  /\b(games?|gaming|gameplay|dlc|patch|expansion|ps[45]|playstation|xbox|nintendo|switch|steam|players?|rpg|arpg|fps|mmo|esports?|console|developer|cd projekt|rockstar|capcom|ubisoft|sucker punch|naughty dog|fromsoftware|bethesda|sega|square enix|bandai namco)\b|بازی|گیم/i;
const ADAPTATION =
  /\b(sonic|mario|fallout|the last of us|witcher|halo|mortal kombat|street fighter|tomb raider|resident evil|pokemon|pokémon|zelda|minecraft|five nights at freddy'?s|arcane|cyberpunk|god of war|ghost of tsushima|assassin'?s creed|uncharted|borderlands|detective pikachu|dungeons (?:&|and) dragons)\b/i;
const GEEK =
  /\b(marvel|avengers|spider-man|x-men|dc|batman|superman|star wars|dune|godzilla|king kong|harry potter|lord of the rings|invincible|dragon ball|one piece|naruto|jujutsu kaisen|attack on titan|demon slayer|chainsaw man|evangelion|gundam|transformers|alien|predator|terminator|the matrix|percy jackson)\b/i;
const SCREEN =
  /\b(movie|film|tv series|television series|limited series|animated series|screenplay|cinema|box office|netflix|prime video|hulu|hbo|peacock|anime)\b|disney\+|paramount\+|apple tv\+|فیلم|سریال|انیمه/i;
// Phase 76: «reveals», a director mention or bare «casting» are NOT a
// major event on their own — they were the words minor screen items
// rode in on. An explicit cast/role still counts.
const EXPLICIT_CASTING = /\b(cast as|will play|set to play|joins?(?: the)? cast as)\b/i;
const MAJOR_EVENT =
  /\b(trailer|teaser|first look|release date|premieres?|announced|confirmed|renewed|cancelled|canceled|record)\b|تریلر|تیزر|معرفی شد/i;
/** Screen small talk: an interview/leak/tease/hint/reaction/talk item
 * needs a STRONG event beside it, or it is not a post (Phase 76). The
 * noun «teaser» is a released video, not the verb «teases». */
const WEAK_SCREEN =
  /\b(interviews?|leaks?|leaked|teases?|teased|teasing|hints?|hinted|reacts?|reacted|reaction|talks|talked|discusses|opens up|breaks silence|rumou?rs?)\b/i;
const STRONG_SCREEN_EVENT =
  /\b(trailer|teaser|release date|premiere date|premieres? (?:on|in)|opens (?:on|in theatres|in theaters)|renewed|renewal|cancelled|canceled|records?|record-breaking)\b|تریلر|تیزر/i;
const isMajorScreenEvent = (text: string) => MAJOR_EVENT.test(text) || EXPLICIT_CASTING.test(text);
const isStrongScreenEvent = (text: string) =>
  STRONG_SCREEN_EVENT.test(text) || EXPLICIT_CASTING.test(text);

/** Phase 72: crack news is a FULL report or nothing — named DRM, a named
 * group/scene actor and a status, from a report outlet only. Download
 * language is already hard-rejected above; links are stripped at ingest. */
export function isCrackReportUrl(raw: string | null | undefined): boolean {
  try {
    const u = new URL(raw ?? '');
    return u.protocol === 'https:' && /(^|\.)(dsogaming\.com|torrentfreak\.com)$/.test(u.hostname);
  } catch {
    return false;
  }
}
const PIRACY_DOWNLOAD =
  /\b(free download|download (?:the )?(?:cracked|full) game|torrent (?:download|link)|magnet link|fitgirl|dodi repacks?|pirated copy)\b|magnet:\?/i;
/** Download/magnet/piracy language — hard reject pre-AI at intake, and
 * re-checked in prepare-draft over the FULL enriched crack evidence. */
export function hasPiracyDownloadLanguage(text: string): boolean {
  return PIRACY_DOWNLOAD.test(text);
}
/** Crack is the SUBJECT (title/slug/categories), the same lens the
 * classifier uses — exported so prepare-draft re-judges the same items. */
export function isCrackSubject(
  title: string,
  canonicalUrl: string | null | undefined,
  categories: readonly string[] = [],
): boolean {
  let slug = '';
  try {
    slug = decodeURIComponent(new URL(canonicalUrl ?? '').pathname).replace(/[-_/]+/g, ' ');
  } catch {
    slug = '';
  }
  return /\bcrack(?:ed|ing|s)?\b/i.test(`${title}\n${slug}\n${categories.join(' ')}`);
}
export function isCompleteCrackReport(
  title: string,
  text: string,
  url: string | null | undefined,
): boolean {
  const all = `${title}\n${text}`;
  return (
    isCrackReportUrl(url) &&
    /\bcrack(?:ed|ing|s)?\b/i.test(all) &&
    /\b(denuvo|drm|anti[- ]tamper|enigma|securom|vmprotect)\b/i.test(all) &&
    /\b(cracked by|group|empress|skidrow|codex|plaza|razor1911|flt|tenoke|voices38|scene)\b/i.test(
      all,
    ) &&
    /\b(cracked|bypassed|removed|defeated|broken)\b/i.test(all)
  );
}

export function classifyEditorial(input: EditorialClassifierInput): EditorialClassification {
  const url = (() => {
    try {
      return new URL(input.canonicalUrl ?? '');
    } catch {
      return null;
    }
  })();
  const slug = (url ? decodeURIComponent(url.pathname) : '').replace(/[-_/]+/g, ' ');
  const cats = (input.categories ?? []).map((c) => c.toLowerCase().trim());
  const title = input.title;
  const subject = `${title}\n${slug}\n${cats.join(' ')}`;
  const lead = `${subject}\n${(input.excerpt ?? '').slice(0, 900)}`;
  const joined = [title, input.excerpt ?? '', ...(input.claimTexts ?? [])].join('\n');
  const requiresVideo = /\b(trailer|teaser)\b|تریلر|تیزر/i.test(subject);
  const reject = (
    reason: string,
    commerce = false,
    hardReject = true,
  ): EditorialClassification => ({
    lane: 'reject',
    score: 0,
    reason,
    hardReject,
    commerce,
    requiresVideo,
  });

  // Hard policy rejects first, in deterministic order.
  if (cats.some((c) => /^(deals?|commerce|shopping|discounts?|affiliate)$/.test(c)))
    return reject('category_deal', true);
  for (const pattern of [...TITLE_PATTERNS, ...DEAL_PATTERNS])
    if (slug && pattern.test(slug)) return reject(`url_${pattern.key}`, true);
  for (const pattern of TITLE_PATTERNS) if (pattern.test(title)) return reject(pattern.key, true);
  for (const pattern of DEAL_PATTERNS) if (pattern.test(joined)) return reject(pattern.key, true);
  if (
    /\b(gift guide|shopping guide|where to buy|best .{0,40}\bto buy|buying guide|pre[- ]?order guide|merchandise|collectibles? to buy)\b/i.test(
      subject,
    )
  )
    return reject('shopping_guide', true);
  if (
    /\b(walkthrough|how to (?:beat|unlock|get|find|complete)|tips and tricks|all .{0,30}locations|strategy guide)\b/i.test(
      subject,
    ) ||
    /\bguide\b/i.test(title)
  )
    return reject('guide_walkthrough');
  if (hasPiracyDownloadLanguage(lead)) return reject('piracy_download');
  if (/\b(nsfw|pornographic|explicit sex|nude leak)\b/i.test(lead)) return reject('nsfw');
  if (
    /\b(unverified leak|personal data leak|doxx(?:ed|ing)?|home address leak|source code leak|full game (?:leaked|leak)|playable build leaked|ending leaked|leaked ending)\b/i.test(
      lead,
    )
  )
    return reject('unsafe_leak');
  if (/\b(red carpet|celebrity gossip|breakup|divorce|death threats?|gate crasher)\b/i.test(lead))
    return reject('celebrity_gossip');

  // Phase 72 per-provider filters (host is real stored signal; absent URL
  // = bridge re-check of a Persian draft, already judged at intake).
  const host = url?.hostname.replace(/^www\./, '') ?? '';
  if (/\bhumble choice\b/i.test(lead)) return reject('paid_subscription_not_free', true);
  if (host === 'nintendolife.com' && !url!.pathname.startsWith('/news/'))
    return reject('provider_not_news', false, false);
  if (
    host === 'esportsinsider.com' &&
    (/\bqualifiers?\b/i.test(subject) ||
      !/\b(major|worlds|world championship|grand final|champions?|record|prize pool|franchise|acquisition|layoffs?)\b/i.test(
        lead,
      ))
  )
    return reject('provider_routine_esports', false, false);
  if (
    host === 'torrentfreak.com' &&
    !(
      /\b(game|gaming|denuvo|nintendo|playstation|xbox|steam)\b/i.test(lead) &&
      /\b(crack|denuvo|drm|anti[- ]tamper|emulator|rom|piracy)\b/i.test(lead)
    )
  )
    return reject('provider_not_gaming', false, false);
  if (host === 'dsogaming.com' && /\bunofficial (?:pc )?port\b/i.test(lead))
    return reject('unofficial_port_unclear_rights', false, false);
  // Phase 78: a report-outlet crack item is DEFERRED, not rejected on
  // the intake excerpt — the full article may name the group/DRM the
  // RSS stub omitted. Prepare-draft re-judges completeness (and piracy
  // language) over the post-enrichment evidence, still before any AI
  // call. A non-report outlet can never become a complete report (the
  // host is fixed), so it stays an immediate reject.
  if (url && /\bcrack(?:ed|ing|s)?\b/i.test(subject) && !isCrackReportUrl(input.canonicalUrl))
    return reject('crack_incomplete_report');

  const screenCategory = cats.some((c) =>
    /^(movies?|tv|television|film|entertainment|anime)$/.test(c),
  );
  const gaming =
    GAMING.test(`${title}\n${slug}`) ||
    (!screenCategory && cats.some((c) => /game|gaming|esports/.test(c)));
  const adaptation = ADAPTATION.test(lead);
  const geekFranchise = adaptation || GEEK.test(lead);
  const screen =
    SCREEN.test(lead) ||
    screenCategory ||
    (/\bseason \d+\b/i.test(lead) && /\b(premiere|episodes?|finale|first look)\b/i.test(lead)) ||
    (geekFranchise && (isMajorScreenEvent(lead) || WEAK_SCREEN.test(lead)) && !gaming);
  const routineScreen =
    /\b(recap|ending explained|where to watch|episode guide|review)\b/i.test(subject) ||
    (/\bbox office\b/i.test(lead) && !/\b(record|biggest|highest|billion)\b/i.test(lead));

  const signalScore =
    ((input.trustTier ?? 0) >= 90 ? 10 : (input.trustTier ?? 0) >= 75 ? 5 : 0) +
    (input.hasPhoto ? 5 : 0) +
    (joined.length >= 800 ? 5 : joined.length >= 200 ? 3 : 0) +
    Math.min(15, Math.max(0, input.coverageSources ?? 0) * 5) +
    (input.nowMs !== undefined && input.publishedAtMs !== undefined
      ? input.nowMs - input.publishedAtMs <= 12 * 3600_000
        ? 5
        : input.nowMs - input.publishedAtMs <= 24 * 3600_000
          ? 3
          : 0
      : 0);
  const done = (lane: EditorialLane, base: number, reason: string): EditorialClassification => ({
    lane,
    score: Math.min(100, base + signalScore),
    reason,
    hardReject: false,
    commerce: false,
    requiresVideo,
  });

  if (screen && !gaming) {
    if (routineScreen) return reject('routine_screen', false, false);
    // Phase 76, screen lane only (games/updates never reach here):
    // interview/leak/tease/hint/reacts/talks without a trailer, a
    // release date, explicit casting, a renewal or a record is minor
    // small talk, however big the franchise is.
    if (WEAK_SCREEN.test(lead) && !isStrongScreenEvent(lead))
      return reject('minor_screen_talk', false, false);
    if (!geekFranchise || !isMajorScreenEvent(lead))
      return reject('low_interest_screen', false, false);
    if (joined.length < 100) return reject('thin_geek_item', false, false);
    return done(
      'geek_culture',
      35 + (adaptation ? 25 : 20) + (requiresVideo ? 20 : 15),
      adaptation ? 'game_adaptation_major_event' : 'major_geek_event',
    );
  }
  if (/\b(novel|book|memoir)\b/i.test(subject) && !gaming) return reject('book', false, false);
  if (
    /\b(layoffs?|acquisition|acquires?|earnings|revenue|sales (?:hit|record|figures|reached)|studio (?:closure|closes|shut)|shareholder|gamestop|nvidia|industry)\b/i.test(
      lead,
    )
  )
    return done('industry', 62, 'games_industry');
  // Ingested providers are gaming sources: no screen/reject signal means
  // core, including game reviews, free games and trailers. Substance and
  // Exa, not this classifier, decide whether a thin core item can publish.
  return done(
    'core_gaming',
    gaming ? 75 : 68,
    gaming ? 'explicit_gaming' : 'gaming_provider_default',
  );
}
