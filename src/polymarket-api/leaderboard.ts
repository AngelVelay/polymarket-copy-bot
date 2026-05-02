import { LB_API, getJson } from './client';

export type Window = '1d' | '7d' | '30d' | 'all';

interface RawEntry {
  proxyWallet?: string;
  amount?: number | string;
  pseudonym?: string;
  name?: string;
  bio?: string;
  profileImage?: string;
}

export interface LbEntry {
  walletAddress: string;
  username: string;
  amount: number;
}

async function fetchOne(kind: 'profit' | 'volume', window: Window): Promise<LbEntry[]> {
  const raw = await getJson<RawEntry[]>(`${LB_API}/${kind}?window=${window}`);
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => ({
      walletAddress: (r.proxyWallet ?? '').toLowerCase(),
      username: r.name ?? r.pseudonym ?? '',
      amount: Number(r.amount ?? 0),
    }))
    .filter((r) => r.walletAddress.startsWith('0x') && r.walletAddress.length === 42);
}

export interface MergedEntry {
  walletAddress: string;
  username: string;
  pnl: number;
  volume: number;
  source: Array<'profit-1d' | 'profit-7d' | 'volume-1d' | 'volume-7d'>;
}

/** Fetch profit + volume leaderboards for 1d and 7d, then merge into one map. */
export async function fetchAllLeaderboards(): Promise<MergedEntry[]> {
  const [p1d, p7d, v1d, v7d] = await Promise.all([
    fetchOne('profit', '1d').catch(() => []),
    fetchOne('profit', '7d').catch(() => []),
    fetchOne('volume', '1d').catch(() => []),
    fetchOne('volume', '7d').catch(() => []),
  ]);

  const merged = new Map<string, MergedEntry>();
  const upsert = (e: LbEntry, source: MergedEntry['source'][number]): void => {
    const existing = merged.get(e.walletAddress);
    if (existing) {
      if (source.startsWith('profit')) existing.pnl = Math.max(existing.pnl, e.amount);
      else existing.volume = Math.max(existing.volume, e.amount);
      if (!existing.source.includes(source)) existing.source.push(source);
      if (!existing.username && e.username) existing.username = e.username;
    } else {
      merged.set(e.walletAddress, {
        walletAddress: e.walletAddress,
        username: e.username,
        pnl: source.startsWith('profit') ? e.amount : 0,
        volume: source.startsWith('volume') ? e.amount : 0,
        source: [source],
      });
    }
  };

  for (const e of p1d) upsert(e, 'profit-1d');
  for (const e of p7d) upsert(e, 'profit-7d');
  for (const e of v1d) upsert(e, 'volume-1d');
  for (const e of v7d) upsert(e, 'volume-7d');

  return Array.from(merged.values());
}
