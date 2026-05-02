import 'dotenv/config';

import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';

import fs from 'fs';
import { createChildLogger, setErrorAlertHandler } from './logger';
import { getConfig } from './config';
import { runStartupHealthCheck } from './health-checks';
import { initDatabase, getDb, closeDb } from './persistence/database';
import {
  TradeRepo,
  PositionRepo,
  SessionRepo,
  TraderRepo,
  EventRepo,
  SeenActivityRepo,
} from './persistence/repositories';
import { createRiskEngine, classifyMarket, classifyMarketBuckets, lookupBucketValue, extractEventKey, extractCryptoSlotKey } from './risk-engine';
import { createTraderSelector, fetchTraderTrades, probeRecentActivity, computePinnedWallets } from './trader-selector';
import { categorizeError, withRetry, handleFatalError } from './error-handler';
import { createDiscordAlerter } from './alerts/discord';
import { createTelegramBot } from './alerts/telegram';
import { isShadowMode, shadowLog } from './modes/shadow';
import {
  isLiveMode,
  bullpenBuy,
  bullpenSell,
  assertLiveConfirmed,
  type NormalizedOrderResult,
} from './modes/live';
import { createDashboard } from './dashboard/server';
import * as btcBot from './btc-strategy';
import { runBullpenDiagnostics } from './diagnostics';
import { fetchMarketInfo, getCurrentPrice, getCachedMarketInfo, prefetchMarketInfo, inferResolveAtFromSlug } from './market-data';
import { exportTrades, exportState } from './persistence/json-export';
import { fetchPolymarketBalance } from './polymarket-api/wallet';

import type {
  BotMode,
  OutcomeSide,
  Position,
  RawTraderActivity,
  RiskDecision,
  Trade,
  Session,
  ErrorCategory,
} from './types';

// ─── Module-level singletons ─────────────────────────────────────────────────

const log = createChildLogger('bot-core');

/** Set to true by halt(); never reset within a process lifetime. */
let halted = false;

/** Active session ID — populated after createSession() */
let currentSessionId = '';
// Boot timestamp of the current bot run (ISO). Used to compute "Run P&L":
// realized P&L from positions closed AFTER this timestamp. Lets us see fresh
// metrics every restart without nuking historical data.
let runStartedAt = '';

/** Runtime mode — can be changed via dashboard command */
let runtimeMode: BotMode = 'shadow';

// ─── Promisified execFile ────────────────────────────────────────────────────

const execFileAsync = promisify(execFile);

// ─── halt ────────────────────────────────────────────────────────────────────

/**
 * Marks the bot as halted, closes the current session, sends a Discord alert,
 * and logs a critical (fatal) message. Does NOT exit the process so the
 * dashboard can continue to serve.
 */
async function halt(reason: string, category: string): Promise<void> {
  if (halted) return; // idempotent
  halted = true;

  log.fatal({ reason, category }, 'Bot halted');

  // Close the current session in the DB.
  if (currentSessionId) {
    try {
      const db = getDb();
      SessionRepo.close(db, currentSessionId, 0, 0, reason);
    } catch (err) {
      log.error(
        { error: err instanceof Error ? err.message : String(err) },
        'Failed to close session in DB during halt',
      );
    }
  }

  // Send Discord alert — fire-and-forget; swallow failures.
  try {
    const config = getConfig();
    const alerter = createDiscordAlerter(config);
    await alerter.alertBotHalted(reason, category);
  } catch (err) {
    log.error(
      { error: err instanceof Error ? err.message : String(err) },
      'Failed to send Discord halt alert',
    );
  }
}

// ─── Shadow Realism Engine ────────────────────────────────────────────────────
//
// Naive shadow P&L assumes perfect fills at the decision price, no fees, and
// instant settlement. Live reality is harsher: Polymarket charges fees on
// every fill (2% round-trip typical), market makers move price between
// decision and fill (slippage 1-3%), and partial fills shave 1-2% more.
//
// Without correction, shadow shows "+$11k lifetime" but that exact same
// strategy in LIVE would net ~50-65% of that. Better to be honest with
// ourselves: subtract a realistic haircut at every shadow close.
//
// Tunable via config; default = 3% one-way (≈6% round-trip).
function shadowAdjustPnL(rawPnl: number, marketSlug: string, mode: BotMode): number {
  if (isLiveMode(mode)) return rawPnl; // live already has real fees baked in
  const cfg = getConfig();
  const enabled = cfg.risk.shadowRealism?.enabled ?? true;
  if (!enabled) return rawPnl;
  const buckets = classifyMarketBuckets(marketSlug, '');
  const haircut = lookupBucketValue(
    cfg.risk.shadowRealism?.haircutByBucket,
    buckets,
    cfg.risk.shadowRealism?.defaultHaircut ?? 0.06,
  );
  // Apply a flat percentage haircut on the *absolute* P&L magnitude. A win
  // gets reduced (we capture less); a loss gets WORSE (we lose a bit more
  // because we paid fees on the way in too). This mirrors how live fees hit
  // both sides: they don't refund you on losing trades.
  return rawPnl - Math.abs(rawPnl) * haircut;
}

// ─── emergencyStopAll ────────────────────────────────────────────────────────

/**
 * Panic exit: halts the bot, attempts to liquidate every open position via
 * bullpen sell --max (live mode) or mark them closed at current price (shadow),
 * sends a Telegram/Discord alert, then exits the process. Designed to be the
 * "kill everything" lever when the bot misbehaves at 3am and you want capital
 * out of the market immediately.
 *
 * Returns a summary so the caller can report what happened.
 */
export async function emergencyStopAll(reason: string): Promise<{
  attempted: number;
  filled: number;
  failed: number;
  errors: string[];
}> {
  await halt(`Emergency stop: ${reason}`, 'EMERGENCY');
  const db = getDb();
  const open = PositionRepo.findOpenByMode(db, runtimeMode);
  const summary = { attempted: open.length, filled: 0, failed: 0, errors: [] as string[] };
  log.fatal({ count: open.length, reason, mode: runtimeMode }, '[emergency] liquidating ALL open positions');

  for (const pos of open) {
    try {
      const shares = pos.amountUSD / Math.max(pos.entryPrice, 0.01);
      if (isLiveMode(runtimeMode)) {
        const result = await bullpenSell({
          marketSlug: pos.marketSlug,
          side: pos.side,
          shares: null, // --max
        });
        const exitUSD = result.amountUSD || 0;
        const realizedPnL = exitUSD - pos.amountUSD;
        if (result.status === 'failed') {
          summary.failed += 1;
          summary.errors.push(`${pos.marketSlug}: bullpen UNMATCHED`);
          log.error({ slug: pos.marketSlug, raw: result.raw }, '[emergency] sell unmatched');
        } else {
          summary.filled += 1;
          PositionRepo.close(db, pos.id, 'manual', new Date().toISOString(), realizedPnL);
          TradeRepo.updateStatus(db, pos.tradeId, 'filled', realizedPnL, new Date().toISOString());
          riskEngine.applyRealizedPnL(realizedPnL);
          log.info({ slug: pos.marketSlug, realizedPnL: realizedPnL.toFixed(2) }, '[emergency] position liquidated');
        }
      } else {
        // Shadow: close at current price (best estimate). We don't fetch a
        // fresh price here — the caller wants speed over accuracy.
        const exitPrice = pos.currentPrice ?? pos.entryPrice;
        const realizedPnL = shares * (exitPrice - pos.entryPrice);
        PositionRepo.close(db, pos.id, 'manual', new Date().toISOString(), realizedPnL);
        TradeRepo.updateStatus(db, pos.tradeId, 'filled', realizedPnL, new Date().toISOString());
        riskEngine.applyRealizedPnL(realizedPnL);
        summary.filled += 1;
        log.info({ slug: pos.marketSlug, realizedPnL: realizedPnL.toFixed(2) }, '[emergency] shadow position closed');
      }
    } catch (err) {
      summary.failed += 1;
      const msg = err instanceof Error ? err.message : String(err);
      summary.errors.push(`${pos.marketSlug}: ${msg}`);
      log.error({ slug: pos.marketSlug, err: msg }, '[emergency] sell threw');
    }
  }

  log.fatal(summary, '[emergency] liquidation complete — exiting process in 3s');
  setTimeout(() => process.exit(0), 3000);
  return summary;
}

// Module-level reference so emergencyStopAll can talk to the live risk engine
// without each call site having to thread it through. Set during startBot().
let riskEngine: ReturnType<typeof createRiskEngine>;

// ─── placeOrder ──────────────────────────────────────────────────────────────

/**
 * Executes (or simulates) a trade based on the risk decision and current mode.
 *
 * Shadow mode: logs the simulated trade and writes a filled record to the DB.
 * Live mode:   runs `bullpen polymarket buy …` with up to 3 retry attempts for
 *              RECOVERABLE errors, then persists the result.
 */
async function placeOrder(
  decision: RiskDecision,
  mode: BotMode,
  extras: { price: number; outcomeTokenId: string; stopLossFraction: number },
): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();

  // ── Shadow mode ────────────────────────────────────────────────────────────
  if (isShadowMode(mode)) {
    shadowLog(decision);

    const tradeId = randomUUID();
    const trade: Trade = {
      id: tradeId,
      correlationId: decision.id,
      mode,
      traderWallet: decision.traderWallet,
      marketSlug: decision.marketSlug,
      outcomeTokenId: extras.outcomeTokenId,
      side: decision.side,
      amountUSD: decision.finalAmountUSD,
      price: extras.price,
      decision: decision.decision,
      executedAt: now,
      txHash: null,
      status: 'filled',
      pnlUSD: null,
      closedAt: null,
      errorCategory: null,
      errorMessage: null,
    };

    // Cache the market's scheduled end_date so the fast-resolve sweep can
    // target this position when its market is about to expire. Slug
    // inference is the fallback for updown markets when the API's end_date
    // is missing — without it, every updown opened in this session would
    // have NULL market_resolve_at and the dashboard countdown stays blank.
    const cachedInfo = getCachedMarketInfo(decision.marketSlug);
    const marketResolveAt = cachedInfo?.endDate ?? inferResolveAtFromSlug(decision.marketSlug);

    const position: Position = {
      id: randomUUID(),
      tradeId,
      marketSlug: decision.marketSlug,
      outcomeTokenId: extras.outcomeTokenId,
      side: decision.side,
      amountUSD: decision.finalAmountUSD,
      entryPrice: extras.price,
      currentPrice: extras.price,
      unrealizedPnlUSD: 0,
      stopLossPrice: Math.max(0.01, extras.price * extras.stopLossFraction),
      openedAt: now,
      closedAt: null,
      closeReason: null,
      mode,
      marketResolveAt,
    };

    // Atomic — trade + position commit together or not at all. Prevents the
    // orphaned-trade bug where the position INSERT failed silently and the
    // bot continued running with a trade row but no MTM context.
    try {
      db.transaction(() => {
        TradeRepo.save(db, trade);
        PositionRepo.save(db, position);
      })();
    } catch (err) {
      log.error(
        {
          marketSlug: decision.marketSlug,
          tradeId,
          err: err instanceof Error ? err.message : String(err),
        },
        '🚨 Shadow trade+position transaction FAILED — neither row persisted',
      );
      throw err;
    }

    log.info(
      {
        tradeId: trade.id,
        marketSlug: trade.marketSlug,
        side: trade.side,
        amountUSD: trade.amountUSD,
        price: trade.price,
        marketResolveAt,
      },
      'Shadow trade + position recorded',
    );

    return;
  }

  // ── Live mode ──────────────────────────────────────────────────────────────

  // Pre-trade slippage check — refetch the live orderbook price right before
  // submitting to bullpen. Between the moment we made the decision and now,
  // 1-3 seconds pass; in fast crypto-updown markets the price can move > 5%.
  // If the market has moved beyond livePreTradeSlippageMaxPercent, abort —
  // better to skip than fill at a worse-than-expected price.
  const livePreTradeMaxSlippage = getConfig().risk.livePreTradeSlippageMaxPercent ?? 0.02;
  if (livePreTradeMaxSlippage > 0) {
    try {
      const liveCheck = await getCurrentPrice(decision.marketSlug, extras.outcomeTokenId);
      if (liveCheck.closed) {
        log.warn(
          { marketSlug: decision.marketSlug },
          '[live] pre-trade check: market already resolved — abort',
        );
        return;
      }
      if (liveCheck.price !== null && liveCheck.price > 0) {
        const drift = Math.abs(liveCheck.price - extras.price) / extras.price;
        if (drift > livePreTradeMaxSlippage) {
          log.warn(
            {
              marketSlug: decision.marketSlug,
              decisionPrice: extras.price.toFixed(3),
              livePrice: liveCheck.price.toFixed(3),
              driftPct: (drift * 100).toFixed(1),
              maxPct: (livePreTradeMaxSlippage * 100).toFixed(1),
            },
            '[live] pre-trade slippage exceeded — abort order',
          );
          return;
        }
      }
    } catch (err) {
      log.warn(
        { marketSlug: decision.marketSlug, err: err instanceof Error ? err.message : String(err) },
        '[live] pre-trade price check threw — proceeding without slippage gate',
      );
    }
  }

  // Pre-persist a pending record so we can update it regardless of outcome.
  const tradeId = randomUUID();
  const pendingTrade: Trade = {
    id: tradeId,
    correlationId: decision.id,
    mode,
    traderWallet: decision.traderWallet,
    marketSlug: decision.marketSlug,
    outcomeTokenId: extras.outcomeTokenId,
    side: decision.side,
    amountUSD: decision.finalAmountUSD,
    price: extras.price,
    decision: decision.decision,
    executedAt: null,
    txHash: null,
    status: 'pending',
    pnlUSD: null,
    closedAt: null,
    errorCategory: null,
    errorMessage: null,
  };
  TradeRepo.save(db, pendingTrade);

  let result: NormalizedOrderResult;
  try {
    result = await withRetry(
      () =>
        bullpenBuy({
          marketSlug: decision.marketSlug,
          side: decision.side,
          amountUSD: decision.finalAmountUSD,
        }),
      3,
      `placeOrder:${decision.marketSlug}`,
    );
  } catch (err) {
    const { category, message } = categorizeError(err);
    log.error(
      { tradeId, marketSlug: decision.marketSlug, category, message },
      'bullpen buy failed',
    );
    TradeRepo.updateError(db, tradeId, category as ErrorCategory, message);
    handleFatalError(category, message, () => {
      void halt(message, category);
    });
    return;
  }

  if (result.status === 'failed') {
    const message = `Bullpen order unmatched: ${JSON.stringify(result.raw).slice(0, 200)}`;
    log.error({ tradeId, marketSlug: decision.marketSlug, raw: result.raw }, 'Live buy unmatched');
    TradeRepo.updateError(db, tradeId, 'UNKNOWN', message);
    return;
  }

  const executedStatus: Trade['status'] = result.status === 'filled' ? 'filled' : 'pending';

  // Persist fill details
  TradeRepo.updateStatus(db, tradeId, executedStatus);
  try {
    db.prepare<[number, number, string | null, string, string]>(
      `UPDATE trades
       SET price = ?, amount_usd = ?, tx_hash = ?, executed_at = ?
       WHERE id = ?`,
    ).run(
      result.avgPrice || extras.price,
      result.amountUSD || decision.finalAmountUSD,
      result.txHash,
      new Date().toISOString(),
      tradeId,
    );
  } catch (err) {
    log.error(
      { tradeId, error: err instanceof Error ? err.message : String(err) },
      'Failed to update trade after execution',
    );
  }

  log.info(
    {
      tradeId,
      txHash: result.txHash,
      marketSlug: decision.marketSlug,
      side: decision.side,
      amountUSD: result.amountUSD,
      shares: result.shares,
      price: result.avgPrice,
      status: executedStatus,
      raw: result.raw.status,
    },
    'Live trade executed',
  );

  // Create position for filled live trades — enables mark-to-market + stop loss
  if (executedStatus === 'filled') {
    const entryPrice = result.avgPrice || extras.price;
    const filledUSD = result.amountUSD || decision.finalAmountUSD;
    const cachedInfo = getCachedMarketInfo(decision.marketSlug);
    const position: Position = {
      id: randomUUID(),
      tradeId,
      marketSlug: decision.marketSlug,
      outcomeTokenId: extras.outcomeTokenId,
      side: decision.side,
      amountUSD: filledUSD,
      entryPrice,
      currentPrice: entryPrice,
      unrealizedPnlUSD: 0,
      stopLossPrice: Math.max(0.01, entryPrice * extras.stopLossFraction),
      openedAt: new Date().toISOString(),
      closedAt: null,
      closeReason: null,
      mode,
      marketResolveAt: cachedInfo?.endDate ?? inferResolveAtFromSlug(decision.marketSlug),
    };
    try {
      PositionRepo.save(db, position);
    } catch (err) {
      log.error(
        { tradeId, err: err instanceof Error ? err.message : String(err) },
        '🚨 Live position save FAILED — trade filled on-chain but DB has no position row',
      );
      throw err;
    }
  }
}

