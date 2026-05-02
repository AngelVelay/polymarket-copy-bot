import { createRiskEngine, checkPositionStopLoss, classifyMarketBuckets } from '../../src/risk-engine';
import type { BotConfig, Trader, Position, EvaluateParams } from '../../src/risk-engine';
import type { BotConfig as BotConfigType } from '../../src/types';

const baseConfig: BotConfigType = {
  bot: { pollIntervalSeconds: 30, mode: 'shadow', shadowStartingBalance: 100 },
  risk: {
    defaultTradeAmountUSD: 5,
    maxSingleTradePercent: 0.20,
    maxTotalExposurePercent: 0.60,
    absolutePositionCapUSD: 500,
    dailyLossKillSwitchUSD: 50,
    sessionLossCircuitBreakerPercent: 0.25,
    positionStopLossPercent: 0.50,
    positionEmergencyPnlStopPercent: 0.35,
    minMarketLiquidityUSD: 10000,
    minOutcomePrice: 0.05,
    maxOutcomePrice: 0.90,
    maxMarketResolveDays: 30,
    minMarketResolveDays: 0,
    minCopyTradeAmountUSD: 0,
    maxEntrySlippagePercent: 0.05,
    blockShortTermUpDown: true,
    allowedCategories: ['politics', 'crypto'],
    smartSizing: false,
    basePercentOfBalance: 0,
    kellyFraction: 0.5,
    trailingStopPercent: 0.15,
    partialExitAtPrice: 0.85,
    partialExitFraction: 0.5,
    maxGroupExposureUSD: 100,
    autoResetKillSwitchDaily: true,
    minBookDepthUSD: 500,
  },
  backtester: {
    lookbackDays: 30, inSampleDays: 20, minWinRate: 0.55,
    minAvgROI: 0.20, maxDrawdown: 0.40, maxOutOfSampleDegradation: 0.30,
    refreshIntervalHours: 24,
  },
  traderSelection: {
    maxTrackedTraders: 10, minWeeklyVolumeUSD: 1,
    consecutiveLossPauseThreshold: 3, consecutiveLossPauseHours: 48,
    rollingROIRemovalThreshold: 0.20,
  },
  alerts: {
    discord: { enabled: false },
    largeTradeSThresholdUSD: 50,
    enableDailySummary: true,
    enableWeeklyReport: true,
  },
  dashboard: { port: 3000, autoOpen: false, refreshIntervalSeconds: 5 },
};

const activeTrader: Trader = {
  walletAddress: '0xABCDEF',
  status: 'ACTIVE',
  statusChangedAt: new Date().toISOString(),
  statusReason: '',
  consecutiveLosses: 0,
  weeklyVolumeUSD: 1000,
  rolling7dROI: 0.3,
  lastTradeAt: null,
  backtestScore: null,
  addedAt: new Date().toISOString(),
};

function makeParams(overrides: Partial<EvaluateParams> = {}): EvaluateParams {
  return {
    correlationId: 'test-corr',
    trader: activeTrader,
    marketSlug: 'will-btc-hit-100k',
    outcomeTokenId: 'token123',
    side: 'YES',
    proposedAmountUSD: 5,
    price: 0.50,
    marketLiquidityUSD: 50000,
    marketCategory: 'crypto',
    marketResolveDays: 7,
    hasExistingExposureToMarket: false,
    mode: 'shadow',
    ...overrides,
  };
}

