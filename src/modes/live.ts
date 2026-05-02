import { execFile } from 'child_process';
import { promisify } from 'util';
import type { BotMode, OutcomeSide } from '../types';
import { createChildLogger } from '../logger';

const log = createChildLogger('live-mode');
const execFileAsync = promisify(execFile);

export function isLiveMode(mode: BotMode): boolean {
  return mode === 'live';
}

// ─── Bullpen CLI output schemas ──────────────────────────────────────────────

/**
 * JSON shape returned by `bullpen polymarket buy --output json`.
 * status: MATCHED = filled, LIVE = resting limit, DELAYED = processing,
 *         UNMATCHED = no counterparty.
 */
export interface BullpenOrderResult {
  status: 'MATCHED' | 'LIVE' | 'DELAYED' | 'UNMATCHED' | string;
  making_amount?: string | number;
  taking_amount?: string | number;
  avg_price?: string | number;
  transaction_hashes?: string[];
  trade_ids?: string[];
  order_id?: string;
  error?: string;
}

function parseNumber(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function sideToBullpen(side: OutcomeSide): 'Yes' | 'No' {
  return side === 'YES' ? 'Yes' : 'No';
}

// ─── Buy ─────────────────────────────────────────────────────────────────────

export interface BuyArgs {
  marketSlug: string;
  side: OutcomeSide;
  amountUSD: number;
}

export interface NormalizedOrderResult {
  status: 'filled' | 'pending' | 'failed';
  txHash: string | null;
  avgPrice: number;
  amountUSD: number; // buy: making_amount (USD paid). sell: taking_amount (USD received).
  shares: number;   // buy: taking_amount (shares received). sell: making_amount (shares sold).
  raw: BullpenOrderResult;
}

/**
 * Executes `bullpen polymarket buy <slug> <Yes|No> <usd> --yes --non-interactive --output json`.
 * Returns the parsed, normalized result. Throws on CLI failure (caller retries).
 */
export async function bullpenBuy(args: BuyArgs): Promise<NormalizedOrderResult> {
  const outcome = sideToBullpen(args.side);
  const amount = args.amountUSD.toFixed(2);
  const { stdout } = await execFileAsync(
    'bullpen',
    [
      'polymarket',
      'buy',
      args.marketSlug,
      outcome,
      amount,
      '--yes',
      '--non-interactive',
      '--output',
      'json',
    ],
    { timeout: 45_000 },
  );
  const parsed = JSON.parse(stdout) as BullpenOrderResult;
  return normalizeBuyResult(parsed);
}

function normalizeBuyResult(r: BullpenOrderResult): NormalizedOrderResult {
  const txHash = r.transaction_hashes?.[0] ?? null;
  const status =
    r.status === 'MATCHED'
      ? 'filled'
      : r.status === 'UNMATCHED'
        ? 'failed'
        : 'pending'; // LIVE / DELAYED
  return {
    status,
    txHash,
    avgPrice: parseNumber(r.avg_price),
    amountUSD: parseNumber(r.making_amount),
    shares: parseNumber(r.taking_amount),
    raw: r,
  };
}

// ─── Sell ────────────────────────────────────────────────────────────────────

export interface SellArgs {
  marketSlug: string;
  side: OutcomeSide;
  /** If null, passes --max (close full position) */
  shares: number | null;
}

/**
 * Executes `bullpen polymarket sell <slug> <Yes|No> <shares> --yes --non-interactive --output json`.
 * If args.shares is null, uses --max.
 */
export async function bullpenSell(args: SellArgs): Promise<NormalizedOrderResult> {
  const outcome = sideToBullpen(args.side);
  const positional = [args.marketSlug, outcome];
  if (args.shares === null) {
    positional.push('0'); // placeholder, ignored with --max
  } else {
    // Round to 2 decimals (CLI requirement, per bullpen docs)
    positional.push((Math.floor(args.shares * 100) / 100).toFixed(2));
  }
  const flags = ['--yes', '--non-interactive', '--output', 'json'];
  if (args.shares === null) flags.unshift('--max');

  const { stdout } = await execFileAsync(
    'bullpen',
    ['polymarket', 'sell', ...positional, ...flags],
    { timeout: 45_000 },
  );
  const parsed = JSON.parse(stdout) as BullpenOrderResult;
  return normalizeSellResult(parsed);
}

function normalizeSellResult(r: BullpenOrderResult): NormalizedOrderResult {
  const txHash = r.transaction_hashes?.[0] ?? null;
  const status =
    r.status === 'MATCHED'
      ? 'filled'
      : r.status === 'UNMATCHED'
        ? 'failed'
        : 'pending';
  // For sells: making_amount = shares sold, taking_amount = USD received.
  return {
    status,
    txHash,
    avgPrice: parseNumber(r.avg_price),
    amountUSD: parseNumber(r.taking_amount),
    shares: parseNumber(r.making_amount),
    raw: r,
  };
}

// ─── Safety gate ─────────────────────────────────────────────────────────────

/**
 * Guards entry to LIVE mode. Requires CONFIRM_LIVE=yes in .env.
 * Logs a prominent startup banner with wallet and caps.
 */
export function assertLiveConfirmed(opts: {
  wallet: string;
  balanceUSD: number;
  dailyLossCapUSD: number;
  absolutePositionCapUSD: number;
  defaultTradeAmountUSD: number;
}): void {
  if (process.env['CONFIRM_LIVE'] !== 'yes') {
    log.fatal(
      { wallet: opts.wallet, balance: opts.balanceUSD },
      'LIVE mode refused: set CONFIRM_LIVE=yes in .env to enable real orders',
    );
    throw new Error('LIVE mode refused: CONFIRM_LIVE !== "yes" in .env');
  }

  const line = '═'.repeat(64);
  const banner = [
    '',
    line,
    '  ⚠  LIVE MODE — REAL USDC WILL BE SPENT  ⚠',
    line,
    `  Wallet          : ${opts.wallet}`,
    `  USDC balance    : $${opts.balanceUSD.toFixed(2)}`,
    `  Base trade size : $${opts.defaultTradeAmountUSD.toFixed(2)}`,
    `  Position cap    : $${opts.absolutePositionCapUSD.toFixed(2)}`,
    `  Daily loss cap  : $${opts.dailyLossCapUSD.toFixed(2)}`,
    line,
    '',
  ].join('\n');
  // eslint-disable-next-line no-console
  console.log(banner);
  log.warn({ ...opts }, 'LIVE mode confirmed');
}