// ─── createSession ───────────────────────────────────────────────────────────

function createSession(mode: BotMode, startingBalance: number): Session {
  const session: Session = {
    id: randomUUID(),
    mode,
    startedAt: new Date().toISOString(),
    endedAt: null,
    startingBalanceUSD: startingBalance,
    endingBalanceUSD: null,
    pnlUSD: null,
    tradesExecuted: 0,
    tradesSkipped: 0,
    haltReason: null,
  };

  const db = getDb();
  SessionRepo.create(db, session);

  return session;
}

// ─── pollOnce ────────────────────────────────────────────────────────────────

// ─── Auto-redeem resolved positions ──────────────────────────────────────────

/**
 * Calls `bullpen polymarket redeem` to collect winnings from resolved markets.
 * Fire-and-forget — errors are logged but never propagate.
 */
async function autoRedeem(mode: BotMode): Promise<void> {
  if (isShadowMode(mode)) return; // nothing to redeem in shadow mode

  try {
    const { stdout } = await execFileAsync('bullpen', ['polymarket', 'redeem', '--output', 'json'], { timeout: 30000 });
    const parsed = JSON.parse(stdout || '[]') as unknown;
    const redeemed = Array.isArray(parsed) ? parsed.length : 0;
    if (redeemed > 0) {
      log.info({ redeemed }, '💰 Auto-redeemed resolved positions');
    }
  } catch (err) {
    // redeem failing is non-fatal — log and move on
    log.debug({ error: err instanceof Error ? err.message : String(err) }, 'Auto-redeem skipped or unavailable');
  }
}

// ─── Proportional sell ────────────────────────────────────────────────────────

/**
 * When a tracked trader sells, mirror it proportionally against our open position.
 * The sell fraction = traderSellUSD / traderOriginalBuyUSD, clamped to [0, 1].
 * If we have no position, skip.
 */
async function mirrorSell(
  activity: RawTraderActivity,
  mode: BotMode,
  riskEngine: ReturnType<typeof createRiskEngine>,
): Promise<void> {
  const db = getDb();
  const position = PositionRepo.findByMarket(db, activity.marketSlug, mode);
  if (!position) {
    // Promoted from debug → info because copy-out is critical alpha. Now we can
    // measure whether the trader's exits arrive AFTER our position already
    // closed (stop/TP/resolve) vs the slug never matched at all. The wallet
    // helps identify whether pinned traders' exits are being missed.
    log.info(
      { market: activity.marketSlug, wallet: activity.traderWallet, sellUSD: activity.amountUSD },
      '[sell] no open position to mirror — skipped',
    );
    return;
  }

  // Use current price if available, else the trader's sell price as a proxy
  const exitPrice = (position.currentPrice && position.currentPrice > 0)
    ? position.currentPrice
    : activity.price;
  const shares = position.amountUSD / Math.max(position.entryPrice, 0.01);
  const rawPnl = shares * (exitPrice - position.entryPrice);
  const realizedPnL = shadowAdjustPnL(rawPnl, activity.marketSlug, mode);

  if (isShadowMode(mode)) {
    log.info(
      { market: activity.marketSlug, exitPrice, rawPnl: rawPnl.toFixed(2), realizedPnL: realizedPnL.toFixed(2) },
      '[shadow] Proportional sell mirrored — closing position',
    );
    const ts = new Date().toISOString();
    const applied = PositionRepo.close(db, position.id, 'manual', ts, realizedPnL);
    if (!applied) return; // already closed by another path
    TradeRepo.updateStatus(db, position.tradeId, 'filled', realizedPnL, ts);
    riskEngine.applyRealizedPnL(realizedPnL);
    return;
  }

  try {
    // Mirror the trader's sell fraction proportionally against our position.
    // Fraction = traderSellUSD / traderOriginalBuyUSD, clamped to [0,1].
    // We close the full position when we can't back-derive trader's original buy size,
    // which matches the original "close-out" semantics of this function.
    const result = await bullpenSell({
      marketSlug: activity.marketSlug,
      side: position.side,
      shares: null, // --max: close full position
    });

    if (result.status === 'failed') {
      log.error({ market: activity.marketSlug, raw: result.raw }, '[live] Sell unmatched');
      return;
    }

    const exitUSD = result.amountUSD || position.amountUSD;
    const realizedPnLLive = exitUSD - position.amountUSD;

    log.info(
      {
        market: activity.marketSlug,
        txHash: result.txHash,
        shares: result.shares,
        exitUSD,
        realizedPnL: realizedPnLLive.toFixed(2),
      },
      '[live] Proportional sell executed',
    );
    const tsLive = new Date().toISOString();
    const appliedLive = PositionRepo.close(db, position.id, 'manual', tsLive, realizedPnLLive);
    if (!appliedLive) return; // already closed by another path
    TradeRepo.updateStatus(db, position.tradeId, 'filled', realizedPnLLive, tsLive);
    riskEngine.applyRealizedPnL(realizedPnLLive);
  } catch (err) {
    log.error({ market: activity.marketSlug, error: err instanceof Error ? err.message : String(err) }, 'Proportional sell failed');
  }
}

/**
 * Fast-resolve sweep — runs more frequently than the full MTM loop. Checks
 * ONLY positions whose market_resolve_at is in the past (or unknown), and
 * closes any whose API now reports closed=true. Skips MTM, stop/TP, etc.
 *
 * Without this, a 5-min crypto-updown market that resolves in seconds can
 * sit "open" in the DB for up to one full pollIntervalSeconds — distorting
 * the bot's exposure accounting and the dashboard's bet-duration display.
 *
 * `graceSeconds` lets us catch markets that resolve just before their stated
 * end_date (Polymarket sometimes reports closed=true a few seconds early).
 */
async function fastResolveSweep(
  mode: BotMode,
  riskEngine: ReturnType<typeof createRiskEngine>,
  graceSeconds: number,
): Promise<void> {
  if (halted) return;
  const db = getDb();
  const positions = PositionRepo.findOpenLikelyResolved(db, mode, graceSeconds);
  if (positions.length === 0) return;

  for (const pos of positions) {
    if (halted) break;
    const { price, closed, outcomeWon } = await getCurrentPrice(pos.marketSlug, pos.outcomeTokenId);

    // Same zombie path as updateOpenPositions — duplicated here so the fast
    // sweep, which runs every 8s, doesn't have to wait for the slower
    // pollIntervalSeconds tick to clear stale positions blocking exposure.
    if (price === null) {
      const ZOMBIE_GRACE_MS = 2 * 3_600_000;
      if (pos.marketResolveAt) {
        const resolveTs = Date.parse(pos.marketResolveAt);
        if (Number.isFinite(resolveTs) && Date.now() - resolveTs > ZOMBIE_GRACE_MS) {
          const fallbackPnL = pos.unrealizedPnlUSD ?? 0;
          const ts = new Date().toISOString();
          const applied = PositionRepo.close(db, pos.id, 'manual', ts, fallbackPnL, pos.marketResolveAt);
          if (applied) {
            TradeRepo.updateStatus(db, pos.tradeId, 'filled', fallbackPnL, ts);
            riskEngine.applyRealizedPnL(fallbackPnL);
            log.warn(
              { market: pos.marketSlug, fallbackPnL: fallbackPnL.toFixed(2) },
              '[fast-resolve] 🧟 Stale position force-closed (API gave up)',
            );
          }
        }
      }
      continue;
    }
    if (!closed) continue;

    const shares = pos.amountUSD / Math.max(pos.entryPrice, 0.01);
    const finalValue = shares * price;
    const rawPnl = finalValue - pos.amountUSD;
    const realizedPnL = shadowAdjustPnL(rawPnl, pos.marketSlug, mode);
    const detectedAt = new Date().toISOString();
    let resolvedAt = detectedAt;
    if (pos.marketResolveAt) {
      const marketTs = Date.parse(pos.marketResolveAt);
      if (Number.isFinite(marketTs) && marketTs <= Date.now()) {
        resolvedAt = pos.marketResolveAt;
      }
    }

    const closeApplied = PositionRepo.close(
      db,
      pos.id,
      'resolved',
      detectedAt,
      realizedPnL,
      resolvedAt,
    );
    if (!closeApplied) continue;
    TradeRepo.updateStatus(db, pos.tradeId, 'filled', realizedPnL, detectedAt);
    riskEngine.applyRealizedPnL(realizedPnL);

    const detectionLagSec = (Date.parse(detectedAt) - Date.parse(resolvedAt)) / 1000;
    log.info(
      {
        market: pos.marketSlug,
        outcomeWon,
        realizedPnL: realizedPnL.toFixed(2),
        resolvedAt,
        detectionLagSec: detectionLagSec.toFixed(1),
      },
      '[fast-resolve] 🎯 Market resolved — position closed',
    );
  }

  // Recompute open exposure after closes — fast loop must keep risk-engine in sync
  const stillOpen = PositionRepo.findOpenByMode(db, mode);
  const exposure = stillOpen.reduce((sum, p) => sum + p.amountUSD, 0);
  riskEngine.updateOpenExposure(exposure);
}

/**
 * Mark-to-market all open positions in the given mode:
 * - Fetches current price per position
 * - Updates unrealized P&L on each
 * - Closes positions whose price hit stop loss (realized loss)
 * - Closes positions in resolved markets (realized win/loss based on resolution)
 */