describe('Risk Engine — evaluate()', () => {
  it('returns EXECUTE when all filters pass', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams());
    expect(result.decision).toBe('EXECUTE');
    expect(result.finalAmountUSD).toBeGreaterThan(0);
  });

  it('returns REJECTED when trader is not ACTIVE', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ trader: { ...activeTrader, status: 'PAUSED_CONSECUTIVE_LOSSES' } }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'trader_active')?.passed).toBe(false);
  });

  it('returns REJECTED when kill switch is active', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    engine.recordTradePnL(-100); // trigger kill switch
    const result = engine.evaluate(makeParams());
    expect(result.decision).toBe('REJECTED');
  });

  it('returns REJECTED when circuit breaker is active', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    engine.recordTradePnL(-30); // trigger session circuit breaker (25%)
    const result = engine.evaluate(makeParams());
    expect(result.decision).toBe('REJECTED');
  });

  it('returns REJECTED when price is below minOutcomePrice', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ price: 0.01 }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'price_min')?.passed).toBe(false);
  });

  it('returns REJECTED when price is above maxOutcomePrice', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ price: 0.95 }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'price_max')?.passed).toBe(false);
  });

  it('returns REJECTED when market liquidity is below minimum', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ marketLiquidityUSD: 500 }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'market_liquidity')?.passed).toBe(false);
  });

  it('returns REJECTED when category is not in whitelist', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ marketCategory: 'sports' }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'category_whitelist')?.passed).toBe(false);
  });

  it('returns REJECTED when absolute cap would be exceeded', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(1000);
    engine.updateOpenExposure(499); // only $1 room left
    const result = engine.evaluate(makeParams({ proposedAmountUSD: 5 }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'absolute_cap')?.passed).toBe(false);
  });

  it('returns REJECTED when market resolves too far in the future', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ marketResolveDays: 60 }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'resolve_window')?.passed).toBe(false);
  });

  it('returns REJECTED when there is existing exposure to the same market', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ hasExistingExposureToMarket: true }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'no_duplicate_market')?.passed).toBe(false);
  });

  it('caps position size at maxSingleTradePercent of balance', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100); // 20% = $20 max
    const result = engine.evaluate(makeParams({ proposedAmountUSD: 100 }));
    if (result.decision === 'EXECUTE') {
      expect(result.finalAmountUSD).toBeLessThanOrEqual(20);
    }
  });

  it('REJECTS re-entry when a prior position on (slug, side) already closed', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    const result = engine.evaluate(makeParams({ hasClosedPositionOnMarket: true }));
    expect(result.decision).toBe('REJECTED');
    expect(result.filters.find(f => f.name === 'no_reentry_after_close')?.passed).toBe(false);
  });

  it('applies categoryMultipliers per-subcategory when smartSizing enabled', () => {
    const cfg: BotConfigType = {
      ...baseConfig,
      risk: {
        ...baseConfig.risk,
        smartSizing: true,
        basePercentOfBalance: 0.10,
        allowedCategories: ['crypto'],
        categoryMultipliers: { 'btc-updown': 0.3, 'sol-updown': 1.5, default: 1.0 },
      },
    };
    const engine = createRiskEngine(cfg);
    engine.updateBalance(100);
    const btc = engine.evaluate(makeParams({ marketSlug: 'btc-updown-5m-1234', marketCategory: 'crypto' }));
    const sol = engine.evaluate(makeParams({ marketSlug: 'sol-updown-5m-5678', marketCategory: 'crypto' }));
    expect(btc.decision).toBe('EXECUTE');
    expect(sol.decision).toBe('EXECUTE');
    expect(sol.finalAmountUSD).toBeGreaterThan(btc.finalAmountUSD);
  });
});

describe('Risk Engine — checkPositionStopLoss()', () => {
  const basePosition: Position = {
    id: 'pos1',
    tradeId: 'trade1',
    marketSlug: 'test-market',
    outcomeTokenId: 'token1',
    side: 'YES',
    amountUSD: 10,
    entryPrice: 0.60,
    currentPrice: null,
    unrealizedPnlUSD: null,
    stopLossPrice: 0.30,
    openedAt: new Date().toISOString(),
    closedAt: null,
    closeReason: null,
    mode: 'shadow',
  };

  it('returns true when currentPrice is below stopLossPrice', () => {
    const pos = { ...basePosition, currentPrice: 0.20 };
    expect(checkPositionStopLoss(pos, baseConfig)).toBe(true);
  });

  it('returns false when currentPrice is above stopLossPrice', () => {
    const pos = { ...basePosition, currentPrice: 0.50 };
    expect(checkPositionStopLoss(pos, baseConfig)).toBe(false);
  });

  it('returns false when currentPrice is null', () => {
    expect(checkPositionStopLoss(basePosition, baseConfig)).toBe(false);
  });
});

