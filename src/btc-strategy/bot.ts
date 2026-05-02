import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';

import { createChildLogger } from '../logger';
import { getDb } from '../persistence/database';
import {
  createBinanceFetcher,
  type BinanceFetcher,
  type Candle,
  type BinanceInterval,
} from './binance-client';
import { BinanceWsClient } from './binance-ws';
import { generateSignal, backtest, type Signal, type BacktestResult } from './signal';
import { findHourlyMarkets, pickBestMarket, type BtcMarket } from './market-finder';
import { findFiveMinMarket, nextFiveMinBoundary } from './market-5min';
import {
  extractFeatures,
  extractFeaturesLegacy,
  buildTrainingSet,
  buildTrainingSetLegacy,
  FEATURE_COUNT,
  FEATURE_COUNT_LEGACY,
} from './features';
import { OnlineLogisticModel, MODEL_VERSION, MODEL_VERSION_LEGACY } from './model';
import { BtcBetRepo, BtcModelRepo, type BtcBet, type MomentumSymbol } from './repository';
import { MarketWsClient, fetchPricesHistory, summarizeHistory, type PriceHistoryStats } from '../polymarket-api';
import type { BotMode } from '../types';

const pExec = promisify(execFile);

export type Timeframe = 5 | 15;
export type { MomentumSymbol };

export interface BtcBotConfig {
  enabled: boolean;
  timeframeMinutes: Timeframe;
  mode: BotMode;
  maxBetUSD: number;
  maxBetPercentOfBalance: number;
  minConfidence: number;
  maxConfidence: number;
  minBacktestWinRate: number;
  cooldownMinutes: number;
  historicalCandles: number;
  // Directions to never bet on. Left available as a kill-switch but
  // default is empty — the model decides, we don't pre-censor directions.
  disabledDirections: Array<'UP' | 'DOWN'>;
  // Hours between full model retrains. 0 disables periodic retrain (only
  // online updates apply). Non-zero schedules trainBot() on interval so the
  // model stays in sync with changing market regimes.
  retrainIntervalHours: number;
  // Virtual starting pot used in shadow/replay mode. In live mode the bot
  // shares the copy-trading wallet balance instead.
  shadowStartingBalance: number;
  // Profitability band on |market_momentum|. Bets outside [min,max] are skipped.
  // Set to null to disable. Per-symbol because BTC and SOL have *opposite*
  // sweet spots (BTC: medium momentum; SOL: strong momentum).
  momentumBand: { min: number; max: number } | null;
  // Boost bet size when (direction, momentum) hits the symbol's profitable
  // regime. SOL's profitable regime is DOWN with strong momentum; BTC has no
  // such asymmetry. Set to null to disable.
  directionMomentumBoost: {
    boostDirection: 'UP' | 'DOWN';
    minMomentum: number;
    factor: number;
  } | null;
}

export const DEFAULT_BTC_CONFIG: BtcBotConfig = {
  enabled: false,
  timeframeMinutes: 5,
  mode: 'shadow',
  maxBetUSD: 20,
  maxBetPercentOfBalance: 0.10,
  // Raised 0.52 → 0.55 after 14-day analysis: band 0.52-0.55 was breakeven
  // (BTC DOWN -$7 / 35 bets, SOL DOWN -$9 / 47 bets). Band 0.55-0.58 is where
  // the edge lives (+$232 combined at 70-80% WR). Trade fewer, win more.
  minConfidence: 0.55,
  // Counter-intuitive but validated on our data: conf>0.58 lost money
  // (BTC −$95 across 23 bets) while 0.55–0.58 won (+$126 across 37 bets).
  // Very high confidence correlates with late-momentum that the market has
  // already priced in. Cap the upper band at 0.58 to skip those traps.
  // Set to ≥1 to disable.
  maxConfidence: 0.58,
  minBacktestWinRate: 0.48,
  // Removed 3-min cooldown: the 5-min boundary spacing already paces us.
  cooldownMinutes: 0,
  // Expanded 2000 → 5000 (~17 days of 5m candles). More samples → the
  // logistic fit sees more regime variety, especially asymmetric UP/DOWN
  // conditions that a short window would miss.
  historicalCandles: 5000,
  disabledDirections: [],
  retrainIntervalHours: 12,
  shadowStartingBalance: 200,
  momentumBand: null,
  directionMomentumBoost: null,
};

// P(UP) thresholds for the logistic model: any lean past 50/50 triggers a bet,
// and conviction sizing (below) scales the stake by how far from the fence we are.
const MODEL_UP_THRESHOLD = 0.5001;
const MODEL_DOWN_THRESHOLD = 0.4999;
const ONLINE_UPDATE_LR = 0.02;

// Minimum edge (model probability - market probability) required to place a bet.
// Lowered 0.05 → 0.02: real shadow data showed the model had legitimate edge on
// borderline-confidence bets that the old 0.05 floor rejected. The adaptive
// function still widens the gate in volatile markets.
const BASE_MIN_MARKET_EDGE = 0.02;
const MIN_EDGE_FLOOR = 0.015;
const MIN_EDGE_CEIL = 0.05;

// Loss-streak circuit breaker — relaxed from 3→5 losses and 30→10 min. The old
// 3-loss / 30-min window had the bot sitting out major parts of the day after
// any short rough patch, which is exactly when the model starts improving.
const LOSS_STREAK_THRESHOLD = 5;
const LOSS_STREAK_COOLDOWN_MIN = 10;

