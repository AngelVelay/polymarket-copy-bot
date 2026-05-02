import { execFile } from 'child_process';
import { promisify } from 'util';
import { createChildLogger } from '../logger';
import { getJson } from '../polymarket-api';
import type { BtcMarket } from './market-finder';

const log = createChildLogger('market-5min');
const pExec = promisify(execFile);

const GAMMA = 'https://gamma-api.polymarket.com';
const FIVE_MIN_SEC = 5 * 60;

/**
 * Returns the unix-seconds timestamp of the next 5-minute boundary at or after `nowMs`.
 * Polymarket's 5-min markets are named `<asset>-updown-5m-<ts>` where <ts> is
 * the resolve moment aligned to a 300-second grid.
 */
export function nextFiveMinBoundary(nowMs = Date.now()): number {
  const nowSec = Math.floor(nowMs / 1000);
  const aligned = Math.ceil(nowSec / FIVE_MIN_SEC) * FIVE_MIN_SEC;
  // If we're already within 10 seconds of the boundary, skip to the following one.
  return aligned - nowSec < 10 ? aligned + FIVE_MIN_SEC : aligned;
}

export function slugForBoundary(ts: number, slugPrefix = 'btc-updown-5m'): string {
  return `${slugPrefix}-${ts}`;
}

interface GammaOutcome {
  id?: string;
  name?: string;
  price?: number | string;
  probability?: number | string;
}

interface GammaMarket {
  slug?: string;
  question?: string;
  outcomes?: GammaOutcome[] | string;
  clobTokenIds?: string[] | string;
  tokenIds?: string[];
  token_ids?: string[];
  outcomePrices?: string[] | string;
  closed?: boolean;
  resolved?: boolean;
  endDate?: string | null;
  end_date?: string | null;
  liquidity?: number | string;
}

interface GammaEvent {
  slug?: string;
  title?: string;
  markets?: GammaMarket[];
  endDate?: string | null;
  end_date?: string | null;
}

function parseMaybeJsonArray<T>(v: unknown): T[] | null {
  if (Array.isArray(v)) return v as T[];
  if (typeof v === 'string') {
    try { const x = JSON.parse(v); return Array.isArray(x) ? (x as T[]) : null; }
    catch { return null; }
  }
  return null;
}

function marketFromGamma(m: GammaMarket, resolveAtMs: number): BtcMarket | null {
  const tokenIds =
    parseMaybeJsonArray<string>(m.clobTokenIds) ??
    parseMaybeJsonArray<string>(m.tokenIds) ??
    parseMaybeJsonArray<string>(m.token_ids);
  if (!tokenIds || tokenIds.length < 2) return null;

  const outcomes = parseMaybeJsonArray<GammaOutcome | string>(m.outcomes);
  const prices = parseMaybeJsonArray<string | number>(m.outcomePrices);

  let upIdx = 0, downIdx = 1;
  if (outcomes) {
    const nameAt = (i: number): string => {
      const o = outcomes[i];
      if (typeof o === 'string') return o.toLowerCase();
      return (o?.name ?? '').toLowerCase();
    };
    for (let i = 0; i < outcomes.length; i++) {
      const n = nameAt(i);
      if (n === 'up' || n === 'yes') upIdx = i;
      if (n === 'down' || n === 'no') downIdx = i;
    }
  }

  const upTokenId = tokenIds[upIdx];
  const downTokenId = tokenIds[downIdx];
  if (!upTokenId || !downTokenId) return null;

  let upPrice = 0.5, downPrice = 0.5;
  if (prices && prices.length >= 2) {
    upPrice = Number(prices[upIdx] ?? 0.5);
    downPrice = Number(prices[downIdx] ?? 0.5);
  } else if (outcomes) {
    const o0 = outcomes[upIdx];
    const o1 = outcomes[downIdx];
    if (typeof o0 === 'object' && o0) upPrice = Number(o0.price ?? o0.probability ?? 0.5);
    if (typeof o1 === 'object' && o1) downPrice = Number(o1.price ?? o1.probability ?? 0.5);
  }

  return {
    slug: m.slug ?? '',
    question: m.question ?? m.slug ?? 'BTC 5m',
    upTokenId,
    downTokenId,
    upPrice,
    downPrice,
    resolveAt: resolveAtMs,
    liquidity: Number(m.liquidity ?? 0),
  };
}

/**
 * Looks up a 5-min market by its boundary timestamp via the Gamma API.
 * Returns null if not yet listed or on any fetch error.
 */
export async function findFiveMinMarket(
  boundaryTs: number,
  slugPrefix = 'btc-updown-5m',
): Promise<BtcMarket | null> {
  const slug = slugForBoundary(boundaryTs, slugPrefix);
  const resolveAtMs = boundaryTs * 1000;

  // Try event-by-slug first (the URL pattern is /event/<slug>).
  try {
    const ev = await getJson<GammaEvent[] | GammaEvent>(
      `${GAMMA}/events?slug=${encodeURIComponent(slug)}`,
      5_000,
    );
    const events = Array.isArray(ev) ? ev : [ev];
    for (const e of events) {
      for (const m of e?.markets ?? []) {
        if (m.closed || m.resolved) continue;
        const parsed = marketFromGamma(m, resolveAtMs);
        if (parsed) return parsed;
      }
    }
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : String(err), slug }, 'events lookup failed');
  }

  // Fallback: market-by-slug (rare — sometimes the slug IS the market slug).
  try {
    const markets = await getJson<GammaMarket[]>(
      `${GAMMA}/markets?slug=${encodeURIComponent(slug)}`,
      5_000,
    );
    for (const m of markets ?? []) {
      if (m.closed || m.resolved) continue;
      const parsed = marketFromGamma(m, resolveAtMs);
      if (parsed) return parsed;
    }
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : String(err), slug }, 'markets lookup failed');
  }

  // Final fallback: bullpen search.
  return findViaBullpen(slug, resolveAtMs);
}

async function findViaBullpen(slug: string, resolveAtMs: number): Promise<BtcMarket | null> {
  try {
    const { stdout } = await pExec('bullpen', [
      'polymarket', 'search', slug,
      '--output', 'json',
      '--status', 'active',
      '--limit', '5',
    ], { maxBuffer: 16 * 1024 * 1024 });
    const parsed = JSON.parse(stdout) as { events?: Array<{ markets?: GammaMarket[]; slug?: string }> };
    for (const ev of parsed.events ?? []) {
      for (const m of ev.markets ?? []) {
        if (m.slug !== slug && ev.slug !== slug) continue;
        if (m.closed || m.resolved) continue;
        const parsedM = marketFromGamma(m, resolveAtMs);
        if (parsedM) return parsedM;
      }
    }
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : String(err), slug }, 'bullpen fallback failed');
  }
  return null;
}
