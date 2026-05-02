/**
 * Trains the BTC model on fresh historical data and reports in-sample vs
 * out-of-sample metrics. Does NOT touch the production momentum_model_weights
 * table — purely an evaluation harness.
 *
 *   npx tsx scripts/eval-btc-model.ts
 */
import { createBinanceFetcher } from '../src/btc-strategy/binance-client';
import { extractFeatures, FEATURE_COUNT } from '../src/btc-strategy/features';
import { OnlineLogisticModel } from '../src/btc-strategy/model';

async function main(): Promise<void> {
  const symbol = process.argv[2] ?? 'BTCUSDT';
  const totalCandles = Number(process.argv[3] ?? 5000);

  console.log(`[eval] symbol=${symbol} candles=${totalCandles} features=${FEATURE_COUNT}`);
  const fetcher = createBinanceFetcher(symbol);
  const candles = await fetcher.fetchHistorical('5m', totalCandles);
  console.log(`[eval] fetched ${candles.length} candles`);

  // Build samples without marketProb (training-time = 0 for feature 14).
  const samples: Array<{ features: number[]; label: 0 | 1; idx: number }> = [];
  for (let i = 160; i < candles.length - 1; i++) {
    const fv = extractFeatures(candles, i);
    if (!fv) continue;
    const entry = candles[i]!.close;
    const exit = candles[i + 1]!.close;
    samples.push({ features: fv.vector, label: exit > entry ? 1 : 0, idx: i });
  }
  console.log(`[eval] built ${samples.length} samples`);

  // Chronological 80/20 split — in-sample first, out-of-sample last.
  const cutoff = Math.floor(samples.length * 0.8);
  const inSample = samples.slice(0, cutoff);
  const outSample = samples.slice(cutoff);

  const nUp = inSample.filter((s) => s.label === 1).length;
  console.log(`[eval] in-sample ${inSample.length} (${(100 * nUp / inSample.length).toFixed(1)}% UP)`);
  console.log(`[eval] out-of-sample ${outSample.length}`);

  const model = new OnlineLogisticModel();
  const lossBefore = model.loss(inSample);
  model.trainBatch(inSample, 20);
  const lossAfterIn = model.loss(inSample);
  const lossOut = model.loss(outSample);

  console.log(`\n[loss]   before=${lossBefore.toFixed(4)}  in-sample=${lossAfterIn.toFixed(4)}  out-of-sample=${lossOut.toFixed(4)}`);

  // Bucketed accuracy by predicted P(UP) confidence band.
  const bands = [
    { lo: 0.55, hi: 0.58, label: '0.55–0.58' },
    { lo: 0.58, hi: 0.62, label: '0.58–0.62' },
    { lo: 0.62, hi: 1.01, label: '≥0.62' },
    { lo: 0.42, hi: 0.45, label: '0.42–0.45 (DOWN)' },
    { lo: 0.38, hi: 0.42, label: '0.38–0.42 (DOWN)' },
    { lo: -0.01, hi: 0.38, label: '<0.38 (DOWN)' },
  ];
  console.log(`\n[out-of-sample by predicted P(UP) band]`);
  console.log(`band                    n    wr     directional_wr`);
  for (const b of bands) {
    const inBand = outSample.filter((s) => {
      const p = model.predict(s.features);
      return p >= b.lo && p < b.hi;
    });
    if (inBand.length === 0) {
      console.log(`${b.label.padEnd(22)}  0    -      -`);
      continue;
    }
    const wr = inBand.filter((s) => s.label === 1).length / inBand.length;
    const directionalWins = inBand.filter((s) => {
      const p = model.predict(s.features);
      const predUp = p > 0.5;
      const actualUp = s.label === 1;
      return predUp === actualUp;
    }).length;
    const dirWr = directionalWins / inBand.length;
    console.log(`${b.label.padEnd(22)}  ${String(inBand.length).padStart(4)} ${(100 * wr).toFixed(1)}%  ${(100 * dirWr).toFixed(1)}%`);
  }

  // Top-15 weights to see which features matter.
  const featureNames = [
    'RSI', 'EMA20-50/p (5m)', 'p-EMA20/p', 'MACD_hist',
    'ret1 (5m)', 'ret3 (5m)', 'ret5 (5m)',
    'volRatio', 'ATR/p', 'barRange', 'ATR regime', 'vol regime',
    'EMA20-50/p (15m)', 'ret1 (15m)', 'marketProb-0.5',
  ];
  const weights = model.weights.map((w, i) => ({ i, w, name: featureNames[i] ?? `f${i}` }));
  weights.sort((a, b) => Math.abs(b.w) - Math.abs(a.w));
  console.log(`\n[learned weights] (sorted by |w|, bias=${model.bias.toFixed(4)})`);
  for (const { i, w, name } of weights) {
    const bar = '█'.repeat(Math.min(40, Math.round(Math.abs(w) * 20)));
    console.log(`  ${String(i).padStart(2)} ${name.padEnd(20)} ${w >= 0 ? '+' : '-'}${Math.abs(w).toFixed(4)} ${bar}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
