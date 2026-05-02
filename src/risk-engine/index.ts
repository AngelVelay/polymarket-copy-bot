import { randomUUID } from 'crypto';
import type {
  BotConfig,
  BotMode,
  FilterResult,
  OutcomeSide,
  Position,
  RiskDecision,
  Trader,
} from '../types';

// ─── RiskEngineState ────────────────────────────────────────────────────────

export interface RiskEngineState {
  sessionStartBalance: number;
  currentBalance: number;
  openExposureUSD: number;
  sessionPnlUSD: number;
  dailyPnlUSD: number;
  /** Net P&L from realized trades in the rolling last 60 min. */
  hourlyPnlUSD: number;
  circuitBreakerActive: boolean;
  killSwitchActive: boolean;
  /**
   * Reason kill-switch latched. 'daily' = breached dailyLossKillSwitchUSD.
   * 'hourly' = breached hourlyLossKillSwitchUSD. null when off.
   */
  killSwitchReason: 'daily' | 'hourly' | null;
  dailyTotalLoss: number;
}

// ─── EvaluateParams ─────────────────────────────────────────────────────────

export interface EvaluateParams {
  correlationId: string;
  trader: Trader;
  marketSlug: string;
  outcomeTokenId: string;
  side: OutcomeSide;
  proposedAmountUSD: number;
  price: number;
  marketLiquidityUSD: number;
  marketCategory: string;
  marketResolveDays: number;
  hasExistingExposureToMarket: boolean;
  /** True if any position on (slug, side, mode) has already been closed — blocks re-entry. */
  hasClosedPositionOnMarket?: boolean;
  mode: BotMode;
  existingGroupExposureUSD?: number;
  /** Sum of amountUSD across open positions sharing the same event key. */
  existingEventExposureUSD?: number;
  /** Count of open positions sharing the same crypto-updown timestamp slot. */
  existingCryptoSlotCount?: number;
  /** Total open positions in the bot right now (across all markets). */
  totalOpenPositions?: number;
  bookDepthUSD?: number;
  /** True if trader meets the pin threshold — bypasses market_liquidity and max_exposure (gates that block proven copy-targets). */
  traderIsPinned?: boolean;
  /** Auto-derived per-wallet sizing multiplier (computed in pollOnce from DB
   *  lifetime stats). Takes precedence over config.risk.traderMultipliers
   *  when set. Lets the bot scale size with proven edge without requiring
   *  the operator to manually tune every wallet. */
  traderMulOverride?: number;
}

/**
 * Classifies a market into a granular sizing bucket used by categoryMultipliers.
 * Prefers slug-based patterns (updown/league prefixes) since the upstream `category`
 * field from Polymarket is often coarse ("Sports", "Crypto") and loses per-sport edge.
 *
 * Returns both the specific bucket (e.g. `xrp-updown-15m`) and a coarser parent
 * (`xrp-updown`) so callers can try the specific config key first and fall back.
 */