async function updateOpenPositions(
  mode: BotMode,
  riskEngine: ReturnType<typeof createRiskEngine>,
): Promise<void> {
  const db = getDb();
  const positions = PositionRepo.findOpenByMode(db, mode);
  if (positions.length === 0) return;

  for (const pos of positions) {
    if (halted) break;
    const { price, closed, outcomeWon } = await getCurrentPrice(pos.marketSlug, pos.outcomeTokenId);

    // Mid-session zombie path: if the API stopped returning a price BUT the
    // market's scheduled resolve time passed >2h ago, force-close with last
    // known PnL. Without this, a single such position blocks every new entry
    // in its category via group_exposure / event_exposure for hours.
    if (price === null) {
      const ZOMBIE_GRACE_MS = 2 * 3_600_000;
      if (pos.marketResolveAt) {
        const resolveTs = Date.parse(pos.marketResolveAt);
        if (Number.isFinite(resolveTs) && Date.now() - resolveTs > ZOMBIE_GRACE_MS) {
          const fallbackPnL = pos.unrealizedPnlUSD ?? 0;
          const ts = new Date().toISOString();
          const applied = PositionRepo.close(db, pos.id, 'manual', ts, fallbackPnL, pos.marketResolveAt);
          if (applied) {
            TradeRepo.updateStatus(db, pos.tradeId, 'filled', fallbackPnL, ts);
            riskEngine.applyRealizedPnL(fallbackPnL);
            log.warn(
              { market: pos.marketSlug, fallbackPnL: fallbackPnL.toFixed(2), marketResolveAt: pos.marketResolveAt },
              '[mtm] 🧟 Stale position force-closed (API price disappeared, market resolved >2h ago)',
            );
          }
        }
      }
      continue;
    }

    const shares = pos.amountUSD / Math.max(pos.entryPrice, 0.01);

    // Market resolved → close with realized P&L (win = shares * 1 - cost; lose = -cost)
    if (closed) {
      const finalValue = shares * price; // price is 0 or 1 for resolved outcomes
      const rawPnl = finalValue - pos.amountUSD;
      const realizedPnL = shadowAdjustPnL(rawPnl, pos.marketSlug, mode);
      const detectedAt = new Date().toISOString();
      // resolvedAt = the market's official end_date if known and in the past
      // (true resolution time). Otherwise, fall back to detectedAt. This keeps
      // the dashboard's "duration" accurate even when the bot polled slowly.
      let resolvedAt = detectedAt;
      if (pos.marketResolveAt) {
        const marketTs = Date.parse(pos.marketResolveAt);
        if (Number.isFinite(marketTs) && marketTs <= Date.now()) {
          resolvedAt = pos.marketResolveAt;
        }
      }
      const closeApplied = PositionRepo.close(db, pos.id, 'resolved', detectedAt, realizedPnL, resolvedAt);
      if (!closeApplied) continue; // already closed by another path — skip duplicate accounting
      TradeRepo.updateStatus(db, pos.tradeId, 'filled', realizedPnL, detectedAt);
      riskEngine.applyRealizedPnL(realizedPnL);
      const detectionLagSec = (Date.parse(detectedAt) - Date.parse(resolvedAt)) / 1000;
      log.info(
        {
          market: pos.marketSlug,
          outcomeWon,
          rawPnl: rawPnl.toFixed(2),
          realizedPnL: realizedPnL.toFixed(2),
          resolvedAt,
          detectedAt,
          detectionLagSec: detectionLagSec.toFixed(1),
        },
        '[mtm] 🎯 Market resolved — position closed',
      );
      continue;
    }

    // Raw mark-to-market P&L. The pnlFraction (used by stop/TP triggers) must
    // use the RAW value so that triggers fire at the same physical price
    // regardless of fee modeling. Only the *recorded* P&L gets adjusted.
    const rawUnrealizedPnL = shares * (price - pos.entryPrice);
    const pnlFraction = rawUnrealizedPnL / Math.max(pos.amountUSD, 0.01);
    const unrealizedPnL = shadowAdjustPnL(rawUnrealizedPnL, pos.marketSlug, mode);
    const ageHours = (Date.now() - new Date(pos.openedAt).getTime()) / 3_600_000;
    const cfg = getConfig();

    // Per-bucket stop overrides — data showed hard stops bled $763 across 81
    // closures while letting trades resolve made $1976. Default for *-updown
    // and thin-book sports is now relaxed/disabled via config.
    const buckets = classifyMarketBuckets(pos.marketSlug, '');
    const stopLossPct = lookupBucketValue(
      cfg.risk.positionStopLossOverrides,
      buckets,
      cfg.risk.positionStopLossPercent,
    );
    const emergencyPct = lookupBucketValue(
      cfg.risk.positionEmergencyPnlStopOverrides,
      buckets,
      cfg.risk.positionEmergencyPnlStopPercent,
    );
    const trailingPct = lookupBucketValue(
      cfg.risk.trailingStopOverrides,
      buckets,
      cfg.risk.trailingStopPercent,
    );
    const takeProfitPct = lookupBucketValue(
      cfg.risk.takeProfitOverrides,
      buckets,
      cfg.risk.takeProfitPercent ?? 0.25,
    );
    const partialExitAtPrice = lookupBucketValue(
      cfg.risk.partialExitAtPriceOverrides,
      buckets,
      cfg.risk.partialExitAtPrice,
    );
    // Per-bucket holding-time cap. Thin-book sports/regional leagues can sit
    // on a stale price for days — the −$229 bra-sao-mir loss was open 39h.
    // Default 72h kept for crypto/major sports; sports-other/soccer-other/
    // other shrink to 24h via overrides.
    const maxHoldingHours = lookupBucketValue(
      cfg.risk.maxHoldingHoursOverrides,
      buckets,
      cfg.risk.maxHoldingHours ?? 72,
    );

    // Update high-water mark (peak price seen since entry)
    const prevHwm = pos.highWaterMark ?? pos.entryPrice;
    const hwm = Math.max(prevHwm, price);
    if (hwm > prevHwm) {
      PositionRepo.updateHighWaterMark(db, pos.id, hwm);
    }

    // Partial exit: sell a fraction when price crosses the target, once
    if (!pos.partialExitedAt && price >= partialExitAtPrice) {
      const exitFrac = cfg.risk.partialExitFraction;
      const soldCost = pos.amountUSD * exitFrac;
      const soldShares = shares * exitFrac;
      const rawPartialPnL = soldShares * (price - pos.entryPrice);
      const partialPnL = shadowAdjustPnL(rawPartialPnL, pos.marketSlug, mode);
      const remaining = Math.round((pos.amountUSD - soldCost) * 100) / 100;
      const now = new Date().toISOString();
      PositionRepo.applyPartialExit(db, pos.id, remaining, now);
      riskEngine.applyRealizedPnL(partialPnL);
      log.info(
        { market: pos.marketSlug, price, sold: soldCost.toFixed(2), partialPnL: partialPnL.toFixed(2), remaining },
        '[mtm] 🎯 Partial exit — locked in gains, letting rest run',
      );
      // Continue to mark-to-market on remaining
    }

    // Emergency P&L stop: close whenever unrealized loss exceeds threshold,
    // regardless of HWM or stop_loss_price. Catches fast-dropping positions
    // that the trailing stop can't touch (because HWM never exceeded entry)
    // and that the hard floor misses between polls. Bucket override = 0 disables.
    if (emergencyPct > 0 && pnlFraction <= -emergencyPct) {
      const ts = new Date().toISOString();
      const applied = PositionRepo.close(db, pos.id, 'stop_loss', ts, unrealizedPnL);
      if (!applied) continue;
      TradeRepo.updateStatus(db, pos.tradeId, 'filled', unrealizedPnL, ts);
      riskEngine.applyRealizedPnL(unrealizedPnL);
      riskEngine.recordMarketCooldown(pos.marketSlug);
      log.info(
        { market: pos.marketSlug, price, pnlFraction: (pnlFraction * 100).toFixed(1), realizedPnL: unrealizedPnL.toFixed(2) },
        '[mtm] 🚨 Emergency P&L stop triggered — position closed',
      );
      void createDiscordAlerter(cfg).alertEmergencyStop({
        marketSlug: pos.marketSlug,
        amountUSD: pos.amountUSD,
        pnlUSD: unrealizedPnL,
        pnlFraction,
        entryPrice: pos.entryPrice,
        exitPrice: price,
        mode,
      }).catch(() => { /* alert failures must not affect trading */ });
      continue;
    }

    // Trailing stop-loss: close if price drops >= trailingStopPercent from peak.
    // Bucket override = 0 disables trailing stop (e.g. for *-updown markets that
    // resolve in minutes — riding to resolution beats getting stopped out).
    const drawdown = hwm > 0 ? (hwm - price) / hwm : 0;
    if (trailingPct > 0 && drawdown >= trailingPct && hwm > pos.entryPrice) {
      const ts = new Date().toISOString();
      const applied = PositionRepo.close(db, pos.id, 'stop_loss', ts, unrealizedPnL);
      if (!applied) continue;
      TradeRepo.updateStatus(db, pos.tradeId, 'filled', unrealizedPnL, ts);
      riskEngine.applyRealizedPnL(unrealizedPnL);
      riskEngine.recordMarketCooldown(pos.marketSlug);
      log.info(
        { market: pos.marketSlug, price, hwm, drawdownPct: (drawdown * 100).toFixed(1), realizedPnL: unrealizedPnL.toFixed(2) },
        '[mtm] 📉 Trailing stop triggered — position closed',
      );
      continue;
    }

    // Take profit: close at configured gain — lock in wins (full exit). Per-
    // bucket override lets sports ride longer (0.40) and updown lock earlier.
    if (takeProfitPct > 0 && pnlFraction >= takeProfitPct) {
      const ts = new Date().toISOString();
      const applied = PositionRepo.close(db, pos.id, 'manual', ts, unrealizedPnL);
      if (!applied) continue;
      TradeRepo.updateStatus(db, pos.tradeId, 'filled', unrealizedPnL, ts);
      riskEngine.applyRealizedPnL(unrealizedPnL);
      log.info(
        { market: pos.marketSlug, price, realizedPnL: unrealizedPnL.toFixed(2), gain: (pnlFraction * 100).toFixed(1) + '%' },
        '[mtm] 💰 Take profit triggered — position closed',
      );
      continue;
    }

    // Stop loss: only at very deep loss (absolute price floor).
    // Bucket override = 0 disables hard floor entirely; otherwise the original
    // pos.stopLossPrice (set at insertion from positionStopLossPercent) still
    // governs since updating it retroactively would invalidate persisted rows.
    if (stopLossPct > 0 && price <= pos.stopLossPrice) {
      const ts = new Date().toISOString();
      const applied = PositionRepo.close(db, pos.id, 'stop_loss', ts, unrealizedPnL);
      if (!applied) continue;
      TradeRepo.updateStatus(db, pos.tradeId, 'filled', unrealizedPnL, ts);
      riskEngine.applyRealizedPnL(unrealizedPnL);
      riskEngine.recordMarketCooldown(pos.marketSlug);
      log.info(
        { market: pos.marketSlug, price, stopLoss: pos.stopLossPrice, realizedPnL: unrealizedPnL.toFixed(2) },
        '[mtm] 🛑 Stop loss triggered — position closed',
      );
      continue;
    }

    // Timeout: close positions held longer than the per-bucket cap. Thin-book
    // markets time out at 24h; default 72h for everything else.
    if (maxHoldingHours > 0 && ageHours > maxHoldingHours) {
      const ts = new Date().toISOString();
      const applied = PositionRepo.close(db, pos.id, 'manual', ts, unrealizedPnL);
      if (!applied) continue;
      TradeRepo.updateStatus(db, pos.tradeId, 'filled', unrealizedPnL, ts);
      riskEngine.applyRealizedPnL(unrealizedPnL);
      log.info(
        { market: pos.marketSlug, ageHours: ageHours.toFixed(1), realizedPnL: unrealizedPnL.toFixed(2) },
        '[mtm] ⏰ Position timeout — closed to free capital',
      );
      continue;
    }

    // Otherwise, mark-to-market
    PositionRepo.updateCurrentPrice(db, pos.id, price, unrealizedPnL);
  }

  // Recompute open exposure after closes
  const stillOpen = PositionRepo.findOpenByMode(db, mode);
  const exposure = stillOpen.reduce((sum, p) => sum + p.amountUSD, 0);
  riskEngine.updateOpenExposure(exposure);
}

// ─── Wallet Basket consensus tracker ─────────────────────────────────────────

interface BasketSignal {
  marketSlug: string;
  side: OutcomeSide;
  outcomeTokenId: string;
  traders: string[];
  avgPrice: number;
  avgAmountUSD: number;
  latestTimestamp: string;
}

interface ActivityEntry {
  trader: import('./types/index').Trader;
  activity: RawTraderActivity;
}

/** Aggregate trader activity into consensus signals for the wallet basket strategy. */
function buildConsensusSignals(
  allActivity: ActivityEntry[],
  windowHours: number,
  requireSameSide: boolean,
): Map<string, BasketSignal> {
  const cutoff = Date.now() - windowHours * 3_600_000;
  const signals = new Map<string, BasketSignal>();

  for (const { trader, activity } of allActivity) {
    if (new Date(activity.timestamp).getTime() < cutoff) continue;

    const key = requireSameSide
      ? `${activity.marketSlug}::${activity.side}`
      : activity.marketSlug;

    const existing = signals.get(key);
    if (existing) {
      if (!existing.traders.includes(trader.walletAddress)) {
        existing.traders.push(trader.walletAddress);
        // Rolling average price and amount
        const n = existing.traders.length;
        existing.avgPrice = (existing.avgPrice * (n - 1) + activity.price) / n;
        existing.avgAmountUSD = (existing.avgAmountUSD * (n - 1) + activity.amountUSD) / n;
        if (activity.timestamp > existing.latestTimestamp) {
          existing.latestTimestamp = activity.timestamp;
        }
      }
    } else {
      signals.set(key, {
        marketSlug: activity.marketSlug,
        side: activity.side,
        outcomeTokenId: activity.outcomeTokenId,
        traders: [trader.walletAddress],
        avgPrice: activity.price,
        avgAmountUSD: activity.amountUSD,
        latestTimestamp: activity.timestamp,
      });
    }
  }

  return signals;
}

/**
 * Runs one full poll iteration across all approved traders. Every caller wraps
 * this in .catch() so an unexpected throw here never kills the interval.
 */