// In-memory rolling buffer of live WS ticks per outcome token. 5-min Polymarket
// markets rarely have enough CLOB /prices-history data to compute real stats
// (we saw 24/28 bets with momentum=0 because the endpoint returned empty). The
// buffer lets us derive live stddev/momentum/mean from ticks we already stream.
const LIVE_ODDS_BUFFER_SIZE = 40;
const LIVE_ODDS_MIN_SAMPLES_FOR_STATS = 5;

function adaptiveMinEdge(stddev: number | undefined): number {
  if (stddev === undefined || !Number.isFinite(stddev)) return BASE_MIN_MARKET_EDGE;
  const raw = BASE_MIN_MARKET_EDGE - 0.5 * stddev;
  return Math.max(MIN_EDGE_FLOOR, Math.min(MIN_EDGE_CEIL, raw));
}

export interface ModelStats {
  trainedCount: number;
  loss: number | null;
  lastPUp: number | null;
  lastUpdatedAt: string | null;
}

export interface CurrentMarketInfo {
  slug: string;
  question: string;
  upTokenId: string;
  downTokenId: string;
  upPrice: number;
  downPrice: number;
  resolveAt: string | null;
}

export interface LastMarketStats {
  direction: 'UP' | 'DOWN';
  modelConfidence: number;
  marketProb: number;
  edge: number;
  effectiveMinEdge: number;
  momentum: number;
  stddev: number;
  samples: number;
  takenAt: string;
  betPlaced: boolean;
  skipReason: string | null;
}

export interface BtcBotStatus {
  symbol: MomentumSymbol;
  enabled: boolean;
  timeframeMinutes: Timeframe;
  mode: BotMode;
  lastEvaluationAt: string | null;
  lastSignal: Signal | null;
  lastBacktest: BacktestResult | null;
  lastError: string | null;
  currentBtcPrice: number | null;
  openBets: BtcBet[];
  summary: { totalBets: number; wins: number; losses: number; totalPnL: number; openCount: number };
  cooldownUntil: string | null;
  model: ModelStats;
  currentMarket: CurrentMarketInfo | null;
  lastMarketStats: LastMarketStats | null;
  balance: {
    available: number;
    startingBalance: number;
    openExposureUSD: number;
    realizedPnL: number;
    isSeparatePot: boolean;
  };
}

export interface BtcLiveTick {
  btcPrice: number | null;
  btc24hChangePct: number | null;
  upPrice: number | null;
  downPrice: number | null;
  upAt: number | null;
  downAt: number | null;
  marketSlug: string | null;
  at: number;
}

export type FeatureSet = 'enriched' | 'legacy';

export interface MomentumBotOptions {
  symbol: MomentumSymbol;
  binanceSymbol: string;   // 'BTCUSDT' | 'SOLUSDT' | …
  slugPrefix: string;      // 'btc-updown-5m' | 'sol-updown-5m'
  searchQuery: string;     // 'bitcoin up or down' | 'solana up or down'
  defaults?: Partial<BtcBotConfig>;
  // 'enriched' (default): 15-dim features incl. 15m EMA spread, 15m return,
  //   marketProb−0.5. Used by BTC where the v3 retrain is justified.
  // 'legacy': 12-dim features (no 15m, no marketProb). Preserves SOL's
  //   accumulated online weights so its v2 snapshot keeps loading cleanly.
  featureSet?: FeatureSet;
}

export interface MomentumBotInstance {
  symbol: MomentumSymbol;
  trainBot(): Promise<BacktestResult>;
  enable(getBalance: () => number): Promise<void>;
  disable(): void;
  setMode(mode: BotMode): void;
  setTimeframe(tf: Timeframe, getBalance: () => number): Promise<void>;
  getStatus(): BtcBotStatus;
  getCandles(): Candle[];
  getLiveTick(): BtcLiveTick;
  getRecentBets(limit?: number): BtcBet[];
  getEffectiveBalance(sharedBalance: number): number;
  setShadowStartingBalance(amount: number): void;
}

interface RuntimeState {
  cfg: BtcBotConfig;
  timer: NodeJS.Timeout | null;
  candles: Candle[];
  lastBacktest: BacktestResult | null;
  lastSignal: Signal | null;
  lastEvaluationAt: string | null;
  lastError: string | null;
  currentBtcPrice: number | null;
  btc24hChangePct: number | null;
  cooldownUntil: number | null;
  consecutiveLosses: number;
  lossStreakCooldownUntil: number | null;
  ws: MarketWsClient | null;
  wsSubscribedAssetIds: Set<string>;
  liveOddsByAssetId: Map<string, { price: number; at: number }>;
  liveOddsBufferByAssetId: Map<string, Array<{ p: number; at: number }>>;
  model: OnlineLogisticModel | null;
  modelLoss: number | null;
  modelLastPUp: number | null;
  modelLastUpdatedAt: string | null;
  // Stashed feature vectors keyed by bet id, used for online update at resolve time.
  featuresByBetId: Map<string, number[]>;
  currentMarket: CurrentMarketInfo | null;
  lastMarketStats: LastMarketStats | null;
  binanceWs: BinanceWsClient | null;
  marketWatcherTimer: NodeJS.Timeout | null;
  retrainTimer: NodeJS.Timeout | null;
}

function tfToInterval(tf: Timeframe): BinanceInterval {
  return tf === 5 ? '5m' : '15m';
}

interface BullpenBuyResult {
  txHash: string;
  price: number;
  amountUSD: number;
  status: string;
}

