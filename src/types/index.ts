// ─── Core Enums / Unions ───────────────────────────────────────────────────

export type OutcomeSide = 'YES' | 'NO';

export type TraderStatus =
  | 'ACTIVE'
  | 'PAUSED_CONSECUTIVE_LOSSES'
  | 'REMOVED_POOR_PERFORMANCE'
  | 'PENDING_REVIEW';

export type TradeDecision = 'EXECUTE' | 'SKIP' | 'REJECTED';

export type BotMode = 'shadow' | 'live' | 'replay';

export type ErrorCategory =
  | 'RECOVERABLE'
  | 'MARKET_CLOSED'
  | 'INSUFFICIENT_FUNDS'
  | 'AUTH_FAILED'
  | 'SLIPPAGE_EXCEEDED'
  | 'NONCE_CONFLICT'
  | 'UNKNOWN';

export type EventLevel = 'debug' | 'info' | 'warn' | 'error' | 'critical';

export type TradeStatus = 'pending' | 'filled' | 'failed' | 'skipped' | 'rejected';

export type CloseReason = 'resolved' | 'stop_loss' | 'manual';

// ─── Trader ────────────────────────────────────────────────────────────────

export interface Trader {
  walletAddress: string;
  alias?: string;
  status: TraderStatus;
  statusChangedAt: string;
  statusReason: string;
  consecutiveLosses: number;
  weeklyVolumeUSD: number;
  rolling7dROI: number;
  lastTradeAt: string | null;
  backtestScore: BacktestTraderScore | null;
  addedAt: string;
  // Optional dashboard-enrichment fields — populated by getSnapshot()
  realizedPnLUSD?: number;
  closedPositionsCount?: number;
  hitRate?: number | null;
  isPinned?: boolean;
  isDrawdownPaused?: boolean;
  /** Win rate over the last N closed copy-trades from this trader. Used by
   *  the risk-engine to dynamically dampen the trader's multiplier when on a
   *  cold streak. Computed in poll loop right before risk evaluation. */
  recentWinRate?: number | null;
  recentClosedCount?: number;
}

// ─── Backtest ──────────────────────────────────────────────────────────────

export interface BacktestWindow {
  winRate: number;
  avgROI: number;
  maxDrawdown: number;
  sharpeRatio: number;
  consistencyScore: number;
  tradeCount: number;
  startDate: string;
  endDate: string;
}

export interface BacktestTraderScore {
  traderWallet: string;
  inSample: BacktestWindow;
  outOfSample: BacktestWindow;
  degradationRate: number;
  approved: boolean;
  rejectionReason: string | null;
  evaluatedAt: string;
}

export interface BacktestReport {
  generatedAt: string;
  traders: BacktestTraderScore[];
  approvedCount: number;
  rejectedCount: number;
  configSnapshot: object;
}

// ─── Trade & Position ──────────────────────────────────────────────────────

export interface RawTraderActivity {
  traderWallet: string;
  marketSlug: string;
  outcomeTokenId: string;
  side: OutcomeSide;
  amountUSD: number;
  price: number;
  timestamp: string;
  txHash: string;
  tradeType: 'BUY' | 'SELL';
}

export interface FilterResult {
  name: string;
  passed: boolean;
  value: number | string | boolean;
  threshold: number | string | boolean | null;
  reason?: string;
}

export interface RiskDecision {
  id: string;
  timestamp: string;
  traderWallet: string;
  marketSlug: string;
  side: OutcomeSide;
  proposedAmountUSD: number;
  finalAmountUSD: number;
  decision: TradeDecision;
  decisionReason: string;
  filters: FilterResult[];
  mode: BotMode;
}

export interface Trade {
  id: string;
  correlationId: string;
  mode: BotMode;
  traderWallet: string;
  marketSlug: string;
  outcomeTokenId: string;
  side: OutcomeSide;
  amountUSD: number;
  price: number;
  decision: TradeDecision;
  executedAt: string | null;
  txHash: string | null;
  status: TradeStatus;
  pnlUSD: number | null;
  closedAt: string | null;
  errorCategory: ErrorCategory | null;
  errorMessage: string | null;
  createdAt?: string;
}

