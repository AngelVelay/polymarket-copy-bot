import type { Candle } from './binance-client';
import { ema, rsi, macd, atr } from './indicators';

export const FEATURE_COUNT = 15;

// Minimum 5m candles needed: 50 × 3 = 150 to compute one EMA50 on aggregated 15m bars,
// plus a buffer for boundary alignment. 160 gives ≥50 complete 15m buckets in any case.
const MIN_5M_PREFIX = 160;

export interface FeatureMeta {
  price: number;
  rsi14: number | null;
  emaSpread: number | null;
  macdHist: number | null;
}

export interface FeatureVector {
  vector: number[];
  meta: FeatureMeta;
}

/**
 * Aggregates 5-minute candles into 15-minute candles aligned to wall-clock
 * boundaries (openTime % 15min == 0). Partial buckets at the start/end are
 * dropped so each output bar represents three completed 5m bars.
 */
function aggregateTo15m(candles: Candle[]): Candle[] {
  const FIFTEEN_MIN_MS = 15 * 60_000;
  const out: Candle[] = [];
  let bucket: Candle[] = [];
  let bucketStart: number | null = null;

  const flush = (): void => {
    if (bucket.length === 3 && bucketStart !== null) {
      const first = bucket[0]!;
      const last = bucket[2]!;
      out.push({
        openTime: bucketStart,
        open: first.open,
        high: Math.max(bucket[0]!.high, bucket[1]!.high, bucket[2]!.high),
        low: Math.min(bucket[0]!.low, bucket[1]!.low, bucket[2]!.low),
        close: last.close,
        volume: bucket[0]!.volume + bucket[1]!.volume + bucket[2]!.volume,
        closeTime: last.closeTime,
      });
    }
  };

  for (const c of candles) {
    const bs = Math.floor(c.openTime / FIFTEEN_MIN_MS) * FIFTEEN_MIN_MS;
    if (bucketStart === null) {
      bucketStart = bs;
      bucket = [c];
    } else if (bs === bucketStart) {
      bucket.push(c);
    } else {
      flush();
      bucketStart = bs;
      bucket = [c];
    }
  }
  flush();
  return out;
}

/**
 * Extracts a 15-dim feature vector from a candle series ending at endIdx (inclusive).
 * Returns null when the prefix is too short for indicators to be defined.
 *
 * `marketProbAtSignal` is the Polymarket implied probability of the bet's chosen
 * outcome at decision time. During training (when historical Polymarket prices
 * aren't available) pass null/undefined and feature 14 will be 0; the model's
 * weight on it then learns purely via online updates as bets resolve.
 *
 * Feature layout:
 *  0 — (RSI14 - 50) / 50                    ∈ [-1, 1]
 *  1 — (EMA20 - EMA50) / price              5m trend strength, scale-free
 *  2 — (price - EMA20) / price              distance from fast 5m MA
 *  3 — tanh(MACD_hist / price × 10_000)     5m scale-free momentum
 *  4 — 1-bar return (5m)                    (p[i]   - p[i-1]) / p[i-1]
 *  5 — 3-bar return (5m)                    (p[i]   - p[i-3]) / p[i-3]
 *  6 — 5-bar return (5m)                    (p[i]   - p[i-5]) / p[i-5]
 *  7 — volume ratio: vol[i] / avg(vol[i-19..i]) - 1
 *  8 — ATR14 / price                         normalized volatility
 *  9 — (high - low) / price of last bar      bar range (proxy for volatility spike)
 * 10 — ATR14 / ATR50 − 1                     volatility regime (expanding > 0, contracting < 0)
 * 11 — stddev(ret1, 20) / stddev(ret1, 60) − 1  realized-vol regime (short vs long window)
 * 12 — (EMA20_15m - EMA50_15m) / price       15m trend context (multi-timeframe)
 * 13 — 1-bar return on 15m series            recent 15m direction
 * 14 — marketProbAtSignal − 0.5              ∈ [-0.5, 0.5], 0 if no market price available
 */
