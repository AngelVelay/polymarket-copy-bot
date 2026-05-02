import { createChildLogger } from '../logger';

const log = createChildLogger('binance');

export type BinanceInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

const BINANCE_BASE = 'https://api.binance.com';

/**
 * Factory for per-symbol Binance REST helpers. Default export preserves the
 * BTC-specific signatures used by the existing BTC bot.
 */
export interface BinanceFetcher {
  fetchKlines(interval: BinanceInterval, limit: number, endTime?: number): Promise<Candle[]>;
  fetchHistorical(interval: BinanceInterval, totalCandles: number): Promise<Candle[]>;
  fetchCurrentPrice(): Promise<number>;
}

export function createBinanceFetcher(binanceSymbol: string): BinanceFetcher {
  async function fetchKlines(
    interval: BinanceInterval,
    limit: number,
    endTime?: number,
  ): Promise<Candle[]> {
    const params = new URLSearchParams({
      symbol: binanceSymbol,
      interval,
      limit: String(Math.min(limit, 1000)),
    });
    if (endTime !== undefined) params.set('endTime', String(endTime));

    const url = `${BINANCE_BASE}/api/v3/klines?${params.toString()}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Binance klines ${res.status}: ${await res.text().catch(() => '')}`);
    }
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) throw new Error('Binance klines: non-array response');

    return raw.map((row) => {
      const r = row as unknown[];
      return {
        openTime: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        closeTime: Number(r[6]),
      };
    });
  }

  async function fetchHistorical(
    interval: BinanceInterval,
    totalCandles: number,
  ): Promise<Candle[]> {
    const all: Candle[] = [];
    let endTime: number | undefined;
    const PAGE = 1000;

    while (all.length < totalCandles) {
      const remaining = totalCandles - all.length;
      const limit = Math.min(PAGE, remaining);
      const batch = await fetchKlines(interval, limit, endTime);
      if (batch.length === 0) break;
      all.unshift(...batch);
      endTime = batch[0]!.openTime - 1;
      if (batch.length < limit) break;
    }

    log.info({ symbol: binanceSymbol, interval, count: all.length }, 'Fetched historical candles');
    return all;
  }

  async function fetchCurrentPrice(): Promise<number> {
    const url = `${BINANCE_BASE}/api/v3/ticker/price?symbol=${binanceSymbol}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Binance price ${res.status}`);
    const body = (await res.json()) as { price?: string };
    const price = Number(body.price);
    if (!Number.isFinite(price)) throw new Error('Binance price: invalid number');
    return price;
  }

  return { fetchKlines, fetchHistorical, fetchCurrentPrice };
}

// Legacy BTC-specific exports preserved so the existing btcBot namespace keeps working.
const btcFetcher = createBinanceFetcher('BTCUSDT');
export const fetchKlines = btcFetcher.fetchKlines;
export const fetchHistorical = btcFetcher.fetchHistorical;
export const fetchCurrentPrice = btcFetcher.fetchCurrentPrice;
