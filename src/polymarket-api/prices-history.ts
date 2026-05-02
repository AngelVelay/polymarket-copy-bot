import { getJson } from './client';
import { createChildLogger } from '../logger';

const log = createChildLogger('pm-prices');

const CLOB_BASE = 'https://clob.polymarket.com';

export type PricesHistoryInterval = '1h' | '6h' | '1d' | '1w' | 'max';

export interface PriceHistoryPoint {
  t: number;  // unix seconds
  p: number;  // probability ∈ [0, 1]
}

interface PricesHistoryResponse {
  history: PriceHistoryPoint[];
}

/**
 * Fetch the Polymarket CLOB price history for a single outcome token.
 *
 * @param tokenId     CLOB token id (one of the two sides of a market)
 * @param interval    Lookback window: '1h' | '6h' | '1d' | '1w' | 'max'
 * @param fidelity    Sampling resolution in minutes (1 = per-minute)
 */
export async function fetchPricesHistory(
  tokenId: string,
  interval: PricesHistoryInterval = '1h',
  fidelity = 1,
): Promise<PriceHistoryPoint[]> {
  const url = `${CLOB_BASE}/prices-history?market=${encodeURIComponent(tokenId)}&interval=${interval}&fidelity=${fidelity}`;
  try {
    const resp = await getJson<PricesHistoryResponse>(url, 10_000);
    return Array.isArray(resp?.history) ? resp.history : [];
  } catch (err) {
    log.warn(
      { tokenId: tokenId.slice(0, 12) + '…', interval, fidelity, err: err instanceof Error ? err.message : String(err) },
      'prices-history fetch failed',
    );
    return [];
  }
}

/**
 * Summary stats of recent probability movement. Useful as a feature or filter:
 *  - `last`: most recent probability
 *  - `mean`: arithmetic mean over the window
 *  - `stddev`: volatility of the probability series
 *  - `momentum`: (last - first) / max(first, 0.01) — directional drift
 *  - `samples`: number of raw points
 */
export interface PriceHistoryStats {
  last: number;
  mean: number;
  stddev: number;
  momentum: number;
  samples: number;
}

export function summarizeHistory(points: PriceHistoryPoint[]): PriceHistoryStats | null {
  if (points.length === 0) return null;
  const prices = points.map((p) => p.p).filter((p) => Number.isFinite(p));
  if (prices.length === 0) return null;

  const last = prices[prices.length - 1]!;
  const first = prices[0]!;
  const mean = prices.reduce((s, v) => s + v, 0) / prices.length;
  const variance = prices.reduce((s, v) => s + (v - mean) * (v - mean), 0) / prices.length;
  const stddev = Math.sqrt(variance);
  const momentum = (last - first) / Math.max(first, 0.01);

  return { last, mean, stddev, momentum, samples: prices.length };
}