export function extractFeatures(
  candles: Candle[],
  endIdx: number,
  marketProbAtSignal?: number | null,
): FeatureVector | null {
  if (endIdx < MIN_5M_PREFIX || endIdx >= candles.length) return null;

  const slice = candles.slice(0, endIdx + 1);
  const closes = slice.map((c) => c.close);
  const price = closes[endIdx]!;
  if (!Number.isFinite(price) || price <= 0) return null;

  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const r14 = rsi(closes, 14);
  const m = macd(closes);
  const a14 = atr(slice, 14);
  const a50 = atr(slice, 50);

  const rsiVal = r14[endIdx];
  const ema20Val = e20[endIdx];
  const ema50Val = e50[endIdx];
  const macdHist = m[endIdx]?.hist ?? null;
  const atrVal = a14[endIdx];
  const atr50Val = a50[endIdx];

  if (
    rsiVal === null || ema20Val === null || ema50Val === null ||
    macdHist === null || atrVal === null || atrVal === undefined ||
    atr50Val === null || atr50Val === undefined
  ) {
    return null;
  }

  const ret1 = (price - closes[endIdx - 1]!) / closes[endIdx - 1]!;
  const ret3 = (price - closes[endIdx - 3]!) / closes[endIdx - 3]!;
  const ret5 = (price - closes[endIdx - 5]!) / closes[endIdx - 5]!;

  let volSum = 0;
  const volWindow = 20;
  for (let j = endIdx - volWindow + 1; j <= endIdx; j++) volSum += candles[j]!.volume;
  const avgVol = volSum / volWindow;
  const volRatio = avgVol > 0 ? candles[endIdx]!.volume / avgVol - 1 : 0;

  const lastBar = candles[endIdx]!;
  const barRange = (lastBar.high - lastBar.low) / price;

  // Volatility regime: short-window ATR vs long-window ATR; realized vol short vs long.
  const atrRegime = atr50Val > 0 ? atrVal / atr50Val - 1 : 0;
  const stddev = (values: number[]): number => {
    if (values.length < 2) return 0;
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const sq = values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / values.length;
    return Math.sqrt(sq);
  };
  const rets1bar: number[] = [];
  for (let j = endIdx - 59; j <= endIdx; j++) {
    rets1bar.push((closes[j]! - closes[j - 1]!) / closes[j - 1]!);
  }
  const shortVol = stddev(rets1bar.slice(-20));
  const longVol = stddev(rets1bar);
  const volRegime = longVol > 0 ? shortVol / longVol - 1 : 0;

  // ── 15m multi-timeframe context ──────────────────────────────────────────
  const candles15m = aggregateTo15m(slice);
  if (candles15m.length < 51) return null;
  const closes15m = candles15m.map((c) => c.close);
  const e20_15m = ema(closes15m, 20);
  const e50_15m = ema(closes15m, 50);
  const last15 = closes15m.length - 1;
  const ema20_15mVal = e20_15m[last15];
  const ema50_15mVal = e50_15m[last15];
  if (ema20_15mVal === null || ema50_15mVal === null) return null;
  const close15mNow = closes15m[last15]!;
  const close15mPrev = closes15m[last15 - 1]!;
  if (!Number.isFinite(close15mPrev) || close15mPrev <= 0) return null;
  const ret15m = (close15mNow - close15mPrev) / close15mPrev;
  const emaSpread15m = (ema20_15mVal - ema50_15mVal) / price;

  // ── Market disagreement (decision-time only) ─────────────────────────────
  // Centered around 0.5 so a "fair" book gives 0 and the sign tells the model
  // whether the book already leans the bet's direction. Null at training time
  // (no historical Polymarket prices) → feature is 0; model learns this dim
  // purely from online updates after bets resolve.
  const mProbFeat =
    marketProbAtSignal != null && Number.isFinite(marketProbAtSignal)
      ? clamp(marketProbAtSignal - 0.5, -0.5, 0.5)
      : 0;

  const vector = [
    (rsiVal - 50) / 50,
    (ema20Val - ema50Val) / price,
    (price - ema20Val) / price,
    Math.tanh((macdHist / price) * 10_000),
    clamp(ret1, -0.1, 0.1),
    clamp(ret3, -0.1, 0.1),
    clamp(ret5, -0.1, 0.1),
    clamp(volRatio, -5, 5),
    atrVal / price,
    barRange,
    clamp(atrRegime, -2, 2),
    clamp(volRegime, -2, 2),
    clamp(emaSpread15m, -0.05, 0.05),
    clamp(ret15m, -0.05, 0.05),
    mProbFeat,
  ];

  if (vector.some((v) => !Number.isFinite(v))) return null;

  return {
    vector,
    meta: {
      price,
      rsi14: rsiVal,
      emaSpread: ema20Val - ema50Val,
      macdHist,
    },
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Builds labeled training samples from a candle series. Each sample's label
 * is 1 if the NEXT bar closes higher than the current bar, 0 otherwise.
 * horizonBars=1 matches the 5-min Polymarket up/down market resolution.
 */
export function buildTrainingSet(
  candles: Candle[],
  horizonBars = 1,
): Array<{ features: number[]; label: 0 | 1 }> {
  const out: Array<{ features: number[]; label: 0 | 1 }> = [];
  for (let i = MIN_5M_PREFIX; i < candles.length - horizonBars; i++) {
    const fv = extractFeatures(candles, i);
    if (!fv) continue;
    const entry = candles[i]!.close;
    const exit = candles[i + horizonBars]!.close;
    const label: 0 | 1 = exit > entry ? 1 : 0;
    out.push({ features: fv.vector, label });
  }
  return out;
}

// ─── Legacy 12-dim feature set ─────────────────────────────────────────────
// Preserved for SOL (which had online-trained weights against this layout). New
// bots should use the 15-dim `extractFeatures` above. Layout = features 0–11
// from the new vector (no 15m, no marketProb).

export const FEATURE_COUNT_LEGACY = 12;

const MIN_5M_PREFIX_LEGACY = 60;

export function extractFeaturesLegacy(candles: Candle[], endIdx: number): FeatureVector | null {
  if (endIdx < MIN_5M_PREFIX_LEGACY || endIdx >= candles.length) return null;

  const slice = candles.slice(0, endIdx + 1);
  const closes = slice.map((c) => c.close);
  const price = closes[endIdx]!;
  if (!Number.isFinite(price) || price <= 0) return null;

  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const r14 = rsi(closes, 14);
  const m = macd(closes);
  const a14 = atr(slice, 14);
  const a50 = atr(slice, 50);

  const rsiVal = r14[endIdx];
  const ema20Val = e20[endIdx];
  const ema50Val = e50[endIdx];
  const macdHist = m[endIdx]?.hist ?? null;
  const atrVal = a14[endIdx];
  const atr50Val = a50[endIdx];

  if (
    rsiVal === null || ema20Val === null || ema50Val === null ||
    macdHist === null || atrVal === null || atrVal === undefined ||
    atr50Val === null || atr50Val === undefined
  ) {
    return null;
  }

  const ret1 = (price - closes[endIdx - 1]!) / closes[endIdx - 1]!;
  const ret3 = (price - closes[endIdx - 3]!) / closes[endIdx - 3]!;
  const ret5 = (price - closes[endIdx - 5]!) / closes[endIdx - 5]!;

  let volSum = 0;
  const volWindow = 20;
  for (let j = endIdx - volWindow + 1; j <= endIdx; j++) volSum += candles[j]!.volume;
  const avgVol = volSum / volWindow;
  const volRatio = avgVol > 0 ? candles[endIdx]!.volume / avgVol - 1 : 0;

  const lastBar = candles[endIdx]!;
  const barRange = (lastBar.high - lastBar.low) / price;

  const atrRegime = atr50Val > 0 ? atrVal / atr50Val - 1 : 0;
  const stddev = (values: number[]): number => {
    if (values.length < 2) return 0;
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const sq = values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / values.length;
    return Math.sqrt(sq);
  };
  const rets1bar: number[] = [];
  for (let j = endIdx - 59; j <= endIdx; j++) {
    rets1bar.push((closes[j]! - closes[j - 1]!) / closes[j - 1]!);
  }
  const shortVol = stddev(rets1bar.slice(-20));
  const longVol = stddev(rets1bar);
  const volRegime = longVol > 0 ? shortVol / longVol - 1 : 0;

  const vector = [
    (rsiVal - 50) / 50,
    (ema20Val - ema50Val) / price,
    (price - ema20Val) / price,
    Math.tanh((macdHist / price) * 10_000),
    clamp(ret1, -0.1, 0.1),
    clamp(ret3, -0.1, 0.1),
    clamp(ret5, -0.1, 0.1),
    clamp(volRatio, -5, 5),
    atrVal / price,
    barRange,
    clamp(atrRegime, -2, 2),
    clamp(volRegime, -2, 2),
  ];

  if (vector.some((v) => !Number.isFinite(v))) return null;

  return {
    vector,
    meta: {
      price,
      rsi14: rsiVal,
      emaSpread: ema20Val - ema50Val,
      macdHist,
    },
  };
}

export function buildTrainingSetLegacy(
  candles: Candle[],
  horizonBars = 1,
): Array<{ features: number[]; label: 0 | 1 }> {
  const out: Array<{ features: number[]; label: 0 | 1 }> = [];
  for (let i = MIN_5M_PREFIX_LEGACY; i < candles.length - horizonBars; i++) {
    const fv = extractFeaturesLegacy(candles, i);
    if (!fv) continue;
    const entry = candles[i]!.close;
    const exit = candles[i + horizonBars]!.close;
    const label: 0 | 1 = exit > entry ? 1 : 0;
    out.push({ features: fv.vector, label });
  }
  return out;
}
