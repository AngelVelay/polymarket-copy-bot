import { execFile } from 'child_process';
import { promisify } from 'util';
import { createChildLogger } from '../logger';

const execFileAsync = promisify(execFile);
const log = createChildLogger('pm-wallet');

interface BullpenPortfolioChain {
  label: string;
  address: string;
  chain_id: number;
  chain_name: string;
  total_usd: number;
  items: Array<{ symbol?: string; balance?: string | number; usd_value?: number }>;
}

interface BullpenPortfolioBalances {
  total_usd: number;
  chains: BullpenPortfolioChain[];
}

export interface PolymarketWalletSnapshot {
  address: string;
  balanceUSD: number;
  fetchedAt: string;
}

/**
 * Fetches the Polymarket USDC balance (Polygon chain) via `bullpen portfolio balances`.
 * Returns null on failure — caller decides whether that's fatal.
 */
export async function fetchPolymarketBalance(): Promise<PolymarketWalletSnapshot | null> {
  try {
    const { stdout } = await execFileAsync(
      'bullpen',
      ['portfolio', 'balances', '--output', 'json'],
      { timeout: 20_000 },
    );
    const parsed = JSON.parse(stdout) as BullpenPortfolioBalances;
    const pm = parsed.chains.find((c) => c.label === 'Polymarket');
    if (!pm) {
      log.warn({ chains: parsed.chains.map((c) => c.label) }, 'Polymarket chain not found in balances');
      return null;
    }
    return {
      address: pm.address,
      balanceUSD: pm.total_usd,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    log.warn(
      { error: err instanceof Error ? err.message : String(err) },
      'fetchPolymarketBalance failed',
    );
    return null;
  }
}

/**
 * Runs `bullpen polymarket preflight` and returns the raw result.
 * Use to sanity-check balance, allowance, and server skew before placing an order.
 */
export interface PreflightResult {
  balance: string;
  balance_usd: string;
  allowance: string;
  allowance_usd: string;
  approvals_ok: boolean;
  warnings: string[];
  server_time_offset_ms: number;
}

export async function runPreflight(): Promise<PreflightResult | null> {
  try {
    const { stdout } = await execFileAsync(
      'bullpen',
      ['polymarket', 'preflight', '--output', 'json'],
      { timeout: 15_000 },
    );
    return JSON.parse(stdout) as PreflightResult;
  } catch (err) {
    log.warn(
      { error: err instanceof Error ? err.message : String(err) },
      'runPreflight failed',
    );
    return null;
  }
}