async function placeBullpenBuy(
  slug: string, tokenId: string, amountUSD: number,
): Promise<BullpenBuyResult> {
  const { stdout } = await pExec('bullpen', [
    'polymarket', 'buy',
    '--market', slug,
    '--token-id', tokenId,
    '--amount', String(amountUSD),
    '--output', 'json',
    '--non-interactive',
  ], { maxBuffer: 16 * 1024 * 1024 });
  const parsed = JSON.parse(stdout) as unknown;
  if (typeof parsed !== 'object' || parsed === null) throw new Error('bullpen buy: non-object result');
  return parsed as BullpenBuyResult;
}

/**
 * Factory for a per-symbol momentum bot. BTC is the default instance (see
 * `defaultBtcBot` below) and SOL is instantiated alongside in src/index.ts
 * when `solBot.enabled` is true in config. Each instance owns independent
 * state: candles, Binance WS, Polymarket WS subscriptions, model, and bets.
 * The only shared resource is the SQLite DB (bets are tagged with `symbol`).
 */
export function createMomentumBot(opts: MomentumBotOptions): MomentumBotInstance {
  const { symbol, binanceSymbol, slugPrefix, searchQuery } = opts;
  const log = createChildLogger(`${symbol.toLowerCase()}-bot`);
  const binance: BinanceFetcher = createBinanceFetcher(binanceSymbol);

  const featureSet: FeatureSet = opts.featureSet ?? 'enriched';
  const featureCount = featureSet === 'enriched' ? FEATURE_COUNT : FEATURE_COUNT_LEGACY;
  const modelVersion = featureSet === 'enriched' ? MODEL_VERSION : MODEL_VERSION_LEGACY;
  const extractFn = featureSet === 'enriched' ? extractFeatures : extractFeaturesLegacy;
  const buildTrainingFn = featureSet === 'enriched' ? buildTrainingSet : buildTrainingSetLegacy;

  const state: RuntimeState = {
    cfg: { ...DEFAULT_BTC_CONFIG, ...(opts.defaults ?? {}) },
    timer: null,
    candles: [],
    lastBacktest: null,
    lastSignal: null,
    lastEvaluationAt: null,
    lastError: null,
    currentBtcPrice: null,
    btc24hChangePct: null,
    cooldownUntil: null,
    consecutiveLosses: 0,
    lossStreakCooldownUntil: null,
    ws: null,
    wsSubscribedAssetIds: new Set(),
    liveOddsByAssetId: new Map(),
    liveOddsBufferByAssetId: new Map(),
    model: null,
    modelLoss: null,
    modelLastPUp: null,
    modelLastUpdatedAt: null,
    featuresByBetId: new Map(),
    currentMarket: null,
    lastMarketStats: null,
    binanceWs: null,
    marketWatcherTimer: null,
    retrainTimer: null,
  };

  function getEffectiveBalance(sharedBalance: number): number {
    // sharedBalance > 0 means the caller already allocated a real-wallet slice
    // (LIVE mode OR shadow-live-mirror in index.ts). Subtract this bot's own
    // open exposure so concurrent in-flight bets don't double-spend.
    // sharedBalance === 0 means plain shadow → use the virtual pot.
    if (sharedBalance > 0) {
      const db = getDb();
      const openExposure = BtcBetRepo.openExposureUSD(db, symbol);
      return Math.max(0, sharedBalance - openExposure);
    }
    const db = getDb();
    const summary = BtcBetRepo.summary(db, symbol);
    const openExposure = BtcBetRepo.openExposureUSD(db, symbol);
    return state.cfg.shadowStartingBalance + summary.totalPnL - openExposure;
  }

  function setShadowStartingBalance(amount: number): void {
    if (amount > 0) state.cfg.shadowStartingBalance = amount;
  }

  function ensureBinanceWs(): BinanceWsClient {
    if (state.binanceWs) return state.binanceWs;
    const ws = new BinanceWsClient(binanceSymbol);
    ws.on('tick', (t) => {
      state.currentBtcPrice = t.price;
      state.btc24hChangePct = t.changePct;
    });
    ws.connect();
    state.binanceWs = ws;
    return ws;
  }

  async function refreshCurrentMarketSubscription(): Promise<void> {
    if (state.cfg.timeframeMinutes !== 5) return;
    try {
      const boundary = nextFiveMinBoundary();
      const mkt = await findFiveMinMarket(boundary, slugPrefix);
      if (!mkt) return;
      state.currentMarket = toCurrentMarketInfo(mkt);
      const ws = ensureWs();
      const toSub = [mkt.upTokenId, mkt.downTokenId].filter((id) => !state.wsSubscribedAssetIds.has(id));
      if (toSub.length > 0) {
        ws.subscribe(toSub);
        for (const id of toSub) state.wsSubscribedAssetIds.add(id);
      }
    } catch {
      // silent — this is a best-effort background refresh
    }
  }

  function toCurrentMarketInfo(mkt: BtcMarket): CurrentMarketInfo {
    return {
      slug: mkt.slug,
      question: mkt.question,
      upTokenId: mkt.upTokenId,
      downTokenId: mkt.downTokenId,
      upPrice: mkt.upPrice,
      downPrice: mkt.downPrice,
      resolveAt: mkt.resolveAt ? new Date(mkt.resolveAt).toISOString() : null,
    };
  }

  function ensureModelLoaded(): OnlineLogisticModel {
    if (state.model) return state.model;
    const snap = BtcModelRepo.load(getDb(), symbol);
    if (snap && snap.weights.length === featureCount && snap.version === modelVersion) {
      state.model = OnlineLogisticModel.fromSnapshot(snap, modelVersion);
      log.info({ trainedCount: snap.trainedCount, version: snap.version, featureSet }, `${symbol} model loaded from SQLite`);
    } else {
      if (snap) {
        log.warn(
          { snapVersion: snap.version, codeVersion: modelVersion, snapDims: snap.weights.length, codeDims: featureCount, featureSet },
          `${symbol} stale model snapshot ignored — will retrain on next trainBot()`,
        );
      }
      state.model = new OnlineLogisticModel(undefined, undefined, undefined, { featureCount, version: modelVersion });
      log.info({ featureSet, featureCount }, `${symbol} model initialized fresh (no prior snapshot)`);
    }
    return state.model;
  }

  function persistModel(): void {
    if (!state.model) return;
    BtcModelRepo.save(getDb(), state.model.toSnapshot(), symbol);
    state.modelLastUpdatedAt = new Date().toISOString();
  }

  function pushLiveOdds(assetId: string, price: number): void {
    const now = Date.now();
    state.liveOddsByAssetId.set(assetId, { price, at: now });
    let buf = state.liveOddsBufferByAssetId.get(assetId);
    if (!buf) {
      buf = [];
      state.liveOddsBufferByAssetId.set(assetId, buf);
    }
    const last = buf[buf.length - 1];
    if (last && last.p === price && now - last.at < 500) return;
    buf.push({ p: price, at: now });
    if (buf.length > LIVE_ODDS_BUFFER_SIZE) buf.shift();
  }

  function ensureWs(): MarketWsClient {
    if (state.ws) return state.ws;
    const ws = new MarketWsClient();
    ws.on('price_change', (e) => { pushLiveOdds(e.assetId, e.price); });
    ws.on('last_trade_price', (e) => { pushLiveOdds(e.assetId, e.price); });
    ws.connect();
    state.ws = ws;
    return ws;
  }

  function getLiveOdds(assetId: string, maxAgeMs = 15_000): number | null {
    const entry = state.liveOddsByAssetId.get(assetId);
    if (!entry) return null;
    if (Date.now() - entry.at > maxAgeMs) return null;
    return entry.price;
  }

  function statsFromLiveBuffer(assetId: string): PriceHistoryStats | null {
    const buf = state.liveOddsBufferByAssetId.get(assetId);
    if (!buf || buf.length < LIVE_ODDS_MIN_SAMPLES_FOR_STATS) return null;
    const prices = buf.map((x) => x.p);
    const last = prices[prices.length - 1]!;
    const first = prices[0]!;
    const mean = prices.reduce((s, v) => s + v, 0) / prices.length;
    const variance = prices.reduce((s, v) => s + (v - mean) * (v - mean), 0) / prices.length;
    return {
      last,
      mean,
      stddev: Math.sqrt(variance),
      momentum: (last - first) / Math.max(first, 0.01),
      samples: prices.length,
    };
  }

  async function trainBot(): Promise<BacktestResult> {
    const interval = tfToInterval(state.cfg.timeframeMinutes);
    log.info({ interval, count: state.cfg.historicalCandles }, `Training ${symbol} bot on historical data`);
    state.candles = await binance.fetchHistorical(interval, state.cfg.historicalCandles);
    state.lastBacktest = backtest(state.candles, 1);
    log.info({
      winRate: state.lastBacktest.winRate.toFixed(3),
      signals: state.lastBacktest.totalSignals,
      avgReturn: state.lastBacktest.avgReturnPct.toFixed(4),
    }, 'Rule-based backtest complete');

    const model = ensureModelLoaded();
    const samples = buildTrainingFn(state.candles, 1);
    if (samples.length > 0) {
      const lossBefore = model.loss(samples);
      model.trainBatch(samples, 20);
      const lossAfter = model.loss(samples);
      state.modelLoss = lossAfter;
      persistModel();
      log.info({
        samples: samples.length,
        lossBefore: lossBefore.toFixed(4),
        lossAfter: lossAfter.toFixed(4),
        trainedCount: model.trainedCount,
      }, 'Logistic model trained');
    } else {
      log.warn('No training samples produced — skipping model fit');
    }

    return state.lastBacktest;
  }

  async function computeBetSize(
    balance: number,
    confidence: number,
    direction: 'UP' | 'DOWN',
    momentum: number,
  ): Promise<number> {
    const byBalance = balance * state.cfg.maxBetPercentOfBalance;
    const base = Math.min(state.cfg.maxBetUSD, byBalance);
    // 0.50 → 0.5x, 0.70 → 1.2x, 0.80+ → 1.6x — hard cap at 1.6x.
    const conviction = Math.max(0, Math.min(0.5, confidence - 0.5));
    let multiplier = Math.max(0.5, Math.min(1.6, 0.5 + conviction * 2.2));

    // Per-symbol direction × momentum boost. Data: SOL DOWN +$142 (122 bets) vs
    // SOL UP −$19 (25); SOL strong-momentum (>=0.02) +$116 (77). BTC has no
    // direction skew worth boosting. The boosts only apply when configured.
    if (state.cfg.directionMomentumBoost) {
      const { boostDirection, minMomentum, factor } = state.cfg.directionMomentumBoost;
      if (direction === boostDirection && Math.abs(momentum) >= minMomentum) {
        multiplier *= factor;
      }
    }

    return Math.max(1, base * multiplier);
  }

  interface EvalDecision {
    direction: 'UP' | 'DOWN';
    confidence: number;
    rationale: string[];
    featureVector: number[] | null;
  }

  function decideFromModel(candles: Candle[]): EvalDecision | null {
    const model = ensureModelLoaded();
    if (model.trainedCount === 0) return null;
    const fv = extractFn(candles, candles.length - 1);
    if (!fv) return null;

    const pUp = model.predict(fv.vector);
    state.modelLastPUp = pUp;

    if (pUp > MODEL_UP_THRESHOLD) {
      return {
        direction: 'UP',
        confidence: pUp,
        rationale: [`model P(UP)=${pUp.toFixed(3)}`, `RSI=${fv.meta.rsi14?.toFixed(1) ?? 'na'}`],
        featureVector: fv.vector,
      };
    }
    if (pUp < MODEL_DOWN_THRESHOLD) {
      return {
        direction: 'DOWN',
        confidence: 1 - pUp,
        rationale: [`model P(UP)=${pUp.toFixed(3)}`, `RSI=${fv.meta.rsi14?.toFixed(1) ?? 'na'}`],
        featureVector: fv.vector,
      };
    }
    return null;
  }

  async function resolveMarketForDecision(decision: EvalDecision): Promise<BtcMarket | null> {
    if (state.cfg.timeframeMinutes === 5) {
      const boundary = nextFiveMinBoundary();
      const mkt = await findFiveMinMarket(boundary, slugPrefix);
      if (mkt) return mkt;
      log.info({ boundary }, '5-min slug not yet listed — falling back to hourly search');
    }
    const markets = await findHourlyMarkets(10, searchQuery);
    return pickBestMarket(markets, decision.direction);
  }

  async function evaluateAndBet(getBalance: () => number): Promise<void> {
    state.lastEvaluationAt = new Date().toISOString();
    state.lastError = null;

    try {
      const interval = tfToInterval(state.cfg.timeframeMinutes);
      const fresh = await binance.fetchHistorical(interval, 200);
      state.candles = fresh;
      state.currentBtcPrice = fresh[fresh.length - 1]?.close ?? null;

      const signal = generateSignal(fresh);
      state.lastSignal = signal;

      let decision: EvalDecision | null = null;
      if (state.cfg.timeframeMinutes === 5) {
        decision = decideFromModel(fresh);
      }
      if (!decision) {
        if (signal.direction === 'NEUTRAL') return;
        decision = {
          direction: signal.direction,
          confidence: signal.confidence,
          rationale: signal.rationale,
          featureVector: null,
        };
      }

      log.info({
        direction: decision.direction,
        confidence: decision.confidence.toFixed(3),
        price: state.currentBtcPrice,
        source: decision.featureVector ? 'model' : 'rules',
      }, `${symbol} evaluation`);

      if (decision.confidence < state.cfg.minConfidence) {
        log.info({ conf: decision.confidence, min: state.cfg.minConfidence }, 'Confidence below threshold — skip');
        return;
      }
      if (decision.confidence > state.cfg.maxConfidence) {
        log.info(
          { conf: decision.confidence, max: state.cfg.maxConfidence },
          'Confidence above ceiling — skip (late-momentum trap)',
        );
        return;
      }
      if (state.cfg.disabledDirections.includes(decision.direction)) {
        log.info(
          { direction: decision.direction, disabled: state.cfg.disabledDirections },
          'Direction disabled for this symbol — skip',
        );
        return;
      }
      if (!decision.featureVector && (state.lastBacktest?.winRate ?? 0) < state.cfg.minBacktestWinRate) {
        log.info({ wr: state.lastBacktest?.winRate, min: state.cfg.minBacktestWinRate }, 'Backtest win rate too low — skip');
        return;
      }
      const now = Date.now();
      if (state.cooldownUntil !== null && now < state.cooldownUntil) {
        log.info({ remainingMs: state.cooldownUntil - now }, 'In cooldown — skip');
        return;
      }
      if (state.lossStreakCooldownUntil !== null && now < state.lossStreakCooldownUntil) {
        log.info(
          { remainingMs: state.lossStreakCooldownUntil - now, losses: state.consecutiveLosses },
          'In loss-streak cooldown — skip',
        );
        return;
      }

      const pick = await resolveMarketForDecision(decision);
      if (!pick) {
        log.info('No suitable market found — skip');
        return;
      }
      state.currentMarket = toCurrentMarketInfo(pick);

      const ws = ensureWs();
      const toSub = [pick.upTokenId, pick.downTokenId].filter((id) => !state.wsSubscribedAssetIds.has(id));
      if (toSub.length > 0) {
        ws.subscribe(toSub);
        for (const id of toSub) state.wsSubscribedAssetIds.add(id);
      }

      const balance = getBalance();
      const tokenId = decision.direction === 'UP' ? pick.upTokenId : pick.downTokenId;

      const restPrice = decision.direction === 'UP' ? pick.upPrice : pick.downPrice;
      const livePrice = getLiveOdds(tokenId);
      const entryPrice = livePrice ?? restPrice;

      if (entryPrice >= 0.80) {
        log.info({ entryPrice }, 'Live odds too expensive — skip');
        return;
      }

      // Prefer live WS buffer; fall back to CLOB max-interval; fall back to entryPrice.
      let stats: PriceHistoryStats | null = statsFromLiveBuffer(tokenId);
      let statsSource: 'live' | 'clob' | 'none' = stats ? 'live' : 'none';
      if (!stats) {
        const history = await fetchPricesHistory(tokenId, 'max', 1);
        stats = summarizeHistory(history);
        if (stats) statsSource = 'clob';
      }
      const marketProb = stats?.last ?? entryPrice;
      const effectiveMinEdge = adaptiveMinEdge(stats?.stddev);

      // Enriched-only: re-extract features now that we know marketProb. Feature 14
      // (marketProb−0.5) is non-zero only here, not at training time. Re-predict
      // so the final confidence reflects the model's view *given* the book's
      // price, and the vector we store for online-update at resolve time matches
      // the one the prediction was actually made on. Legacy bots (SOL) skip this
      // since their feature vector doesn't include marketProb.
      if (featureSet === 'enriched' && decision.featureVector && state.model) {
        const fvWithMarket = extractFeatures(state.candles, state.candles.length - 1, marketProb);
        if (fvWithMarket) {
          const pUpAdjusted = state.model.predict(fvWithMarket.vector);
          decision.featureVector = fvWithMarket.vector;
          decision.confidence = decision.direction === 'UP' ? pUpAdjusted : 1 - pUpAdjusted;
          state.modelLastPUp = pUpAdjusted;
        }

        // Re-apply confidence bounds — once weight 14 is non-zero (post online
        // learning), the marketProb-aware re-prediction can push us outside the
        // [min,max] band. Only relevant for enriched.
        if (decision.confidence < state.cfg.minConfidence || decision.confidence > state.cfg.maxConfidence) {
          log.info(
            { adjustedConf: decision.confidence.toFixed(3), min: state.cfg.minConfidence, max: state.cfg.maxConfidence },
            'Adjusted confidence (with marketProb) outside [min,max] band — skip',
          );
          return;
        }
      }

      const edge = decision.confidence - marketProb;

      if (stats) {
        log.info(
          {
            direction: decision.direction,
            modelConf: decision.confidence.toFixed(3),
            marketProb: marketProb.toFixed(3),
            edge: edge.toFixed(3),
            minEdge: effectiveMinEdge.toFixed(3),
            marketMomentum: stats.momentum.toFixed(3),
            marketStddev: stats.stddev.toFixed(3),
            samples: stats.samples,
            source: statsSource,
          },
          '[edge] market probability snapshot',
        );
      }

      state.lastMarketStats = {
        direction: decision.direction,
        modelConfidence: decision.confidence,
        marketProb,
        edge,
        effectiveMinEdge,
        momentum: stats?.momentum ?? 0,
        stddev: stats?.stddev ?? 0,
        samples: stats?.samples ?? 0,
        takenAt: new Date().toISOString(),
        betPlaced: false,
        skipReason: null,
      };

      if (edge < effectiveMinEdge) {
        state.lastMarketStats.skipReason = 'edge_below_threshold';
        log.info(
          { edge: edge.toFixed(3), min: effectiveMinEdge.toFixed(3) },
          '[edge] model confidence ≤ market probability + adaptive margin — skip',
        );
        return;
      }

      // Per-symbol momentum band filter — data showed BTC loses on |momentum|<0.005
      // (flat) and |momentum|>0.02 (strong, late entry). Sweet spot is 0.005-0.02.
      // SOL is the opposite: it wins on |momentum|>=0.02 (strong DOWN especially)
      // and loses on the medium band. Each symbol carries its own band; if no band
      // is configured, the filter is skipped entirely.
      if (state.cfg.momentumBand && stats) {
        const absMom = Math.abs(stats.momentum);
        const { min: bandMin, max: bandMax } = state.cfg.momentumBand;
        if (absMom < bandMin || absMom > bandMax) {
          state.lastMarketStats.skipReason = 'momentum_outside_band';
          log.info(
            { momentum: stats.momentum.toFixed(4), band: `[${bandMin},${bandMax}]` },
            `${symbol} momentum outside profitable band — skip`,
          );
          return;
        }
      }

      // Size the bet now that we know momentum (which feeds the direction-momentum
      // boost on SOL). Moved here from earlier in the flow.
      const amount = await computeBetSize(
        balance,
        decision.confidence,
        decision.direction,
        stats?.momentum ?? 0,
      );

      let finalPrice = entryPrice;
      let txHash: string | null = null;

      if (state.cfg.mode === 'live') {
        const result = await placeBullpenBuy(pick.slug, tokenId, amount);
        finalPrice = result.price;
        txHash = result.txHash;
      } else {
        log.info({ slug: pick.slug, direction: decision.direction, amount, entryPrice }, `SHADOW ${symbol} bet`);
      }

      const bet: BtcBet = {
        id: randomUUID(),
        mode: state.cfg.mode,
        symbol,
        marketSlug: pick.slug,
        outcomeTokenId: tokenId,
        direction: decision.direction,
        amountUSD: amount,
        entryPrice: finalPrice,
        btcPriceAtEntry: state.currentBtcPrice ?? 0,
        resolveAt: pick.resolveAt ? new Date(pick.resolveAt).toISOString() : null,
        signalConfidence: decision.confidence,
        signalRationale: decision.rationale.join('; '),
        timeframeMinutes: state.cfg.timeframeMinutes,
        status: 'open',
        pnlUSD: null,
        closedAt: null,
        exitPrice: null,
        btcPriceAtExit: null,
        createdAt: new Date().toISOString(),
        marketProbAtEntry: stats?.last ?? null,
        marketMomentum: stats?.momentum ?? null,
        marketStddev: stats?.stddev ?? null,
      };
      BtcBetRepo.insert(getDb(), bet);
      if (state.lastMarketStats) state.lastMarketStats.betPlaced = true;

      if (decision.featureVector) {
        state.featuresByBetId.set(bet.id, decision.featureVector);
      }

      log.info({ betId: bet.id, txHash }, `${symbol} bet recorded`);
      state.cooldownUntil = Date.now() + state.cfg.cooldownMinutes * 60_000;
    } catch (err) {
      state.lastError = err instanceof Error ? err.message : String(err);
      log.error({ err: state.lastError }, `${symbol} evaluation failed`);
    }
  }

  async function resolveOpenBets(): Promise<void> {
    const db = getDb();
    const open = BtcBetRepo.listOpen(db, symbol);
    const now = Date.now();
    for (const bet of open) {
      if (!bet.resolveAt) continue;
      const rt = Date.parse(bet.resolveAt);
      if (!Number.isFinite(rt)) continue;
      if (now < rt + 30_000) continue;

      try {
        const priceNow = await binance.fetchCurrentPrice();
        const wentUp = priceNow > bet.btcPriceAtEntry;
        const won =
          (bet.direction === 'UP' && wentUp) ||
          (bet.direction === 'DOWN' && !wentUp);
        const payoutPerShare = won ? 1 : 0;
        const shares = bet.amountUSD / Math.max(bet.entryPrice, 0.001);
        const pnl = shares * (payoutPerShare - bet.entryPrice);
        BtcBetRepo.close(db, bet.id, won ? 'won' : 'lost', pnl, payoutPerShare, priceNow);
        log.info({ betId: bet.id, won, pnl: pnl.toFixed(2) }, `${symbol} bet resolved`);

        if (won) {
          state.consecutiveLosses = 0;
        } else {
          state.consecutiveLosses += 1;
          if (state.consecutiveLosses >= LOSS_STREAK_THRESHOLD) {
            state.lossStreakCooldownUntil = Date.now() + LOSS_STREAK_COOLDOWN_MIN * 60_000;
            log.warn(
              { losses: state.consecutiveLosses, cooldownMin: LOSS_STREAK_COOLDOWN_MIN },
              `${LOSS_STREAK_THRESHOLD}+ losses in a row — ${symbol} bot in ${LOSS_STREAK_COOLDOWN_MIN}min loss-streak cooldown`,
            );
            state.consecutiveLosses = 0;
          }
        }

        const features = state.featuresByBetId.get(bet.id);
        if (features && state.model) {
          const label: 0 | 1 = wentUp ? 1 : 0;
          state.model.update(features, label, ONLINE_UPDATE_LR);
          persistModel();
          state.featuresByBetId.delete(bet.id);
          log.debug({ betId: bet.id, label, trained: state.model.trainedCount }, 'Model online update');
        }
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err), betId: bet.id }, 'Failed to resolve bet');
      }
    }
  }

  function startLoop(getBalance: () => number): void {
    if (state.timer) return;
    if (!state.cfg.enabled) {
      log.info(`${symbol} bot not enabled — skipping start`);
      return;
    }
    log.info({ tf: state.cfg.timeframeMinutes }, `Starting ${symbol} bot loop`);
    const tick = (): void => {
      void (async (): Promise<void> => {
        await resolveOpenBets();
        await evaluateAndBet(getBalance);
      })();
    };
    tick();
    state.timer = setInterval(tick, state.cfg.timeframeMinutes * 60_000);
  }

  function stopLoop(): void {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
      log.info(`${symbol} bot stopped`);
    }
  }

  async function setTimeframe(tf: Timeframe, getBalance: () => number): Promise<void> {
    if (state.cfg.timeframeMinutes === tf) return;
    log.info({ from: state.cfg.timeframeMinutes, to: tf }, `Switching ${symbol} timeframe`);
    state.cfg.timeframeMinutes = tf;
    state.model = new OnlineLogisticModel(undefined, undefined, undefined, { featureCount, version: modelVersion });
    state.modelLoss = null;
    state.modelLastPUp = null;
    stopLoop();
    await trainBot();
    if (state.cfg.enabled) startLoop(getBalance);
  }

  async function enable(getBalance: () => number): Promise<void> {
    state.cfg.enabled = true;
    ensureBinanceWs();
    if (state.candles.length === 0 || state.lastBacktest === null) {
      await trainBot();
    }
    startLoop(getBalance);

    if (!state.marketWatcherTimer) {
      void refreshCurrentMarketSubscription();
      state.marketWatcherTimer = setInterval(
        () => { void refreshCurrentMarketSubscription(); },
        10_000,
      );
    }

    if (!state.retrainTimer && state.cfg.retrainIntervalHours > 0) {
      const intervalMs = state.cfg.retrainIntervalHours * 3_600_000;
      state.retrainTimer = setInterval(() => {
        void (async (): Promise<void> => {
          try {
            log.info({ hours: state.cfg.retrainIntervalHours }, `Scheduled ${symbol} model retrain starting`);
            await trainBot();
            log.info({ trainedCount: state.model?.trainedCount }, `Scheduled ${symbol} model retrain complete`);
          } catch (err) {
            log.warn({ err: err instanceof Error ? err.message : String(err) }, `Scheduled ${symbol} retrain failed`);
          }
        })();
      }, intervalMs);
    }
  }

  function disable(): void {
    state.cfg.enabled = false;
    stopLoop();
    if (state.marketWatcherTimer) {
      clearInterval(state.marketWatcherTimer);
      state.marketWatcherTimer = null;
    }
    if (state.retrainTimer) {
      clearInterval(state.retrainTimer);
      state.retrainTimer = null;
    }
    if (state.binanceWs) {
      state.binanceWs.close();
      state.binanceWs = null;
    }
  }

  function setMode(mode: BotMode): void {
    state.cfg.mode = mode;
    log.info({ mode }, `${symbol} bot mode changed`);
  }

  function getStatus(): BtcBotStatus {
    const db = getDb();
    const summary = BtcBetRepo.summary(db, symbol);
    const openExposure = BtcBetRepo.openExposureUSD(db, symbol);
    const isSeparatePot = state.cfg.mode !== 'live';
    return {
      symbol,
      enabled: state.cfg.enabled,
      timeframeMinutes: state.cfg.timeframeMinutes,
      mode: state.cfg.mode,
      lastEvaluationAt: state.lastEvaluationAt,
      lastSignal: state.lastSignal,
      lastBacktest: state.lastBacktest,
      lastError: state.lastError,
      currentBtcPrice: state.currentBtcPrice,
      openBets: BtcBetRepo.listOpen(db, symbol),
      summary,
      cooldownUntil: state.cooldownUntil ? new Date(state.cooldownUntil).toISOString() : null,
      model: {
        trainedCount: state.model?.trainedCount ?? 0,
        loss: state.modelLoss,
        lastPUp: state.modelLastPUp,
        lastUpdatedAt: state.modelLastUpdatedAt,
      },
      currentMarket: state.currentMarket,
      lastMarketStats: state.lastMarketStats,
      balance: {
        available: isSeparatePot
          ? state.cfg.shadowStartingBalance + summary.totalPnL - openExposure
          : 0,
        startingBalance: isSeparatePot ? state.cfg.shadowStartingBalance : 0,
        openExposureUSD: openExposure,
        realizedPnL: summary.totalPnL,
        isSeparatePot,
      },
    };
  }

  function getCandles(): Candle[] {
    return state.candles;
  }

  function getLiveTick(): BtcLiveTick {
    const mkt = state.currentMarket;
    const upEntry = mkt ? state.liveOddsByAssetId.get(mkt.upTokenId) : undefined;
    const downEntry = mkt ? state.liveOddsByAssetId.get(mkt.downTokenId) : undefined;
    return {
      btcPrice: state.currentBtcPrice,
      btc24hChangePct: state.btc24hChangePct,
      upPrice: upEntry?.price ?? mkt?.upPrice ?? null,
      downPrice: downEntry?.price ?? mkt?.downPrice ?? null,
      upAt: upEntry?.at ?? null,
      downAt: downEntry?.at ?? null,
      marketSlug: mkt?.slug ?? null,
      at: Date.now(),
    };
  }

  function getRecentBets(limit = 50): BtcBet[] {
    return BtcBetRepo.listRecent(getDb(), limit, symbol);
  }

  return {
    symbol,
    trainBot,
    enable,
    disable,
    setMode,
    setTimeframe,
    getStatus,
    getCandles,
    getLiveTick,
    getRecentBets,
    getEffectiveBalance,
    setShadowStartingBalance,
  };
}