export interface Position {
  id: string;
  tradeId: string;
  marketSlug: string;
  outcomeTokenId: string;
  side: OutcomeSide;
  amountUSD: number;
  entryPrice: number;
  currentPrice: number | null;
  unrealizedPnlUSD: number | null;
  stopLossPrice: number;
  openedAt: string;
  closedAt: string | null;
  closeReason: CloseReason | null;
  mode: BotMode;
  highWaterMark?: number | null;
  partialExitedAt?: string | null;
  // Wall-clock time we detected the market as closed=true. Distinct from
  // closedAt (which gets set on every close path including stop_loss/manual).
  // Used to compute true bet-duration without polling-lag distortion.
  resolvedAt?: string | null;
  // Market's scheduled end_date, cached at insertion time. Lets the
  // fast-resolve sweep target positions about to expire without an API call.
  marketResolveAt?: string | null;
  // Enriched from market-data cache at snapshot time — ISO string or null if
  // the market cache has no end_date (or the slug isn't cached yet). Falls
  // back to marketResolveAt when the cache is cold.
  resolveAt?: string | null;
}

// ─── Health Check ──────────────────────────────────────────────────────────

export interface HealthCheckResult {
  approve: {
    passed: boolean;
    output: string;
    checkedAt: string;
  };
  preflight: {
    passed: boolean;
    output: string;
    checkedAt: string;
  };
  overallPassed: boolean;
}

// ─── Session & Events ──────────────────────────────────────────────────────

export interface Session {
  id: string;
  mode: BotMode;
  startedAt: string;
  endedAt: string | null;
  startingBalanceUSD: number;
  endingBalanceUSD: number | null;
  pnlUSD: number | null;
  tradesExecuted: number;
  tradesSkipped: number;
  haltReason: string | null;
}

export interface BotEvent {
  id: string;
  level: EventLevel;
  module: string;
  message: string;
  payload: object | null;
  correlationId: string | null;
  timestamp: string;
}

// ─── Dashboard WebSocket ───────────────────────────────────────────────────

export interface BucketStat {
  bucket: string;
  pnlUSD: number;
  closedCount: number;
  wins: number;
  multiplier: number;
  // Last 7d slice — used to compare lifetime vs recent edge.
  pnlUSD7d?: number;
  closedCount7d?: number;
  wins7d?: number;
  edgeDegraded?: boolean;
}

export interface PoolSnapshot {
  copy: { available: number; exposureUSD: number; sessionPnlUSD: number; allocatedUSD?: number | null };
  btc: { available: number; startingBalance: number; isSeparatePot: boolean; openCount: number; totalPnL: number; allocatedUSD?: number | null };
  sol: { available: number; startingBalance: number; isSeparatePot: boolean; openCount: number; totalPnL: number; allocatedUSD?: number | null };
  eth?: { available: number; startingBalance: number; isSeparatePot: boolean; openCount: number; totalPnL: number; allocatedUSD?: number | null };
  totalAvailable: number;
  /** Real Polymarket wallet USD — populated in LIVE and shadow-live-mirror. */
  liveWalletUSD?: number | null;
  /** True when running shadow but reading the real wallet (preview LIVE). */
  simulatedLive?: boolean;
}

export interface NextEvalSnapshot {
  btc: { lastEvaluationAt: string | null; nextEvalAt: string | null; timeframeMinutes: number; enabled: boolean };
  sol: { lastEvaluationAt: string | null; nextEvalAt: string | null; timeframeMinutes: number; enabled: boolean };
  eth?: { lastEvaluationAt: string | null; nextEvalAt: string | null; timeframeMinutes: number; enabled: boolean };
}

export interface LeaderboardRefreshSnapshot {
  lastRefreshAt: string | null;
  added: number;
  rotated: number;
  totalAfter: number;
  source: string;
}

export interface MarketCooldownEntry {
  marketSlug: string;
  expiresAt: string;
}

export interface TraderPauseEntry {
  walletAddress: string;
  alias: string | null;
  status: TraderStatus;
  statusReason: string;
  statusChangedAt: string;
  expiresAt: string | null;
  isDrawdownPause: boolean;
}

export interface CooldownsSnapshot {
  markets: MarketCooldownEntry[];
  traders: TraderPauseEntry[];
}

export interface LifetimePnL {
  /** Sum of realized P&L across all closed copy-trade positions (all-time). */
  copyPnL: number;
  copyClosedCount: number;
  copyWins: number;
  copyLosses: number;
  /** Sum of realized P&L from BTC bot bets (all-time). */
  btcPnL: number;
  /** Sum of realized P&L from SOL bot bets (all-time). */
  solPnL: number;
  /** Sum of realized P&L from ETH bot bets (all-time). */
  ethPnL: number;
  /** copy + btc + sol + eth (all-time across the whole stack). */
  totalPnL: number;
}

/** Same shape as LifetimePnL but scoped to "since the current bot run started". */
export interface RunPnL extends LifetimePnL {
  /** ISO timestamp when this run began (= last bot startup). */
  startedAt: string;
}

