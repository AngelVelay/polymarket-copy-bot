import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import type { BotConfig } from './types';

const BotModeSchema = z.enum(['shadow', 'live', 'replay']);

const WalletBasketSchema = z.object({
  enabled: z.boolean(),
  minConsensusTraders: z.number().int().min(1),
  consensusWindowHours: z.number().positive(),
  requireSameSide: z.boolean(),
});

const BotConfigSchema = z.object({
  bot: z.object({
    pollIntervalSeconds: z.number().int().min(10).max(300),
    mode: BotModeSchema,
    shadowStartingBalance: z.number().nonnegative(),
    simulateLiveBalance: z.boolean().optional(),
  }),
  risk: z.object({
    defaultTradeAmountUSD: z.number().positive(),
    basePercentOfBalance: z.number().min(0).max(1),
    maxSingleTradePercent: z.number().positive().max(1),
    maxTotalExposurePercent: z.number().positive().max(1),
    absolutePositionCapUSD: z.number().positive(),
    dailyLossKillSwitchUSD: z.number().positive(),
    hourlyLossKillSwitchUSD: z.number().nonnegative().optional(),
    sessionLossCircuitBreakerPercent: z.number().positive(),
    positionStopLossPercent: z.number().positive(),
    positionEmergencyPnlStopPercent: z.number().min(0).max(1).default(0.35),
    minMarketLiquidityUSD: z.number().nonnegative(),
    minOutcomePrice: z.number().min(0).max(1),
    maxOutcomePrice: z.number().min(0).max(1),
    maxMarketResolveDays: z.number().positive(),
    minMarketResolveDays: z.number().min(0).default(1),
    minCopyTradeAmountUSD: z.number().nonnegative().default(20),
    minPositionSizeUSD: z.number().nonnegative().default(0),
    maxEntrySlippagePercent: z.number().min(0).max(1).default(0.03),
    blockShortTermUpDown: z.boolean().default(true),
    allowedCategories: z.array(z.string()).min(1),
    smartSizing: z.boolean(),
    kellyFraction: z.number().min(0).max(2).default(0.5),
    trailingStopPercent: z.number().min(0).max(1).default(0.15),
    partialExitAtPrice: z.number().min(0).max(1).default(0.85),
    partialExitFraction: z.number().min(0).max(1).default(0.5),
    maxGroupExposureUSD: z.number().nonnegative().default(100),
    autoResetKillSwitchDaily: z.boolean().default(true),
    minBookDepthUSD: z.number().nonnegative().default(500),
    categoryMultipliers: z.record(z.number().min(0).max(5)).optional(),
    minMarketLiquidityOverrides: z.record(z.number().nonnegative()).optional(),
    positionStopLossOverrides: z.record(z.number().min(0).max(1)).optional(),
    positionEmergencyPnlStopOverrides: z.record(z.number().min(0).max(1)).optional(),
    trailingStopOverrides: z.record(z.number().min(0).max(1)).optional(),
    traderMultipliers: z.record(z.number().min(0).max(3)).optional(),
    maxEventExposureUSD: z.number().nonnegative().optional(),
    cryptoSlotMaxParallel: z.number().int().min(0).optional(),
    maxOpenPositions: z.number().int().min(0).optional(),
    takeProfitPercent: z.number().min(0).max(2).optional(),
    takeProfitOverrides: z.record(z.number().min(0).max(2)).optional(),
    partialExitAtPriceOverrides: z.record(z.number().min(0).max(1)).optional(),
    maxHoldingHours: z.number().nonnegative().optional(),
    maxHoldingHoursOverrides: z.record(z.number().nonnegative()).optional(),
    livePreTradeSlippageMaxPercent: z.number().min(0).max(1).optional(),
    shadowRealism: z.object({
      enabled: z.boolean().default(true),
      defaultHaircut: z.number().min(0).max(0.5).default(0.06),
      haircutByBucket: z.record(z.number().min(0).max(0.5)).optional(),
    }).optional(),
  }),
  walletBasket: WalletBasketSchema,
  backtester: z.object({
    lookbackDays: z.number().positive(),
    inSampleDays: z.number().positive(),
    minWinRate: z.number().min(0).max(1),
    minAvgROI: z.number(),
    maxDrawdown: z.number().min(0).max(1),
    maxOutOfSampleDegradation: z.number().min(0),
    refreshIntervalHours: z.number().positive(),
  }),
  traderSelection: z.object({
    maxTrackedTraders: z.number().positive().int(),
    minWeeklyVolumeUSD: z.number().nonnegative(),
    consecutiveLossPauseThreshold: z.number().positive().int(),
    consecutiveLossPauseHours: z.number().positive(),
    rollingROIRemovalThreshold: z.number(),
    minWinRate: z.number().min(0).max(1),
    winRateLookbackDays: z.number().positive().int(),
    minTradesForWinRate: z.number().nonnegative().int(),
    pinProfitThresholdUSD: z.number().nonnegative().default(0),
    realizedLossPauseThresholdUSD: z.number().nonpositive().default(0),
    realizedLossPauseMinutes: z.number().positive().default(30),
    traderDecayThresholdWR: z.number().min(0).max(1).optional(),
    traderDecayRecoverWR: z.number().min(0).max(1).optional(),
    traderDecayLookbackTrades: z.number().int().min(1).optional(),
    /** WR below this floor (over ≥ recentWRPauseMinTrades) hard-rejects the
     *  trader's signals via the trader_wr_floor risk filter — applies even
     *  to pinned traders, since lifetime profit doesn't fix a current bleed.
     *  Auto-recovers when their next 5-trade window's WR climbs back. 0 disables. */
    recentWRPauseFloor: z.number().min(0).max(1).optional(),
    recentWRPauseMinTrades: z.number().int().min(1).optional(),
    alwaysTrackWallets: z.array(z.string().regex(/^0x[a-fA-F0-9]{40}$/)).optional(),
  }),
  alerts: z.object({
    discord: z.object({
      enabled: z.boolean(),
      webhookUrl: z.string().optional(),
    }),
    telegram: z.object({
      enabled: z.boolean().default(false),
      pollTimeoutSeconds: z.number().int().min(1).max(50).default(25),
    }).default({ enabled: false, pollTimeoutSeconds: 25 }),
    largeTradeSThresholdUSD: z.number().positive(),
    enableDailySummary: z.boolean(),
    enableWeeklyReport: z.boolean(),
  }),
  dashboard: z.object({
    port: z.number().int().min(1).max(65535),
    autoOpen: z.boolean(),
    refreshIntervalSeconds: z.number().positive(),
  }),
  polymarket: z.object({
    useDirectApi: z.boolean(),
  }),
  btcBot: z.object({
    enabled: z.boolean().default(false),
    shadowStartingBalance: z.number().positive().default(50),
  }).default({ enabled: false, shadowStartingBalance: 50 }),
  solBot: z.object({
    enabled: z.boolean().default(false),
    shadowStartingBalance: z.number().positive().default(50),
  }).default({ enabled: false, shadowStartingBalance: 50 }),
  ethBot: z.object({
    enabled: z.boolean().default(false),
    shadowStartingBalance: z.number().positive().default(200),
  }).default({ enabled: false, shadowStartingBalance: 200 }),
  capitalAllocation: z.object({
    copy: z.number().min(0).max(1),
    btcBot: z.number().min(0).max(1),
    solBot: z.number().min(0).max(1),
    ethBot: z.number().min(0).max(1),
  })
    .refine(
      (a) => a.copy + a.btcBot + a.solBot + a.ethBot <= 1.0001,
      { message: 'capitalAllocation sum must be ≤ 1.0 (use the rest as cash buffer)' },
    )
    .default({ copy: 0.6, btcBot: 0, solBot: 0.2, ethBot: 0.2 }),
});

export function loadConfig(): BotConfig {
  const configPath =
    process.env.CONFIG_PATH ?? path.join(process.cwd(), 'config.json');

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read config file at "${configPath}": ${msg}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Config file at "${configPath}" contains invalid JSON: ${msg}`);
  }

  const result = BotConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  • ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Config validation failed:\n${issues}`);
  }

  return result.data as BotConfig;
}

let cachedConfig: BotConfig | null = null;

export function getConfig(): BotConfig {
  if (cachedConfig === null) {
    cachedConfig = loadConfig();
  }
  return cachedConfig;
}
