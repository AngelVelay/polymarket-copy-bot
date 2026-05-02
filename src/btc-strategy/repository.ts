import type Database from 'better-sqlite3';
import type { ModelSnapshot } from './model';

export type MomentumSymbol = 'BTC' | 'SOL' | 'ETH';

export interface BtcBet {
  id: string;
  mode: string;
  symbol: MomentumSymbol;
  marketSlug: string;
  outcomeTokenId: string;
  direction: 'UP' | 'DOWN';
  amountUSD: number;
  entryPrice: number;
  btcPriceAtEntry: number;
  resolveAt: string | null;
  signalConfidence: number;
  signalRationale: string;
  timeframeMinutes: number;
  status: 'open' | 'won' | 'lost' | 'cancelled';
  pnlUSD: number | null;
  closedAt: string | null;
  exitPrice: number | null;
  btcPriceAtExit: number | null;
  createdAt: string;
  marketProbAtEntry: number | null;
  marketMomentum: number | null;
  marketStddev: number | null;
}

interface Row {
  id: string;
  mode: string;
  symbol: string;
  market_slug: string;
  outcome_token_id: string;
  direction: string;
  amount_usd: number;
  entry_price: number;
  btc_price_at_entry: number;
  resolve_at: string | null;
  signal_confidence: number;
  signal_rationale: string;
  timeframe_minutes: number;
  status: string;
  pnl_usd: number | null;
  closed_at: string | null;
  exit_price: number | null;
  btc_price_at_exit: number | null;
  created_at: string;
  market_prob_at_entry: number | null;
  market_momentum: number | null;
  market_stddev: number | null;
}

function rowToBet(r: Row): BtcBet {
  return {
    id: r.id,
    mode: r.mode,
    symbol: (r.symbol as MomentumSymbol) ?? 'BTC',
    marketSlug: r.market_slug,
    outcomeTokenId: r.outcome_token_id,
    direction: r.direction as 'UP' | 'DOWN',
    amountUSD: r.amount_usd,
    entryPrice: r.entry_price,
    btcPriceAtEntry: r.btc_price_at_entry,
    resolveAt: r.resolve_at,
    signalConfidence: r.signal_confidence,
    signalRationale: r.signal_rationale,
    timeframeMinutes: r.timeframe_minutes,
    status: r.status as BtcBet['status'],
    pnlUSD: r.pnl_usd,
    closedAt: r.closed_at,
    exitPrice: r.exit_price,
    btcPriceAtExit: r.btc_price_at_exit,
    createdAt: r.created_at,
    marketProbAtEntry: r.market_prob_at_entry,
    marketMomentum: r.market_momentum,
    marketStddev: r.market_stddev,
  };
}