export function classifyMarketBuckets(slug: string, category: string): string[] {
  const lowSlug = slug.toLowerCase();
  const updown = /^([a-z]+)-updown-(\d+)([mh])-/i.exec(lowSlug);
  if (updown) {
    return [`${updown[1]}-updown-${updown[2]}${updown[3]}`, `${updown[1]}-updown`];
  }
  // Hourly crypto binaries — `bitcoin-up-or-down-april-25-2026-9am-et`,
  // `ethereum-up-or-down-…`. Resolve in 1h and behave like *-updown markets:
  // riding to resolution beats stopping out on intraday wiggle.
  // Split per asset because per-asset edge differs (eth-hourly hit 94% WR
  // while btc-hourly hit 76%) — sizing them identically wastes alpha.
  // Parents are kept so per-bucket overrides for crypto-binary/crypto-other
  // (stops/take-profit/holding) still apply via the lookupBucketValue chain.
  const hourly = /^(bitcoin|ethereum|solana|xrp|dogecoin|cardano)-up-or-down-/.exec(lowSlug);
  if (hourly) {
    const assetMap: Record<string, string> = {
      bitcoin: 'btc', ethereum: 'eth', solana: 'sol',
      xrp: 'xrp', dogecoin: 'doge', cardano: 'ada',
    };
    return [`${assetMap[hourly[1]]}-hourly`, 'crypto-binary', 'crypto-other'];
  }
  // EPL gets its own bucket — historical P&L showed +$1,046 across 25 trades,
  // a much stronger edge than the broader 'soccer' bucket. Keep `soccer` as
  // parent so per-bucket stop/holding overrides for soccer still apply.
  if (lowSlug.startsWith('epl-')) {
    return ['epl', 'soccer'];
  }
  const sportPrefixes = ['nba', 'wta', 'atp', 'nhl', 'mlb', 'nfl', 'nascar', 'f1'];
  for (const p of sportPrefixes) {
    if (lowSlug.startsWith(`${p}-`)) return [p];
  }
  // Top-flight soccer leagues (other than EPL — handled above)
  if (/^(laliga|bundesliga|serie-a|ligue-1|mls|ucl|uel|fifa|world-cup|champion|liga-mx)/.test(lowSlug)) {
    return ['soccer'];
  }
  // Bundesliga matches use the `bun-` slug prefix in production data, NOT
  // `bundesliga-`. They were falling into `sports-other` (or category-fallback)
  // and historical P&L for that prefix was −$91 over 12 trades — give them
  // their own bucket so we can size them down without touching profitable
  // soccer markets.
  if (lowSlug.startsWith('bun-')) {
    return ['bun', 'soccer-other'];
  }
  // Brazilian (`bra-`) and Portuguese (`por-`) soccer were the worst-bleeding
  // prefixes in our history (−$396 / 4 trades and −$244 / 3 trades). Carve
  // them out so a `soccer-blocked` multiplier of 0 can shut them off via the
  // bucket_enabled filter without affecting other regional leagues.
  if (/^(bra|por)-/.test(lowSlug)) {
    return ['soccer-blocked', 'soccer-other'];
  }
  // Second-tier soccer + regional leagues — historically caught by the catch-
  // all 'other' bucket, which had no stop overrides and bled −$248 / 9 stops
  // last session. Promote them to a dedicated bucket so we can give them their
  // own (relaxed) stop override without affecting unrelated 'other' markets.
  if (/^(elc|bl[123]|tur|arg|itsb|sui|ned|bel|chl|col|mex|esp|gre|cze|pol|sweden|norway|finland|denmark|austria|swiss)-/.test(lowSlug)) {
    return ['soccer-other'];
  }
  // Chinese leagues (`chi-*`) — historical −$35 / 25% WR. Tiny-book markets
  // that the bot keeps re-entering with $1-3 stakes, eating slot capacity
  // that would otherwise serve crypto signals. Block via dedicated bucket.
  if (lowSlug.startsWith('chi-')) {
    return ['sports-blocked', 'sports-other'];
  }
  // Basketball / football regional leagues (lal, kor, etc.) — sub-day-resolve
  // markets with thin books that bled −$80 historically.
  if (/^(lal|kor|kbl|ace|cba|jpn|aus|isr|euroleague|tur-bsk)-/.test(lowSlug)) {
    return ['sports-other'];
  }
  const cat = category.toLowerCase();
  if (cat === 'sports') return ['sports-other'];
  if (cat === 'crypto') return ['crypto-other'];
  if (cat === 'politics' || cat === 'economics' || cat === 'technology' || cat === 'entertainment' || cat === 'science') {
    return [cat];
  }
  return ['other'];
}

/** Legacy classifier — returns only the most specific bucket (first of classifyMarketBuckets). */
export function classifyMarket(slug: string, category: string): string {
  return classifyMarketBuckets(slug, category)[0]!;
}

/**
 * Group correlated sub-markets into a single event key. Polymarket lists
 * separate slugs per outcome line (`chi-bgu-jin-2026-04-25-total-3pt5`,
 * `chi-bgu-jin-2026-04-25-jin`, `chi-bgu-jin-2026-04-25-bgu`) but they all
 * resolve off the same underlying game. Sizing exposure per category misses
 * this — five "totals" on one game will all win together or lose together.
 *
 * Strategy: chop the slug at the first ISO-style date (YYYY-MM-DD). If no date
 * is present (e.g. minute-resolution `*-updown-5m-1776839700` slugs already
 * carry their unique resolve timestamp), return the slug unchanged.
 */
export function extractEventKey(slug: string): string {
  const m = /^(.*?-\d{4}-\d{2}-\d{2})/.exec(slug);
  return m ? m[1]! : slug;
}

/**
 * Extract a "crypto correlation slot key" from updown slugs that share resolve
 * timestamps. ETH/SOL/XRP/BTC/DOGE/ADA-updown-5m-1777305300 all resolve at the
 * same Unix timestamp and move together when crypto pumps/dumps. Returns the
 * timestamp suffix (e.g. `updown-5m-1777305300`) so we can dedupe trades that
 * would stack correlated exposure on a single market move.
 *
 * Returns null for slugs without a numeric timestamp suffix (e.g. sports).
 */
export function extractCryptoSlotKey(slug: string): string | null {
  const m = /^(?:eth|sol|xrp|btc|doge|ada|matic|link|avax)-(updown-\d+[mh]-\d+)$/i.exec(slug);
  return m ? m[1]! : null;
}

/** Look up a config value keyed by market bucket, falling back through parent buckets then `default`. */
export function lookupBucketValue<T>(
  map: Record<string, T> | undefined,
  buckets: string[],
  fallback: T,
): T {
  if (!map) return fallback;
  for (const b of buckets) {
    const v = map[b];
    if (v !== undefined) return v;
  }
  const def = map['default'];
  return def !== undefined ? def : fallback;
}

