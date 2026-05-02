import { DATA_API, getJson } from './client';
import type { RawTraderActivity } from '../types';

interface RawActivity {
  proxyWallet?: string;
  timestamp?: number;
  conditionId?: string;
  type?: string;
  size?: number;
  usdcSize?: number;
  transactionHash?: string;
  price?: number;
  asset?: string;
  side?: string;
  outcomeIndex?: number;
  outcome?: string;
  title?: string;
  slug?: string;
  eventSlug?: string;
}

/**
 * The Polymarket Data API `/activity` endpoint returns two event types:
 * `TRADE` (with side=BUY) and `REDEEM` (resolution payout, side=""). It does
 * NOT return SELLs — Polymarket's binary-options traders typically don't sell
 * pre-resolution; they let positions resolve. A trader with 100% BUY activity
 * is normal, not a feed bug. Our REDEEM events also lack a tradeType, so they
 * are filtered out below — we capture resolution P&L via the on-chain market
 * state polled in updateOpenPositions, not via this feed.
 */
export async function fetchActivity(
  walletAddress: string,
  limit = 50,
): Promise<RawTraderActivity[]> {
  const url = `${DATA_API}/activity?user=${walletAddress}&limit=${limit}`;
  let raw: RawActivity[];
  try {
    raw = await getJson<RawActivity[]>(url, 5000);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];

  const out: RawTraderActivity[] = [];
  for (const r of raw) {
    if (r.type && r.type.toUpperCase() !== 'TRADE') continue;
    if (!r.asset || !r.slug || !r.transactionHash || !r.proxyWallet) continue;
    if (typeof r.price !== 'number' || typeof r.usdcSize !== 'number') continue;
    if (typeof r.timestamp !== 'number') continue;

    const side = (r.outcome ?? '').toLowerCase().startsWith('y') ||
                 (r.outcome ?? '').toLowerCase() === 'up' ||
                 (r.outcome ?? '').toLowerCase() === 'over' ? 'YES' : 'NO';

    out.push({
      traderWallet: r.proxyWallet,
      marketSlug: r.slug,
      outcomeTokenId: r.asset,
      side,
      amountUSD: r.usdcSize,
      price: r.price,
      timestamp: new Date(r.timestamp * 1000).toISOString(),
      txHash: r.transactionHash,
      tradeType: (r.side ?? '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
    });
  }
  return out;
}

/**
 * Lightweight probe: returns count of BUY activity in the last `hours`.
 * Used for staleness detection; must be fast.
 */
export async function probeActivity(walletAddress: string, hours: number): Promise<number> {
  const acts = await fetchActivity(walletAddress, 20);
  const cutoff = Date.now() - hours * 3_600_000;
  return acts.filter((a) =>
    a.tradeType === 'BUY' && new Date(a.timestamp).getTime() >= cutoff,
  ).length;
}
