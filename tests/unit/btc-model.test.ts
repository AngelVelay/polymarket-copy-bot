import { describe, it, expect } from 'vitest';
import { OnlineLogisticModel } from '../../src/btc-strategy/model';
import { FEATURE_COUNT, extractFeatures, buildTrainingSet } from '../../src/btc-strategy/features';
import { nextFiveMinBoundary, slugForBoundary } from '../../src/btc-strategy/market-5min';
import type { Candle } from '../../src/btc-strategy/binance-client';

function trendCandles(n: number, trend: 'up' | 'down' | 'flat'): Candle[] {
  const out: Candle[] = [];
  let price = 50_000;
  for (let i = 0; i < n; i++) {
    const drift = trend === 'up' ? 5 : trend === 'down' ? -5 : 0;
    const noise = (Math.sin(i) + Math.cos(i * 0.7)) * 2;
    price += drift + noise;
    out.push({
      openTime: i * 300_000,
      closeTime: (i + 1) * 300_000 - 1,
      open: price - 1,
      close: price,
      high: price + 3,
      low: price - 3,
      volume: 100 + (i % 7),
    });
  }
  return out;
}

describe('OnlineLogisticModel', () => {
  it('starts with zero weights and predicts 0.5', () => {
    const m = new OnlineLogisticModel();
    const x = new Array(FEATURE_COUNT).fill(0);
    expect(m.predict(x)).toBeCloseTo(0.5, 5);
    expect(m.trainedCount).toBe(0);
  });

  it('throws on wrong feature count', () => {
    const m = new OnlineLogisticModel();
    expect(() => m.predict([1, 2, 3])).toThrow();
    expect(() => m.update([1, 2, 3], 1)).toThrow();
  });

  it('converges on a linearly separable toy dataset', () => {
    // Positive class: first feature strongly positive. Negative class: strongly negative.
    const samples: Array<{ features: number[]; label: 0 | 1 }> = [];
    for (let i = 0; i < 200; i++) {
      const pos = new Array(FEATURE_COUNT).fill(0);
      pos[0] = 1 + Math.random() * 0.1;
      samples.push({ features: pos, label: 1 });
      const neg = new Array(FEATURE_COUNT).fill(0);
      neg[0] = -1 - Math.random() * 0.1;
      samples.push({ features: neg, label: 0 });
    }
    const m = new OnlineLogisticModel(undefined, 0.1);
    const lossBefore = m.loss(samples);
    m.trainBatch(samples, 30);
    const lossAfter = m.loss(samples);
    expect(lossAfter).toBeLessThan(lossBefore);
    expect(lossAfter).toBeLessThan(0.2);
    const posProbe = new Array(FEATURE_COUNT).fill(0); posProbe[0] = 1;
    const negProbe = new Array(FEATURE_COUNT).fill(0); negProbe[0] = -1;
    expect(m.predict(posProbe)).toBeGreaterThan(0.7);
    expect(m.predict(negProbe)).toBeLessThan(0.3);
  });

  it('round-trips through snapshot', () => {
    const m = new OnlineLogisticModel();
    m.weights = Array.from({ length: FEATURE_COUNT }, (_, i) => i * 0.1);
    m.bias = -0.25;
    m.trainedCount = 42;
    const snap = m.toSnapshot();
    const m2 = OnlineLogisticModel.fromSnapshot(snap);
    const x = Array.from({ length: FEATURE_COUNT }, () => 0.5);
    expect(m2.predict(x)).toBeCloseTo(m.predict(x), 10);
    expect(m2.trainedCount).toBe(42);
  });
});

describe('Feature extraction', () => {
  it('returns null for short prefixes', () => {
    const c = trendCandles(40, 'up');
    expect(extractFeatures(c, 10)).toBeNull();
  });

  it('produces a finite vector of FEATURE_COUNT dims on long prefixes', () => {
    const c = trendCandles(200, 'up');
    const fv = extractFeatures(c, c.length - 1);
    expect(fv).not.toBeNull();
    expect(fv!.vector).toHaveLength(FEATURE_COUNT);
    for (const v of fv!.vector) expect(Number.isFinite(v)).toBe(true);
  });

  it('builds a non-empty training set from a realistic series', () => {
    const c = trendCandles(400, 'flat');
    const ts = buildTrainingSet(c, 1);
    expect(ts.length).toBeGreaterThan(100);
    for (const s of ts) expect(s.features).toHaveLength(FEATURE_COUNT);
  });
});

describe('5-min market slug', () => {
  it('rounds up to the next 300-second boundary', () => {
    // 14:23:10 UTC → next boundary = 14:25:00
    const t = Date.UTC(2026, 3, 20, 14, 23, 10);
    const boundary = nextFiveMinBoundary(t);
    expect(boundary % 300).toBe(0);
    expect(boundary * 1000).toBeGreaterThan(t);
    expect(boundary * 1000 - t).toBeLessThanOrEqual(5 * 60_000);
  });

  it('skips forward when within 10 seconds of the boundary', () => {
    const t = Date.UTC(2026, 3, 20, 14, 24, 55); // 5s before 14:25:00
    const boundary = nextFiveMinBoundary(t);
    expect(boundary).toBe(Math.floor(Date.UTC(2026, 3, 20, 14, 30, 0) / 1000));
  });

  it('formats the slug with the boundary timestamp', () => {
    expect(slugForBoundary(1776673500)).toBe('btc-updown-5m-1776673500');
  });
});