async function pollOnce(
  mode: BotMode,
  riskEngine: ReturnType<typeof createRiskEngine>,
  traderSelector: ReturnType<typeof createTraderSelector>,
): Promise<void> {
  if (halted) return;

  const db = getDb();
  const cfg = getConfig();
  const approvedTraders = traderSelector.getApprovedTraders();

  if (approvedTraders.length === 0) {
    log.warn({}, 'No approved traders — skipping poll');
    return;
  }

  // Pinned wallets bypass market_liquidity and max_exposure — they've earned
  // it. Recomputed each poll so changes in realized P&L are reflected promptly.
  const pinnedWallets = computePinnedWallets(db, cfg.traderSelection.pinProfitThresholdUSD);

  // ── Phase 1: Collect activity from all traders in parallel ─────────────────
  const allActivity: ActivityEntry[] = [];
  const sellSignals: RawTraderActivity[] = [];

  await Promise.all(
    approvedTraders.map(async (trader) => {
      if (halted) return;
      let activities: RawTraderActivity[];
      try {
        activities = await fetchTraderTrades(trader.walletAddress, 7);
      } catch (err) {
        log.warn({ wallet: trader.walletAddress, error: err instanceof Error ? err.message : String(err) }, 'fetchTraderTrades threw unexpectedly');
        return;
      }

      for (const activity of activities) {
        // De-duplicate by source-trader txHash. The previous version called
        // findById(activity.txHash) but trade.id is a UUID, never the txHash
        // — so the dedup never fired and the bot re-evaluated the same 100
        // activities every poll cycle (~15k duplicate rejections/hour from a
        // single chatty trader). seen_activities table catches every prior
        // evaluation including filtered-out ones.
        if (SeenActivityRepo.has(db, activity.txHash, mode)) continue;
        SeenActivityRepo.mark(db, activity.txHash, mode);
        // Minimum trade size — below this, it's likely a degen scalp not alpha.
        if (activity.amountUSD < cfg.risk.minCopyTradeAmountUSD) continue;

        // Block short-term UP/DOWN binaries: `<asset>-updown-5m-…`, `-updown-15m-…`,
        // `-updown-1h-…`. Sell side is handled below (we still want to mirror exits).
        if (
          cfg.risk.blockShortTermUpDown &&
          activity.tradeType !== 'SELL' &&
          /-updown-\d+[mh]-/i.test(activity.marketSlug)
        ) continue;

        const ageMinutes = (Date.now() - new Date(activity.timestamp).getTime()) / 60_000;

        // SELLs: 6h window (traders may sell slowly after entry)
        if (activity.tradeType === 'SELL') {
          if (ageMinutes > 6 * 60) continue;
          sellSignals.push(activity);
        } else {
          // BUYs: only FRESH alpha (≤ 45 min) — stale entries kill P&L. The
          // window was 30 min but the slippage guard already rejects entries
          // where price has moved too far, so widening here just lets us
          // catch more low-slippage signals without compromising quality.
          if (ageMinutes > 45) continue;
          allActivity.push({ trader, activity });
        }
      }
    }),
  );

  // ── Phase 0: Mark-to-market open positions BEFORE new activity ────────────
  try {
    await updateOpenPositions(mode, riskEngine);
  } catch (err) {
    log.warn({ error: err instanceof Error ? err.message : String(err) }, '[mtm] Position update failed');
  }

  // Handle sell mirrors (exit before entering new positions). Track whether
  // the pinned trader's sells are arriving but missing positions, which would
  // tell us copy-out is being lost to timing (we close on stop/TP before their
  // exit) rather than to a feed gap.
  const pinnedSellsTotal = sellSignals.filter((s) => pinnedWallets.has(s.traderWallet)).length;
  for (const sell of sellSignals) {
    if (halted) break;
    await mirrorSell(sell, mode, riskEngine);
  }

  log.info(
    {
      buys: allActivity.length,
      sells: sellSignals.length,
      pinnedSells: pinnedSellsTotal,
      traders: approvedTraders.length,
    },
    '[basket] activity collected',
  );

  // ── Phase 2: Build consensus signals (wallet basket) ──────────────────────
  const signals = buildConsensusSignals(
    allActivity,
    cfg.walletBasket.consensusWindowHours,
    cfg.walletBasket.requireSameSide,
  );

  const minConsensus = cfg.walletBasket.enabled ? cfg.walletBasket.minConsensusTraders : 1;

  for (const [key, signal] of signals) {
    if (halted) break;

    const consensusCount = signal.traders.length;
    if (consensusCount < minConsensus) {
      log.debug(
        { key, consensusCount, minConsensus },
        '[basket] signal below consensus threshold — skip',
      );
      continue;
    }

    log.info(
      { market: signal.marketSlug, side: signal.side, traders: consensusCount, avgPrice: signal.avgPrice.toFixed(4) },
      '[basket] ✅ consensus signal — evaluating',
    );

    // Check for an existing open position on this market.
    const existingPosition = PositionRepo.findByMarket(db, signal.marketSlug, mode);

    // Fetch real market metadata — cached 10 min.
    const marketInfo = await fetchMarketInfo(signal.marketSlug);

    // ── SLIPPAGE GUARD ──
    // If the current market price has already moved above the trader's entry
    // by more than maxEntrySlippagePercent, skip — we'd be buying the top,
    // which is where losses come from.
    const currentPrice = marketInfo?.lastTradePrice ?? marketInfo?.bestAsk ?? signal.avgPrice;
    const slippage = (currentPrice - signal.avgPrice) / Math.max(signal.avgPrice, 0.01);
    if (slippage > cfg.risk.maxEntrySlippagePercent) {
      log.info(
        {
          market: signal.marketSlug,
          entryPrice: signal.avgPrice,
          currentPrice,
          slippagePct: (slippage * 100).toFixed(1),
          maxPct: (cfg.risk.maxEntrySlippagePercent * 100).toFixed(1),
        },
        '[basket] ⚠️  skip — slippage too high (market moved up already)',
      );
      continue;
    }

    // Use the live market price as our effective entry (or avg if live unavailable)
    const effectivePrice = currentPrice;

    // Use a representative trader (highest ROI among consensus traders) for the risk decision.
    const consensusTraders = approvedTraders.filter(t => signal.traders.includes(t.walletAddress));
    const repTraderRaw = consensusTraders.sort((a, b) => b.rolling7dROI - a.rolling7dROI)[0] ?? approvedTraders[0];

    // Compute recentWinRate from the LAST N closed trades for this rep trader.
    // The risk-engine uses this to dampen the multiplier on cold streaks.
    const decayLookback = cfg.traderSelection.traderDecayLookbackTrades ?? 5;
    const recentRow = db.prepare<[string, number], { wins: number; losses: number; total: number }>(
      `SELECT
         SUM(CASE WHEN pnl_usd > 0 THEN 1 ELSE 0 END) AS wins,
         SUM(CASE WHEN pnl_usd < 0 THEN 1 ELSE 0 END) AS losses,
         COUNT(*) AS total
       FROM (
         SELECT pnl_usd FROM trades
         WHERE trader_wallet = ?
           AND status = 'filled'
           AND pnl_usd IS NOT NULL
         ORDER BY closed_at DESC
         LIMIT ?
       )`,
    ).get(repTraderRaw.walletAddress, decayLookback);
    const recentClosedCount = recentRow?.total ?? 0;
    const recentWinRate = (recentClosedCount > 0)
      ? (recentRow!.wins / recentClosedCount)
      : null;
    const repTrader = { ...repTraderRaw, recentWinRate, recentClosedCount };

    // Auto-derived per-trader sizing multiplier from lifetime stats. Maps
    // (cumulative P&L, win-rate) into a sizing factor that scales with
    // proven edge — without requiring the operator to manually maintain
    // config.risk.traderMultipliers. The override only applies when we
    // have a meaningful sample (>=20 closed trades). Below that, fall
    // back to config or 1.0. Tiers:
    //   Elite  | WR≥75% AND P&L≥$5k    → 1.8
    //   Solid  | WR≥60% AND P&L≥$1k    → 1.3
    //   Proven | WR≥50% AND P&L>0      → 1.0
    //   Weak   | WR<50% OR  P&L<0      → 0.5
    //   Newish | <20 closed trades     → undefined (caller falls through)
    const lifetimeRow = db.prepare<[string], { wins: number; total: number; pnl: number }>(
      `SELECT
         SUM(CASE WHEN p.unrealized_pnl_usd > 0 THEN 1 ELSE 0 END) AS wins,
         COUNT(*) AS total,
         COALESCE(SUM(p.unrealized_pnl_usd), 0) AS pnl
       FROM positions p JOIN trades t ON t.id = p.trade_id
       WHERE t.trader_wallet = ? AND p.closed_at IS NOT NULL`,
    ).get(repTraderRaw.walletAddress);
    let traderMulOverride: number | undefined;
    if (lifetimeRow && lifetimeRow.total >= 20) {
      const wr = lifetimeRow.wins / lifetimeRow.total;
      const pnl = lifetimeRow.pnl;
      if (wr >= 0.75 && pnl >= 5000) traderMulOverride = 1.8;
      else if (wr >= 0.60 && pnl >= 1000) traderMulOverride = 1.3;
      else if (wr >= 0.50 && pnl > 0) traderMulOverride = 1.0;
      else traderMulOverride = 0.5;
    }

    // Group exposure — sum amountUSD of open positions sharing this market's category.
    const marketCategory = marketInfo?.category ?? 'unknown';
    const openPositions = PositionRepo.findOpenByMode(db, mode);
    let existingGroupExposureUSD = 0;
    for (const p of openPositions) {
      const pInfo = await fetchMarketInfo(p.marketSlug);
      if ((pInfo?.category ?? 'unknown') === marketCategory) {
        existingGroupExposureUSD += p.amountUSD;
      }
    }

    // Event exposure — sum amountUSD of open positions sharing the same event
    // (e.g. all sub-lines of one NBA game). Catches correlated trades that the
    // category-level cap misses.
    const eventKey = extractEventKey(signal.marketSlug);
    let existingEventExposureUSD = 0;
    for (const p of openPositions) {
      if (extractEventKey(p.marketSlug) === eventKey) {
        existingEventExposureUSD += p.amountUSD;
      }
    }

    // Crypto-slot correlation — count open positions on the same updown
    // timestamp slot. ETH/SOL/XRP-updown-5m-<ts> all resolve simultaneously
    // and move together, so capping parallel exposure prevents 3x losses on
    // the same crypto regime move. null slotKey = non-crypto market, no count.
    const slotKey = extractCryptoSlotKey(signal.marketSlug);
    let existingCryptoSlotCount = 0;
    if (slotKey !== null) {
      for (const p of openPositions) {
        if (extractCryptoSlotKey(p.marketSlug) === slotKey) {
          existingCryptoSlotCount += 1;
        }
      }
    }

    const hasClosedPositionOnMarket = PositionRepo.hasClosedOnMarket(
      db,
      signal.marketSlug,
      signal.side,
      mode,
    );

    // If any consensus trader is pinned, the signal inherits the bypass —
    // pinning is a per-wallet trust signal, not per-trade.
    const signalIsPinned = signal.traders.some((w) => pinnedWallets.has(w));

    // Eviction — when a pinned signal arrives and we're at maxOpenPositions,
    // close the smallest non-pinned non-resolved position to free a slot.
    // The pin itself bypasses the cap in the risk-engine, but eviction keeps
    // the open-position list bounded so stale low-EV trades don't accumulate.
    // We pick "smallest amount × low-mult bucket" as the eviction target so
    // we drop $1-3 sports-other trades before $20 EPL trades.
    const cap = cfg.risk.maxOpenPositions ?? 0;
    if (signalIsPinned && cap > 0 && openPositions.length >= cap) {
      const mults = cfg.risk.categoryMultipliers ?? {};
      const evictScore = (p: typeof openPositions[number]): number => {
        const buckets = classifyMarketBuckets(p.marketSlug, '');
        const mult = lookupBucketValue(mults, buckets, mults['default'] ?? 1);
        return p.amountUSD * mult; // lower = better eviction candidate
      };
      const candidates = openPositions
        .filter((p) => !signal.traders.includes(p.tradeId)) // don't evict the pinned wallet's own positions
        .sort((a, b) => evictScore(a) - evictScore(b));
      if (candidates.length > 0) {
        const victim = candidates[0]!;
        const ts = new Date().toISOString();
        const applied = PositionRepo.close(db, victim.id, 'manual', ts, victim.unrealizedPnlUSD ?? 0);
        if (applied) {
          TradeRepo.updateStatus(db, victim.tradeId, 'filled', victim.unrealizedPnlUSD ?? 0, ts);
          riskEngine.applyRealizedPnL(victim.unrealizedPnlUSD ?? 0);
          log.warn(
            {
              evicted: victim.marketSlug,
              evictedAmount: victim.amountUSD.toFixed(2),
              evictedPnL: (victim.unrealizedPnlUSD ?? 0).toFixed(2),
              forSignal: signal.marketSlug,
            },
            '[evict] 🚪 Freed slot for pinned signal — closed lowest-priority position',
          );
          // Refresh exposure & open count so the risk-engine evaluation sees the slot
          const fresh = PositionRepo.findOpenByMode(db, mode);
          openPositions.length = 0;
          openPositions.push(...fresh);
          riskEngine.updateOpenExposure(fresh.reduce((s, p) => s + p.amountUSD, 0));
        }
      }
    }

    const decision = riskEngine.evaluate({
      correlationId: signal.latestTimestamp + signal.marketSlug,
      trader: repTrader,
      marketSlug: signal.marketSlug,
      outcomeTokenId: signal.outcomeTokenId,
      side: signal.side,
      proposedAmountUSD: signal.avgAmountUSD,
      price: effectivePrice,
      marketLiquidityUSD: (marketInfo?.volumeUSD || cfg.risk.minMarketLiquidityUSD),
      marketCategory,
      marketResolveDays: marketInfo?.resolveDays ?? cfg.risk.maxMarketResolveDays,
      hasExistingExposureToMarket: existingPosition !== null,
      hasClosedPositionOnMarket,
      mode,
      existingGroupExposureUSD,
      existingEventExposureUSD,
      existingCryptoSlotCount,
      totalOpenPositions: openPositions.length,
      traderIsPinned: signalIsPinned,
      traderMulOverride,
    });

    if (decision.decision === 'EXECUTE') {
      try {
        // Use per-bucket stopLoss override at insertion time so the persisted
        // stopLossPrice already reflects the relaxed/disabled hard floor.
        const buckets = classifyMarketBuckets(signal.marketSlug, '');
        const stopLossPct = lookupBucketValue(
          cfg.risk.positionStopLossOverrides,
          buckets,
          cfg.risk.positionStopLossPercent,
        );
        // 0 → set sentinel 0 stopLossPrice (caller filters with stopLossPct > 0
        // before comparing, so this is never read back as a trigger).
        const stopLossFraction = stopLossPct > 0 ? 1 - stopLossPct : 0;
        await placeOrder(decision, mode, {
          price: effectivePrice,
          outcomeTokenId: signal.outcomeTokenId,
          stopLossFraction,
        });
        log.info(
          { market: signal.marketSlug, side: signal.side, traders: signal.traders, consensus: consensusCount },
          '[basket] 🚀 trade placed from consensus signal',
        );
      } catch (err) {
        log.error({ marketSlug: signal.marketSlug, error: err instanceof Error ? err.message : String(err) }, 'placeOrder threw unexpectedly');
      }
    } else {
      const skippedStatus: Trade['status'] =
        decision.decision === 'REJECTED' ? 'rejected' : 'skipped';

      const skippedTrade: Trade = {
        id: randomUUID(),
        correlationId: decision.id,
        mode,
        traderWallet: signal.traders.join(','),
        marketSlug: signal.marketSlug,
        outcomeTokenId: signal.outcomeTokenId,
        side: signal.side,
        amountUSD: signal.avgAmountUSD,
        price: signal.avgPrice,
        decision: decision.decision,
        executedAt: null,
        txHash: key,
        status: skippedStatus,
        pnlUSD: null,
        closedAt: null,
        errorCategory: null,
        errorMessage: decision.decisionReason,
      };

      try {
        TradeRepo.save(db, skippedTrade);
      } catch (err) {
        log.error({ key, error: err instanceof Error ? err.message : String(err) }, 'Failed to persist skipped/rejected trade');
      }

      log.info(
        { key, status: skippedStatus, reason: decision.decisionReason, failedFilters: decision.filters.filter(f => !f.passed).map(f => f.name) },
        `[basket] Trade ${skippedStatus}`,
      );
    }
  }

  // ── Phase 3: Auto-redeem resolved positions ────────────────────────────────
  await autoRedeem(mode);

  // ── Phase 4: Trader status updates ────────────────────────────────────────
  try {
    const allTraders = TraderRepo.findAll(db);
    traderSelector.processStatusUpdates(allTraders);
  } catch (err) {
    log.error({ error: err instanceof Error ? err.message : String(err) }, 'processStatusUpdates threw unexpectedly');
  }

  // ── Phase 5: JSON export (data/trades.json, data/state.json) ──────────────
  try {
    const state = riskEngine.getState();
    exportTrades(TradeRepo.findRecent(db, 200));
    exportState({
      mode,
      balance: state.currentBalance,
      openExposureUSD: state.openExposureUSD,
      sessionPnlUSD: state.sessionPnlUSD,
      dailyPnlUSD: state.dailyPnlUSD,
      circuitBreakerActive: state.circuitBreakerActive,
      killSwitchActive: state.killSwitchActive,
      traders: TraderRepo.findAll(db),
      openPositions: PositionRepo.findOpenByMode(db, mode),
      recentEvents: EventRepo.findRecent(db, 50),
    });
  } catch (err) {
    log.warn({ error: err instanceof Error ? err.message : String(err) }, 'JSON export failed');
  }
}

// ─── startBot ────────────────────────────────────────────────────────────────