// ─── Default BTC instance (preserves the legacy module-level API) ───────────

const btcInstance = createMomentumBot({
  symbol: 'BTC',
  binanceSymbol: 'BTCUSDT',
  slugPrefix: 'btc-updown-5m',
  searchQuery: 'bitcoin up or down',
  featureSet: 'enriched',
  defaults: {
    // Reverted 0.65 → 0.60 after live data: confidence ≥0.59 lost −$77 (10 bets)
    // and ≥0.62 lost −$27 (1 bet). The "v3 model is most accurate above 0.58"
    // hypothesis didn't hold up out-of-sample. Cap tighter, retest later.
    maxConfidence: 0.60,
    // Profit-by-momentum-bucket: flat <0.005 lost −$54 (78 bets), strong >0.02
    // lost −$58 (31 bets), only the medium band 0.005–0.02 won +$40 (14 bets).
    // Skip the dead and overcrowded zones; trade only the sweet spot.
    momentumBand: { min: 0.005, max: 0.02 },
  },
});

export const trainBot = (): Promise<BacktestResult> => btcInstance.trainBot();
export const startBtcBot = (getBalance: () => number): void => {
  // enable(getBalance) handles starting the loop; this legacy name just kept
  // for backwards compat in src/index.ts callers that import it.
  void btcInstance.enable(getBalance);
};
export const stopBtcBot = (): void => btcInstance.disable();
export const setTimeframe = (tf: Timeframe, getBalance: () => number): Promise<void> =>
  btcInstance.setTimeframe(tf, getBalance);
export const enable = (getBalance: () => number): Promise<void> => btcInstance.enable(getBalance);
export const disable = (): void => btcInstance.disable();
export const setMode = (mode: BotMode): void => btcInstance.setMode(mode);
export const getStatus = (): BtcBotStatus => btcInstance.getStatus();
export const getCandles = (): Candle[] => btcInstance.getCandles();
export const getLiveTick = (): BtcLiveTick => btcInstance.getLiveTick();
export const getRecentBets = (limit?: number): BtcBet[] => btcInstance.getRecentBets(limit);
export const getEffectiveBalance = (sharedBalance: number): number =>
  btcInstance.getEffectiveBalance(sharedBalance);
export const setShadowStartingBalance = (amount: number): void =>
  btcInstance.setShadowStartingBalance(amount);
