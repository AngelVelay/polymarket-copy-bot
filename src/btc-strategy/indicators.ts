import type { Candle } from './binance-client';

export function sma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    out.push(i >= period - 1 ? sum / period : null);
  }
  return out;
}

export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  const k = 2 / (period + 1);
  let prev: number | null = null;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) { out.push(null); continue; }
    if (i === period - 1) {
      let s = 0;
      for (let j = 0; j < period; j++) s += values[j]!;
      prev = s / period;
      out.push(prev);
      continue;
    }
    prev = values[i]! * k + prev! * (1 - k);
    out.push(prev);
  }
  return out;
}

export function rsi(closes: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = [];
  let gainAvg = 0, lossAvg = 0;
  for (let i = 0; i < closes.length; i++) {
    if (i === 0) { out.push(null); continue; }
    const change = closes[i]! - closes[i - 1]!;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (i <= period) {
      gainAvg += gain / period;
      lossAvg += loss / period;
      out.push(i === period ? compute(gainAvg, lossAvg) : null);
      continue;
    }
    gainAvg = (gainAvg * (period - 1) + gain) / period;
    lossAvg = (lossAvg * (period - 1) + loss) / period;
    out.push(compute(gainAvg, lossAvg));
  }
  return out;

  function compute(g: number, l: number): number {
    if (l === 0) return 100;
    const rs = g / l;
    return 100 - 100 / (1 + rs);
  }
}

export function atr(candles: Candle[], period = 14): (number | null)[] {
  const trs: number[] = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (i === 0) { trs.push(c.high - c.low); continue; }
    const prevClose = candles[i - 1]!.close;
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose),
    );
    trs.push(tr);
  }
  return sma(trs, period);
}

export interface MacdPoint {
  macd: number | null;
  signal: number | null;
  hist: number | null;
}

export function macd(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9,
): MacdPoint[] {
  const fastE = ema(closes, fast);
  const slowE = ema(closes, slow);
  const macdLine: (number | null)[] = fastE.map((f, i) => {
    const s = slowE[i];
    return f !== null && s !== null ? f - s : null;
  });
  const filtered = macdLine.map((v) => (v === null ? 0 : v));
  const signalLine = ema(filtered, signalPeriod);

  return macdLine.map((m, i) => {
    const s = macdLine[i] === null ? null : signalLine[i];
    const hist = m !== null && s !== null ? m - s : null;
    return { macd: m, signal: s, hist };
  });
}

export interface IndicatorSnapshot {
  ema20: number | null;
  ema50: number | null;
  rsi14: number | null;
  atr14: number | null;
  macd: MacdPoint;
  price: number;
  priceChange1: number | null;
  priceChange3: number | null;
}

export function computeSnapshot(candles: Candle[]): IndicatorSnapshot {
  const closes = candles.map((c) => c.close);
  const n = closes.length;
  if (n === 0) throw new Error('computeSnapshot: no candles');

  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const r = rsi(closes, 14);
  const a = atr(candles, 14);
  const m = macd(closes);

  const last = n - 1;
  const price = closes[last]!;
  const priceChange1 = n >= 2 ? (price - closes[last - 1]!) / closes[last - 1]! : null;
  const priceChange3 = n >= 4 ? (price - closes[last - 3]!) / closes[last - 3]! : null;

  return {
    ema20: e20[last] ?? null,
    ema50: e50[last] ?? null,
    rsi14: r[last] ?? null,
    atr14: a[last] ?? null,
    macd: m[last] ?? { macd: null, signal: null, hist: null },
    price,
    priceChange1,
    priceChange3,
  };
}