// ─── RiskEngine interface ────────────────────────────────────────────────────

interface RiskEngine {
  getState(): RiskEngineState;
  updateBalance(newBalance: number): void;
  updateOpenExposure(exposureUSD: number): void;
  recordTradePnL(pnlUSD: number): void;
  applyRealizedPnL(pnlUSD: number): void;
  /**
   * Seed today's net P&L from persisted state on boot. The risk engine state is
   * in-memory only, so a process restart mid-day would otherwise lose all the
   * morning's wins and trip the kill-switch off the afternoon's losses alone.
   * Pass the sum of today's (UTC) closed-position pnl_usd.
   */
  seedDailyPnL(netPnlUSD: number): void;
  recordMarketCooldown(marketSlug: string, minutes?: number): void;
  getMarketCooldowns(): Array<{ marketSlug: string; expiresAt: string }>;
  evaluate(params: EvaluateParams): RiskDecision;
  resetKillSwitch(): void;
  resetCircuitBreaker(): void;
}

// Cooldown after a stop_loss close to stop us reentering the same market in a
// loss loop. 60 min is long enough for short-term updown/sports markets to
// fully resolve (so we never revisit) and for longer markets to drift away.
const DEFAULT_MARKET_COOLDOWN_MINUTES = 60;

// ─── Factory ─────────────────────────────────────────────────────────────────