export interface DashboardSnapshot {
  type: 'snapshot';
  timestamp: string;
  mode: BotMode;
  health: HealthCheckResult;
  balance: number;
  openExposureUSD: number;
  sessionPnlUSD: number;
  dailyPnlUSD: number;
  circuitBreakerActive: boolean;
  killSwitchActive: boolean;
  traders: Trader[];
  openPositions: Position[];
  recentTrades: Trade[];
  resolvedTrades: Trade[];
  recentEvents: BotEvent[];
  bucketStats?: BucketStat[];
  pools?: PoolSnapshot;
  nextEval?: NextEvalSnapshot;
  leaderboardRefresh?: LeaderboardRefreshSnapshot;
  cooldowns?: CooldownsSnapshot;
  /** All-time P&L summary across copy-trades + each momentum bot. */
  lifetimePnL?: LifetimePnL;
  /** Same shape but only since this bot run started. Fresh metrics per restart. */
  runPnL?: RunPnL;
}

export interface DashboardCommand {
  type:
    | 'set_mode'
    | 'start'
    | 'stop'
    | 'run_backtest'
    | 'run_replay'
    | 'pause_trader'
    | 'resume_trader'
    | 'reset_kill_switch'
    | 'reset_circuit_breaker'
    | 'emergency_stop';
  payload?: { mode?: BotMode; traderWallet?: string; reason?: string };
}

// ─── Config ────────────────────────────────────────────────────────────────

