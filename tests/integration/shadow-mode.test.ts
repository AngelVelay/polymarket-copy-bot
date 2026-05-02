import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { createRiskEngine } from '../../src/risk-engine';
import { TradeRepo, PositionRepo } from '../../src/persistence/repositories';
import type { BotConfig, Trade, RawTraderActivity } from '../../src/types';

// Load every migration file in numeric order so the in-memory DB reflects the
// current production schema. Without this, adding a new column (e.g.
// market_resolve_at in migration 007) would silently break PositionRepo.save
// when future tests start exercising it.
const migrationsDir = path.join(process.cwd(), 'migrations');
const migrationSQL = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => fs.readFileSync(path.join(migrationsDir, f), 'utf8'))
  .join('\n');

function makeInMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.exec(migrationSQL);
  return db;
}

const testConfig: BotConfig = {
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
    allowedCategories: ['crypto', 'politics'],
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
    enableDailySummary: false,
    enableWeeklyReport: false,
  },
  dashboard: { port: 3000, autoOpen: false, refreshIntervalSeconds: 5 },
};

const activity: RawTraderActivity = {
  traderWallet: '0xABCD1234',
  marketSlug: 'btc-100k-2025',
  outcomeTokenId: 'token-abc',
  side: 'YES',
  amountUSD: 10,
  price: 0.55,
  timestamp: new Date().toISOString(),
  txHash: '0xtxhash123',
};

describe('Shadow mode — end-to-end trade flow', () => {
  it('risk engine returns EXECUTE for valid trade params', () => {
    const engine = createRiskEngine(testConfig);
    engine.updateBalance(100);

    const decision = engine.evaluate({
      correlationId: 'test-001',
      trader: {
        walletAddress: activity.traderWallet,
        status: 'ACTIVE',
        statusChangedAt: new Date().toISOString(),
        statusReason: '',
        consecutiveLosses: 0,
        weeklyVolumeUSD: 5000,
        rolling7dROI: 0.3,
        lastTradeAt: null,
        backtestScore: null,
        addedAt: new Date().toISOString(),
      },
      marketSlug: activity.marketSlug,
      outcomeTokenId: activity.outcomeTokenId,
      side: activity.side,
      proposedAmountUSD: activity.amountUSD,
      price: activity.price,
      marketLiquidityUSD: 50000,
      marketCategory: 'crypto',
      marketResolveDays: 7,
      hasExistingExposureToMarket: false,
      mode: 'shadow',
    });

    expect(decision.decision).toBe('EXECUTE');
    expect(decision.finalAmountUSD).toBeGreaterThan(0);
    expect(decision.filters.every(f => f.passed)).toBe(true);
  });

  it('saves and retrieves a trade via SQLite', () => {
    const db = makeInMemoryDb();

    const trade: Trade = {
      id: 'trade-001',
      correlationId: 'corr-001',
      mode: 'shadow',
      traderWallet: activity.traderWallet,
      marketSlug: activity.marketSlug,
      outcomeTokenId: activity.outcomeTokenId,
      side: activity.side,
      amountUSD: 5,
      price: activity.price,
      decision: 'EXECUTE',
      executedAt: null,
      txHash: null,
      status: 'pending',
      pnlUSD: null,
      closedAt: null,
      errorCategory: null,
      errorMessage: null,
    };

    TradeRepo.save(db, trade);
    const found = TradeRepo.findById(db, 'trade-001');

    expect(found).not.toBeNull();
    expect(found?.status).toBe('pending');
    expect(found?.marketSlug).toBe(activity.marketSlug);
    expect(found?.mode).toBe('shadow');

    db.close();
  });

  it('updates trade status from pending to filled', () => {
    const db = makeInMemoryDb();

    const trade: Trade = {
      id: 'trade-002',
      correlationId: 'corr-002',
      mode: 'shadow',
      traderWallet: '0xABCD',
      marketSlug: 'test-market',
      outcomeTokenId: 'tok-001',
      side: 'NO',
      amountUSD: 5,
      price: 0.40,
      decision: 'EXECUTE',
      executedAt: null,
      txHash: null,
      status: 'pending',
      pnlUSD: null,
      closedAt: null,
      errorCategory: null,
      errorMessage: null,
    };

    TradeRepo.save(db, trade);
    TradeRepo.updateStatus(db, 'trade-002', 'filled');

    const found = TradeRepo.findById(db, 'trade-002');
    expect(found?.status).toBe('filled');

    db.close();
  });

  it('findOpenByMode returns only shadow trades in pending/filled status', () => {
    const db = makeInMemoryDb();

    const shadow: Trade = {
      id: 'trade-s1', correlationId: 'c1', mode: 'shadow',
      traderWallet: '0x01', marketSlug: 'mkt-a', outcomeTokenId: 't1',
      side: 'YES', amountUSD: 5, price: 0.5, decision: 'EXECUTE',
      executedAt: new Date().toISOString(), txHash: '0xtx1', status: 'filled',
      pnlUSD: null, closedAt: null, errorCategory: null, errorMessage: null,
    };
    const live: Trade = {
      id: 'trade-l1', correlationId: 'c2', mode: 'live',
      traderWallet: '0x02', marketSlug: 'mkt-b', outcomeTokenId: 't2',
      side: 'NO', amountUSD: 5, price: 0.5, decision: 'EXECUTE',
      executedAt: new Date().toISOString(), txHash: '0xtx2', status: 'filled',
      pnlUSD: null, closedAt: null, errorCategory: null, errorMessage: null,
    };

    TradeRepo.save(db, shadow);
    TradeRepo.save(db, live);

    const openShadow = TradeRepo.findOpenByMode(db, 'shadow');
    expect(openShadow).toHaveLength(1);
    expect(openShadow[0]?.id).toBe('trade-s1');

    db.close();
  });
});
