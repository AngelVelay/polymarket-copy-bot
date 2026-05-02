import { createChildLogger } from '../logger';

const log = createChildLogger('pm-api');

export const LB_API = 'https://lb-api.polymarket.com';
export const DATA_API = 'https://data-api.polymarket.com';
export const CLOB_WS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';

export async function getJson<T>(url: string, timeoutMs = 10_000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GET ${url} → ${res.status}: ${body.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  } catch (err) {
    log.debug({ url, err: err instanceof Error ? err.message : String(err) }, 'getJson failed');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