export interface BotConfig {
  bot: {
    pollIntervalSeconds: number;
    mode: BotMode;
    shadowStartingBalance: number;
    /**
     * When true and mode=shadow, the bot reads the real Polymarket wallet
     * balance via bullpen at boot and refreshes it on the same cadence as
     * LIVE. Capital allocation slices apply normally. Orders stay virtual.
     * Use to preview "what would LIVE look like" without putting money at
     * risk — great for the last 24-48h before flipping the live switch.
     */
    simulateLiveBalance?: boolean;
  };
  walletBasket: {
    enabled: boolean;
    minConsensusTraders: number;
    consensusWindowHours: number;
    requireSameSide: boolean;
  };
  risk: {
    defaultTradeAmountUSD: number;
    basePercentOfBalance: number;
    maxSingleTradePercent: number;
    maxTotalExposurePercent: number;
    absolutePositionCapUSD: number;
    dailyLossKillSwitchUSD: number;
    /** Optional rolling-60min loss cap. Catches slot-correlated bleed before the daily cap can react. 0 disables. */
    hourlyLossKillSwitchUSD?: number;
    sessionLossCircuitBreakerPercent: number;
    positionStopLossPercent: number;
    positionEmergencyPnlStopPercent: number;
    minMarketLiquidityUSD: number;
    minOutcomePrice: number;
    maxOutcomePrice: number;
    maxMarketResolveDays: number;
    minMarketResolveDays: number;
    minCopyTradeAmountUSD: number;
    /** Floor on the final risk-engine sized amount. Below this we SKIP rather
     *  than burn a maxOpenPositions slot on a $1-3 micro-trade. 0 disables. */
    minPositionSizeUSD?: number;
    maxEntrySlippagePercent: number;
    blockShortTermUpDown: boolean;
    allowedCategories: string[];
    smartSizing: boolean;
    kellyFraction: number;
    trailingStopPercent: number;
    partialExitAtPrice: number;
    partialExitFraction: number;
    maxGroupExposureUSD: number;
    autoResetKillSwitchDaily: boolean;
    minBookDepthUSD: number;
    categoryMultipliers?: Record<string, number>;
    minMarketLiquidityOverrides?: Record<string, number>;
    /** Per-bucket override for positionStopLossPercent. 0 disables the hard floor. */
    positionStopLossOverrides?: Record<string, number>;
    /** Per-bucket override for positionEmergencyPnlStopPercent. 0 disables. */
    positionEmergencyPnlStopOverrides?: Record<string, number>;
    /** Per-bucket override for trailingStopPercent. 0 disables trailing stop. */
    trailingStopOverrides?: Record<string, number>;
    /**
     * Per-wallet sizing multiplier (key = lowercase 0x… address). Stacks on top
     * of the category multiplier so a proven trader's bets in any category get
     * boosted. Example: 0xe1d6…907c = 1.8 boosts every signal from that wallet
     * 1.8x even when the bucket multiplier is 1.0.
     */
    traderMultipliers?: Record<string, number>;
    /** Cap on aggregate exposure across positions in the same underlying event. */
    maxEventExposureUSD?: number;
    /**
     * Max parallel open positions sharing the same crypto-updown timestamp
     * slot (e.g. eth-updown-5m-1777305300). Default 1 = no parallel positions
     * across ETH/SOL/XRP on the same slot. Set 0 to disable the filter.
     */
    cryptoSlotMaxParallel?: number;
    /** Hard ceiling on simultaneous open positions across all markets. 0 disables. */
    maxOpenPositions?: number;
    /**
     * Default take-profit threshold (e.g. 0.25 = close at +25% on cost). Per-
     * bucket overrides let sports markets ride longer (0.40) and updown crypto
     * lock earlier (0.20).
     */
    takeProfitPercent?: number;
    takeProfitOverrides?: Record<string, number>;
    /** Per-bucket override for partialExitAtPrice (raises lock-in level). */
    partialExitAtPriceOverrides?: Record<string, number>;
    /** Default max holding hours before forced close (legacy hardcoded was 72). */
    maxHoldingHours?: number;
    /** Per-bucket override. 0 disables timeout for that bucket. */
    maxHoldingHoursOverrides?: Record<string, number>;
    /**
     * Live-mode only: max acceptable price drift between decision time and
     * the moment the order is submitted. If exceeded, the order is aborted.
     * 0 disables. Default 0.02 = 2%.
     */
    livePreTradeSlippageMaxPercent?: number;
    /**
     * Shadow Realism Engine — applies a fee+slippage haircut to shadow P&L
     * when positions close so that shadow numbers match what live would yield.
     * Without this, shadow over-reports because it assumes perfect fills + 0
     * fees. The haircut is a percentage of |pnl| (mirrors how live fees hit
     * both wins and losses).
     */
    shadowRealism?: {
      enabled: boolean;
      /** Fallback when bucket isn't listed in haircutByBucket. */
      defaultHaircut: number;
      /** Per-bucket haircut. Updown crypto = thinner spreads = lower haircut.
       *  Sports / thin-book = wider spreads = higher haircut. */
      haircutByBucket?: Record<string, number>;
    };
  };
  backtester: {
    lookbackDays: number;
    inSampleDays: number;
    minWinRate: number;
    minAvgROI: number;
    maxDrawdown: number;
    maxOutOfSampleDegradation: number;
    refreshIntervalHours: number;
  };
  traderSelection: {
    maxTrackedTraders: number;
    minWeeklyVolumeUSD: number;
    consecutiveLossPauseThreshold: number;
    consecutiveLossPauseHours: number;
    rollingROIRemovalThreshold: number;
    minWinRate: number;
    winRateLookbackDays: number;
    minTradesForWinRate: number;
    pinProfitThresholdUSD: number;
    realizedLossPauseThresholdUSD: number;
    realizedLossPauseMinutes: number;
    /** Below this rolling-recent-WR, halve the trader's multiplier. Default 0.40. */
    traderDecayThresholdWR?: number;
    /** Above this WR, full multiplier restored. Linear ramp between thresholds. Default 0.50. */
    traderDecayRecoverWR?: number;
    /** How many last-closed trades to compute recentWinRate over. Default 5. */
    traderDecayLookbackTrades?: number;
    /** Hard-reject signals when a trader's recent WR is below this floor
     *  (over ≥recentWRPauseMinTrades). Pinned traders are NOT exempt — a
     *  sustained losing streak should pause copies regardless of lifetime P&L. */
    recentWRPauseFloor?: number;
    recentWRPauseMinTrades?: number;
    /** Operator-curated allowlist of wallets to always include in the active
     *  trader pool, even when they're not currently on the leaderboard. Used
     *  to keep tracking known specialists (e.g. crypto-updown wallets) during
     *  upstream quiet periods so signals resume the moment they trade again. */
    alwaysTrackWallets?: string[];
  };
  alerts: {
    discord: {
      enabled: boolean;
      webhookUrl?: string;
    };
    telegram: {
      enabled: boolean;
      pollTimeoutSeconds: number;
    };
    largeTradeSThresholdUSD: number;
    enableDailySummary: boolean;
    enableWeeklyReport: boolean;
  };
  dashboard: {
    port: number;
    autoOpen: boolean;
    refreshIntervalSeconds: number;
  };
  polymarket: {
    useDirectApi: boolean;
  };
  btcBot: {
    enabled: boolean;
    shadowStartingBalance: number;
  };
  solBot: {
    enabled: boolean;
    shadowStartingBalance: number;
  };
  ethBot: {
    enabled: boolean;
    shadowStartingBalance: number;
  };
  /**
   * Live-mode capital allocation. Splits the real Polymarket USDC balance
   * between copy-trading and each momentum bot. Sum may be ≤ 1.0 (any
   * remainder stays as cash buffer). Each component sees only its slice as
   * available balance, so the first bot to fire can't spend the rest's budget.
   * In shadow mode this is ignored (each bot uses its own virtual pot).
   */
  capitalAllocation: {
    copy: number;
    btcBot: number;
    solBot: number;
    ethBot: number;
  };
}