describe('Risk Engine — circuit breakers', () => {
  it('activates kill switch when daily loss exceeds limit', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(1000);
    engine.recordTradePnL(-60); // exceeds $50 kill switch
    expect(engine.getState().killSwitchActive).toBe(true);
  });

  it('does NOT activate kill switch when wins offset losses', () => {
    // Regression: previous implementation summed gross losses only, so a +$575
    // / -$80 day would still trip. Now the check is on NET daily P&L.
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(1000);
    engine.recordTradePnL(200); // big win first
    engine.recordTradePnL(-60); // loss inside the gross threshold
    expect(engine.getState().killSwitchActive).toBe(false);
    expect(engine.getState().dailyPnlUSD).toBe(140);
  });

  it('self-heals kill switch when net recovers', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(1000);
    engine.recordTradePnL(-60); // trip
    expect(engine.getState().killSwitchActive).toBe(true);
    engine.recordTradePnL(50); // net = -10, well below half threshold
    expect(engine.getState().killSwitchActive).toBe(false);
  });

  it('does NOT trip hourly kill switch on a winning day', () => {
    // Regression: previous logic tripped the hourly cap even when daily was
    // strongly positive, locking the bot for hours after a small dip.
    const cfgWithHourly = {
      ...baseConfig,
      risk: { ...baseConfig.risk, hourlyLossKillSwitchUSD: 8 },
    } as BotConfigType;
    const engine = createRiskEngine(cfgWithHourly);
    engine.updateBalance(1000);
    engine.recordTradePnL(70); // big win — daily +70
    // Now several small losses totaling -10 in same hour (would trip hourly cap of 8)
    engine.recordTradePnL(-3);
    engine.recordTradePnL(-3);
    engine.recordTradePnL(-4);
    // Daily still +60, so kill switch should stay OFF
    expect(engine.getState().dailyPnlUSD).toBe(60);
    expect(engine.getState().killSwitchActive).toBe(false);
  });

  it('seedDailyPnL hydrates state and clears kill switch on a recovered day', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(1000);
    engine.recordTradePnL(-60); // trips
    engine.seedDailyPnL(120); // simulate hydrating from DB after restart
    expect(engine.getState().dailyPnlUSD).toBe(120);
    expect(engine.getState().killSwitchActive).toBe(false);
    // Balance should also roll forward by the net seed amount so % caps don't
    // divide by a stale starting balance.
    expect(engine.getState().currentBalance).toBe(1120);
  });

  it('activates session circuit breaker when session loss exceeds 25%', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    engine.recordTradePnL(-26); // 26% loss
    expect(engine.getState().circuitBreakerActive).toBe(true);
  });

  it('self-heals circuit breaker when session loss recovers below half threshold', () => {
    const engine = createRiskEngine(baseConfig);
    engine.updateBalance(100);
    engine.recordTradePnL(-26); // trips CB (26% > 25%)
    expect(engine.getState().circuitBreakerActive).toBe(true);
    engine.recordTradePnL(20); // session = -6, loss fraction = 6%, < 12.5%
    expect(engine.getState().circuitBreakerActive).toBe(false);
  });
});

describe('Risk Engine — classifyMarketBuckets()', () => {
  it('routes hourly crypto markets to per-asset buckets', () => {
    expect(classifyMarketBuckets('bitcoin-up-or-down-april-28-2026-3am-et', '')).toEqual([
      'btc-hourly', 'crypto-binary', 'crypto-other',
    ]);
    expect(classifyMarketBuckets('ethereum-up-or-down-april-28-2026-1am-et', '')[0]).toBe('eth-hourly');
    expect(classifyMarketBuckets('solana-up-or-down-april-27-2026-11pm-et', '')[0]).toBe('sol-hourly');
    expect(classifyMarketBuckets('xrp-up-or-down-april-27-2026-7pm-et', '')[0]).toBe('xrp-hourly');
  });

  it('routes EPL to its own bucket with soccer parent', () => {
    expect(classifyMarketBuckets('epl-bri-che-2026-04-21-che', '')).toEqual(['epl', 'soccer']);
  });

  it('routes losing soccer leagues to soccer-blocked', () => {
    expect(classifyMarketBuckets('bra-bah-san-2026-04-25-total-2pt5', '')).toEqual([
      'soccer-blocked', 'soccer-other',
    ]);
    expect(classifyMarketBuckets('por-ton-nac-2026-04-25-total-2pt5', '')).toEqual([
      'soccer-blocked', 'soccer-other',
    ]);
  });

  it('routes Bundesliga slugs (bun-) to its own bucket', () => {
    expect(classifyMarketBuckets('bun-aug-ein-2026-04-25-draw', '')).toEqual([
      'bun', 'soccer-other',
    ]);
  });

  it('preserves updown bucket assignments', () => {
    expect(classifyMarketBuckets('eth-updown-5m-1777370100', '')).toEqual([
      'eth-updown-5m', 'eth-updown',
    ]);
    expect(classifyMarketBuckets('sol-updown-15m-1777332600', '')).toEqual([
      'sol-updown-15m', 'sol-updown',
    ]);
  });
});
