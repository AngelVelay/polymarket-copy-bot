import { vi, beforeEach } from 'vitest';
import path from 'path';
import fs from 'fs';

// We test loadConfig by pointing CONFIG_PATH at temp files
function writeConfig(obj: unknown, filePath: string) {
  fs.writeFileSync(filePath, JSON.stringify(obj));
}

const validConfig = {
  bot: { pollIntervalSeconds: 30, mode: 'shadow', shadowStartingBalance: 100 },
  risk: {
    defaultTradeAmountUSD: 5,
    basePercentOfBalance: 0.04,
    maxSingleTradePercent: 0.20,
    maxTotalExposurePercent: 0.60,
    absolutePositionCapUSD: 500,
    dailyLossKillSwitchUSD: 50,
    sessionLossCircuitBreakerPercent: 0.25,
    positionStopLossPercent: 0.50,
    minMarketLiquidityUSD: 10000,
    minOutcomePrice: 0.05,
    maxOutcomePrice: 0.90,
    maxMarketResolveDays: 30,
    allowedCategories: ['politics', 'crypto'],
    smartSizing: false,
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
    minWinRate: 0.55, winRateLookbackDays: 14, minTradesForWinRate: 5,
  },
  alerts: {
    discord: { enabled: false },
    largeTradeSThresholdUSD: 50,
    enableDailySummary: true,
    enableWeeklyReport: true,
  },
  walletBasket: {
    enabled: true,
    minConsensusTraders: 2,
    consensusWindowHours: 6,
    requireSameSide: true,
  },
  dashboard: { port: 3000, autoOpen: false, refreshIntervalSeconds: 5 },
  polymarket: { useDirectApi: true },
};

const tmpPath = path.join(process.cwd(), 'data', 'test-config.json');

beforeEach(() => {
  fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
  vi.resetModules();
  delete process.env['CONFIG_PATH'];
});

describe('Config loader', () => {
  it('loads a valid config without error', async () => {
    writeConfig(validConfig, tmpPath);
    process.env['CONFIG_PATH'] = tmpPath;
    const { loadConfig } = await import('../../src/config');
    expect(() => loadConfig()).not.toThrow();
  });

  it('throws on missing required field (risk section)', async () => {
    const bad = { ...validConfig, risk: undefined };
    writeConfig(bad, tmpPath);
    process.env['CONFIG_PATH'] = tmpPath;
    const { loadConfig } = await import('../../src/config');
    expect(() => loadConfig()).toThrow();
  });

  it('throws when pollIntervalSeconds is below minimum (10)', async () => {
    const bad = { ...validConfig, bot: { ...validConfig.bot, pollIntervalSeconds: 5 } };
    writeConfig(bad, tmpPath);
    process.env['CONFIG_PATH'] = tmpPath;
    const { loadConfig } = await import('../../src/config');
    expect(() => loadConfig()).toThrow();
  });

  it('throws when maxSingleTradePercent exceeds 1.0', async () => {
    const bad = { ...validConfig, risk: { ...validConfig.risk, maxSingleTradePercent: 1.5 } };
    writeConfig(bad, tmpPath);
    process.env['CONFIG_PATH'] = tmpPath;
    const { loadConfig } = await import('../../src/config');
    expect(() => loadConfig()).toThrow();
  });

  it('throws when allowedCategories is empty', async () => {
    const bad = { ...validConfig, risk: { ...validConfig.risk, allowedCategories: [] } };
    writeConfig(bad, tmpPath);
    process.env['CONFIG_PATH'] = tmpPath;
    const { loadConfig } = await import('../../src/config');
    expect(() => loadConfig()).toThrow();
  });

  it('throws when mode is invalid', async () => {
    const bad = { ...validConfig, bot: { ...validConfig.bot, mode: 'turbo' } };
    writeConfig(bad, tmpPath);
    process.env['CONFIG_PATH'] = tmpPath;
    const { loadConfig } = await import('../../src/config');
    expect(() => loadConfig()).toThrow();
  });
});