export async function startBot(): Promise<void> {
  // 1. Load and validate config (throws on invalid or missing config).
  const config = getConfig();
  const mode = config.bot.mode;

  // 1b. PID lockfile + rogue-process scan. The lockfile alone is insufficient
  // when there's a process that started BEFORE the lock code was deployed
  // (it'd be polling Telegram and hitting the same DB without ever touching
  // the lock). Scan /proc-equivalent for any node|ts-node process pointing at
  // this project's path; abort if more than one (us) exists.
  const lockPath = '/tmp/polymarket-bot.lock';
  const projectPath = '/Users/angelvelay/Desktop/polymarket-copy-bot';
  try {
    // Scan running processes for other instances of this bot (same project).
    // Match: dist/index.js OR ts-node src/index.ts under the project path.
    const scanResult = require('child_process').spawnSync(
      'pgrep',
      ['-fl', `node.*(${projectPath}/dist/index.js|${projectPath}/.*ts-node.*src/index.ts)`],
      { encoding: 'utf8', timeout: 5000 },
    ) as { stdout?: string };
    const lines = (scanResult.stdout ?? '').trim().split('\n').filter(Boolean);
    const otherPids = lines
      .map((line) => Number(line.split(/\s+/)[0]))
      .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid);
    if (otherPids.length > 0) {
      const allowOverride = process.env['POLYMARKET_BOT_FORCE_START'] === 'yes';
      const detail = otherPids.join(', ');
      if (!allowOverride) {
        // eslint-disable-next-line no-console
        console.error(
          `\n🚨 OTRO BOT INSTANCE DETECTADO (PIDs: ${detail})\n` +
          `Mata esos procesos primero o setea POLYMARKET_BOT_FORCE_START=yes\n` +
          `   kill -9 ${detail.replace(/, /g, ' ')}\n`,
        );
        process.exit(3);
      } else {
        log.warn({ otherPids }, '⚠️  POLYMARKET_BOT_FORCE_START=yes — ignorando otros procesos');
      }
    }
    // Lockfile (best-effort coordination — the scan above is the real guard).
    if (fs.existsSync(lockPath)) {
      const oldPid = Number(fs.readFileSync(lockPath, 'utf8').trim());
      if (Number.isFinite(oldPid) && oldPid > 0 && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 0);
          // eslint-disable-next-line no-console
          console.error(`Lockfile points at live PID ${oldPid}. Refusing to start.`);
          process.exit(3);
        } catch {
          log.warn({ stalePid: oldPid }, 'Stale PID lockfile — taking over');
        }
      }
    }
    fs.writeFileSync(lockPath, String(process.pid));
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'PID lock check threw (non-fatal)');
  }
  // Best-effort cleanup on shutdown
  const cleanLock = (): void => {
    try {
      if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(lockPath);
      }
    } catch { /* ignore */ }
  };
  process.once('exit', cleanLock);

  log.info(
    { mode, pollIntervalSeconds: config.bot.pollIntervalSeconds, pid: process.pid },
    'Bot starting',
  );

  // 2. Run startup health check.
  // In LIVE mode the bullpen CLOB must work — abort if not.
  // In SHADOW mode we only need data-API access (read-only); a stale CLOB
  // session (which expires every 7 days) shouldn't block training/learning.
  log.info({}, 'Running startup health check');
  const health = await runStartupHealthCheck();
  if (!health.overallPassed) {
    if (isLiveMode(mode)) {
      log.error(
        { approve: health.approve, preflight: health.preflight },
        'Startup health check failed — refusing to start in LIVE mode',
      );
      process.exit(1);
    }
    log.warn(
      { approve: health.approve, preflight: health.preflight, mode },
      '⚠️  Startup health check failed — continuing in SHADOW mode (CLOB not required)',
    );
  } else {
    log.info({}, 'Startup health check passed');
  }

  // 3. Initialize SQLite database.
  initDatabase();
  log.info({}, 'Database initialized');

  // 3b. Mode-mismatch detector — if the DB shows recent live trades but the
  // current process is configured shadow (or vice versa), some other instance
  // is actively writing live records into our DB. Abort hard.
  try {
    const db = getDb();
    const cutoffISO = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const otherModeRow = db
      .prepare<[string, string], { count: number; latest: string | null }>(
        `SELECT COUNT(*) AS count, MAX(created_at) AS latest
         FROM trades
         WHERE mode != ?
           AND created_at >= ?`,
      )
      .get(mode, cutoffISO);
    if (otherModeRow && otherModeRow.count > 0) {
      const otherMode = mode === 'live' ? 'shadow' : 'live';
      const msg = `🚨 MODE MISMATCH: env BOT_MODE=${mode} but DB has ${otherModeRow.count} ${otherMode}-mode trade(s) in the last hour (latest: ${otherModeRow.latest}). Another bot instance is writing to this DB. Aborting.`;
      log.fatal({ envMode: mode, dbCount: otherModeRow.count, otherMode, latest: otherModeRow.latest }, msg);
      // eslint-disable-next-line no-console
      console.error('\n' + msg + '\n');
      process.exit(4);
    }
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Mode-mismatch detector threw (non-fatal)');
  }

  // 4. Resolve starting balance.
  //  - LIVE: fetch real USDC on Polymarket.
  //  - SHADOW + simulateLiveBalance=true: same fetch, but orders stay virtual.
  //    Lets us validate "what would LIVE look like" with the real wallet size.
  //  - SHADOW: virtual pot from config.bot.shadowStartingBalance.
  let startingBalance: number;
  let liveWalletAddress: string | null = null;
  const isShadowLiveMirror = !isLiveMode(mode) && (config.bot.simulateLiveBalance ?? false);
  if (isLiveMode(mode) || isShadowLiveMirror) {
    const snap = await fetchPolymarketBalance();
    if (!snap) {
      if (isLiveMode(mode)) {
        log.fatal({}, 'LIVE mode: could not fetch Polymarket wallet balance — aborting');
        process.exit(1);
      } else {
        log.warn({}, '[shadow-mirror] could not fetch real wallet balance — falling back to shadowStartingBalance');
        startingBalance = config.bot.shadowStartingBalance;
        liveWalletAddress = null;
      }
    } else {
      startingBalance = snap.balanceUSD;
      liveWalletAddress = snap.address;
      if (isLiveMode(mode) && startingBalance <= 0) {
        log.fatal(
          { wallet: snap.address },
          'LIVE mode: Polymarket wallet has $0 USDC — fund it via `bullpen deposit` before starting',
        );
        process.exit(1);
      }
      if (isLiveMode(mode)) {
        // Safety gate — requires CONFIRM_LIVE=yes in .env
        assertLiveConfirmed({
          wallet: snap.address,
          balanceUSD: startingBalance,
          dailyLossCapUSD: config.risk.dailyLossKillSwitchUSD,
          absolutePositionCapUSD: config.risk.absolutePositionCapUSD,
          defaultTradeAmountUSD: config.risk.defaultTradeAmountUSD,
        });
      } else {
        log.warn(
          {
            wallet: snap.address,
            balanceUSD: startingBalance.toFixed(2),
            mode: 'shadow-mirror',
          },
          '🪞 SHADOW-LIVE-MIRROR active — using REAL wallet balance, orders stay virtual',
        );
      }
    }
    if (startingBalance === undefined) startingBalance = config.bot.shadowStartingBalance;
  } else {
    startingBalance = config.bot.shadowStartingBalance;
  }

  // 5. Create session record.
  const session = createSession(mode, startingBalance);
  currentSessionId = session.id;
  runStartedAt = session.startedAt;
  log.info({ sessionId: session.id, mode, startingBalance, runStartedAt }, 'Session created');

  // 6. Reconcile open positions (Phase 5 TBD — load from DB for now).
  const db = getDb();

  // When booting in LIVE mode, sweep any stranded shadow positions that are
  // still marked open. They are MTM noise (we won't actually mirror their
  // closes against real funds) and would interfere with snapshot accounting.
  // Mark them closed with reason 'mode_transition' and zero pnl impact.
  if (isLiveMode(mode)) {
    const orphanShadow = PositionRepo.findOpenByMode(db, 'shadow');
    if (orphanShadow.length > 0) {
      const ts = new Date().toISOString();
      for (const p of orphanShadow) {
        try {
          // close() is now idempotent — false return just means already-closed,
          // which is fine in this sweep context.
          PositionRepo.close(db, p.id, 'manual', ts, 0);
        } catch (err) {
          log.warn(
            { id: p.id, slug: p.marketSlug, err: err instanceof Error ? err.message : String(err) },
            '[mode_transition] failed to close shadow position',
          );
        }
      }
      log.info(
        { closed: orphanShadow.length },
        '[mode_transition] swept open shadow positions on live boot',
      );
    }
  }

  const openPositions = PositionRepo.findOpenByMode(db, mode);
  log.info({ count: openPositions.length }, 'Open positions loaded from DB');

  // Backfill market_resolve_at for open positions:
  //   1. NULL → first-time fill via inference + API
  //   2. End-of-day "23:59 UTC" → force-refresh from API (these were written
  //      by the OLD parser that read end_date snake_case while the upstream
  //      gamma-api returns endDate camelCase. Result: every sport position
  //      had the same wrong 23:59 timestamp, distorting the dashboard
  //      countdown and the fast-resolve sweep targeting.)
  // Inference is cheap, always safe; API call only when we suspect bad data.
  {
    const looksLikeEodFallback = (iso: string | null | undefined): boolean => {
      if (!iso) return false;
      const t = Date.parse(iso);
      if (!Number.isFinite(t)) return false;
      const d = new Date(t);
      return d.getUTCHours() === 23 && d.getUTCMinutes() === 59;
    };
    const needBackfill = openPositions.filter(
      (p) => !p.marketResolveAt || looksLikeEodFallback(p.marketResolveAt),
    );
    if (needBackfill.length > 0) {
      let inferred = 0;
      let viaApi = 0;
      let refreshed = 0;
      for (const pos of needBackfill) {
        const isStale = !!pos.marketResolveAt && looksLikeEodFallback(pos.marketResolveAt);
        // For stale 23:59 values we go straight to API (slug inference would
        // give us the same 23:59 for sports markets — we want the real time).
        if (isStale) {
          try {
            const info = await fetchMarketInfo(pos.marketSlug);
            if (info?.endDate && !looksLikeEodFallback(info.endDate)) {
              PositionRepo.forceSetMarketResolveAt(db, pos.id, info.endDate);
              refreshed += 1;
            }
          } catch { /* leave stale value; next boot tries again */ }
          continue;
        }
        // First-time backfill — inference handles updowns cheaply.
        const fromSlug = inferResolveAtFromSlug(pos.marketSlug);
        if (fromSlug) {
          PositionRepo.setMarketResolveAt(db, pos.id, fromSlug);
          inferred += 1;
          continue;
        }
        try {
          const info = await fetchMarketInfo(pos.marketSlug);
          if (info?.endDate) {
            PositionRepo.setMarketResolveAt(db, pos.id, info.endDate);
            viaApi += 1;
          }
        } catch {
          /* non-fatal — backfill runs again next boot */
        }
      }
      log.info(
        {
          totalNeeded: needBackfill.length,
          inferred,
          viaApi,
          refreshedFromBogusEod: refreshed,
          skipped: needBackfill.length - inferred - viaApi - refreshed,
        },
        '[backfill] market_resolve_at populated/refreshed for open positions',
      );
    }
  }

  // Zombie-position sweep — close stale open positions whose market resolved
  // long ago but whose API now returns null/no-price (Polymarket sometimes
  // stops returning resolved markets via the same endpoint after 24-48h).
  // Without this, those positions sit forever and their amount_usd inflates
  // group_exposure / event_exposure indefinitely, blocking new entries.
  // We assume "manual close" with the last-known unrealized P&L (or 0 when
  // unknown) — a slightly pessimistic accounting beat zombie blocking.
  {
    const ZOMBIE_GRACE_HOURS = 6;
    const zombieCutoffMs = Date.now() - ZOMBIE_GRACE_HOURS * 3_600_000;
    const refreshed = PositionRepo.findOpenByMode(db, mode); // re-read after backfill
    const zombies = refreshed.filter((p) => {
      if (!p.marketResolveAt) return false;
      const ts = Date.parse(p.marketResolveAt);
      return Number.isFinite(ts) && ts < zombieCutoffMs;
    });
    for (const z of zombies) {
      // Try one last live price probe. If it still returns null AND closed=false,
      // the API has lost the market — close manually with last-known PnL.
      try {
        const live = await getCurrentPrice(z.marketSlug, z.outcomeTokenId);
        if (live.price !== null) {
          // API came back — let the regular MTM loop handle this position.
          continue;
        }
      } catch { /* fall through to manual close */ }

      const fallbackPnL = z.unrealizedPnlUSD ?? 0;
      const ts = new Date().toISOString();
      const applied = PositionRepo.close(db, z.id, 'manual', ts, fallbackPnL, z.marketResolveAt ?? undefined);
      if (applied) {
        TradeRepo.updateStatus(db, z.tradeId, 'filled', fallbackPnL, ts);
        log.warn(
          {
            market: z.marketSlug,
            ageHours: ((Date.now() - Date.parse(z.openedAt)) / 3_600_000).toFixed(1),
            marketResolveAt: z.marketResolveAt,
            fallbackPnL: fallbackPnL.toFixed(2),
          },
          '[zombie-killer] 🧟 Stale open position force-closed (API stopped returning price)',
        );
      }
    }
    if (zombies.length > 0) {
      log.info({ swept: zombies.length, graceHours: ZOMBIE_GRACE_HOURS }, '[zombie-killer] sweep complete');
    }
  }

  // 7. Create risk engine + seed live balance.
  riskEngine = createRiskEngine(config);
  // useRealBalance = LIVE OR shadow-live-mirror — both want capital allocation
  // applied against the real wallet (one executes, the other simulates).
  const useRealBalance = isLiveMode(mode) || isShadowLiveMirror;
  if (useRealBalance) {
    // Risk engine operates on the copy-trade slice only, so kill-switch and
    // circuit-breaker percentages reflect copy P&L vs copy budget — not the
    // whole wallet (which includes capital reserved for momentum bots).
    const copyBudget = startingBalance * config.capitalAllocation.copy;
    riskEngine.updateBalance(copyBudget);
    log.info(
      {
        walletUSD: startingBalance,
        copyBudget,
        btcBudget: startingBalance * config.capitalAllocation.btcBot,
        solBudget: startingBalance * config.capitalAllocation.solBot,
        ethBudget: startingBalance * config.capitalAllocation.ethBot,
        cashBuffer: startingBalance * (1 - config.capitalAllocation.copy - config.capitalAllocation.btcBot - config.capitalAllocation.solBot - config.capitalAllocation.ethBot),
      },
      '[live] Capital allocation applied',
    );
    // Re-baseline session start to the copy budget (createRiskEngine
    // initializes sessionStartBalance=0 for live, which would disable the
    // circuit-breaker percentage check).
    riskEngine.resetCircuitBreaker();
  }
  // Live capital allocation — the real Polymarket balance is shared between
  // copy-trading and each momentum bot. In shadow we ignore allocation (each
  // bot has its own virtual pot). In live we keep a cached "real wallet" and
  // recompute slices on every read.
  let liveWalletBalance: number = startingBalance; // updated by 9a refresh loop
  const allocFor = (kind: 'copy' | 'btcBot' | 'solBot' | 'ethBot'): number => {
    // Active in LIVE and in shadow-live-mirror. Plain shadow returns 0 so the
    // existing virtual-pot path runs.
    if (!isLiveMode(runtimeMode) && !isShadowLiveMirror) return 0;
    return liveWalletBalance * config.capitalAllocation[kind];
  };

  // Hydrate today's net P&L from persisted positions so an intra-day restart
  // resumes with the correct kill-switch / circuit-breaker context. Without
  // this, $575 of morning wins were vanishing on every restart and $80 of
  // afternoon losses were tripping the kill-switch incorrectly.
  const todayPnL = PositionRepo.sumTodayRealizedPnL(db, runtimeMode);
  if (Math.abs(todayPnL) > 0.01) {
    riskEngine.seedDailyPnL(todayPnL);
    log.info({ todayPnL: todayPnL.toFixed(2), mode: runtimeMode }, 'Hydrated daily P&L from DB');
  }
  log.info({}, 'Risk engine initialized');

  // 7. Create trader selector.
  const traderSelector = createTraderSelector(config, db);
  log.info({}, 'Trader selector initialized');

  // 7b. Run Bullpen API diagnostics — logs real API responses so you can verify connectivity.
  log.info({}, 'Running Bullpen API diagnostics...');
  runBullpenDiagnostics().then((diag) => {
    if (diag.overallOk) {
      log.info({ leaderboardRecords: diag.leaderboard.recordsFound }, '✅ Bullpen API reachable');
    } else {
      log.warn({ diag }, '⚠️  Bullpen API diagnostics had failures — check logs above');
    }
  }).catch((err: unknown) => {
    log.error({ error: err instanceof Error ? err.message : String(err) }, 'Bullpen diagnostics threw');
  });

  // 7c. Load top traders from leaderboard on startup (no backtest required for first run).
  // If the initial refresh fails, retry with backoff up to 3 times — without
  // traders the poll loop is a no-op, so silently continuing is worse than
  // delaying boot. Each retry waits twice as long: 5s, 10s, 20s.
  void (async (): Promise<void> => {
    const delays = [5_000, 10_000, 20_000];
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        await traderSelector.refreshApprovedList([]);
        if (attempt > 0) {
          log.info({ attempt }, 'Leaderboard refresh succeeded on retry');
        }
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt === delays.length) {
          log.error(
            { error: msg, attempts: attempt + 1 },
            '🚨 Initial leaderboard refresh failed after all retries — poll loop will idle until next rotation tick',
          );
          return;
        }
        log.warn(
          { error: msg, attempt: attempt + 1, retryInMs: delays[attempt] },
          'Initial leaderboard refresh failed — retrying',
        );
        await new Promise<void>((r) => setTimeout(r, delays[attempt]));
      }
    }
  })();

  runtimeMode = mode;

  // 7d. BTC bot handle. Gated by config.btcBot.enabled — when false, the
  // dashboard/Telegram enable() is rejected so the bot can't be flipped on by
  // accident. Currently disabled because the model is net-negative (−$102
  // historical) and the trader pinned wallet itself loses on BTC.
  btcBot.setMode(runtimeMode);
  btcBot.setShadowStartingBalance(config.btcBot.shadowStartingBalance);
  // Shadow/replay: BTC uses its own virtual pot. Live: shares the wallet.
  const getBtcBalance = (): number =>
    (isLiveMode(runtimeMode) || isShadowLiveMirror)
      ? btcBot.getEffectiveBalance(allocFor('btcBot'))
      : btcBot.getEffectiveBalance(riskEngine.getState().currentBalance);
  const btcHandle = {
    getStatus: () => btcBot.getStatus(),
    getCandles: () => btcBot.getCandles(),
    getRecentBets: (limit?: number) => btcBot.getRecentBets(limit),
    getLiveTick: () => btcBot.getLiveTick(),
    enable: async (): Promise<void> => {
      if (!config.btcBot.enabled) {
        log.warn({}, 'BTC bot enable() ignored — config.btcBot.enabled = false');
        return;
      }
      await btcBot.enable(getBtcBalance);
    },
    disable: (): void => { btcBot.disable(); },
    setTimeframe: async (tf: btcBot.Timeframe): Promise<void> => {
      await btcBot.setTimeframe(tf, getBtcBalance);
    },
    setMode: (mode: BotMode): void => btcBot.setMode(mode),
    trainBot: async (): Promise<btcBot.BacktestResult> => btcBot.trainBot(),
  };

  // 7e. SOL bot — mirror of BTC using createMomentumBot factory. Enabled via
  // config.solBot.enabled; shadow runs its own pot, live shares the wallet.
  const solInstance = btcBot.createMomentumBot({
    symbol: 'SOL',
    binanceSymbol: 'SOLUSDT',
    slugPrefix: 'sol-updown-5m',
    searchQuery: 'solana up or down',
    // Legacy 12-dim feature set preserves SOL's accumulated v2 online-learned
    // weights. Only BTC moves to the enriched 15-dim v3 model.
    featureSet: 'legacy',
    defaults: {
      shadowStartingBalance: config.solBot.shadowStartingBalance,
      // Inverse of BTC: SOL wins on strong momentum (>=0.02 = +$116/77 bets).
      // Skip flat (<0.005) which only made +$15/9 — too thin a sample to trust.
      momentumBand: { min: 0.005, max: 0.10 },
      // SOL DOWN +$142 (122 bets, 55% WR) vs SOL UP −$19 (25 bets). Boost size
      // 1.4x when DOWN signal coincides with strong momentum.
      directionMomentumBoost: { boostDirection: 'DOWN', minMomentum: 0.02, factor: 1.4 },
      // Reverted 30 → 20 after −$149 day with crypto correlation losses. The
      // crypto_slot_correlation filter caps to 1 trade per slot, but each one
      // still loses fully when the regime move is wrong. Keep size modest until
      // the filter's effect is validated over a positive week.
      maxBetUSD: 20,
    },
  });
  solInstance.setMode(runtimeMode);
  solInstance.setShadowStartingBalance(config.solBot.shadowStartingBalance);
  const getSolBalance = (): number =>
    (isLiveMode(runtimeMode) || isShadowLiveMirror)
      ? solInstance.getEffectiveBalance(allocFor('solBot'))
      : solInstance.getEffectiveBalance(riskEngine.getState().currentBalance);
  if (config.solBot.enabled) {
    void solInstance.enable(getSolBalance).catch((err: unknown) => {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'SOL bot enable failed');
    });
  }
  const solHandle = {
    getStatus: () => solInstance.getStatus(),
    getCandles: () => solInstance.getCandles(),
    getRecentBets: (limit?: number) => solInstance.getRecentBets(limit),
    getLiveTick: () => solInstance.getLiveTick(),
    enable: async (): Promise<void> => { await solInstance.enable(getSolBalance); },
    disable: (): void => { solInstance.disable(); },
    setTimeframe: async (tf: btcBot.Timeframe): Promise<void> => {
      await solInstance.setTimeframe(tf, getSolBalance);
    },
    setMode: (mode: BotMode): void => solInstance.setMode(mode),
    trainBot: async (): Promise<btcBot.BacktestResult> => solInstance.trainBot(),
  };

  // 7f. ETH bot — replaces BTC bot since BTC was net-negative. Built off the
  // SOL pattern: legacy 12-dim feature set, momentum band [0.005, 0.10] (the
  // SOL band held up across regimes). No direction-momentum-boost on day 1 so
  // we can read the model's raw edge before layering asymmetric sizing.
  const ethInstance = btcBot.createMomentumBot({
    symbol: 'ETH',
    binanceSymbol: 'ETHUSDT',
    slugPrefix: 'eth-updown-5m',
    searchQuery: 'ethereum up or down',
    featureSet: 'legacy',
    defaults: {
      shadowStartingBalance: config.ethBot.shadowStartingBalance,
      // Same band as SOL — both correlate with broad altcoin momentum, so the
      // profitable regime should be similar. Will revisit after 50–100 bets.
      momentumBand: { min: 0.005, max: 0.10 },
      // Reduced 20 → 15 after the −$149 correlation day. The crypto_slot
      // filter blocks parallel exposure but per-trade size still matters when
      // the model is wrong. Bump back up once the filter's net effect is +ROI.
      maxBetUSD: 15,
    },
  });
  ethInstance.setMode(runtimeMode);
  ethInstance.setShadowStartingBalance(config.ethBot.shadowStartingBalance);
  const getEthBalance = (): number =>
    (isLiveMode(runtimeMode) || isShadowLiveMirror)
      ? ethInstance.getEffectiveBalance(allocFor('ethBot'))
      : ethInstance.getEffectiveBalance(riskEngine.getState().currentBalance);
  if (config.ethBot.enabled) {
    void ethInstance.enable(getEthBalance).catch((err: unknown) => {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'ETH bot enable failed');
    });
  }
  const ethHandle = {
    getStatus: () => ethInstance.getStatus(),
    getCandles: () => ethInstance.getCandles(),
    getRecentBets: (limit?: number) => ethInstance.getRecentBets(limit),
    getLiveTick: () => ethInstance.getLiveTick(),
    enable: async (): Promise<void> => { await ethInstance.enable(getEthBalance); },
    disable: (): void => { ethInstance.disable(); },
    setTimeframe: async (tf: btcBot.Timeframe): Promise<void> => {
      await ethInstance.setTimeframe(tf, getEthBalance);
    },
    setMode: (mode: BotMode): void => ethInstance.setMode(mode),
    trainBot: async (): Promise<btcBot.BacktestResult> => ethInstance.trainBot(),
  };

  // 8. Start dashboard server.
  const dashboard = createDashboard({
    btc: btcHandle,
    sol: solHandle,
    eth: ethHandle,
    getSnapshot: () => {
      const db = getDb();

      // Per-trader realized P&L from closed positions (joined to get
      // trader_wallet from the originating trade).
      type TraderAggRow = { trader_wallet: string; pnl: number; closed: number; wins: number };
      const traderAgg = db.prepare<[], TraderAggRow>(
        `SELECT t.trader_wallet AS trader_wallet,
                COALESCE(SUM(p.unrealized_pnl_usd), 0) AS pnl,
                COUNT(*)                              AS closed,
                SUM(CASE WHEN p.unrealized_pnl_usd > 0 THEN 1 ELSE 0 END) AS wins
         FROM positions p JOIN trades t ON t.id = p.trade_id
         WHERE p.closed_at IS NOT NULL
         GROUP BY t.trader_wallet`,
      ).all();
      const traderStatsByWallet = new Map<string, TraderAggRow>(
        traderAgg.map((r) => [r.trader_wallet, r]),
      );

      const pinThreshold = config.traderSelection.pinProfitThresholdUSD;
      const traders = TraderRepo.findAll(db).map((t) => {
        const agg = traderStatsByWallet.get(t.walletAddress);
        const realized = agg?.pnl ?? 0;
        const closed = agg?.closed ?? 0;
        const wins = agg?.wins ?? 0;
        return {
          ...t,
          realizedPnLUSD: realized,
          closedPositionsCount: closed,
          hitRate: closed > 0 ? wins / closed : null,
          isPinned: pinThreshold > 0 && realized >= pinThreshold,
          isDrawdownPaused: t.statusReason.startsWith('⏸'),
        };
      });

      // Bucket P&L — group closed positions by classifyMarket(slug).
      type BucketRow = { market_slug: string; pnl: number };
      const bucketRows = db.prepare<[], BucketRow>(
        `SELECT t.market_slug AS market_slug,
                COALESCE(p.unrealized_pnl_usd, 0) AS pnl
         FROM positions p JOIN trades t ON t.id = p.trade_id
         WHERE p.closed_at IS NOT NULL`,
      ).all();
      const bucketAgg = new Map<string, { pnl: number; closed: number; wins: number }>();
      for (const r of bucketRows) {
        const bucket = classifyMarket(r.market_slug, '');
        const cur = bucketAgg.get(bucket) ?? { pnl: 0, closed: 0, wins: 0 };
        cur.pnl += r.pnl;
        cur.closed += 1;
        if (r.pnl > 0) cur.wins += 1;
        bucketAgg.set(bucket, cur);
      }
      // Recent (7d) slice for edge-degradation detection
      type BucketRow7d = { market_slug: string; pnl: number };
      const bucketRows7d = db.prepare<[], BucketRow7d>(
        `SELECT t.market_slug AS market_slug,
                COALESCE(p.unrealized_pnl_usd, 0) AS pnl
         FROM positions p JOIN trades t ON t.id = p.trade_id
         WHERE p.closed_at IS NOT NULL
           AND p.closed_at >= datetime('now', '-7 days')`,
      ).all();
      const bucketAgg7d = new Map<string, { pnl: number; closed: number; wins: number }>();
      for (const r of bucketRows7d) {
        const bucket = classifyMarket(r.market_slug, '');
        const cur = bucketAgg7d.get(bucket) ?? { pnl: 0, closed: 0, wins: 0 };
        cur.pnl += r.pnl;
        cur.closed += 1;
        if (r.pnl > 0) cur.wins += 1;
        bucketAgg7d.set(bucket, cur);
      }

      const mults = config.risk.categoryMultipliers ?? {};
      const bucketStats = Array.from(bucketAgg.entries())
        .map(([bucket, v]) => {
          const v7 = bucketAgg7d.get(bucket);
          // Edge-degraded: lifetime profitable but last 7d underwater (and the
          // 7d window has enough trades to be meaningful).
          const edgeDegraded =
            v.pnl > 0 && v7 != null && v7.closed >= 5 && v7.pnl < 0;
          return {
            bucket,
            pnlUSD: v.pnl,
            closedCount: v.closed,
            wins: v.wins,
            multiplier: mults[bucket] ?? mults['default'] ?? 1,
            pnlUSD7d: v7?.pnl ?? 0,
            closedCount7d: v7?.closed ?? 0,
            wins7d: v7?.wins ?? 0,
            edgeDegraded,
          };
        })
        .sort((a, b) => b.pnlUSD - a.pnlUSD);

      // Pools — consolidated balance view
      const btcStatus = btcBot.getStatus();
      const solStatus = solInstance.getStatus();
      const ethStatus = ethInstance.getStatus();
      const rs = riskEngine.getState();
      const isLive = isLiveMode(runtimeMode);
      // useRealBalance covers BOTH live AND shadow-live-mirror — we expose the
      // real-wallet allocations in both so the dashboard shows the same view.
      const useRealBalanceNow = isLive || isShadowLiveMirror;
      const liveBtcSlice = useRealBalanceNow ? liveWalletBalance * config.capitalAllocation.btcBot : null;
      const liveSolSlice = useRealBalanceNow ? liveWalletBalance * config.capitalAllocation.solBot : null;
      const liveEthSlice = useRealBalanceNow ? liveWalletBalance * config.capitalAllocation.ethBot : null;
      const liveCopySlice = useRealBalanceNow ? liveWalletBalance * config.capitalAllocation.copy : null;
      const pools = {
        copy: {
          available: rs.currentBalance,
          exposureUSD: rs.openExposureUSD,
          sessionPnlUSD: rs.sessionPnlUSD,
          allocatedUSD: liveCopySlice,
        },
        btc: {
          available: btcStatus.balance.available,
          startingBalance: btcStatus.balance.startingBalance,
          isSeparatePot: btcStatus.balance.isSeparatePot,
          openCount: btcStatus.summary.openCount,
          totalPnL: btcStatus.summary.totalPnL,
          allocatedUSD: liveBtcSlice,
        },
        sol: {
          available: solStatus.balance.available,
          startingBalance: solStatus.balance.startingBalance,
          isSeparatePot: solStatus.balance.isSeparatePot,
          openCount: solStatus.summary.openCount,
          totalPnL: solStatus.summary.totalPnL,
          allocatedUSD: liveSolSlice,
        },
        eth: {
          available: ethStatus.balance.available,
          startingBalance: ethStatus.balance.startingBalance,
          isSeparatePot: ethStatus.balance.isSeparatePot,
          openCount: ethStatus.summary.openCount,
          totalPnL: ethStatus.summary.totalPnL,
          allocatedUSD: liveEthSlice,
        },
        totalAvailable: useRealBalanceNow
          ? liveWalletBalance
          : rs.currentBalance +
            (btcStatus.balance.isSeparatePot ? btcStatus.balance.available : 0) +
            (solStatus.balance.isSeparatePot ? solStatus.balance.available : 0) +
            (ethStatus.balance.isSeparatePot ? ethStatus.balance.available : 0),
        liveWalletUSD: useRealBalanceNow ? liveWalletBalance : null,
        simulatedLive: !isLive && isShadowLiveMirror,
      };

      // Next eval ETA — derived from lastEvaluationAt + timeframeMinutes
      const computeNext = (s: typeof btcStatus): string | null => {
        if (!s.enabled || !s.lastEvaluationAt) return null;
        const last = new Date(s.lastEvaluationAt).getTime();
        if (Number.isNaN(last)) return null;
        return new Date(last + s.timeframeMinutes * 60_000).toISOString();
      };
      const nextEval = {
        btc: {
          lastEvaluationAt: btcStatus.lastEvaluationAt,
          nextEvalAt: computeNext(btcStatus),
          timeframeMinutes: btcStatus.timeframeMinutes,
          enabled: btcStatus.enabled,
        },
        sol: {
          lastEvaluationAt: solStatus.lastEvaluationAt,
          nextEvalAt: computeNext(solStatus),
          timeframeMinutes: solStatus.timeframeMinutes,
          enabled: solStatus.enabled,
        },
        eth: {
          lastEvaluationAt: ethStatus.lastEvaluationAt,
          nextEvalAt: computeNext(ethStatus),
          timeframeMinutes: ethStatus.timeframeMinutes,
          enabled: ethStatus.enabled,
        },
      };

      // Leaderboard refresh state
      const leaderboardRefresh = traderSelector.getRefreshState();

      // Cooldowns + paused traders
      const pauseMs = config.traderSelection.consecutiveLossPauseHours * 60 * 60 * 1000;
      const drawdownPauseMs = config.traderSelection.realizedLossPauseMinutes * 60 * 1000;
      const pausedTraders = traders
        .filter((t) => t.status === 'PAUSED_CONSECUTIVE_LOSSES')
        .map((t) => {
          const isDrawdown = t.statusReason.startsWith('⏸');
          const pausedAt = new Date(t.statusChangedAt).getTime();
          const expires = Number.isNaN(pausedAt)
            ? null
            : new Date(pausedAt + (isDrawdown ? drawdownPauseMs : pauseMs)).toISOString();
          return {
            walletAddress: t.walletAddress,
            alias: t.alias ?? null,
            status: t.status,
            statusReason: t.statusReason,
            statusChangedAt: t.statusChangedAt,
            expiresAt: expires,
            isDrawdownPause: isDrawdown,
          };
        });
      const cooldowns = {
        markets: riskEngine.getMarketCooldowns(),
        traders: pausedTraders,
      };

      // Lifetime P&L — sum of realized P&L across all closed positions/bets
      // for the current mode. Surfaces the all-time number (~$6k) that was
      // hidden behind session/daily KPIs.
      const copyLifetime = PositionRepo.lifetimeSummary(db, runtimeMode);
      const lifetimePnL = {
        copyPnL: copyLifetime.totalPnL,
        copyClosedCount: copyLifetime.closedCount,
        copyWins: copyLifetime.wins,
        copyLosses: copyLifetime.losses,
        btcPnL: btcStatus.summary.totalPnL,
        solPnL: solStatus.summary.totalPnL,
        ethPnL: ethStatus.summary.totalPnL,
        totalPnL:
          copyLifetime.totalPnL +
          btcStatus.summary.totalPnL +
          solStatus.summary.totalPnL +
          ethStatus.summary.totalPnL,
      };

      // Run P&L — same shape but filtered to "since boot of this process".
      // Lets the user reset metrics on each restart without losing historical
      // data in the DB. Lifetime always counts everything; runPnL is fresh.
      const copyRun = PositionRepo.summarySince(db, runtimeMode, runStartedAt);
      const runPnL = {
        copyPnL: copyRun.totalPnL,
        copyClosedCount: copyRun.closedCount,
        copyWins: copyRun.wins,
        copyLosses: copyRun.losses,
        // Per-bot since-boot is harder to compute without a timestamp on bets;
        // we approximate by using session totals from each bot status (those
        // already reset on restart since the in-memory model loads fresh).
        btcPnL: btcStatus.summary.totalPnL,
        solPnL: solStatus.summary.totalPnL,
        ethPnL: ethStatus.summary.totalPnL,
        totalPnL:
          copyRun.totalPnL +
          btcStatus.summary.totalPnL +
          solStatus.summary.totalPnL +
          ethStatus.summary.totalPnL,
        startedAt: runStartedAt,
      };

      return {
        type: 'snapshot' as const,
        timestamp: new Date().toISOString(),
        mode: runtimeMode,
        health,
        balance: riskEngine.getState().currentBalance,
        openExposureUSD: riskEngine.getState().openExposureUSD,
        sessionPnlUSD: riskEngine.getState().sessionPnlUSD,
        dailyPnlUSD: riskEngine.getState().dailyPnlUSD,
        circuitBreakerActive: riskEngine.getState().circuitBreakerActive,
        killSwitchActive: riskEngine.getState().killSwitchActive,
        traders,
        openPositions: PositionRepo.findOpenByMode(db, runtimeMode).map((pos) => {
          const info = getCachedMarketInfo(pos.marketSlug);
          if (!info) prefetchMarketInfo(pos.marketSlug);
          // Prefer the live-cached endDate (most up-to-date if Polymarket
          // reschedules), else the cached marketResolveAt persisted at insert.
          // This guarantees a non-null resolveAt as soon as the market info
          // was known once, instead of flickering when the cache expires.
          return { ...pos, resolveAt: info?.endDate ?? pos.marketResolveAt ?? null };
        }),
        recentTrades: TradeRepo.findRecent(db, 50),
        resolvedTrades: TradeRepo.findResolved(db, 500),
        recentEvents: EventRepo.findRecent(db, 20),
        bucketStats,
        pools,
        nextEval,
        leaderboardRefresh,
        cooldowns,
        lifetimePnL,
        runPnL,
      };
    },
    onCommand: (cmd) => {
      log.info({ cmd }, 'Dashboard command received');
      if (cmd.type === 'set_mode' && cmd.payload?.mode) {
        const newMode = cmd.payload.mode;
        log.info({ from: runtimeMode, to: newMode }, 'Mode change requested via dashboard');
        runtimeMode = newMode;
        btcBot.setMode(newMode);
        solInstance.setMode(newMode);
        log.info({ mode: runtimeMode }, 'Runtime mode updated');
      } else if (cmd.type === 'stop') {
        void halt('Stopped via dashboard', 'MANUAL');
      } else if (cmd.type === 'reset_kill_switch') {
        riskEngine.resetKillSwitch();
        log.warn({}, '🔓 Kill switch reset via dashboard — daily loss counters cleared');
      } else if (cmd.type === 'reset_circuit_breaker') {
        riskEngine.resetCircuitBreaker();
        log.warn({}, '🔓 Circuit breaker reset via dashboard — session baseline rebased to current balance');
      } else if (cmd.type === 'emergency_stop') {
        const reason = cmd.payload?.reason ?? 'dashboard';
        log.fatal({ reason }, '🚨 Emergency stop initiated via dashboard');
        void emergencyStopAll(reason).catch((err: unknown) => {
          log.error(
            { err: err instanceof Error ? err.message : String(err) },
            'emergencyStopAll threw',
          );
        });
      }
    },
  });
  dashboard.start();

  // 8b. Telegram remote control (OPTIONAL — enabled via config + .env).
  if (config.alerts.telegram.enabled) {
    const fmtMoney = (n: number): string => (n >= 0 ? '+$' : '-$') + Math.abs(n).toFixed(2);
    const fmtPct = (f: number, digits = 1): string => (f * 100).toFixed(digits) + '%';

    const buildStatusText = (): string => {
      const rs = riskEngine.getState();
      const btc = btcBot.getStatus();
      const sol = solInstance.getStatus();
      const eth = ethInstance.getStatus();
      const openPos = PositionRepo.findOpenByMode(getDb(), runtimeMode).length;
      const bucketStr = (s: typeof btc): string => s.balance.isSeparatePot
        ? `$${s.balance.available.toFixed(2)} (bucket $${s.balance.startingBalance.toFixed(0)})`
        : 'shared';
      return [
        '*Estado del bot*',
        `Mode: \`${runtimeMode}\``,
        `BTC bot: ${btc.enabled ? '🟢 ON' : '🔴 OFF'}`,
        `SOL bot: ${sol.enabled ? '🟢 ON' : '🔴 OFF'}`,
        `ETH bot: ${eth.enabled ? '🟢 ON' : '🔴 OFF'}`,
        `Kill switch: ${rs.killSwitchActive ? '🔴 ACTIVE' : '🟢 ok'}`,
        `Circuit breaker: ${rs.circuitBreakerActive ? '🔴 ACTIVE' : '🟢 ok'}`,
        '',
        `Copy balance: $${rs.currentBalance.toFixed(2)}`,
        `Exposure: $${rs.openExposureUSD.toFixed(2)}`,
        `Open positions: ${openPos}`,
        '',
        `BTC balance: ${bucketStr(btc)}`,
        `BTC abiertas: ${btc.summary.openCount}`,
        `SOL balance: ${bucketStr(sol)}`,
        `SOL abiertas: ${sol.summary.openCount}`,
        `ETH balance: ${bucketStr(eth)}`,
        `ETH abiertas: ${eth.summary.openCount}`,
      ].join('\n');
    };

    const buildPnlText = (): string => {
      const rs = riskEngine.getState();
      const btc = btcBot.getStatus();
      const sol = solInstance.getStatus();
      const eth = ethInstance.getStatus();
      const resolvedLine = (s: typeof btc): string => {
        const resolved = s.summary.wins + s.summary.losses;
        const wr = resolved > 0 ? s.summary.wins / resolved : 0;
        return `Bets: ${s.summary.totalBets} · ${s.summary.wins}W/${s.summary.losses}L · WR ${resolved > 0 ? fmtPct(wr) : '—'}`;
      };
      const combined = rs.sessionPnlUSD + btc.summary.totalPnL + sol.summary.totalPnL + eth.summary.totalPnL;
      return [
        '*Profits*',
        '',
        '_Copy-trading_',
        `Session P&L: ${fmtMoney(rs.sessionPnlUSD)}`,
        `Daily P&L: ${fmtMoney(rs.dailyPnlUSD)}`,
        '',
        '_BTC bot_',
        `Total P&L: ${fmtMoney(btc.summary.totalPnL)}`,
        resolvedLine(btc),
        '',
        '_SOL bot_',
        `Total P&L: ${fmtMoney(sol.summary.totalPnL)}`,
        resolvedLine(sol),
        '',
        '_ETH bot_',
        `Total P&L: ${fmtMoney(eth.summary.totalPnL)}`,
        resolvedLine(eth),
        '',
        `*Combinado: ${fmtMoney(combined)}*`,
      ].join('\n');
    };

    const tg = createTelegramBot(
      {
        status: buildStatusText,
        pnl: buildPnlText,
        enableBtc: async (): Promise<void> => { await btcHandle.enable(); },
        disableBtc: (): void => { btcHandle.disable(); },
        enableSol: async (): Promise<void> => { await solInstance.enable(getSolBalance); },
        disableSol: (): void => { solInstance.disable(); },
        enableEth: async (): Promise<void> => { await ethInstance.enable(getEthBalance); },
        disableEth: (): void => { ethInstance.disable(); },
        panic: async (reason: string) => emergencyStopAll(reason),
        stop: async (): Promise<void> => { await halt('Stopped via Telegram', 'MANUAL'); },
        resetKillSwitch: (): void => {
          riskEngine.resetKillSwitch();
          log.warn({}, '🔓 Kill switch reset via Telegram');
        },
        resetCircuitBreaker: (): void => {
          riskEngine.resetCircuitBreaker();
          log.warn({}, '🔓 Circuit breaker reset via Telegram');
        },
      },
      config.alerts.telegram.pollTimeoutSeconds,
    );
    if (tg) {
      tg.start();
      void tg.sendMessage(`🟢 Bot iniciado · modo \`${runtimeMode}\`. Usa /help para comandos.`);

      // Bridge: any log.error / log.fatal triggers a Telegram message. Rate-
      // limited per (msg, module) key so a stuck failure mode doesn't spam.
      const errorAlertSeen = new Map<string, number>();
      const ERROR_ALERT_COOLDOWN_MS = 5 * 60 * 1000; // dedupe same error 5 min
      setErrorAlertHandler(({ msg, module, details }) => {
        const key = `${module ?? '?'}::${msg}`;
        const now = Date.now();
        const last = errorAlertSeen.get(key) ?? 0;
        if (now - last < ERROR_ALERT_COOLDOWN_MS) return;
        errorAlertSeen.set(key, now);
        // Trim noisy details to keep the message readable.
        const detailStr = details && Object.keys(details as object).length > 0
          ? '```\n' + JSON.stringify(details, null, 2).slice(0, 800) + '\n```'
          : '';
        const text = `🚨 *Error*\n_module:_ \`${module ?? '?'}\`\n${msg}\n${detailStr}`.trim();
        void tg.sendMessage(text).catch(() => undefined);
      });
      log.info({}, 'Telegram error alert bridge installed');

      // Pinned-trader heartbeat — alert if a wallet that drives most of our
      // copy-trading P&L (e.g. 0xe1d6 generates ~75% of profit) goes silent.
      // Without this we'd happily run for hours on a degraded signal pool.
      const PINNED_HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000; // check every 15 min
      const PINNED_STALE_HOURS = 6;
      const pinnedAlertSent = new Map<string, number>(); // wallet -> ts of last alert
      const PINNED_ALERT_COOLDOWN_MS = 60 * 60 * 1000; // re-alert max every 1h
      setInterval(() => {
        try {
          const db = getDb();
          const pinned = computePinnedWallets(db, config.traderSelection.pinProfitThresholdUSD);
          if (pinned.size === 0) return;
          const stmt = db.prepare<[string], { last: string | null }>(
            `SELECT MAX(created_at) AS last FROM trades WHERE trader_wallet = ? AND status = 'filled'`,
          );
          const now = Date.now();
          for (const wallet of pinned.keys()) {
            const row = stmt.get(wallet);
            const lastTs = row?.last ? Date.parse(row.last) : null;
            const hoursAgo = lastTs !== null ? (now - lastTs) / 3_600_000 : Infinity;
            if (hoursAgo < PINNED_STALE_HOURS) continue;
            const lastAlert = pinnedAlertSent.get(wallet) ?? 0;
            if (now - lastAlert < PINNED_ALERT_COOLDOWN_MS) continue;
            pinnedAlertSent.set(wallet, now);
            void tg.sendMessage(
              `⚠️ *Trader pinneado inactivo*\nWallet: \`${wallet.slice(0, 8)}…${wallet.slice(-4)}\`\nÚltimo trade hace ${Number.isFinite(hoursAgo) ? hoursAgo.toFixed(1) : '∞'} h\n\nEl pool de señales se degrada hasta que vuelva.`,
            ).catch(() => undefined);
            log.warn(
              { wallet, hoursAgo: Number.isFinite(hoursAgo) ? hoursAgo.toFixed(1) : 'inf' },
              '[heartbeat] pinned trader stale',
            );
          }
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, '[heartbeat] check failed');
        }
      }, PINNED_HEARTBEAT_INTERVAL_MS);
      log.info(
        { intervalMin: PINNED_HEARTBEAT_INTERVAL_MS / 60000, staleHours: PINNED_STALE_HOURS },
        'Pinned-trader heartbeat scheduled',
      );

      // CLOB session health probe — Turnkey/CLOB credentials expire every 7d
      // and on bullpen upgrades. If we don't catch this in LIVE, every order
      // fails silently for hours. Probe `clob ok` (cheap, public health check)
      // is not enough — we need an authenticated call. Use `clob balance`
      // which fails fast when the API key derivation is broken.
      const CLOB_HEALTH_INTERVAL_MS = 4 * 60 * 60 * 1000; // every 4h
      let clobAlertSentAt = 0;
      const CLOB_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // re-alert max every 6h
      let clobBrokenAt: number | null = null;
      setInterval(() => {
        if (halted) return;
        // Only matters in LIVE; in shadow we don't execute real orders.
        if (!isLiveMode(runtimeMode)) return;
        const child = require('child_process').spawn('bullpen', [
          'polymarket', 'clob', 'balance', '--output', 'json',
        ], { timeout: 15_000 });
        let stderr = '';
        child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on('close', (code: number) => {
          const isHealthy = code === 0 && !/derive-api-key|authentication failed|expired/i.test(stderr);
          if (!isHealthy) {
            if (clobBrokenAt === null) clobBrokenAt = Date.now();
            const now = Date.now();
            if (now - clobAlertSentAt > CLOB_ALERT_COOLDOWN_MS) {
              clobAlertSentAt = now;
              log.error(
                { code, stderr: stderr.slice(0, 300), brokenForMin: Math.round((now - clobBrokenAt) / 60000) },
                '🚨 [clob-health] CLOB authentication broken — bot cannot place LIVE orders. Run `bullpen login` + `bullpen polymarket doctor` to repair.',
              );
            }
          } else if (clobBrokenAt !== null) {
            const recoveredAfterMin = Math.round((Date.now() - clobBrokenAt) / 60000);
            log.warn({ recoveredAfterMin }, '✅ [clob-health] CLOB recovered after outage');
            clobBrokenAt = null;
          }
        });
      }, CLOB_HEALTH_INTERVAL_MS);
      log.info(
        { intervalHours: CLOB_HEALTH_INTERVAL_MS / 3_600_000 },
        'CLOB health probe scheduled (LIVE-only)',
      );

      if (config.alerts.enableDailySummary) {
        const msUntilNextMidnight = (): number => {
          const now = new Date();
          const next = new Date(now);
          next.setHours(24, 0, 0, 0);
          return next.getTime() - now.getTime();
        };
        const sendDaily = (): void => {
          const header = `📊 *Resumen diario — ${new Date().toLocaleDateString('es-MX')}*`;
          void tg.sendMessage(`${header}\n\n${buildPnlText()}\n\n${buildStatusText()}`);
        };
        setTimeout(() => {
          sendDaily();
          setInterval(sendDaily, 24 * 60 * 60 * 1000);
        }, msUntilNextMidnight());
        log.info(
          { firstRunInMs: msUntilNextMidnight() },
          'Telegram daily summary scheduled',
        );
      }

      // Heartbeat + threshold alerts + killswitch/circuit-breaker activation.
      const COPY_PNL_STEP = 200;
      const BTC_PNL_STEP = 15;
      const SOL_PNL_STEP = 15;
      const ETH_PNL_STEP = 15;
      const MONITOR_INTERVAL_MS = 30_000;
      const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;

      const initialRs = riskEngine.getState();
      const initialBtc = btcBot.getStatus();
      const initialSol = solInstance.getStatus();
      const initialEth = ethInstance.getStatus();
      let prevKillSwitch = initialRs.killSwitchActive;
      let prevCircuitBreaker = initialRs.circuitBreakerActive;
      let copyBucket = Math.floor(initialRs.sessionPnlUSD / COPY_PNL_STEP);
      let btcBucket = Math.floor(initialBtc.summary.totalPnL / BTC_PNL_STEP);
      let solBucket = Math.floor(initialSol.summary.totalPnL / SOL_PNL_STEP);
      let ethBucket = Math.floor(initialEth.summary.totalPnL / ETH_PNL_STEP);
      let lastHeartbeatAt = Date.now();

      setInterval(() => {
        const rs = riskEngine.getState();
        const btc = btcBot.getStatus();
        const sol = solInstance.getStatus();
        const eth = ethInstance.getStatus();

        if (rs.killSwitchActive && !prevKillSwitch) {
          void tg.sendMessage(
            `🚨 *KILL SWITCH ACTIVADO*\nDaily P&L: ${fmtMoney(rs.dailyPnlUSD)}\n\nUsa /reset_killswitch para reanudar.`,
          );
        }
        prevKillSwitch = rs.killSwitchActive;

        if (rs.circuitBreakerActive && !prevCircuitBreaker) {
          void tg.sendMessage(
            `🚨 *CIRCUIT BREAKER ACTIVADO*\nSession P&L: ${fmtMoney(rs.sessionPnlUSD)}\n\nUsa /reset_circuitbreaker para reanudar.`,
          );
        }
        prevCircuitBreaker = rs.circuitBreakerActive;

        const nextCopyBucket = Math.floor(rs.sessionPnlUSD / COPY_PNL_STEP);
        if (nextCopyBucket > copyBucket) {
          copyBucket = nextCopyBucket;
          void tg.sendMessage(
            `💰 *+$${COPY_PNL_STEP * nextCopyBucket} en copy trading*\n\n${buildPnlText()}\n\n${buildStatusText()}`,
          );
        }

        const nextBtcBucket = Math.floor(btc.summary.totalPnL / BTC_PNL_STEP);
        if (nextBtcBucket > btcBucket) {
          btcBucket = nextBtcBucket;
          void tg.sendMessage(
            `💰 *+$${BTC_PNL_STEP * nextBtcBucket} en BTC bot*\n\n${buildPnlText()}\n\n${buildStatusText()}`,
          );
        }

        const nextSolBucket = Math.floor(sol.summary.totalPnL / SOL_PNL_STEP);
        if (nextSolBucket > solBucket) {
          solBucket = nextSolBucket;
          void tg.sendMessage(
            `💰 *+$${SOL_PNL_STEP * nextSolBucket} en SOL bot*\n\n${buildPnlText()}\n\n${buildStatusText()}`,
          );
        }

        const nextEthBucket = Math.floor(eth.summary.totalPnL / ETH_PNL_STEP);
        if (nextEthBucket > ethBucket) {
          ethBucket = nextEthBucket;
          void tg.sendMessage(
            `💎 *+$${ETH_PNL_STEP * nextEthBucket} en ETH bot*\n\n${buildPnlText()}\n\n${buildStatusText()}`,
          );
        }

        if (Date.now() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
          lastHeartbeatAt = Date.now();
          void tg.sendMessage(
            `⏱ *Resumen 5 min*\n\n${buildPnlText()}\n\n${buildStatusText()}`,
          );
        }
      }, MONITOR_INTERVAL_MS);

      log.info(
        {
          heartbeatMinutes: HEARTBEAT_INTERVAL_MS / 60_000,
          copyStep: COPY_PNL_STEP,
          btcStep: BTC_PNL_STEP,
          solStep: SOL_PNL_STEP,
          ethStep: ETH_PNL_STEP,
          monitorSec: MONITOR_INTERVAL_MS / 1000,
        },
        'Telegram monitor scheduled (heartbeat + thresholds + killswitch/CB)',
      );
    }
  }

  // 9. Wire up graceful shutdown signals.
  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, 'Received signal — initiating graceful shutdown');
    await halt('Manual shutdown', 'MANUAL');
    closeDb();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  // 9. Start the main poll loop.
  const intervalMs = config.bot.pollIntervalSeconds * 1000;
  log.info({ intervalMs }, 'Starting poll loop');

  setInterval(() => {
    void pollOnce(runtimeMode, riskEngine, traderSelector).catch((err: unknown) => {
      log.error(
        {
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        },
        'Unhandled error in poll loop iteration',
      );
    });
  }, intervalMs);

  // 9y. Periodic purge of seen_activities — keep last 24h. Older txHashes
  // can't be re-fetched anyway (data-api activity feed only returns ~50-100
  // most recent), so dropping them keeps the table bounded.
  setInterval(() => {
    try {
      const cutoff = new Date(Date.now() - 24 * 3_600_000).toISOString();
      const purged = SeenActivityRepo.purgeOlderThan(getDb(), cutoff);
      if (purged > 0) log.debug({ purged }, '[seen-activities] purged stale rows');
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, '[seen-activities] purge failed');
    }
  }, 60 * 60 * 1000);

  // 9z. Fast-resolve sweep — checks positions whose markets are at or past
  // their scheduled end_date every 8 seconds. This complements the slower
  // mark-to-market in pollOnce so resolution-detection lag stays bounded
  // regardless of pollIntervalSeconds. Crypto-updown markets that resolve
  // in 5 min were previously sitting "open" for up to a full poll cycle.
  const FAST_RESOLVE_INTERVAL_MS = 8_000;
  const FAST_RESOLVE_GRACE_SECONDS = 30;
  setInterval(() => {
    void fastResolveSweep(runtimeMode, riskEngine, FAST_RESOLVE_GRACE_SECONDS).catch((err: unknown) => {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'fastResolveSweep threw — non-fatal, will retry next tick',
      );
    });
  }, FAST_RESOLVE_INTERVAL_MS);
  log.info(
    { intervalMs: FAST_RESOLVE_INTERVAL_MS, graceSec: FAST_RESOLVE_GRACE_SECONDS },
    'Fast-resolve sweep scheduled',
  );

  // 9a. Wallet refresh — both LIVE and shadow-live-mirror keep the cached
  // wallet balance in sync with on-chain state. Drift detection only matters
  // in LIVE (where missed fills could explain divergence); in shadow-mirror
  // we just refresh the snapshot so the simulated allocation reflects user
  // deposits/withdrawals during the run.
  if (useRealBalance) {
    const BALANCE_REFRESH_MS = 2 * 60 * 1000;
    const BALANCE_DRIFT_ALERT_USD = 5;
    let lastDriftAlertAt = 0;
    const DRIFT_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
    const tag = isLiveMode(mode) ? '[live]' : '[shadow-mirror]';
    setInterval(() => {
      void (async (): Promise<void> => {
        if (halted) return;
        // Don't refresh if mode flipped at runtime to plain shadow.
        if (!isLiveMode(runtimeMode) && !isShadowLiveMirror) return;
        const snap = await fetchPolymarketBalance();
        if (!snap) return;
        const drift = Math.abs(snap.balanceUSD - liveWalletBalance);
        if (isLiveMode(runtimeMode) && drift > BALANCE_DRIFT_ALERT_USD) {
          const now = Date.now();
          if (now - lastDriftAlertAt > DRIFT_ALERT_COOLDOWN_MS) {
            lastDriftAlertAt = now;
            log.error(
              {
                internal: liveWalletBalance.toFixed(2),
                onChain: snap.balanceUSD.toFixed(2),
                driftUSD: drift.toFixed(2),
                wallet: liveWalletAddress,
              },
              '[live] ⚠️ Balance drift detected — internal vs Polymarket diverged',
            );
          } else {
            log.warn(
              { internal: liveWalletBalance.toFixed(2), onChain: snap.balanceUSD.toFixed(2), driftUSD: drift.toFixed(2) },
              '[live] balance drift continues (alert cooldown active)',
            );
          }
        }
        liveWalletBalance = snap.balanceUSD;
        riskEngine.updateBalance(snap.balanceUSD * config.capitalAllocation.copy);
        log.debug(
          {
            wallet: liveWalletAddress,
            walletUSD: snap.balanceUSD.toFixed(2),
            copySlice: (snap.balanceUSD * config.capitalAllocation.copy).toFixed(2),
            btcSlice: (snap.balanceUSD * config.capitalAllocation.btcBot).toFixed(2),
            solSlice: (snap.balanceUSD * config.capitalAllocation.solBot).toFixed(2),
            ethSlice: (snap.balanceUSD * config.capitalAllocation.ethBot).toFixed(2),
          },
          `${tag} Wallet balance refreshed + allocated`,
        );
      })();
    }, BALANCE_REFRESH_MS);
    log.info(
      { refreshSec: BALANCE_REFRESH_MS / 1000, driftAlertUSD: BALANCE_DRIFT_ALERT_USD, mode: isLiveMode(mode) ? 'live' : 'shadow-mirror' },
      `${tag} Balance refresh scheduled`,
    );
  }

  // 9b. Trader rotation — refresh the approved list from the leaderboard every 5 minutes.
  const ROTATION_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  const STALE_THRESHOLD_HOURS = 6;
  const STALE_ROTATION_FRACTION = 0.5; // rotate early if >50% of traders are stale

  const runRotation = (): void => {
    void (async () => {
      try {
        log.info({}, '[rotation] Checking trader activity for stale detection');
        const currentTraders = traderSelector.getApprovedTraders();
        if (currentTraders.length === 0) return;

        // Probe recent activity for each trader in parallel. A failed probe
        // returns null (NOT 0) so we don't conflate "API failure" with
        // "trader genuinely silent" — falsely tagging traders as stale would
        // trigger pointless rotations whenever the bullpen API hiccups.
        const stalenessChecks = await Promise.all(
          currentTraders.map(async (t) => ({
            wallet: t.walletAddress,
            recentBuys: await probeRecentActivity(t.walletAddress, STALE_THRESHOLD_HOURS).catch(() => null as number | null),
          })),
        );

        const probeFailures = stalenessChecks.filter((c) => c.recentBuys === null).length;
        const staleCount = stalenessChecks.filter((c) => c.recentBuys === 0).length;
        const probedTotal = currentTraders.length - probeFailures;
        const staleFraction = probedTotal > 0 ? staleCount / probedTotal : 0;
        if (probeFailures > 0) {
          log.debug(
            { probeFailures, total: currentTraders.length },
            '[rotation] some probes failed — excluded from staleness ratio',
          );
        }

        log.info(
          { staleCount, total: currentTraders.length, staleFraction: staleFraction.toFixed(2) },
          '[rotation] Stale trader check complete',
        );

        if (staleFraction >= STALE_ROTATION_FRACTION) {
          log.info({ staleCount }, '[rotation] ⚡ Stale threshold reached — rotating traders early');
        }

        await traderSelector.refreshApprovedList([]);
        log.info({}, '[rotation] ✅ Trader list rotated');
      } catch (err) {
        log.warn({ error: err instanceof Error ? err.message : String(err) }, '[rotation] Trader rotation failed');
      }
    })();
  };

  setInterval(runRotation, ROTATION_INTERVAL_MS);

  // 9c. Auto-reset kill switch at midnight UTC (daily boundary) if configured.
  if (config.risk.autoResetKillSwitchDaily) {
    const scheduleNextMidnightUTC = (): void => {
      const now = new Date();
      const next = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + 1,
        0, 0, 5, 0, // 00:00:05 UTC to avoid exact-boundary races
      ));
      const delay = next.getTime() - now.getTime();
      setTimeout(() => {
        try {
          riskEngine.resetKillSwitch();
          log.info({}, '[scheduler] 🔓 Kill switch auto-reset at UTC midnight');
        } catch (err) {
          log.warn({ error: err instanceof Error ? err.message : String(err) }, '[scheduler] kill switch auto-reset failed');
        }
        scheduleNextMidnightUTC();
      }, delay);
    };
    scheduleNextMidnightUTC();
    log.info({}, '[scheduler] Daily kill-switch auto-reset scheduled at UTC midnight');
  }

  // Run one poll immediately on startup rather than waiting a full interval.
  void pollOnce(runtimeMode, riskEngine, traderSelector).catch((err: unknown) => {
    log.error(
      { error: err instanceof Error ? err.message : String(err) },
      'Unhandled error in initial poll',
    );
  });

  log.info(
    { mode, sessionId: currentSessionId, pollIntervalSeconds: config.bot.pollIntervalSeconds },
    'Bot is running',
  );
}

// ─── Entry point ─────────────────────────────────────────────────────────────

startBot().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