export function createRiskEngine(config: BotConfig): RiskEngine {
  const startingBalance =
    config.bot.mode === 'shadow'
      ? config.bot.shadowStartingBalance
      : 0; // live/replay: caller must call updateBalance() after init

  const state: RiskEngineState = {
    sessionStartBalance: startingBalance,
    currentBalance: startingBalance,
    openExposureUSD: 0,
    sessionPnlUSD: 0,
    dailyPnlUSD: 0,
    hourlyPnlUSD: 0,
    circuitBreakerActive: false,
    killSwitchActive: false,
    killSwitchReason: null,
    dailyTotalLoss: 0,
  };

  // Rolling buffer of trade P&Ls in the last 60 min for the hourly KS check.
  // Each entry: { ts: epoch_ms, pnl: USD }. Auto-pruned on every read.
  const hourlyPnlEvents: Array<{ ts: number; pnl: number }> = [];
  const HOURLY_WINDOW_MS = 60 * 60 * 1000;
  function pruneHourlyEvents(): number {
    const cutoff = Date.now() - HOURLY_WINDOW_MS;
    while (hourlyPnlEvents.length > 0 && hourlyPnlEvents[0]!.ts < cutoff) {
      hourlyPnlEvents.shift();
    }
    let sum = 0;
    for (const e of hourlyPnlEvents) sum += e.pnl;
    state.hourlyPnlUSD = sum;
    return sum;
  }

  const marketCooldowns = new Map<string, number>();

  // ── Private helpers ────────────────────────────────────────────────────────

  function checkCircuitBreaker(): void {
    if (state.sessionStartBalance === 0) return;
    // Use cumulative session PnL — currentBalance may lag since it's set externally
    const sessionLossFraction = -state.sessionPnlUSD / state.sessionStartBalance;
    if (sessionLossFraction >= config.risk.sessionLossCircuitBreakerPercent) {
      state.circuitBreakerActive = true;
    } else if (state.circuitBreakerActive && sessionLossFraction < config.risk.sessionLossCircuitBreakerPercent * 0.5) {
      // Self-heal: once session loss recovers below half the threshold, release.
      // Same pattern as kill switch — prevents the breaker from sticking on
      // after a positive recovery (e.g. seedDailyPnL hydrating +$12 after a
      // prior session tripped at -$50).
      state.circuitBreakerActive = false;
    }
  }

  function checkKillSwitch(): void {
    // Two independent triggers — daily and hourly. Hourly catches "fast"
    // disasters (slot-correlated losses, flash regime change) before the
    // daily can react. Daily catches slow bleed.
    //
    // KEY INVARIANT: hourly cap is meaningless when daily is net-positive.
    // If we're up $70 today and lose $8 in the last hour, we're still up
    // $62 overall — that's variance, not disaster. The previous logic kept
    // the bot locked out for the rest of the day after a small intra-day
    // dip on an otherwise winning day. Hourly trip and self-heal both now
    // respect the daily-positive shield.
    const netDailyLoss = -state.dailyPnlUSD;
    const netHourlyLoss = -pruneHourlyEvents();
    const dailyCap = config.risk.dailyLossKillSwitchUSD;
    const hourlyCap = config.risk.hourlyLossKillSwitchUSD ?? 0;
    const dailyPositive = state.dailyPnlUSD >= 0;

    if (netDailyLoss >= dailyCap) {
      state.killSwitchActive = true;
      state.killSwitchReason = 'daily';
    } else if (hourlyCap > 0 && netHourlyLoss >= hourlyCap && !dailyPositive) {
      state.killSwitchActive = true;
      state.killSwitchReason = 'hourly';
    } else if (state.killSwitchActive) {
      // Self-heal:
      //   • daily safe (under half cap)
      //   • AND hourly safe — defined as either under half cap OR daily-positive
      //     (a winning day buys grace on hourly variance)
      const dailySafe = netDailyLoss < dailyCap * 0.5;
      const hourlySafe = hourlyCap === 0 || netHourlyLoss < hourlyCap * 0.5 || dailyPositive;
      if (dailySafe && hourlySafe) {
        state.killSwitchActive = false;
        state.killSwitchReason = null;
      }
    }
  }

  // ── Public methods ─────────────────────────────────────────────────────────

  function getState(): RiskEngineState {
    return { ...state };
  }

  function updateBalance(newBalance: number): void {
    state.currentBalance = newBalance;
    checkCircuitBreaker();
    // Also re-evaluate kill switch — without this, a kill switch tripped
    // intra-day stays locked even after the conditions clear, because
    // checkKillSwitch was only called on realized P&L events. Calling it
    // here means every wallet-balance refresh (every 2 min) re-checks.
    checkKillSwitch();
  }

  function updateOpenExposure(exposureUSD: number): void {
    state.openExposureUSD = exposureUSD;
  }

  function recordTradePnL(pnlUSD: number): void {
    state.sessionPnlUSD += pnlUSD;
    state.dailyPnlUSD += pnlUSD;
    hourlyPnlEvents.push({ ts: Date.now(), pnl: pnlUSD });

    if (pnlUSD < 0) {
      state.dailyTotalLoss += Math.abs(pnlUSD);
    }
    // Always re-evaluate kill-switch — wins now affect it (self-heal path).
    checkKillSwitch();
    checkCircuitBreaker();
  }

  function seedDailyPnL(netPnlUSD: number): void {
    state.dailyPnlUSD = netPnlUSD;
    state.sessionPnlUSD = netPnlUSD;
    // Roll today's realized P&L into currentBalance too, otherwise max_exposure%
    // (computed against currentBalance) divides existing open exposure by an
    // outdated balance and blocks every new trade after a restart.
    state.currentBalance += netPnlUSD;
    // Re-evaluate kill-switch and circuit-breaker against the seeded state so
    // a recovering day comes online unblocked.
    checkKillSwitch();
    checkCircuitBreaker();
  }

  /**
   * Apply realized P&L from a closed position: update balance AND session/daily PnL trackers.
   * Single call feeds balance + P&L metrics + circuit breakers in one step.
   */
  function applyRealizedPnL(pnlUSD: number): void {
    state.currentBalance += pnlUSD;
    recordTradePnL(pnlUSD);
  }

  function recordMarketCooldown(
    marketSlug: string,
    minutes: number = DEFAULT_MARKET_COOLDOWN_MINUTES,
  ): void {
    marketCooldowns.set(marketSlug, Date.now() + minutes * 60_000);
  }

  function evaluate(params: EvaluateParams): RiskDecision {
    const {
      correlationId: _correlationId,
      trader,
      marketSlug,
      side,
      proposedAmountUSD,
      price,
      marketLiquidityUSD,
      marketCategory,
      marketResolveDays,
      hasExistingExposureToMarket,
      hasClosedPositionOnMarket = false,
      mode,
      existingGroupExposureUSD = 0,
      existingEventExposureUSD = 0,
      existingCryptoSlotCount = 0,
      totalOpenPositions = 0,
      bookDepthUSD,
      traderIsPinned = false,
      traderMulOverride,
    } = params;

    const filters: FilterResult[] = [];
    let allPassed = true;

    // ── Helper to record a filter result ────────────────────────────────────

    function record(
      name: string,
      passed: boolean,
      value: FilterResult['value'],
      threshold: FilterResult['threshold'],
      reason?: string,
    ): void {
      filters.push({ name, passed, value, threshold, reason });
      if (!passed) allPassed = false;
    }

    // a. trader_active
    record(
      'trader_active',
      trader.status === 'ACTIVE',
      trader.status,
      'ACTIVE',
      trader.status !== 'ACTIVE'
        ? `Trader status is '${trader.status}', must be 'ACTIVE'`
        : undefined,
    );

    // b. kill_switch
    record(
      'kill_switch',
      !state.killSwitchActive,
      state.killSwitchActive,
      false,
      state.killSwitchActive
        ? `Kill switch is active (daily loss ≥ $${config.risk.dailyLossKillSwitchUSD})`
        : undefined,
    );

    // c. circuit_breaker
    record(
      'circuit_breaker',
      !state.circuitBreakerActive,
      state.circuitBreakerActive,
      false,
      state.circuitBreakerActive
        ? `Circuit breaker is active (session loss ≥ ${config.risk.sessionLossCircuitBreakerPercent * 100}%)`
        : undefined,
    );

    // c2. trader_wr_floor — hard reject when the source trader's recent
    // win-rate is catastrophic (default <25% over ≥10 closed trades). This
    // overrides pinned status because lifetime profit doesn't matter when
    // the trader's CURRENT signal quality is failing. Decay alone (which
    // halves size) couldn't stop the bleed: 0x2005 at 13% WR was still
    // generating a steady stream of small losses. Pause until they recover.
    const wrFloor = config.traderSelection.recentWRPauseFloor ?? 0.25;
    const wrFloorMinTrades = config.traderSelection.recentWRPauseMinTrades ?? 10;
    const traderRecentWR = trader.recentWinRate;
    const traderRecentN = trader.recentClosedCount ?? 0;
    const wrFloorBreached = wrFloor > 0
      && typeof traderRecentWR === 'number'
      && traderRecentN >= wrFloorMinTrades
      && traderRecentWR < wrFloor;
    record(
      'trader_wr_floor',
      !wrFloorBreached,
      typeof traderRecentWR === 'number' ? traderRecentWR : 'n/a',
      wrFloor,
      wrFloorBreached
        ? `Trader recent WR ${(traderRecentWR! * 100).toFixed(0)}% over ${traderRecentN} trades — below ${(wrFloor * 100).toFixed(0)}% floor; pausing copies`
        : undefined,
    );

    // d. market_liquidity — per-bucket override lets us loosen for soccer
    // (many quality matches have $3–10k liquidity that the global $25k filter
    // rejects) without lowering the bar for every market globally.
    const liqBuckets = classifyMarketBuckets(marketSlug, marketCategory);
    const liqThreshold = lookupBucketValue(
      config.risk.minMarketLiquidityOverrides,
      liqBuckets,
      config.risk.minMarketLiquidityUSD,
    );
    // Pinned traders bypass the liquidity gate — they've already proven they
    // can pick winners regardless of bucket-level liquidity heuristics.
    const liqPassed = marketLiquidityUSD >= liqThreshold || traderIsPinned;
    record(
      'market_liquidity',
      liqPassed,
      marketLiquidityUSD,
      liqThreshold,
      !liqPassed
        ? `Market liquidity $${marketLiquidityUSD} below threshold $${liqThreshold} (bucket: ${liqBuckets[0]})`
        : undefined,
    );

    // d2. bucket_enabled — if the configured multiplier for this bucket is 0
    // (or negative), treat as a hard-disable. Cleaner than letting the $1 floor
    // silently execute micro-bets on known-bad subcategories.
    const bucketMultiplier = lookupBucketValue(
      config.risk.categoryMultipliers,
      liqBuckets,
      1.0,
    );
    record(
      'bucket_enabled',
      bucketMultiplier > 0,
      bucketMultiplier,
      0,
      bucketMultiplier <= 0
        ? `Bucket '${liqBuckets[0]}' disabled (multiplier=${bucketMultiplier})`
        : undefined,
    );

    // e. price_min
    record(
      'price_min',
      price >= config.risk.minOutcomePrice,
      price,
      config.risk.minOutcomePrice,
      price < config.risk.minOutcomePrice
        ? `Price ${price} below minimum ${config.risk.minOutcomePrice}`
        : undefined,
    );

    // f. price_max
    record(
      'price_max',
      price <= config.risk.maxOutcomePrice,
      price,
      config.risk.maxOutcomePrice,
      price > config.risk.maxOutcomePrice
        ? `Price ${price} above maximum ${config.risk.maxOutcomePrice}`
        : undefined,
    );

    // g. resolve_window (max). The 999 sentinel means market-data couldn't
    // determine end_date (API gap + slug inference both failed). Treating
    // it as "999 days out → reject" was killing every updown copy when the
    // API stopped returning end_date for short-window markets. Pass-through
    // on the sentinel keeps the filter's intent (reject markets resolving
    // too far out) while not falsely blocking ones with unknown timing.
    const resolveDaysUnknown = marketResolveDays >= 999;
    record(
      'resolve_window',
      resolveDaysUnknown || marketResolveDays <= config.risk.maxMarketResolveDays,
      marketResolveDays,
      config.risk.maxMarketResolveDays,
      !resolveDaysUnknown && marketResolveDays > config.risk.maxMarketResolveDays
        ? `Market resolves in ${marketResolveDays} days, max allowed is ${config.risk.maxMarketResolveDays}`
        : undefined,
    );

    // g2. min_resolve_window — block ultra-short markets (5-min UP/DOWN,
    // same-day sports) where alpha decays to zero faster than we can track.
    record(
      'min_resolve_window',
      marketResolveDays >= config.risk.minMarketResolveDays,
      marketResolveDays,
      config.risk.minMarketResolveDays,
      marketResolveDays < config.risk.minMarketResolveDays
        ? `Market resolves in ${marketResolveDays} days, min required is ${config.risk.minMarketResolveDays}`
        : undefined,
    );

    // h. no_duplicate_market
    record(
      'no_duplicate_market',
      !hasExistingExposureToMarket,
      hasExistingExposureToMarket,
      false,
      hasExistingExposureToMarket
        ? 'Already have exposure to this market'
        : undefined,
    );

    // h0. no_reentry_after_close — after any position on (slug, side) closes
    // (win, loss, or resolution), block re-entry for the rest of the session.
    // Kills the duplicate-fill loop where the feed re-signals the same event
    // and we pile into the same market 3–19x.
    record(
      'no_reentry_after_close',
      !hasClosedPositionOnMarket,
      hasClosedPositionOnMarket,
      false,
      hasClosedPositionOnMarket
        ? 'A position on this slug+side already closed — no re-entry'
        : undefined,
    );

    // h2. market_cooldown — after a stop_loss we quarantine the slug to stop
    // reentry loops (seen in logs: same market hit stop_loss 3–5 times in a row).
    const cooldownUntil = marketCooldowns.get(marketSlug);
    const nowMs = Date.now();
    if (cooldownUntil !== undefined && cooldownUntil <= nowMs) {
      marketCooldowns.delete(marketSlug);
    }
    const inCooldown = cooldownUntil !== undefined && cooldownUntil > nowMs;
    record(
      'market_cooldown',
      !inCooldown,
      inCooldown,
      false,
      inCooldown
        ? `Market in cooldown for ${Math.ceil(((cooldownUntil ?? 0) - nowMs) / 60_000)}m after prior stop_loss`
        : undefined,
    );

    // i. category_whitelist
    record(
      'category_whitelist',
      config.risk.allowedCategories.includes(marketCategory),
      marketCategory,
      config.risk.allowedCategories.join(', '),
      !config.risk.allowedCategories.includes(marketCategory)
        ? `Category '${marketCategory}' not in allowed list`
        : undefined,
    );

    // j. absolute_cap
    const projectedExposure = state.openExposureUSD + proposedAmountUSD;
    record(
      'absolute_cap',
      projectedExposure <= config.risk.absolutePositionCapUSD,
      projectedExposure,
      config.risk.absolutePositionCapUSD,
      projectedExposure > config.risk.absolutePositionCapUSD
        ? `Projected exposure $${projectedExposure.toFixed(2)} exceeds absolute cap $${config.risk.absolutePositionCapUSD}`
        : undefined,
    );

    // k. max_exposure
    const exposureFraction =
      state.currentBalance > 0
        ? projectedExposure / state.currentBalance
        : Infinity;
    // Pinned traders bypass the global exposure cap (still bound by absolute_cap
    // and group_exposure to prevent runaway sizing). Rationale: proven copy-
    // targets shouldn't be silenced when one of their other bets is open.
    const expPassed = exposureFraction <= config.risk.maxTotalExposurePercent || traderIsPinned;
    record(
      'max_exposure',
      expPassed,
      exposureFraction,
      config.risk.maxTotalExposurePercent,
      !expPassed
        ? `Projected exposure ratio ${(exposureFraction * 100).toFixed(1)}% exceeds max ${config.risk.maxTotalExposurePercent * 100}%`
        : undefined,
    );

    // l. group_exposure — cap exposure across correlated markets (same category)
    // Pinned traders bypass: a 79%-WR proven specialist accumulating their
    // own concurrent positions on the same group (e.g. 0xe1d6 stacking
    // BTC/ETH/SOL hourly markets) shouldn't be capped — capping was leaving
    // 60%+ of their high-edge signals on the floor while the cap was full
    // of low-edge sports trades from other traders.
    const projectedGroup = existingGroupExposureUSD + proposedAmountUSD;
    const groupPassed = projectedGroup <= config.risk.maxGroupExposureUSD || traderIsPinned;
    record(
      'group_exposure',
      groupPassed,
      projectedGroup,
      config.risk.maxGroupExposureUSD,
      !groupPassed
        ? `Projected group exposure $${projectedGroup.toFixed(2)} exceeds max $${config.risk.maxGroupExposureUSD}`
        : undefined,
    );

    // l2. event_exposure — cap aggregate exposure across sub-markets of the
    // same underlying event (e.g. the 5 "total over X" lines on a single NBA
    // game all resolve together). Only enforced when maxEventExposureUSD is
    // configured; left out keeps backwards-compat for callers without the cap.
    // Pinned traders also bypass — the cap exists to limit blast radius from
    // a single event going wrong, but proven 79%-WR traders earn the size.
    if (config.risk.maxEventExposureUSD !== undefined && config.risk.maxEventExposureUSD > 0) {
      const projectedEvent = existingEventExposureUSD + proposedAmountUSD;
      const eventPassed = projectedEvent <= config.risk.maxEventExposureUSD || traderIsPinned;
      record(
        'event_exposure',
        eventPassed,
        projectedEvent,
        config.risk.maxEventExposureUSD,
        !eventPassed
          ? `Projected event exposure $${projectedEvent.toFixed(2)} exceeds max $${config.risk.maxEventExposureUSD}`
          : undefined,
      );
    }

    // l3. crypto_slot_correlation — when a market is part of a crypto-updown
    // timestamp slot (e.g. eth-updown-5m-1777305300), block the trade if any
    // other crypto-updown position is already open on the same slot. Crypto
    // assets at the 5-min horizon move together >90% of the time, so stacking
    // 3 trades on one slot turns one regime-change loss into a 3x loss.
    const slotKey = extractCryptoSlotKey(marketSlug);
    const cryptoSlotMaxParallel = config.risk.cryptoSlotMaxParallel ?? 1;
    if (slotKey !== null && cryptoSlotMaxParallel > 0) {
      record(
        'crypto_slot_correlation',
        existingCryptoSlotCount < cryptoSlotMaxParallel,
        existingCryptoSlotCount,
        cryptoSlotMaxParallel,
        existingCryptoSlotCount >= cryptoSlotMaxParallel
          ? `${existingCryptoSlotCount} other crypto-updown trade(s) already open on slot ${slotKey} — correlated exposure capped at ${cryptoSlotMaxParallel}`
          : undefined,
      );
    }

    // l4. max_open_positions — global ceiling on concurrent positions to
    // prevent runaway parallel exposure when many traders signal at once.
    // Even if each position passes individual caps, 20 simultaneous trades
    // on a $93 wallet means $4-5 each → fees eat the edge AND a regime
    // change wipes the entire pool. Cap is a hard ceiling.
    //
    // EXCEPTION — pinned traders bypass the cap. Their signals historically
    // generate ~75% of total P&L, so blocking a pinned crypto signal because
    // 15 micro sports trades filled the slot pool was costing real money.
    // The poll loop's evict-and-make-room logic (see evictForPinned in
    // index.ts) clears a small non-pinned position before we get here when
    // possible; this filter exemption ensures the trade can still go through
    // even if eviction couldn't free a slot in time.
    const maxOpenPositions = config.risk.maxOpenPositions ?? 0;
    if (maxOpenPositions > 0) {
      record(
        'max_open_positions',
        traderIsPinned || totalOpenPositions < maxOpenPositions,
        totalOpenPositions,
        maxOpenPositions,
        !traderIsPinned && totalOpenPositions >= maxOpenPositions
          ? `${totalOpenPositions} positions already open — capped at ${maxOpenPositions}. Wait for some to close before adding.`
          : undefined,
      );
    }

    // ── Position sizing (only when all filters pass) ─────────────────────────

    let finalAmountUSD = 0;
    let decision: RiskDecision['decision'];
    let decisionReason: string;

    if (!allPassed) {
      decision = 'REJECTED';
      const failed = filters
        .filter((f) => !f.passed)
        .map((f) => f.name)
        .join(', ');
      decisionReason = `Rejected by filters: ${failed}`;
    } else {
      decision = 'EXECUTE';

      // Base amount — proportional to current balance when configured,
      // otherwise fall back to legacy fixed-dollar default.
      const pct = config.risk.basePercentOfBalance;
      let amount = pct > 0
        ? state.currentBalance * pct
        : config.risk.defaultTradeAmountUSD;

      // Kelly criterion sizing: f* = (b*p - q) / b
      // kellyFraction (0.5 = half-Kelly) shrinks bet size for robustness against
      // win-rate estimation error. Multiplier range [0.25x, 2x].
      if (config.risk.smartSizing) {
        const roi = trader.rolling7dROI;
        const estimatedWinRate = Math.max(0.35, Math.min(0.80, 0.5 + roi * 0.5));
        const b = price > 0 && price < 1 ? (1 / price - 1) : 1;
        const kellyFull = (b * estimatedWinRate - (1 - estimatedWinRate)) / b;
        const kf = config.risk.kellyFraction;
        const kellyMultiplier = Math.max(0.25, Math.min(2.0, 1 + kellyFull * 2 * kf));
        amount *= kellyMultiplier;

        // Per-subcategory edge multiplier — data-driven from shadow P&L.
        // Tries the specific bucket first (`xrp-updown-15m`) then the parent
        // (`xrp-updown`), so we can kill a single timeframe without rewriting
        // the whole subcategory (e.g. xrp-updown-15m = 0, xrp-updown-5m = 1.8).
        const edgeMultiplier = lookupBucketValue(
          config.risk.categoryMultipliers,
          liqBuckets,
          1.0,
        );
        amount *= edgeMultiplier;

        // Per-wallet boost — stacks on top of the bucket multiplier. A proven
        // trader (e.g. 0xe1d6…907c at +$1597 on 72% WR) gets sized up regardless
        // of category. Resolution order:
        //   1. traderMulOverride from the call site (auto-derived from DB stats)
        //   2. config.risk.traderMultipliers[wallet] (operator-curated)
        //   3. 1.0 default
        // The override path lets the bot scale size with proven edge without
        // requiring manual config — top earners auto-boost, losers auto-shrink.
        let traderMul = traderMulOverride
          ?? config.risk.traderMultipliers?.[trader.walletAddress.toLowerCase()]
          ?? 1.0;
        // Trader-decay: if the trader's recent rolling WR is below
        // traderDecayThresholdWR (default 40%), halve their size. Auto-recovers
        // when WR climbs back above traderDecayRecoverWR (default 50%) with a
        // linear ramp in between. Now applies to ALL traders, not only those
        // with a custom traderMultiplier.
        const decayThresh = config.traderSelection.traderDecayThresholdWR ?? 0.40;
        const recoverThresh = config.traderSelection.traderDecayRecoverWR ?? 0.50;
        const recentWR = trader.recentWinRate;
        if (typeof recentWR === 'number' && (trader.recentClosedCount ?? 0) >= 5) {
          if (recentWR < decayThresh) {
            traderMul = traderMul * 0.5;
          } else if (recentWR < recoverThresh) {
            // gradual ramp: linear between decay and recover
            const ratio = (recentWR - decayThresh) / (recoverThresh - decayThresh);
            traderMul = traderMul * (0.5 + 0.5 * Math.max(0, Math.min(1, ratio)));
          }
        }
        amount *= traderMul;
      }

      // Floor so tiny balances still produce a placeable order.
      amount = Math.max(amount, 1);

      // Cap 1: maxSingleTradePercent of current balance
      const balanceCap = state.currentBalance * config.risk.maxSingleTradePercent;
      amount = Math.min(amount, balanceCap);

      // Cap 2: remaining room under absolute position cap
      const remainingCap =
        config.risk.absolutePositionCapUSD - state.openExposureUSD;
      amount = Math.min(amount, remainingCap);

      // Cap 3: remaining room under group exposure cap
      const remainingGroupCap =
        config.risk.maxGroupExposureUSD - existingGroupExposureUSD;
      amount = Math.min(amount, remainingGroupCap);

      // Cap 4: slippage-aware — never exceed a fraction of available book depth
      if (bookDepthUSD !== undefined && bookDepthUSD > 0) {
        const slippageCap = bookDepthUSD * 0.20;
        amount = Math.min(amount, slippageCap);
      }

      // Final rounding
      finalAmountUSD = Math.round(amount * 100) / 100;

      // Floor on final size — without this, low-mult buckets (e.g.
      // sports-other 0.6) on a small balance produce $1-3 entries that
      // occupy the same `max_open_positions` slot as a $250 crypto trade.
      // Better to skip than waste a slot. Pinned traders are exempt because
      // their micro-bets have historically still been profitable.
      const minSize = config.risk.minPositionSizeUSD ?? 0;
      if (minSize > 0 && finalAmountUSD < minSize && !traderIsPinned) {
        decision = 'SKIP';
        decisionReason = `Final size $${finalAmountUSD} below minPositionSizeUSD $${minSize} — slot value too low`;
        finalAmountUSD = 0;
      } else {
        decisionReason = `All ${filters.length} filters passed; sized to $${finalAmountUSD}${config.risk.smartSizing ? ' (Kelly sizing)' : ''}`;
      }
    }

    const decision_record: RiskDecision = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      traderWallet: trader.walletAddress,
      marketSlug,
      side,
      proposedAmountUSD,
      finalAmountUSD,
      decision,
      decisionReason,
      filters,
      mode,
    };

    return decision_record;
  }

  function resetKillSwitch(): void {
    state.killSwitchActive = false;
    state.killSwitchReason = null;
    state.dailyTotalLoss = 0;
    state.dailyPnlUSD = 0;
    state.hourlyPnlUSD = 0;
    hourlyPnlEvents.length = 0;
  }

  function resetCircuitBreaker(): void {
    state.circuitBreakerActive = false;
    state.sessionStartBalance = state.currentBalance;
    state.sessionPnlUSD = 0;
  }

  function getMarketCooldowns(): Array<{ marketSlug: string; expiresAt: string }> {
    const now = Date.now();
    const out: Array<{ marketSlug: string; expiresAt: string }> = [];
    for (const [slug, expiresMs] of marketCooldowns.entries()) {
      if (expiresMs <= now) continue;
      out.push({ marketSlug: slug, expiresAt: new Date(expiresMs).toISOString() });
    }
    return out.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  }

  return {
    getState,
    updateBalance,
    updateOpenExposure,
    recordTradePnL,
    applyRealizedPnL,
    seedDailyPnL,
    recordMarketCooldown,
    getMarketCooldowns,
    evaluate,
    resetKillSwitch,
    resetCircuitBreaker,
  };
}

// ─── checkPositionStopLoss ───────────────────────────────────────────────────

export function checkPositionStopLoss(
  position: Position,
  _config: BotConfig,
): boolean {
  return (
    position.currentPrice !== null &&
    position.currentPrice < position.stopLossPrice
  );
}
