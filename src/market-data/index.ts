import { execFile } from 'child_process';
import { promisify } from 'util';
import { createChildLogger } from '../logger';

const execFileAsync = promisify(execFile);
const log = createChildLogger('market-data');

export interface MarketInfo {
  slug: string;
  volumeUSD: number;
  endDate: string | null;
  resolveDays: number;
  category: string;
  active: boolean;
  closed: boolean;
  lastTradePrice: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  outcomes: string[];
  clobTokenIds: string[];
  outcomePrices: number[];
}

// Bullpen / Polymarket gamma-api responses use camelCase for most fields
// (endDate, lastTradePrice, bestBid, bestAsk, outcomePrices, clobTokenIds).
// Older parsers in this file expected snake_case (end_date, etc.) and were
// silently reading `undefined` for every numeric/date field, so resolveDays
// always defaulted to 999 (→ filter rejections) and current prices always
// fell back to the slug-inferred 23:59 timestamp.
//
// We accept BOTH spellings defensively — the upstream CLI has been stable on
// camelCase but the snake fallback keeps us safe across version pins.
interface BullpenMarket {
  slug: string;
  volume?: string | number | null;
  liquidity?: string | number | null;
  endDate?: string | null;
  end_date?: string | null;
  category?: string | null;
  active?: boolean;
  closed?: boolean;
  lastTradePrice?: number | null;
  last_trade_price?: number | null;
  bestBid?: number | null;
  best_bid?: number | null;
  bestAsk?: number | null;
  best_ask?: number | null;
  outcomes?: string | null;
  outcomePrices?: string | null;
  outcome_prices?: string | null;
  clobTokenIds?: string | null;
  clob_token_ids?: string | null;
  events?: Array<{ tags?: string[] | null; category?: string | null }>;
}