export const BtcBetRepo = {
  insert(db: Database.Database, bet: BtcBet): void {
    db.prepare(`
      INSERT INTO btc_bets (
        id, mode, symbol, market_slug, outcome_token_id, direction, amount_usd,
        entry_price, btc_price_at_entry, resolve_at, signal_confidence,
        signal_rationale, timeframe_minutes, status, pnl_usd, closed_at,
        exit_price, btc_price_at_exit, created_at,
        market_prob_at_entry, market_momentum, market_stddev
      ) VALUES (
        @id, @mode, @symbol, @marketSlug, @outcomeTokenId, @direction, @amountUSD,
        @entryPrice, @btcPriceAtEntry, @resolveAt, @signalConfidence,
        @signalRationale, @timeframeMinutes, @status, @pnlUSD, @closedAt,
        @exitPrice, @btcPriceAtExit, @createdAt,
        @marketProbAtEntry, @marketMomentum, @marketStddev
      )
    `).run(bet);
  },

  close(
    db: Database.Database,
    id: string,
    status: BtcBet['status'],
    pnlUSD: number,
    exitPrice: number,
    btcPriceAtExit: number,
  ): void {
    db.prepare(`
      UPDATE btc_bets
      SET status = ?, pnl_usd = ?, closed_at = ?, exit_price = ?, btc_price_at_exit = ?
      WHERE id = ?
    `).run(status, pnlUSD, new Date().toISOString(), exitPrice, btcPriceAtExit, id);
  },

  listOpen(db: Database.Database, symbol?: MomentumSymbol): BtcBet[] {
    const rows = symbol
      ? db.prepare("SELECT * FROM btc_bets WHERE status = 'open' AND symbol = ? ORDER BY created_at DESC").all(symbol) as Row[]
      : db.prepare("SELECT * FROM btc_bets WHERE status = 'open' ORDER BY created_at DESC").all() as Row[];
    return rows.map(rowToBet);
  },

  listRecent(db: Database.Database, limit = 100, symbol?: MomentumSymbol): BtcBet[] {
    const rows = symbol
      ? db.prepare('SELECT * FROM btc_bets WHERE symbol = ? ORDER BY created_at DESC LIMIT ?').all(symbol, limit) as Row[]
      : db.prepare('SELECT * FROM btc_bets ORDER BY created_at DESC LIMIT ?').all(limit) as Row[];
    return rows.map(rowToBet);
  },

  openExposureUSD(db: Database.Database, symbol?: MomentumSymbol): number {
    const r = symbol
      ? db.prepare("SELECT COALESCE(SUM(amount_usd), 0) AS x FROM btc_bets WHERE status = 'open' AND symbol = ?").get(symbol) as { x: number }
      : db.prepare("SELECT COALESCE(SUM(amount_usd), 0) AS x FROM btc_bets WHERE status = 'open'").get() as { x: number };
    return r.x ?? 0;
  },

  summary(
    db: Database.Database,
    symbol?: MomentumSymbol,
  ): { totalBets: number; wins: number; losses: number; totalPnL: number; openCount: number } {
    const r = symbol
      ? db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN status = 'lost' THEN 1 ELSE 0 END) AS losses,
            COALESCE(SUM(CASE WHEN status IN ('won', 'lost') THEN pnl_usd ELSE 0 END), 0) AS pnl,
            SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count
          FROM btc_bets
          WHERE symbol = ?
        `).get(symbol) as { total: number; wins: number; losses: number; pnl: number; open_count: number }
      : db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN status = 'lost' THEN 1 ELSE 0 END) AS losses,
            COALESCE(SUM(CASE WHEN status IN ('won', 'lost') THEN pnl_usd ELSE 0 END), 0) AS pnl,
            SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count
          FROM btc_bets
        `).get() as { total: number; wins: number; losses: number; pnl: number; open_count: number };
    return {
      totalBets: r.total,
      wins: r.wins ?? 0,
      losses: r.losses ?? 0,
      totalPnL: r.pnl ?? 0,
      openCount: r.open_count ?? 0,
    };
  },
};

interface ModelRow {
  weights_json: string;
  bias: number;
  trained_count: number;
  version: number;
}

/**
 * Per-symbol model repo (BTC, SOL, …). Each symbol keeps its own weights row
 * in `momentum_model_weights`. Migration 006 seeds BTC from the old
 * `btc_model_weights` singleton.
 */
export const BtcModelRepo = {
  load(db: Database.Database, symbol: MomentumSymbol = 'BTC'): ModelSnapshot | null {
    const row = db
      .prepare('SELECT weights_json, bias, trained_count, version FROM momentum_model_weights WHERE symbol = ?')
      .get(symbol) as ModelRow | undefined;
    if (!row) return null;
    try {
      const weights = JSON.parse(row.weights_json) as number[];
      if (!Array.isArray(weights)) return null;
      return {
        weights,
        bias: row.bias,
        trainedCount: row.trained_count,
        version: row.version,
      };
    } catch {
      return null;
    }
  },

  save(db: Database.Database, snap: ModelSnapshot, symbol: MomentumSymbol = 'BTC'): void {
    db.prepare(`
      INSERT INTO momentum_model_weights (symbol, weights_json, bias, trained_count, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET
        weights_json = excluded.weights_json,
        bias = excluded.bias,
        trained_count = excluded.trained_count,
        version = excluded.version,
        updated_at = excluded.updated_at
    `).run(symbol, JSON.stringify(snap.weights), snap.bias, snap.trainedCount, snap.version, new Date().toISOString());
  },
};
