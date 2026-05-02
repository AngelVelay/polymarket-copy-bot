import type { Candle } from './binance-client';
import { computeSnapshot, ema, rsi, macd, atr, type IndicatorSnapshot } from './indicators';

export type Direction = 'UP' | 'DOWN' | 'NEUTRAL';

export interface Signal {
  direction: Direction;
  confidence: number;
  rationale: string[];
  snapshot: IndicatorSnapshot;
}

export function generateSignal(candles: Candle[]): Signal {
  const snap = computeSnapshot(candles);
  const rationale: string[] = [];
  let bullScore = 0;
  let bearScore = 0;

  const { ema20, ema50, rsi14, macd: m, priceChange1, priceChange3 } = snap;

  if (ema20 !== null && ema50 !== null) {
    if (ema20 > ema50) { bullScore += 2; rationale.push('EMA20 > EMA50 (trend up)'); }
    else if (ema20 < ema50) { bearScore += 2; rationale.push('EMA20 < EMA50 (trend down)'); }
  }

  if (snap.price > (ema20 ?? snap.price)) { bullScore += 1; rationale.push('price above EMA20'); }
  else if (snap.price < (ema20 ?? snap.price)) { bearScore += 1; rationale.push('price below EMA20'); }

  if (rsi14 !== null) {
    if (rsi14 < 30) { bullScore += 2; rationale.push(`RSI=${rsi14.toFixed(1)} oversold`); }
    else if (rsi14 > 70) { bearScore += 2; rationale.push(`RSI=${rsi14.toFixed(1)} overbought`); }
    else if (rsi14 > 55) { bullScore += 1; rationale.push(`RSI=${rsi14.toFixed(1)} bullish`); }
    else if (rsi14 < 45) { bearScore += 1; rationale.push(`RSI=${rsi14.toFixed(1)} bearish`); }
  }

  if (m.hist !== null) {
    if (m.hist > 0) { bullScore += 1; rationale.push('MACD hist > 0'); }
    else if (m.hist < 0) { bearScore += 1; rationale.push('MACD hist < 0'); }
  }

  if (priceChange3 !== null) {
    if (priceChange3 > 0.003) { bullScore += 1; rationale.push('3-bar momentum up'); }
    else if (priceChange3 < -0.003) { bearScore += 1; rationale.push('3-bar momentum down'); }
  }
  if (priceChange1 !== null) {
    if (priceChange1 > 0.002) bullScore += 1;
    else if (priceChange1 < -0.002) bearScore += 1;
  }

  const total = bullScore + bearScore;
  let direction: Direction = 'NEUTRAL';
  let confidence = 0;
  if (total > 0) {
    if (bullScore >= bearScore + 3) { direction = 'UP'; confidence = bullScore / (total + 1); }
    else if (bearScore >= bullScore + 3) { direction = 'DOWN'; confidence = bearScore / (total + 1); }
  }

  return { direction, confidence, rationale, snapshot: snap };
}

export interface BacktestResult {
  intervalMinutes: number;
  totalSignals: number;
  wins: number;
  losses: number;
  winRate: number;
  avgReturnPct: number;
  maxDrawdownPct: number;
  skipped: number;
}

export function backtest(candles: Candle[], horizonBars: number): BacktestResult {
  let wins = 0, losses = 0, skipped = 0;
  const returns: number[] = [];

  const closes = candles.map((c) => c.close);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const r14 = rsi(closes, 14);
  const a14 = atr(candles, 14);
  const m = macd(closes);

  for (let i = 50; i < candles.length - horizonBars; i++) {
    const slice = candles.slice(0, i + 1);
    const snap: IndicatorSnapshot = {
      ema20: e20[i] ?? null,
      ema50: e50[i] ?? null,
      rsi14: r14[i] ?? null,
      atr14: a14[i] ?? null,
      macd: m[i] ?? { macd: null, signal: null, hist: null },
      price: closes[i]!,
      priceChange1: i >= 1 ? (closes[i]! - closes[i - 1]!) / closes[i - 1]! : null,
      priceChange3: i >= 3 ? (closes[i]! - closes[i - 3]!) / closes[i - 3]! : null,
    };
    const sig = signalFromSnapshot(snap);

    if (sig.direction === 'NEUTRAL') { skipped++; continue; }

    const entry = closes[i]!;
    const exit = closes[i + horizonBars]!;
    const pct = (exit - entry) / entry;
    const win =
      (sig.direction === 'UP' && exit > entry) ||
      (sig.direction === 'DOWN' && exit < entry);
    if (win) wins++; else losses++;
    returns.push(sig.direction === 'UP' ? pct : -pct);
    void slice;
  }

  const total = wins + losses;
  const winRate = total > 0 ? wins / total : 0;
  const avgReturnPct = returns.length > 0 ? returns.reduce((s, v) => s + v, 0) / returns.length : 0;

  let peak = 0, equity = 0, maxDd = 0;
  for (const r of returns) {
    equity += r;
    peak = Math.max(peak, equity);
    maxDd = Math.min(maxDd, equity - peak);
  }

  const intervalMinutes = candles.length >= 2
    ? Math.round((candles[1]!.openTime - candles[0]!.openTime) / 60_000)
    : 15;

  return {
    intervalMinutes,
    totalSignals: total,
    wins, losses, winRate, avgReturnPct,
    maxDrawdownPct: Math.abs(maxDd),
    skipped,
  };
}

function signalFromSnapshot(snap: IndicatorSnapshot): { direction: Direction } {
  let bull = 0, bear = 0;
  const { ema20, ema50, rsi14, macd: m, priceChange1, priceChange3, price } = snap;

  if (ema20 !== null && ema50 !== null) {
    if (ema20 > ema50) bull += 2; else if (ema20 < ema50) bear += 2;
  }
  if (ema20 !== null) {
    if (price > ema20) bull += 1; else if (price < ema20) bear += 1;
  }
  if (rsi14 !== null) {
    if (rsi14 < 30) bull += 2;
    else if (rsi14 > 70) bear += 2;
    else if (rsi14 > 55) bull += 1;
    else if (rsi14 < 45) bear += 1;
  }
  if (m.hist !== null) {
    if (m.hist > 0) bull += 1; else if (m.hist < 0) bear += 1;
  }
  if (priceChange3 !== null) {
    if (priceChange3 > 0.003) bull += 1; else if (priceChange3 < -0.003) bear += 1;
  }
  if (priceChange1 !== null) {
    if (priceChange1 > 0.002) bull += 1; else if (priceChange1 < -0.002) bear += 1;
  }

  if (bull >= bear + 3) return { direction: 'UP' };
  if (bear >= bull + 3) return { direction: 'DOWN' };
  return { direction: 'NEUTRAL' };
}
