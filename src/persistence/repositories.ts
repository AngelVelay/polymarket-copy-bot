import type Database from 'better-sqlite3';
import type {
  Trade,
  Position,
  Trader,
  Session,
  BotEvent,
  BotMode,
  TradeStatus,
  ErrorCategory,
  TraderStatus,
  CloseReason,
  EventLevel,
  BacktestTraderScore,
  OutcomeSide,
  TradeDecision,
} from '../types/index';

// ─── Raw DB row shapes ───────────────────────────────────────────────────────
// These mirror the snake_case columns returned by SQLite.  All columns that can
// be NULL in the schema are typed as `string | number | null` so that
// TypeScript's strict-null checks remain satisfied without casting through any.

interface TradeRow {
  id: string;
  correlation_id: string;
  mode: string;
  trader_wallet: string;
  market_slug: string;
  outcome_token_id: string;
  side: string;
  amount_usd: number;
  price: number;
  decision: string;
  executed_at: string | null;
  tx_hash: string | null;
  status: string;
  pnl_usd: number | null;
  closed_at: string | null;
  error_category: string | null;
  error_message: string | null;
  created_at: string;
}

interface PositionRow {
  id: string;
  trade_id: string;
  market_slug: string;
  outcome_token_id: string;
  side: string;
  amount_usd: number;
  entry_price: number;
  current_price: number | null;
  unrealized_pnl_usd: number | null;
  stop_loss_price: number;
  opened_at: string;
  closed_at: string | null;
  close_reason: string | null;
  mode: string;
  high_water_mark: number | null;
  partial_exited_at: string | null;
  resolved_at: string | null;
  market_resolve_at: string | null;
}

interface TraderRow {
  wallet_address: string;
  alias: string | null;
  status: string;
  status_changed_at: string;
  status_reason: string;
  consecutive_losses: number;
  weekly_volume_usd: number;
  rolling_7d_roi: number;
  last_trade_at: string | null;
  backtest_score_json: string | null;
  added_at: string;
}

interface SessionRow {
  id: string;
  mode: string;
  started_at: string;
  ended_at: string | null;
  starting_balance_usd: number;
  ending_balance_usd: number | null;
  pnl_usd: number | null;
  trades_executed: number;
  trades_skipped: number;
  halt_reason: string | null;
}

interface EventRow {
  id: string;
  level: string;
  module: string;
  message: string;
  payload_json: string | null;
  correlation_id: string | null;
  timestamp: string;
}

interface ConsecutiveLossesRow {
  consecutive_losses: number;
}

// ─── Row → Domain mappers ────────────────────────────────────────────────────