/** Read a field that may exist in camelCase or snake_case. */
function pick<T>(obj: BullpenMarket, camelKey: keyof BullpenMarket, snakeKey: keyof BullpenMarket): T | undefined {
  const v = obj[camelKey] ?? obj[snakeKey];
  return v as T | undefined;
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function parseJsonNumberArray(raw: string | null | undefined): number[] {
  return parseJsonArray(raw).map(v => parseFloat(v) || 0);
}

// In-memory cache — keyed by slug
const cache = new Map<string, { info: MarketInfo; cachedAt: number }>();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Infer category from the market slug itself when API data is unavailable.
// Two-pass: first try anchored prefixes (covers the league-prefix slugs like
// `nba-…`, `epl-…`, `eth-…`); then for `will-…` / `who-…` predict-question
// slugs scan the WHOLE slug for keywords. Without the second pass, every
// `will-microsoft-be-…`, `will-real-madrid-…`, `will-trump-…` was returning
// 'unknown' and getting rejected by the category_whitelist filter.
function inferCategoryFromSlug(slug: string): string {
  const s = slug.toLowerCase();

  // ── Pass 1: anchored prefixes (fast, no false positives) ──
  if (/^(nfl|nba|mlb|nhl|nca|ncb|ncc|mls|ufc|pga|wta|atp|wbc|fifa|epl|ucl|f1|nascar|golf|soccer|football|basketball|baseball|hockey|tennis|boxing|mma|olympic|sport|match|game|score|cup|league|champion|rus-|spa-|swe-|fra-|ger-|ita-|arg-|bra-|por-|tur-|chi-)/.test(s)) return 'sports';
  if (/^(btc|eth|sol|xrp|bnb|ada|doge|avax|link|crypto|bitcoin|ethereum|solana|cardano|dogecoin|defi|nft|token|coin|blockchain)/.test(s)) return 'crypto';
  if (/^(trump|biden|harris|elect|vote|president|congress|senate|prime|minister|democrat|republican|politi|gov)/.test(s)) return 'politics';
  if (/^(fed|gdp|inflation|rate|cpi|recession|tariff|econom|stock|market|nasdaq|sp500|dow)/.test(s)) return 'economics';
  if (/^(apple|google|meta|microsoft|openai|nvidia|ai|tech|software|startup|ipo)/.test(s)) return 'technology';
  if (/^(oscar|grammy|emmy|superbowl-halftime|billboard|celebrity|movie|music|award|entertain)/.test(s)) return 'entertainment';
  if (/^(covid|climate|nasa|space|drug|vaccine|cancer|health|medical|weather)/.test(s)) return 'science';

  // ── Pass 2: scan-anywhere for predict-question slugs (`will-`, `who-`, etc.) ──
  // These don't have a category prefix because the question structure dominates
  // the slug. Examples:
  //   will-microsoft-be-the-largest-company → technology
  //   will-real-madrid-win-the-202526-la-liga → sports
  //   will-trump-pardon-… → politics
  //   will-bitcoin-hit-100k → crypto
  //   will-the-fed-cut-rates → economics
  if (/(microsoft|apple|google|alphabet|meta|amazon|nvidia|broadcom|tesla|openai|anthropic|claude|gpt|software|startup|ipo|llm-|chatgpt)/.test(s)) return 'technology';
  if (/(bitcoin|ethereum|solana|crypto|defi|stablecoin|usdc|usdt|binance|coinbase|polygon|sui-|aptos)/.test(s)) return 'crypto';
  if (/(trump|biden|harris|elect|congressional|senate-|presiden|democrat|republican|politi|govern|tamil-nadu|legislative|nominee)/.test(s)) return 'politics';
  if (/(real-madrid|barcelona|liverpool|arsenal|chelsea|man-city|bayern|psg|juventus|laliga|la-liga|premier-league|bundesliga|champion|world-cup|nfl-|nba-|mlb-|wta-|atp-)/.test(s)) return 'sports';
  if (/(fed-|gdp|inflation|interest-rate|cpi-|recession|tariff|fomc|jobs-report|nasdaq|sp500|sp-500|dow-)/.test(s)) return 'economics';
  if (/(oscar|grammy|emmy|billboard-|box-office|movie-|netflix-|disney-|spotify-|tiktok-|youtube-)/.test(s)) return 'entertainment';
  if (/(climate|nasa-|spacex-|drug-approval|vaccine|cancer|covid-|fda-)/.test(s)) return 'science';

  // Fallback sports heuristic: short 2-5 alphanumeric league/team prefixes
  // followed by an ISO date are almost always match-of-the-day markets.
  // Examples that previously failed (digits in prefix → 'unknown'):
  //   es2-zar-gra-2026-05-01-zar    (Spanish 2nd division)
  //   bl1-bun-aug-2026-04-25        (Bundesliga 1)
  //   scop-liv-abe-2026-05-01-liv   (Scottish league)
  // Financial / political slugs use full English words, so [a-z0-9]{2,5}
  // doesn't collide with them.
  if (/^[a-z0-9]{2,5}-[a-z0-9]{2,5}(-[a-z0-9]{2,5})?-20\d{2}-\d{2}-\d{2}/.test(s)) return 'sports';
  return 'unknown';
}

const CATEGORY_PATTERNS: [RegExp, string][] = [
  [/politi|elect|vote|govern|president|congress|senate|democrat|republican|trump|biden|parliament|prime.?minister/i, 'politics'],
  [/crypto|bitcoin|eth|btc|blockchain|defi|nft|token|coin|solana|bnb|xrp/i, 'crypto'],
  [/econom|gdp|inflation|fed|rate|stock|finance|trade|tariff|recession|market.?cap/i, 'economics'],
  [/tech|ai|artificial|software|apple|google|meta|microsoft|openai|nvidia|startup/i, 'technology'],
  [/sport|nfl|nba|mlb|nhl|soccer|football|basketball|baseball|tennis|golf|olympic|champion|league|fifa|ufc|mma/i, 'sports'],
  [/entertain|oscar|grammy|movie|music|celebrity|award|tv|film|emmy|billboard/i, 'entertainment'],
  [/scien|climate|weather|space|nasa|health|medical|covid|drug|vaccine|cancer/i, 'science'],
];

function normalizeCategory(raw: string): string {
  for (const [re, cat] of CATEGORY_PATTERNS) {
    if (re.test(raw)) return cat;
  }
  return 'unknown';
}

function inferCategory(market: BullpenMarket): string {
  // Collect all category signals and normalize each one
  const candidates: string[] = [];

  const tags = market.events?.[0]?.tags;
  if (tags && tags.length > 0) tags.forEach(t => candidates.push(t));
  if (market.category) candidates.push(market.category);
  if (market.events?.[0]?.category) candidates.push(market.events[0].category!);

  for (const c of candidates) {
    const normalized = normalizeCategory(c);
    if (normalized !== 'unknown') return normalized;
  }

  // Last resort: try to infer from slug characters
  if (candidates.length > 0) return normalizeCategory(candidates.join(' '));
  return 'unknown';
}

function calcResolveDays(endDate: string | null): number {
  if (!endDate) return 999;
  const diff = new Date(endDate).getTime() - Date.now();
  return Math.max(0, Math.ceil(diff / (1000 * 60 * 60 * 24)));
}

/**
 * Infer the resolution timestamp from a market slug when the API doesn't
 * return end_date. Updown markets embed a Unix timestamp directly in the
 * slug — e.g. `eth-updown-5m-1777370100` → 2026-04-28T08:35:00Z. This was
 * blocking the resolve_window filter (resolveDays defaulted to 999) AND
 * leaving the dashboard's "Tiempo restante" / "Cierre" columns empty for
 * every updown bet. ISO-date sports slugs like `atp-foo-2026-04-28` get a
 * coarse fallback (end-of-day UTC).
 */
export function inferResolveAtFromSlug(slug: string): string | null {
  // Pattern 1: *-updown-<window>-<unix-seconds>
  const updown = /-updown-(?:\d+[mh]-)?(\d{10})(?:-|$)/i.exec(slug);
  if (updown) {
    const ts = parseInt(updown[1], 10);
    if (Number.isFinite(ts) && ts > 1_500_000_000) {
      return new Date(ts * 1000).toISOString();
    }
  }
  // Pattern 2: *-up-or-down-<month>-<day>-<year>-<hour><am|pm>-et
  // e.g. bitcoin-up-or-down-april-28-2026-3am-et → 2026-04-28T07:00:00Z (3am ET = 7am UTC, DST).
  const months: Record<string, number> = {
    january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
    july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  };
  const upOrDown = /up-or-down-([a-z]+)-(\d{1,2})-(\d{4})-(\d{1,2})(am|pm)-et/i.exec(slug);
  if (upOrDown) {
    const month = months[upOrDown[1].toLowerCase()];
    const day = parseInt(upOrDown[2], 10);
    const year = parseInt(upOrDown[3], 10);
    let hour = parseInt(upOrDown[4], 10) % 12;
    if (upOrDown[5].toLowerCase() === 'pm') hour += 12;
    if (Number.isFinite(month) && Number.isFinite(day) && Number.isFinite(year)) {
      // ET is UTC-4 in DST (April–November) and UTC-5 otherwise. The bot
      // primarily trades in the DST window; assume DST (-4) which is
      // accurate from mid-March to early November.
      return new Date(Date.UTC(year, month, day, hour + 4, 0, 0)).toISOString();
    }
  }
  // Pattern 3: ISO date suffix `*-YYYY-MM-DD*` — sports markets that resolve
  // by end of that calendar day. End-of-day UTC is a coarse but useful
  // fallback so the dashboard countdown shows "today" instead of "—".
  const isoDate = /-(20\d{2})-(\d{2})-(\d{2})(?:[-$]|$)/.exec(slug);
  if (isoDate) {
    const y = parseInt(isoDate[1], 10);
    const mo = parseInt(isoDate[2], 10) - 1;
    const d = parseInt(isoDate[3], 10);
    if (Number.isFinite(y) && Number.isFinite(mo) && Number.isFinite(d)) {
      return new Date(Date.UTC(y, mo, d, 23, 59, 0)).toISOString();
    }
  }
  return null;
}

export async function fetchMarketInfo(slug: string): Promise<MarketInfo | null> {
  // Return cached entry if fresh
  const cached = cache.get(slug);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) return cached.info;

  let stdout = '';
  try {
    const result = await execFileAsync('bullpen', ['polymarket', 'market', slug, '--output', 'json'], { timeout: 10000 });
    stdout = result.stdout;
  } catch (err) {
    log.debug({ slug, error: err instanceof Error ? err.message : String(err) }, '[market] API fetch failed — using slug inference');
    // Return a synthetic MarketInfo inferred from the slug so filters don't block
    const slugCategory = inferCategoryFromSlug(slug);
    const inferredEnd = inferResolveAtFromSlug(slug);
    const synthetic: MarketInfo = {
      slug,
      volumeUSD: 0,
      endDate: inferredEnd,
      resolveDays: inferredEnd ? calcResolveDays(inferredEnd) : 30,
      category: slugCategory,
      active: true,
      closed: false,
      lastTradePrice: null,
      bestBid: null,
      bestAsk: null,
      outcomes: [],
      clobTokenIds: [],
      outcomePrices: [],
    };
    cache.set(slug, { info: synthetic, cachedAt: Date.now() });
    return synthetic;
  }

  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch {
    log.warn({ slug }, '[market] JSON parse failed');
    return null;
  }

  const m = parsed as BullpenMarket;
  if (!m || typeof m.slug !== 'string') return null;

  // volume can come back as string OR number depending on bullpen version.
  // Always coerce to a number; treat null/missing as 0.
  const rawVol = m.volume ?? 0;
  const volumeUSD = typeof rawVol === 'number' ? rawVol : (parseFloat(rawVol) || 0);

  // If the API returned zero volume, fall back to slug inference for category
  const apiCategory = inferCategory(m);
  const category = apiCategory !== 'unknown' ? apiCategory : inferCategoryFromSlug(slug);

  // If the API didn't return endDate, fall back to slug-inference. Updown
  // markets embed their resolve timestamp in the slug, so we can fill in a
  // value that's good enough for resolve_window + dashboard countdowns.
  const apiEnd = pick<string>(m, 'endDate', 'end_date') ?? null;
  const endDate = apiEnd ?? inferResolveAtFromSlug(slug);

  const lastTradePrice = pick<number>(m, 'lastTradePrice', 'last_trade_price') ?? null;
  const bestBid = pick<number>(m, 'bestBid', 'best_bid') ?? null;
  const bestAsk = pick<number>(m, 'bestAsk', 'best_ask') ?? null;
  const outcomePricesRaw = pick<string>(m, 'outcomePrices', 'outcome_prices');
  const clobTokenIdsRaw = pick<string>(m, 'clobTokenIds', 'clob_token_ids');

  const info: MarketInfo = {
    slug,
    volumeUSD,
    endDate,
    resolveDays: calcResolveDays(endDate),
    category,
    active: m.active ?? false,
    closed: m.closed ?? false,
    lastTradePrice,
    bestBid,
    bestAsk,
    outcomes: parseJsonArray(m.outcomes),
    clobTokenIds: parseJsonArray(clobTokenIdsRaw),
    outcomePrices: parseJsonNumberArray(outcomePricesRaw),
  };

  cache.set(slug, { info, cachedAt: Date.now() });
  log.info({ slug, volumeUSD, category: info.category, resolveDays: info.resolveDays }, '[market] ✓ fetched');
  return info;
}

