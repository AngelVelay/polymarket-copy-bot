import { execFile } from 'child_process';
import { promisify } from 'util';
import { createChildLogger } from '../logger';

const log = createChildLogger('btc-markets');
const pExec = promisify(execFile);

export interface BtcMarket {
  slug: string;
  question: string;
  upTokenId: string;
  downTokenId: string;
  upPrice: number;
  downPrice: number;
  resolveAt: number | null;
  liquidity: number;
}

interface RawOutcome {
  id?: string;
  name?: string;
  price?: number;
  probability?: number;
}
interface RawMarket {
  slug?: string;
  question?: string;
  outcomes?: RawOutcome[];
  token_ids?: string[];
  closed?: boolean;
  resolved?: boolean;
  liquidity?: number;
  volume?: number;
  end_date?: string | null;
  end_date_iso?: string | null;
}
interface RawEvent {
  slug?: string;
  title?: string;
  end_date?: string | null;
  markets?: RawMarket[];
}
interface SearchResponse {
  events?: RawEvent[];
}

function parseDate(s: string | null | undefined): number | null {
  if (!s) return null;
  const n = Date.parse(s);
  return Number.isFinite(n) ? n : null;
}

function extractFromEventTitle(title: string): number | null {
  // Matches "Bitcoin Up or Down - April 20, 2AM ET"
  const m = title.match(/(\w+)\s+(\d{1,2}),?\s+(\d{1,2})(AM|PM)\s+ET/i);
  if (!m) return null;
  const [, monthStr, day, hour, ampm] = m;
  const monthIdx: Record<string, number> = {
    january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
    july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  };
  const mi = monthIdx[monthStr!.toLowerCase()];
  if (mi === undefined) return null;
  const year = new Date().getUTCFullYear();
  let h = Number(hour);
  if (ampm!.toUpperCase() === 'PM' && h !== 12) h += 12;
  if (ampm!.toUpperCase() === 'AM' && h === 12) h = 0;
  // ET ≈ UTC-4 during DST; approximate as UTC-4
  const utcHour = (h + 4) % 24;
  return Date.UTC(year, mi, Number(day), utcHour, 0, 0);
}

export async function findHourlyMarkets(
  limit = 10,
  searchQuery = 'bitcoin up or down',
): Promise<BtcMarket[]> {
  const { stdout } = await pExec('bullpen', [
    'polymarket', 'search', searchQuery,
    '--output', 'json',
    '--status', 'active',
    '--limit', String(limit),
  ], { maxBuffer: 32 * 1024 * 1024 });

  let parsed: SearchResponse;
  try { parsed = JSON.parse(stdout) as SearchResponse; }
  catch (err) {
    log.warn({ err: String(err) }, 'Failed to parse bullpen search output');
    return [];
  }

  const out: BtcMarket[] = [];
  const now = Date.now();

  for (const ev of parsed.events ?? []) {
    if (!ev.markets) continue;
    const eventEnd = parseDate(ev.end_date) ?? extractFromEventTitle(ev.title ?? '');

    for (const mkt of ev.markets) {
      if (mkt.closed || mkt.resolved) continue;
      if (!mkt.slug || !mkt.outcomes || !mkt.token_ids || mkt.token_ids.length < 2) continue;

      const up = mkt.outcomes.find((o) => o.name?.toLowerCase() === 'up' || o.name?.toLowerCase() === 'yes');
      const down = mkt.outcomes.find((o) => o.name?.toLowerCase() === 'down' || o.name?.toLowerCase() === 'no');
      if (!up || !down) continue;

      const upIdx = mkt.outcomes.indexOf(up);
      const downIdx = mkt.outcomes.indexOf(down);
      const upTokenId = mkt.token_ids[upIdx];
      const downTokenId = mkt.token_ids[downIdx];
      if (!upTokenId || !downTokenId) continue;

      const resolveAt = parseDate(mkt.end_date_iso) ?? parseDate(mkt.end_date) ?? eventEnd;
      if (resolveAt !== null && resolveAt < now - 5 * 60_000) continue;

      const upPrice = Number(up.price ?? up.probability ?? 0);
      const downPrice = Number(down.price ?? down.probability ?? 0);

      out.push({
        slug: mkt.slug,
        question: mkt.question ?? ev.title ?? mkt.slug,
        upTokenId, downTokenId,
        upPrice, downPrice,
        resolveAt,
        liquidity: Number(mkt.liquidity ?? 0),
      });
    }
  }

  out.sort((a, b) => {
    const at = a.resolveAt ?? Number.MAX_SAFE_INTEGER;
    const bt = b.resolveAt ?? Number.MAX_SAFE_INTEGER;
    return at - bt;
  });
  return out;
}

export function pickBestMarket(
  markets: BtcMarket[],
  direction: 'UP' | 'DOWN',
  opts: { minMinutesUntilResolve?: number; maxMinutesUntilResolve?: number; minPrice?: number; maxPrice?: number } = {},
): BtcMarket | null {
  const {
    minMinutesUntilResolve = 5,
    maxMinutesUntilResolve = 90,
    minPrice = 0.15,
    maxPrice = 0.80,
  } = opts;
  const now = Date.now();

  for (const m of markets) {
    if (m.resolveAt === null) continue;
    const mins = (m.resolveAt - now) / 60_000;
    if (mins < minMinutesUntilResolve || mins > maxMinutesUntilResolve) continue;
    const price = direction === 'UP' ? m.upPrice : m.downPrice;
    if (price < minPrice || price > maxPrice) continue;
    if (m.liquidity < 500) continue;
    return m;
  }
  return null;
}
