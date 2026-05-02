import { describe, it, expect } from 'vitest';
import { sma, ema, rsi, macd, atr } from '../../src/btc-strategy/indicators';
import { generateSignal, backtest } from '../../src/btc-strategy/signal';
import type { Candle } from '../../src/btc-strategy/binance-client';

function mkCandle(i: number, close: number, high?: number, low?: number): Candle {
  return {
    openTime: i * 900_000,
    closeTime: (i + 1) * 900_000 - 1,
    open: close,
    close,
    high: high ?? close + 10,
    low: low ?? close - 10,
    volume: 100,
  };
}

describe('SMA', () => {
  it('returns null for indices before period-1', () => {
    const r = sma([1, 2, 3, 4, 5], 3);
    expect(r[0]).toBeNull();
    expect(r[1]).toBeNull();
    expect(r[2]).toBe(2);
    expect(r[3]).toBe(3);
    expect(r[4]).toBe(4);
  });
});

describe('EMA', () => {
  it('matches the SMA for the seed value', () => {
    const vals = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const e = ema(vals, 3);
    // Seed EMA at index 2 = SMA of first 3 = 2
    expect(e[0]).toBeNull();
    expect(e[1]).toBeNull();
    expect(e[2]).toBe(2);
    expect(e[3]).toBeCloseTo(3, 1);
  });
});

describe('RSI', () => {
  it('returns 100 when there are only gains', () => {
    const closes = Array.from({ length: 20 }, (_, i) => 100 + i);
    const r = rsi(closes, 14);
    expect(r[14]).toBe(100);
  });
  it('returns 0 when there are only losses', () => {
    const closes = Array.from({ length: 20 }, (_, i) => 100 - i);
    const r = rsi(closes, 14);
    expect(r[14]).toBe(0);
  });
});

describe('MACD', () => {
  it('produces valid structure when enough data is given', () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i / 5) * 5);
    const m = macd(closes);
    expect(m.length).toBe(60);
    expect(m[59]!.macd).not.toBeNull();
    expect(m[59]!.signal).not.toBeNull();
    expect(m[59]!.hist).not.toBeNull();
  });
});

describe('ATR', () => {
  it('returns null before period warms up', () => {
    const candles = Array.from({ length: 20 }, (_, i) => mkCandle(i, 100 + i));
    const a = atr(candles, 14);
    expect(a[0]).toBeNull();
    expect(a[19]).not.toBeNull();
  });
});

describe('generateSignal', () => {
  it('returns UP on a strong uptrend', () => {
    const candles = Array.from({ length: 80 }, (_, i) => mkCandle(i, 100 + i * 0.5));
    const sig = generateSignal(candles);
    expect(sig.direction).toBe('UP');
    expect(sig.confidence).toBeGreaterThan(0);
  });
  it('returns DOWN on a strong downtrend', () => {
    const candles = Array.from({ length: 80 }, (_, i) => mkCandle(i, 200 - i * 0.5));
    const sig = generateSignal(candles);
    expect(sig.direction).toBe('DOWN');
  });
  it('returns NEUTRAL on flat series', () => {
    const candles = Array.from({ length: 80 }, (_, i) => mkCandle(i, 100));
    const sig = generateSignal(candles);
    expect(sig.direction).toBe('NEUTRAL');
  });
});

describe('backtest', () => {
  it('produces a valid result on a synthetic series', () => {
    const candles = Array.from({ length: 150 }, (_, i) => mkCandle(i, 100 + Math.sin(i / 8) * 10));
    const res = backtest(candles, 1);
    expect(res.totalSignals + res.skipped).toBeGreaterThan(0);
    expect(res.winRate).toBeGreaterThanOrEqual(0);
    expect(res.winRate).toBeLessThanOrEqual(1);
  });
});