function tradeFromRow(row: TradeRow): Trade {
  return {
    id: row.id,
    correlationId: row.correlation_id,
    mode: row.mode as BotMode,
    traderWallet: row.trader_wallet,
    marketSlug: row.market_slug,
    outcomeTokenId: row.outcome_token_id,
    side: row.side as OutcomeSide,
    amountUSD: row.amount_usd,
    price: row.price,
    decision: row.decision as TradeDecision,
    executedAt: row.executed_at,
    txHash: row.tx_hash,
    status: row.status as TradeStatus,
    pnlUSD: row.pnl_usd,
    closedAt: row.closed_at,
    errorCategory: row.error_category as ErrorCategory | null,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

function positionFromRow(row: PositionRow): Position {
  return {
    id: row.id,
    tradeId: row.trade_id,
    marketSlug: row.market_slug,
    outcomeTokenId: row.outcome_token_id,
    side: row.side as OutcomeSide,
    amountUSD: row.amount_usd,
    entryPrice: row.entry_price,
    currentPrice: row.current_price,
    unrealizedPnlUSD: row.unrealized_pnl_usd,
    stopLossPrice: row.stop_loss_price,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    closeReason: row.close_reason as CloseReason | null,
    mode: row.mode as BotMode,
    highWaterMark: row.high_water_mark,
    partialExitedAt: row.partial_exited_at,
    resolvedAt: row.resolved_at,
    marketResolveAt: row.market_resolve_at,
  };
}

function traderFromRow(row: TraderRow): Trader {
  let backtestScore: BacktestTraderScore | null = null;
  if (row.backtest_score_json) {
    backtestScore = JSON.parse(row.backtest_score_json) as BacktestTraderScore;
  }
  return {
    walletAddress: row.wallet_address,
    alias: row.alias ?? undefined,
    status: row.status as TraderStatus,
    statusChangedAt: row.status_changed_at,
    statusReason: row.status_reason,
    consecutiveLosses: row.consecutive_losses,
    weeklyVolumeUSD: row.weekly_volume_usd,
    rolling7dROI: row.rolling_7d_roi,
    lastTradeAt: row.last_trade_at,
    backtestScore,
    addedAt: row.added_at,
  };
}

function sessionFromRow(row: SessionRow): Session {
  return {
    id: row.id,
    mode: row.mode as BotMode,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    startingBalanceUSD: row.starting_balance_usd,
    endingBalanceUSD: row.ending_balance_usd,
    pnlUSD: row.pnl_usd,
    tradesExecuted: row.trades_executed,
    tradesSkipped: row.trades_skipped,
    haltReason: row.halt_reason,
  };
}

function eventFromRow(row: EventRow): BotEvent {
  let payload: object | null = null;
  if (row.payload_json) {
    payload = JSON.parse(row.payload_json) as object;
  }
  return {
    id: row.id,
    level: row.level as EventLevel,
    module: row.module,
    message: row.message,
    payload,
    correlationId: row.correlation_id,
    timestamp: row.timestamp,
  };
}

// ─── TradeRepo ───────────────────────────────────────────────────────────────

export const TradeRepo = {
  save(db: Database.Database, trade: Trade): void {
    db.prepare<
      [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        number,
        number,
        string,
        string | null,
        string | null,
        string,
        number | null,
        string | null,
        string | null,
        string | null,
      ]
    >(
      `INSERT INTO trades (
        id, correlation_id, mode, trader_wallet, market_slug, outcome_token_id,
        side, amount_usd, price, decision, executed_at, tx_hash, status,
        pnl_usd, closed_at, error_category, error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      trade.id,
      trade.correlationId,
      trade.mode,
      trade.traderWallet,
      trade.marketSlug,
      trade.outcomeTokenId,
      trade.side,
      trade.amountUSD,
      trade.price,
      trade.decision,
      trade.executedAt,
      trade.txHash,
      trade.status,
      trade.pnlUSD,
      trade.closedAt,
      trade.errorCategory,
      trade.errorMessage,
    );
  },

  findById(db: Database.Database, id: string): Trade | null {
    const row = db
      .prepare<[string], TradeRow>('SELECT * FROM trades WHERE id = ?')
      .get(id);
    return row ? tradeFromRow(row) : null;
  },


  findOpenByMode(db: Database.Database, mode: BotMode): Trade[] {
    const rows = db
      .prepare<[string], TradeRow>(
        `SELECT * FROM trades
         WHERE mode = ?
           AND status = 'filled'
           AND closed_at IS NULL`,
      )
      .all(mode);
    return rows.map(tradeFromRow);
  },

  findRecent(db: Database.Database, limit: number): Trade[] {
    const rows = db
      .prepare<[number], TradeRow>(
        `SELECT * FROM trades ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit);
    return rows.map(tradeFromRow);
  },

  findResolved(db: Database.Database, limit: number): Trade[] {
    const rows = db
      .prepare<[number], TradeRow>(
        `SELECT * FROM trades
         WHERE closed_at IS NOT NULL AND pnl_usd IS NOT NULL
         ORDER BY closed_at DESC
         LIMIT ?`,
      )
      .all(limit);
    return rows.map(tradeFromRow);
  },

  /**
   * Counts how often each individual filter failed across rejected trades,
   * optionally restricted to the last `sinceHours` hours.
   */
  countRejectionsByFilter(
    db: Database.Database,
    sinceHours: number,
  ): Array<{ filter: string; count: number }> {
    const cutoff = new Date(Date.now() - sinceHours * 3_600_000).toISOString();
    const rows = db
      .prepare<[string], { error_message: string | null }>(
        `SELECT error_message FROM trades
         WHERE status = 'rejected' AND created_at >= ?`,
      )
      .all(cutoff);

    const counts = new Map<string, number>();
    const prefix = 'Rejected by filters: ';
    for (const r of rows) {
      if (!r.error_message || !r.error_message.startsWith(prefix)) continue;
      const list = r.error_message.slice(prefix.length).split(',').map(s => s.trim()).filter(Boolean);
      for (const name of list) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return Array.from(counts, ([filter, count]) => ({ filter, count }))
      .sort((a, b) => b.count - a.count);
  },

  updateStatus(
    db: Database.Database,
    id: string,
    status: TradeStatus,
    pnlUSD?: number,
    closedAt?: string,
  ): void {
    db.prepare<[string, number | null, string | null, string]>(
      `UPDATE trades
       SET status = ?, pnl_usd = ?, closed_at = ?
       WHERE id = ?`,
    ).run(status, pnlUSD ?? null, closedAt ?? null, id);
  },

  updateError(
    db: Database.Database,
    id: string,
    category: ErrorCategory,
    message: string,
  ): void {
    db.prepare<[string, string, string]>(
      `UPDATE trades
       SET error_category = ?, error_message = ?, status = 'failed'
       WHERE id = ?`,
    ).run(category, message, id);
  },
} as const;

// ─── PositionRepo ────────────────────────────────────────────────────────────

export const PositionRepo = {
  save(db: Database.Database, position: Position): void {
    db.prepare<
      [
        string,
        string,
        string,
        string,
        string,
        number,
        number,
        number | null,
        number | null,
        number,
        string,
        string | null,
        string | null,
        string,
        string | null,
      ]
    >(
      `INSERT INTO positions (
        id, trade_id, market_slug, outcome_token_id, side, amount_usd,
        entry_price, current_price, unrealized_pnl_usd, stop_loss_price,
        opened_at, closed_at, close_reason, mode, market_resolve_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      position.id,
      position.tradeId,
      position.marketSlug,
      position.outcomeTokenId,
      position.side,
      position.amountUSD,
      position.entryPrice,
      position.currentPrice,
      position.unrealizedPnlUSD,
      position.stopLossPrice,
      position.openedAt,
      position.closedAt,
      position.closeReason,
      position.mode,
      position.marketResolveAt ?? null,
    );
  },

  findOpenByMode(db: Database.Database, mode: BotMode): Position[] {
    const rows = db
      .prepare<[string], PositionRow>(
        `SELECT * FROM positions WHERE mode = ? AND closed_at IS NULL`,
      )
      .all(mode);
    return rows.map(positionFromRow);
  },

  /**
   * Open positions whose market is at-or-past its scheduled end_date plus a
   * small grace window (or whose market_resolve_at is unknown — fall back to
   * checking everything in that case). Used by the fast-resolve sweep that
   * fires more often than the main poll loop. The grace window catches
   * markets that resolve a few seconds late.
   */
  findOpenLikelyResolved(
    db: Database.Database,
    mode: BotMode,
    graceSeconds: number,
  ): Position[] {
    const cutoff = new Date(Date.now() + graceSeconds * 1000).toISOString();
    const rows = db
      .prepare<[string, string], PositionRow>(
        `SELECT * FROM positions
         WHERE mode = ?
           AND closed_at IS NULL
           AND (market_resolve_at IS NULL OR market_resolve_at <= ?)`,
      )
      .all(mode, cutoff);
    return rows.map(positionFromRow);
  },

  findByMarket(
    db: Database.Database,
    marketSlug: string,
    mode: BotMode,
  ): Position | null {
    const row = db
      .prepare<[string, string], PositionRow>(
        `SELECT * FROM positions
         WHERE market_slug = ? AND mode = ? AND closed_at IS NULL
         LIMIT 1`,
      )
      .get(marketSlug, mode);
    return row ? positionFromRow(row) : null;
  },

  /**
   * Returns true if any position on (slug, side, mode) has been closed AT A
   * LOSS — used to block re-entry loops on markets where we already failed.
   *
   * Profitable closes (take-profit, mirror-sell with gain, resolved-win) do
   * NOT block re-entry: when the source trader keeps buying after we exit
   * a winner, copying their continued conviction has been net-positive in
   * historical data. Slippage and event_exposure filters still protect.
   *
   * The previous behavior (any close = blocked) was a leftover from when
   * the activity-dedup was broken — every poll re-saw the same buy signal
   * and we needed a second-line block. With seen_activities now catching
   * dupes upstream, we can relax this to losers-only.
   */
  hasClosedOnMarket(
    db: Database.Database,
    marketSlug: string,
    side: 'YES' | 'NO',
    mode: BotMode,
  ): boolean {
    const row = db
      .prepare<[string, string, string], { one: number }>(
        `SELECT 1 AS one FROM positions
         WHERE market_slug = ? AND side = ? AND mode = ?
           AND closed_at IS NOT NULL
           AND (unrealized_pnl_usd IS NULL OR unrealized_pnl_usd <= 0)
         LIMIT 1`,
      )
      .get(marketSlug, side, mode);
    return row !== undefined;
  },

  /**
   * Closes a position. The `closed_at IS NULL` guard makes this idempotent —
   * if two code paths race to close (e.g. resolved + trailing stop firing on
   * the same poll), only the first commits. Returns true when the close was
   * actually applied; false when the row was already closed.
   *
   * Pass `resolvedAt` only on the 'resolved' path — distinguishes "market
   * actually settled" from "we manually closed" so the dashboard can show
   * accurate bet duration even when the bot polls slowly.
   */
  close(
    db: Database.Database,
    id: string,
    closeReason: CloseReason,
    closedAt: string,
    pnlUSD: number,
    resolvedAt?: string,
  ): boolean {
    const result = db.prepare<[string, string, number, string | null, string]>(
      `UPDATE positions
       SET close_reason = ?, closed_at = ?, unrealized_pnl_usd = ?, resolved_at = COALESCE(?, resolved_at)
       WHERE id = ? AND closed_at IS NULL`,
    ).run(closeReason, closedAt, pnlUSD, resolvedAt ?? null, id);
    return result.changes > 0;
  },

  /**
   * Sets market_resolve_at on a position (only when currently NULL). Used by
   * the startup backfill that fills in the column for positions opened before
   * migration 007 introduced it.
   */
  setMarketResolveAt(
    db: Database.Database,
    id: string,
    marketResolveAt: string,
  ): void {
    db.prepare<[string, string]>(
      `UPDATE positions
       SET market_resolve_at = ?
       WHERE id = ? AND market_resolve_at IS NULL`,
    ).run(marketResolveAt, id);
  },

  /**
   * Force-overwrite market_resolve_at — used by the camelCase-fix backfill
   * to replace the bogus end-of-day fallback values (23:59 UTC) that the
   * old parser wrote when it failed to read the API's `endDate` field.
   */
  forceSetMarketResolveAt(
    db: Database.Database,
    id: string,
    marketResolveAt: string,
  ): void {
    db.prepare<[string, string]>(
      `UPDATE positions SET market_resolve_at = ? WHERE id = ?`,
    ).run(marketResolveAt, id);
  },

  updateCurrentPrice(
    db: Database.Database,
    id: string,
    currentPrice: number,
    unrealizedPnl: number,
  ): void {
    db.prepare<[number, number, string]>(
      `UPDATE positions
       SET current_price = ?, unrealized_pnl_usd = ?
       WHERE id = ?`,
    ).run(currentPrice, unrealizedPnl, id);
  },

  updateHighWaterMark(
    db: Database.Database,
    id: string,
    highWaterMark: number,
  ): void {
    db.prepare<[number, string]>(
      `UPDATE positions SET high_water_mark = ? WHERE id = ?`,
    ).run(highWaterMark, id);
  },

  applyPartialExit(
    db: Database.Database,
    id: string,
    remainingAmountUSD: number,
    partialExitedAt: string,
  ): void {
    db.prepare<[number, string, string]>(
      `UPDATE positions
       SET amount_usd = ?, partial_exited_at = ?
       WHERE id = ?`,
    ).run(remainingAmountUSD, partialExitedAt, id);
  },

  /**
   * Sum of realized P&L on positions closed today (UTC) in the given mode.
   * Used at boot to seed the risk-engine's dailyPnlUSD so that an intra-day
   * restart doesn't lose the morning's wins and trip the kill-switch on the
   * afternoon's losses alone.
   */
  sumTodayRealizedPnL(db: Database.Database, mode: BotMode): number {
    const row = db
      .prepare<[string], { total: number | null }>(
        `SELECT COALESCE(SUM(unrealized_pnl_usd), 0) AS total
         FROM positions
         WHERE mode = ?
           AND closed_at IS NOT NULL
           AND date(closed_at) = date('now')`,
      )
      .get(mode);
    return row?.total ?? 0;
  },

  /**
   * Realized P&L summary for closed positions in the given mode since a
   * specific ISO timestamp. Used to expose "clean run P&L" — the metrics
   * since the current bot session started — without losing historical data.
   * Pass `''` or omit to get lifetime (delegates to lifetimeSummary).
   */
  summarySince(db: Database.Database, mode: BotMode, sinceISO: string): {
    totalPnL: number;
    closedCount: number;
    wins: number;
    losses: number;
  } {
    if (!sinceISO) return PositionRepo.lifetimeSummary(db, mode);
    const row = db
      .prepare<[string, string], {
        total: number | null;
        n: number | null;
        wins: number | null;
        losses: number | null;
      }>(
        `SELECT
            COALESCE(SUM(unrealized_pnl_usd), 0) AS total,
            COUNT(*) AS n,
            SUM(CASE WHEN unrealized_pnl_usd > 0 THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN unrealized_pnl_usd < 0 THEN 1 ELSE 0 END) AS losses
         FROM positions
         WHERE mode = ?
           AND closed_at IS NOT NULL
           AND closed_at >= ?`,
      )
      .get(mode, sinceISO);
    return {
      totalPnL: row?.total ?? 0,
      closedCount: row?.n ?? 0,
      wins: row?.wins ?? 0,
      losses: row?.losses ?? 0,
    };
  },

  /**
   * All-time realized P&L summary across closed positions in the given mode.
   * Used by the dashboard to show lifetime performance (not just session/today).
   */
  lifetimeSummary(db: Database.Database, mode: BotMode): {
    totalPnL: number;
    closedCount: number;
    wins: number;
    losses: number;
  } {
    const row = db
      .prepare<[string], {
        total: number | null;
        n: number | null;
        wins: number | null;
        losses: number | null;
      }>(
        `SELECT
            COALESCE(SUM(unrealized_pnl_usd), 0) AS total,
            COUNT(*) AS n,
            SUM(CASE WHEN unrealized_pnl_usd > 0 THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN unrealized_pnl_usd < 0 THEN 1 ELSE 0 END) AS losses
         FROM positions
         WHERE mode = ?
           AND closed_at IS NOT NULL`,
      )
      .get(mode);
    return {
      totalPnL: row?.total ?? 0,
      closedCount: row?.n ?? 0,
      wins: row?.wins ?? 0,
      losses: row?.losses ?? 0,
    };
  },
} as const;

// ─── TraderRepo ──────────────────────────────────────────────────────────────

export const TraderRepo = {
  upsert(db: Database.Database, trader: Trader): void {
    const backtestScoreJson = trader.backtestScore
      ? JSON.stringify(trader.backtestScore)
      : null;

    db.prepare<
      [
        string,
        string | null,
        string,
        string,
        string,
        number,
        number,
        number,
        string | null,
        string | null,
        string,
      ]
    >(
      `INSERT INTO traders (
        wallet_address, alias, status, status_changed_at, status_reason,
        consecutive_losses, weekly_volume_usd, rolling_7d_roi,
        last_trade_at, backtest_score_json, added_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wallet_address) DO UPDATE SET
        alias              = excluded.alias,
        status             = excluded.status,
        status_changed_at  = excluded.status_changed_at,
        status_reason      = excluded.status_reason,
        consecutive_losses = excluded.consecutive_losses,
        weekly_volume_usd  = excluded.weekly_volume_usd,
        rolling_7d_roi     = excluded.rolling_7d_roi,
        last_trade_at      = excluded.last_trade_at,
        backtest_score_json = excluded.backtest_score_json`,
    ).run(
      trader.walletAddress,
      trader.alias ?? null,
      trader.status,
      trader.statusChangedAt,
      trader.statusReason,
      trader.consecutiveLosses,
      trader.weeklyVolumeUSD,
      trader.rolling7dROI,
      trader.lastTradeAt,
      backtestScoreJson,
      trader.addedAt,
    );
  },

  findAll(db: Database.Database): Trader[] {
    const rows = db
      .prepare<[], TraderRow>('SELECT * FROM traders ORDER BY added_at DESC')
      .all();
    return rows.map(traderFromRow);
  },

  findActive(db: Database.Database): Trader[] {
    const rows = db
      .prepare<[], TraderRow>(
        `SELECT * FROM traders WHERE status = 'ACTIVE' ORDER BY added_at DESC`,
      )
      .all();
    return rows.map(traderFromRow);
  },

  updateStatus(
    db: Database.Database,
    wallet: string,
    status: TraderStatus,
    reason: string,
  ): void {
    db.prepare<[string, string, string]>(
      `UPDATE traders
       SET status = ?, status_changed_at = datetime('now'), status_reason = ?
       WHERE wallet_address = ?`,
    ).run(status, reason, wallet);
  },

  incrementConsecutiveLosses(db: Database.Database, wallet: string): number {
    db.prepare<[string]>(
      `UPDATE traders
       SET consecutive_losses = consecutive_losses + 1
       WHERE wallet_address = ?`,
    ).run(wallet);

    const row = db
      .prepare<[string], ConsecutiveLossesRow>(
        'SELECT consecutive_losses FROM traders WHERE wallet_address = ?',
      )
      .get(wallet);

    if (!row) {
      throw new Error(`Trader not found: ${wallet}`);
    }
    return row.consecutive_losses;
  },

  resetConsecutiveLosses(db: Database.Database, wallet: string): void {
    db.prepare<[string]>(
      `UPDATE traders SET consecutive_losses = 0 WHERE wallet_address = ?`,
    ).run(wallet);
  },
} as const;

// ─── SessionRepo ─────────────────────────────────────────────────────────────

export const SessionRepo = {
  create(db: Database.Database, session: Session): void {
    db.prepare<
      [
        string,
        string,
        string,
        string | null,
        number,
        number | null,
        number | null,
        number,
        number,
        string | null,
      ]
    >(
      `INSERT INTO sessions (
        id, mode, started_at, ended_at, starting_balance_usd,
        ending_balance_usd, pnl_usd, trades_executed, trades_skipped, halt_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      session.id,
      session.mode,
      session.startedAt,
      session.endedAt,
      session.startingBalanceUSD,
      session.endingBalanceUSD,
      session.pnlUSD,
      session.tradesExecuted,
      session.tradesSkipped,
      session.haltReason,
    );
  },

  close(
    db: Database.Database,
    id: string,
    endingBalance: number,
    pnlUSD: number,
    haltReason?: string,
  ): void {
    db.prepare<[number, number, string | null, string]>(
      `UPDATE sessions
       SET ended_at = datetime('now'),
           ending_balance_usd = ?,
           pnl_usd = ?,
           halt_reason = ?
       WHERE id = ?`,
    ).run(endingBalance, pnlUSD, haltReason ?? null, id);
  },

  findLatest(db: Database.Database): Session | null {
    const row = db
      .prepare<[], SessionRow>(
        'SELECT * FROM sessions ORDER BY started_at DESC LIMIT 1',
      )
      .get();
    return row ? sessionFromRow(row) : null;
  },
} as const;

// ─── SeenActivityRepo ────────────────────────────────────────────────────────

export const SeenActivityRepo = {
  /** True when this txHash has already been processed in the given mode. */
  has(db: Database.Database, txHash: string, mode: BotMode): boolean {
    const row = db
      .prepare<[string, string], { one: number }>(
        `SELECT 1 AS one FROM seen_activities WHERE tx_hash = ? AND mode = ? LIMIT 1`,
      )
      .get(txHash, mode);
    return row !== undefined;
  },

  /** Mark txHash as seen. Idempotent (PRIMARY KEY collision is silently ignored). */
  mark(db: Database.Database, txHash: string, mode: BotMode): void {
    db.prepare<[string, string]>(
      `INSERT OR IGNORE INTO seen_activities (tx_hash, mode) VALUES (?, ?)`,
    ).run(txHash, mode);
  },

  /** Bulk-mark — used when ingesting a batch of activities. */
  markMany(db: Database.Database, txHashes: string[], mode: BotMode): void {
    if (txHashes.length === 0) return;
    const stmt = db.prepare<[string, string]>(
      `INSERT OR IGNORE INTO seen_activities (tx_hash, mode) VALUES (?, ?)`,
    );
    db.transaction((rows: string[]) => {
      for (const h of rows) stmt.run(h, mode);
    })(txHashes);
  },

  /** Drop entries older than `cutoffISO`. Keeps the table bounded. */
  purgeOlderThan(db: Database.Database, cutoffISO: string): number {
    const res = db
      .prepare<[string]>(`DELETE FROM seen_activities WHERE seen_at < ?`)
      .run(cutoffISO);
    return res.changes;
  },
} as const;

// ─── EventRepo ───────────────────────────────────────────────────────────────

export const EventRepo = {
  save(db: Database.Database, event: BotEvent): void {
    const payloadJson = event.payload ? JSON.stringify(event.payload) : null;

    db.prepare<
      [string, string, string, string, string | null, string | null, string]
    >(
      `INSERT INTO events (id, level, module, message, payload_json, correlation_id, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.level,
      event.module,
      event.message,
      payloadJson,
      event.correlationId,
      event.timestamp,
    );
  },

  findRecent(db: Database.Database, limit: number): BotEvent[] {
    const rows = db
      .prepare<[number], EventRow>(
        'SELECT * FROM events ORDER BY timestamp DESC LIMIT ?',
      )
      .all(limit);
    return rows.map(eventFromRow);
  },

  findByLevel(
    db: Database.Database,
    level: EventLevel,
    limit: number,
  ): BotEvent[] {
    const rows = db
      .prepare<[string, number], EventRow>(
        'SELECT * FROM events WHERE level = ? ORDER BY timestamp DESC LIMIT ?',
      )
      .all(level, limit);
    return rows.map(eventFromRow);
  },
} as const;