/**
 * Synchronous cache read — returns the MarketInfo if present and fresh, else
 * null. Used by the dashboard snapshot builder to enrich open positions with
 * resolve dates without blocking on an API call.
 */
export function getCachedMarketInfo(slug: string): MarketInfo | null {
  const entry = cache.get(slug);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > CACHE_TTL_MS) return null;
  return entry.info;
}

/**
 * Fire-and-forget background fetch — triggers `fetchMarketInfo` if the slug
 * isn't already cached and fresh. Return value is always resolved; errors are
 * logged at debug. Used to warm the cache for open positions whose market
 * hasn't been touched recently.
 */
export function prefetchMarketInfo(slug: string): void {
  const entry = cache.get(slug);
  if (entry && Date.now() - entry.cachedAt <= CACHE_TTL_MS) return;
  void fetchMarketInfo(slug).catch((err) => {
    log.debug({ slug, err: err instanceof Error ? err.message : String(err) }, '[market] background prefetch failed');
  });
}

/**
 * Fetch the current price of a specific outcome token in a market.
 * Returns a number in [0, 1] representing the implied probability / price.
 * Always bypasses cache — needed for mark-to-market.
 */
export async function getCurrentPrice(
  slug: string,
  outcomeTokenId: string,
): Promise<{ price: number | null; closed: boolean; outcomeWon: boolean | null }> {
  try {
    const { stdout } = await execFileAsync('bullpen', ['polymarket', 'market', slug, '--output', 'json'], { timeout: 10000 });
    const m = JSON.parse(stdout) as BullpenMarket;
    const clobTokenIdsRaw = pick<string>(m, 'clobTokenIds', 'clob_token_ids');
    const outcomePricesRaw = pick<string>(m, 'outcomePrices', 'outcome_prices');
    const lastTradePrice = pick<number>(m, 'lastTradePrice', 'last_trade_price');
    const bestBid = pick<number>(m, 'bestBid', 'best_bid');
    const bestAsk = pick<number>(m, 'bestAsk', 'best_ask');

    const tokenIds = parseJsonArray(clobTokenIdsRaw);
    const prices = parseJsonNumberArray(outcomePricesRaw);
    const idx = tokenIds.indexOf(outcomeTokenId);
    const closed = m.closed ?? false;

    // If market is resolved, outcomePrices hold the final resolution (1 = won, 0 = lost)
    if (closed && idx !== -1 && prices[idx] !== undefined) {
      return { price: prices[idx] ?? null, closed: true, outcomeWon: prices[idx] === 1 };
    }

    // Active market — use lastTradePrice if available
    if (typeof lastTradePrice === 'number') {
      return { price: lastTradePrice, closed, outcomeWon: null };
    }

    // Fall back to midpoint of bid/ask
    if (typeof bestBid === 'number' && typeof bestAsk === 'number') {
      return { price: (bestBid + bestAsk) / 2, closed, outcomeWon: null };
    }

    // Last resort: outcomePrices
    if (idx !== -1 && prices[idx] !== undefined) {
      return { price: prices[idx] ?? null, closed, outcomeWon: null };
    }

    return { price: null, closed, outcomeWon: null };
  } catch (err) {
    log.debug({ slug, err: err instanceof Error ? err.message : String(err) }, '[price] fetch failed');
    return { price: null, closed: false, outcomeWon: null };
  }
}
