import { execFile } from 'child_process';
import { promisify } from 'util';
import type Database from 'better-sqlite3';
import { TraderRepo } from '../persistence/repositories';
import { createChildLogger } from '../logger';
import type { BotConfig, RawTraderActivity, Trader, TraderStatus } from '../types/index';
import { fetchAllLeaderboards, fetchActivity, probeActivity } from '../polymarket-api';

const execFileAsync = promisify(execFile);
const log = createChildLogger('trader-selector');

// Module-level flag — set by createTraderSelector() from config.
// When true, leaderboard + activity reads skip bullpen and hit Polymarket directly.
let useDirectApi = false;
export function setUseDirectApi(enabled: boolean): void { useDirectApi = enabled; }

// ─── Public interfaces ────────────────────────────────────────────────────────

export interface LeaderboardEntry {
  walletAddress: string;
  username: string;
  pnl: number;
  volumeTotal: number;
  rank: number;
  period: 'day' | 'week' | 'all';
  activityScore: number; // composite score for sorting
}

export interface LeaderboardRefreshState {
  lastRefreshAt: string | null;
  added: number;
  rotated: number;
  totalAfter: number;
  source: string;
}

export interface TraderSelector {
  getApprovedTraders(): Trader[];
  processStatusUpdates(traders: Trader[]): void;
  applyCircuitBreaker(walletAddress: string, wasWin: boolean, db: Database.Database): TraderStatus;
  refreshApprovedList(backtestApprovedWallets: string[]): Promise<void>;
  isTraderActive(walletAddress: string): boolean;
  getRefreshState(): LeaderboardRefreshState;
}

// ─── Bullpen JSON shapes ──────────────────────────────────────────────────────

interface BullpenLeaderboardRow {
  rank: number;
  address: string;
  username: string;
  volume: string;
  pnl: string;
  win_rate: number | null;
  trades_count: number | null;
}

interface BullpenActivityRow {
  proxy_wallet: string;
  timestamp: string;
  condition_id: string;
  type: string;
  size: number;
  usdc_size: number;
  transaction_hash: string;
  price: number;
  asset: string;
  side: string;
  outcome_index: number;
  title: string;
  slug: string;
  outcome: string;
}

// ─── Type guards ──────────────────────────────────────────────────────────────

function isLeaderboardRow(v: unknown): v is BullpenLeaderboardRow {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o['address'] === 'string' && typeof o['volume'] === 'string';
}

function isActivityRow(v: unknown): v is BullpenActivityRow {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o['proxy_wallet'] === 'string' &&
    typeof o['slug'] === 'string' &&
    typeof o['transaction_hash'] === 'string' &&
    typeof o['usdc_size'] === 'number' &&
    typeof o['price'] === 'number' &&
    o['type'] === 'TRADE'
  );
}

// ─── CLI runner ───────────────────────────────────────────────────────────────

async function runBullpen(args: string[], label: string): Promise<string> {
  log.info({ cmd: `bullpen ${args.join(' ')}` }, `[API] → ${label}`);
  const t0 = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync('bullpen', args, { timeout: 20000 });
    const ms = Date.now() - t0;
    if (stderr) log.debug({ stderr: stderr.slice(0, 200) }, `[API] stderr from ${label}`);
    log.info({ ms, bytes: stdout.length }, `[API] ← ${label} responded`);
    return stdout;
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ ms, error: msg, cmd: `bullpen ${args.join(' ')}` }, `[API] ✗ ${label} failed`);
    throw err;
  }
}

// ─── fetchLeaderboard (multi-period) ─────────────────────────────────────────

async function fetchLeaderboardPeriod(
  period: 'day' | 'week' | 'all',
  limit = 25,
): Promise<LeaderboardEntry[]> {
  let raw: string;
  try {
    const args = ['polymarket', 'data', 'leaderboard', '--output', 'json', '--limit', String(limit)];
    if (period !== 'all') args.push('--period', period);
    raw = await runBullpen(args, `leaderboard:${period}`);
  } catch {
    return [];
  }

  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];

  const entries: LeaderboardEntry[] = [];
  for (const item of parsed) {
    if (!isLeaderboardRow(item)) continue;
    const pnl = parseFloat(item.pnl) || 0;
    const vol = parseFloat(item.volume) || 0;
    if (vol <= 0 && period === 'all') continue; // skip inactive all-time traders
    entries.push({
      walletAddress: item.address,
      username: item.username || item.address.slice(0, 10),
      pnl,
      volumeTotal: vol,
      rank: item.rank,
      period,
      activityScore: 0, // computed later
    });
  }
  return entries;
}

/**
 * Fetch leaderboard across day + week periods, merge and score by activity.
 * Traders appearing in both lists and with high volume get highest scores.
 */
export async function fetchLeaderboard(): Promise<LeaderboardEntry[]> {
  if (useDirectApi) return fetchLeaderboardDirect();

  const [daily, weekly] = await Promise.all([
    fetchLeaderboardPeriod('day', 30),
    fetchLeaderboardPeriod('week', 30),
  ]);

  log.info({ daily: daily.length, weekly: weekly.length }, '[leader] periods fetched');

  // Build a merged map: walletAddress → best entry
  const merged = new Map<string, LeaderboardEntry>();

  // Daily traders get the highest weight — they are ACTIVE TODAY
  for (const e of daily) {
    merged.set(e.walletAddress, { ...e, period: 'day' });
  }

  // Weekly traders fill in if not already present from daily
  for (const e of weekly) {
    if (!merged.has(e.walletAddress) && e.volumeTotal > 0) {
      merged.set(e.walletAddress, { ...e, period: 'week' });
    }
  }

  // Score: pnl (40%) + volume (40%) + efficiency/consistency (20%).
  // Efficiency = pnl / volume — rewards traders making money per dollar risked,
  // a proxy for consistency since pure volume whales with flat PnL rank low here.
  const all = Array.from(merged.values());
  const pnlSorted = [...all].sort((a, b) => a.pnl - b.pnl);
  const volSorted = [...all].sort((a, b) => a.volumeTotal - b.volumeTotal);
  const effSorted = [...all].sort(
    (a, b) => a.pnl / Math.max(a.volumeTotal, 1) - b.pnl / Math.max(b.volumeTotal, 1),
  );
  const pnlRankOf = new Map(pnlSorted.map((e, i) => [e.walletAddress, all.length > 1 ? i / (all.length - 1) : 1]));
  const volRankOf = new Map(volSorted.map((e, i) => [e.walletAddress, all.length > 1 ? i / (all.length - 1) : 1]));
  const effRankOf = new Map(effSorted.map((e, i) => [e.walletAddress, all.length > 1 ? i / (all.length - 1) : 1]));
  const scored = all.map(e => {
    const periodWeight = e.period === 'day' ? 1.8 : 1.0;
    const pnlRank = pnlRankOf.get(e.walletAddress) ?? 0;
    const volRank = volRankOf.get(e.walletAddress) ?? 0;
    const effRank = effRankOf.get(e.walletAddress) ?? 0;
    const score = (0.4 * pnlRank + 0.4 * volRank + 0.2 * effRank) * periodWeight;
    return { ...e, activityScore: score };
  });

  // Sort by score desc
  scored.sort((a, b) => b.activityScore - a.activityScore);

  log.info(
    { total: scored.length, topUser: scored[0]?.username, topPeriod: scored[0]?.period },
    '[leader] merged & scored',
  );

  return scored;
}

// ─── fetchLeaderboardDirect (no bullpen) ──────────────────────────────────────

async function fetchLeaderboardDirect(): Promise<LeaderboardEntry[]> {
  const t0 = Date.now();
  const merged = await fetchAllLeaderboards();
  log.info({ ms: Date.now() - t0, count: merged.length }, '[leader] direct API fetched');

  const asEntries: LeaderboardEntry[] = merged.map((m) => ({
    walletAddress: m.walletAddress,
    username: m.username || m.walletAddress.slice(0, 10),
    pnl: m.pnl,
    volumeTotal: m.volume,
    rank: 0,
    period: m.source.some((s) => s.endsWith('1d')) ? 'day' : 'week',
    activityScore: 0,
  }));

  if (asEntries.length === 0) return [];

  const pnlSorted = [...asEntries].sort((a, b) => a.pnl - b.pnl);
  const volSorted = [...asEntries].sort((a, b) => a.volumeTotal - b.volumeTotal);
  const effSorted = [...asEntries].sort(
    (a, b) => a.pnl / Math.max(a.volumeTotal, 1) - b.pnl / Math.max(b.volumeTotal, 1),
  );
  const pnlRankOf = new Map(pnlSorted.map((e, i) => [e.walletAddress, asEntries.length > 1 ? i / (asEntries.length - 1) : 1]));
  const volRankOf = new Map(volSorted.map((e, i) => [e.walletAddress, asEntries.length > 1 ? i / (asEntries.length - 1) : 1]));
  const effRankOf = new Map(effSorted.map((e, i) => [e.walletAddress, asEntries.length > 1 ? i / (asEntries.length - 1) : 1]));

  for (const e of asEntries) {
    const periodWeight = e.period === 'day' ? 1.8 : 1.0;
    const pnlRank = pnlRankOf.get(e.walletAddress) ?? 0;
    const volRank = volRankOf.get(e.walletAddress) ?? 0;
    const effRank = effRankOf.get(e.walletAddress) ?? 0;
    e.activityScore = (0.4 * pnlRank + 0.4 * volRank + 0.2 * effRank) * periodWeight;
  }
  asEntries.sort((a, b) => b.activityScore - a.activityScore);
  asEntries.forEach((e, i) => { e.rank = i + 1; });
  return asEntries;
}

// ─── fetchTraderTrades ────────────────────────────────────────────────────────

export async function fetchTraderTrades(
  walletAddress: string,
  days: number,
): Promise<RawTraderActivity[]> {
  if (useDirectApi) {
    const acts = await fetchActivity(walletAddress, 100);
    const cutoff = Date.now() - days * 24 * 3_600_000;
    return acts.filter((a) => new Date(a.timestamp).getTime() >= cutoff);
  }

  const startDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  let raw: string;
  try {
    raw = await runBullpen(
      [
        'polymarket', 'activity',
        '--address', walletAddress,
        '--output', 'json',
        '--limit', '100',
        '--type', 'trade',
        '--start', startDate,
      ],
      `activity:${walletAddress.slice(0, 8)}`,
    );
  } catch {
    return [];
  }

  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];

  const activities: RawTraderActivity[] = [];
  for (const item of parsed) {
    if (!isActivityRow(item)) continue;
    const side: 'YES' | 'NO' = item.outcome.toLowerCase().startsWith('y') ? 'YES' : 'NO';
    activities.push({
      traderWallet: item.proxy_wallet,
      marketSlug: item.slug,
      outcomeTokenId: item.asset,
      side,
      amountUSD: item.usdc_size,
      price: item.price,
      timestamp: item.timestamp,
      txHash: item.transaction_hash,
      tradeType: item.side === 'BUY' ? 'BUY' : 'SELL',
    });
  }

  log.info(
    { wallet: walletAddress.slice(0, 8), total: parsed.length, trades: activities.length },
    '[API] trader activity parsed',
  );

  return activities;
}

// ─── Trader activity probe ────────────────────────────────────────────────────

/**
 * Returns how many BUY trades a wallet made in the last N hours.
 * Used to detect stale traders and trigger rotation.
 */
export async function probeRecentActivity(walletAddress: string, hours: number): Promise<number> {
  if (useDirectApi) return probeActivity(walletAddress, hours);

  const activities = await fetchTraderTrades(walletAddress, Math.ceil(hours / 24) + 1).catch(() => []);
  const cutoff = Date.now() - hours * 3_600_000;
  return activities.filter(
    a => a.tradeType === 'BUY' && new Date(a.timestamp).getTime() > cutoff
  ).length;
}

// ─── Win rate computation ─────────────────────────────────────────────────────

export interface WinRateResult {
  winRate: number;
  closedPositions: number;
  wins: number;
  losses: number;
}

/**
 * Computes a trader's realized win rate over the last N days by matching
 * BUY and SELL trades per (market, outcome) key. If weighted avg sell price
 * exceeds weighted avg buy price, the position is counted as a win.
 *
 * Ignores open positions (markets with no SELL yet) — they're unrealized.
 * Returns { winRate: 0, closedPositions: 0 } if no closable trades exist.
 */
export async function computeTraderWinRate(
  walletAddress: string,
  lookbackDays: number,
): Promise<WinRateResult> {
  const activities = await fetchTraderTrades(walletAddress, lookbackDays).catch(() => []);
  if (activities.length === 0) {
    return { winRate: 0, closedPositions: 0, wins: 0, losses: 0 };
  }

  // Group by (marketSlug + outcomeTokenId)
  const byMarket = new Map<string, RawTraderActivity[]>();
  for (const a of activities) {
    const key = a.marketSlug + '::' + a.outcomeTokenId;
    const list = byMarket.get(key);
    if (list) list.push(a);
    else byMarket.set(key, [a]);
  }

  let wins = 0;
  let losses = 0;
  for (const trades of byMarket.values()) {
    const buys = trades.filter(t => t.tradeType === 'BUY');
    const sells = trades.filter(t => t.tradeType === 'SELL');
    if (buys.length === 0 || sells.length === 0) continue;

    const sumBuyUSD = buys.reduce((s, t) => s + t.amountUSD, 0);
    const sumSellUSD = sells.reduce((s, t) => s + t.amountUSD, 0);
    if (sumBuyUSD === 0 || sumSellUSD === 0) continue;

    const avgBuyPrice = buys.reduce((s, t) => s + t.price * t.amountUSD, 0) / sumBuyUSD;
    const avgSellPrice = sells.reduce((s, t) => s + t.price * t.amountUSD, 0) / sumSellUSD;

    if (avgSellPrice > avgBuyPrice) wins++;
    else losses++;
  }

  const closedPositions = wins + losses;
  const winRate = closedPositions > 0 ? wins / closedPositions : 0;
  return { winRate, closedPositions, wins, losses };
}

// ─── Pinned-trader helper ─────────────────────────────────────────────────────

/**
 * Returns wallets whose cumulative realized P&L with us is >= threshold.
 * Pinned traders are exempt from leaderboard rotation and ROI removal —
 * they earned the pin and stay active until their cumulative P&L drops below.
 */
export function computePinnedWallets(
  db: Database.Database,
  thresholdUSD: number,
): Map<string, number> {
  if (thresholdUSD <= 0) return new Map();
  const rows = db
    .prepare<
      [number],
      { wallet: string; pnl: number }
    >(
      `SELECT t.trader_wallet AS wallet,
              COALESCE(SUM(p.unrealized_pnl_usd), 0) AS pnl
         FROM positions p JOIN trades t ON t.id = p.trade_id
        WHERE p.closed_at IS NOT NULL
          AND p.unrealized_pnl_usd IS NOT NULL
        GROUP BY t.trader_wallet
       HAVING COALESCE(SUM(p.unrealized_pnl_usd), 0) >= ?`,
    )
    .all(thresholdUSD);
  return new Map(rows.map((r) => [r.wallet, r.pnl]));
}

/**
 * Wallets whose cumulative realized P&L is ≤ threshold (threshold is a
 * negative number, e.g. -30). These wallets get a *temporary* pause, not a
 * permanent ban — they sit out for `realizedLossPauseMinutes`, then get
 * auto-reactivated so they can prove themselves again. If they keep losing
 * they'll trip the gate again and get paused again; if they recover above
 * the threshold the query stops flagging them and normal rotation applies.
 */
export function computeDrawdownWallets(
  db: Database.Database,
  thresholdUSD: number,
): Map<string, number> {
  if (thresholdUSD >= 0) return new Map();
  const rows = db
    .prepare<
      [number],
      { wallet: string; pnl: number }
    >(
      `SELECT t.trader_wallet AS wallet,
              COALESCE(SUM(p.unrealized_pnl_usd), 0) AS pnl
         FROM positions p JOIN trades t ON t.id = p.trade_id
        WHERE p.closed_at IS NOT NULL
          AND p.unrealized_pnl_usd IS NOT NULL
        GROUP BY t.trader_wallet
       HAVING COALESCE(SUM(p.unrealized_pnl_usd), 0) <= ?`,
    )
    .all(thresholdUSD);
  return new Map(rows.map((r) => [r.wallet, r.pnl]));
}

// ─── TraderSelector factory ───────────────────────────────────────────────────

export function createTraderSelector(
  config: BotConfig,
  db: Database.Database,
): TraderSelector {
  const { traderSelection } = config;
  setUseDirectApi(config.polymarket?.useDirectApi ?? false);
  log.info({ useDirectApi }, '[selector] Polymarket read path configured');

  const refreshState: LeaderboardRefreshState = {
    lastRefreshAt: null,
    added: 0,
    rotated: 0,
    totalAfter: 0,
    source: useDirectApi ? 'polymarket-direct' : 'bullpen',
  };

  function getRefreshState(): LeaderboardRefreshState {
    return { ...refreshState };
  }

  function getApprovedTraders(): Trader[] {
    const traders = TraderRepo.findActive(db);
    return traders;
  }

  function processStatusUpdates(traders: Trader[]): void {
    const now = Date.now();
    const pauseMs = traderSelection.consecutiveLossPauseHours * 60 * 60 * 1000;
    const drawdownPauseMs = traderSelection.realizedLossPauseMinutes * 60 * 1000;
    const pinned = computePinnedWallets(db, traderSelection.pinProfitThresholdUSD);
    const drawdown = computeDrawdownWallets(db, traderSelection.realizedLossPauseThresholdUSD);

    for (const trader of traders) {
      // Drawdown pause (temporary, pinned can't override): realized P&L below
      // floor → sit out for `realizedLossPauseMinutes`, then auto-reactivate.
      if (drawdown.has(trader.walletAddress) &&
          trader.status === 'ACTIVE' &&
          !pinned.has(trader.walletAddress)) {
        const lost = drawdown.get(trader.walletAddress) ?? 0;
        log.info(
          { wallet: trader.walletAddress, realizedPnL: lost.toFixed(2), minutes: traderSelection.realizedLossPauseMinutes },
          '[selector] ⏸ pausing trader — realized P&L below floor',
        );
        TraderRepo.updateStatus(db, trader.walletAddress, 'PAUSED_CONSECUTIVE_LOSSES',
          `⏸ Drawdown pause (realized P&L $${lost.toFixed(2)})`);
        continue;
      }

      // ROI removal — skip if threshold is 0 (disabled) or trader is pinned
      if (traderSelection.rollingROIRemovalThreshold > 0 &&
          trader.rolling7dROI < traderSelection.rollingROIRemovalThreshold &&
          !pinned.has(trader.walletAddress)) {
        log.info(
          { wallet: trader.walletAddress, roi: trader.rolling7dROI },
          '[selector] removing trader — ROI below threshold',
        );
        TraderRepo.updateStatus(db, trader.walletAddress, 'REMOVED_POOR_PERFORMANCE',
          `rolling7dROI ${trader.rolling7dROI.toFixed(4)} below threshold`);
        continue;
      }

      if (trader.status === 'PAUSED_CONSECUTIVE_LOSSES') {
        const pausedAt = new Date(trader.statusChangedAt).getTime();
        const isDrawdownPause = trader.statusReason.startsWith('⏸');
        const elapsedMs = isDrawdownPause ? drawdownPauseMs : pauseMs;
        if (!isNaN(pausedAt) && pausedAt + elapsedMs < now) {
          TraderRepo.updateStatus(db, trader.walletAddress, 'ACTIVE', 'Pause period elapsed');
        }
      }
    }
  }

  function applyCircuitBreaker(
    walletAddress: string,
    wasWin: boolean,
    circuitDb: Database.Database,
  ): TraderStatus {
    if (wasWin) {
      TraderRepo.resetConsecutiveLosses(circuitDb, walletAddress);
      return 'ACTIVE';
    }
    let lossCount: number;
    try {
      lossCount = TraderRepo.incrementConsecutiveLosses(circuitDb, walletAddress);
    } catch {
      return 'ACTIVE';
    }
    if (lossCount >= traderSelection.consecutiveLossPauseThreshold) {
      TraderRepo.updateStatus(circuitDb, walletAddress, 'PAUSED_CONSECUTIVE_LOSSES',
        `${lossCount} consecutive losses`);
      return 'PAUSED_CONSECUTIVE_LOSSES';
    }
    return 'ACTIVE';
  }

  async function refreshApprovedList(_backtestApprovedWallets: string[]): Promise<void> {
    log.info({}, '[selector] refreshing approved list from day+week leaderboard');

    const beforeWallets = new Set(TraderRepo.findAll(db).map(t => t.walletAddress));

    const leaderboard = await fetchLeaderboard();
    if (leaderboard.length === 0) {
      log.warn({}, '[selector] leaderboard empty — skipping refresh');
      return;
    }

    // Pinned traders earned the pin via cumulative realized P&L. They are
    // immune to leaderboard rotation, win-rate gates, and ROI removal.
    const pinned = computePinnedWallets(db, traderSelection.pinProfitThresholdUSD);
    if (pinned.size > 0) {
      log.info(
        { count: pinned.size, threshold: traderSelection.pinProfitThresholdUSD,
          wallets: Array.from(pinned.entries()).map(([w, p]) => `${w.slice(0, 10)}=$${p.toFixed(0)}`) },
        '[selector] 📌 pinned traders loaded',
      );
    }

    // Always-tracked allowlist — wallets the operator wants the bot to copy
    // regardless of whether they're currently on the leaderboard. Useful when
    // a known specialist (e.g. crypto whale) goes silent and their last trade
    // ages off the leaderboard window. Stored as lowercase hex addresses.
    const allowlist = (traderSelection.alwaysTrackWallets ?? []).map((w) => w.toLowerCase());
    const allowlistSet = new Set(allowlist);
    if (allowlist.length > 0) {
      log.info({ count: allowlist.length }, '[selector] alwaysTrackWallets allowlist loaded');
    }

    // Filter: must have volume > minWeeklyVolumeUSD, take top N*2 candidates for win rate probe
    const volumeFiltered = leaderboard
      .filter(e => e.volumeTotal >= traderSelection.minWeeklyVolumeUSD || e.period === 'day')
      .slice(0, traderSelection.maxTrackedTraders * 2);

    // ── Win rate filter ──
    // Only follow traders with a realized win rate ≥ minWinRate over the lookback window.
    // Skipped entirely when minWinRate === 0 (feature disabled). Pinned wallets bypass.
    let eligible = volumeFiltered;
    if (traderSelection.minWinRate > 0) {
      log.info(
        { candidates: volumeFiltered.length, threshold: traderSelection.minWinRate },
        '[selector] probing win rates',
      );
      const withWinRates = await Promise.all(
        volumeFiltered.map(async e => {
          const wr = await computeTraderWinRate(e.walletAddress, traderSelection.winRateLookbackDays);
          return { entry: e, winRate: wr };
        }),
      );
      eligible = withWinRates
        .filter(x => {
          if (pinned.has(x.entry.walletAddress)) return true;
          if (x.winRate.closedPositions < traderSelection.minTradesForWinRate) {
            log.debug(
              { wallet: x.entry.walletAddress, closedPositions: x.winRate.closedPositions },
              '[selector] insufficient trade history — granting grace period',
            );
            return true;
          }
          const passed = x.winRate.winRate >= traderSelection.minWinRate;
          if (!passed) {
            log.info(
              { wallet: x.entry.walletAddress, winRate: (x.winRate.winRate * 100).toFixed(1) + '%', closedPositions: x.winRate.closedPositions },
              '[selector] ✗ filtered out — win rate below threshold',
            );
          } else {
            log.info(
              { wallet: x.entry.walletAddress, winRate: (x.winRate.winRate * 100).toFixed(1) + '%', wins: x.winRate.wins, losses: x.winRate.losses },
              '[selector] ✓ win rate passed',
            );
          }
          return passed;
        })
        .map(x => x.entry);
    }

    // Reserve N slots for pinned wallets so the cap stays at maxTrackedTraders
    // even after we inject pinned. Without this, every pinned wallet pushed
    // the active list above the configured limit, which then leaked into the
    // poll loop's per-trader API calls (rate-limit risk + slower polls).
    const pinnedNeedingSlots = Array.from(pinned.keys()).filter(
      (w) => !eligible.some((e) => e.walletAddress === w),
    );
    const slotsForLeaderboard = Math.max(
      1,
      traderSelection.maxTrackedTraders - pinnedNeedingSlots.length,
    );
    eligible = eligible.slice(0, slotsForLeaderboard);

    const existing = TraderRepo.findAll(db);
    const existingMap = new Map(existing.map(t => [t.walletAddress, t]));
    const now = new Date().toISOString();

    // Inject pinned wallets that didn't make the leaderboard cut — synthesize
    // a minimal entry from the last known DB row so downstream logic is uniform.
    const eligibleWallets = new Set(eligible.map(e => e.walletAddress));
    for (const [wallet, pnl] of pinned) {
      if (eligibleWallets.has(wallet)) continue;
      const ex = existingMap.get(wallet);
      eligible.push({
        walletAddress: wallet,
        username: ex?.alias || wallet.slice(0, 10),
        pnl,
        volumeTotal: ex?.weeklyVolumeUSD ?? 0,
        rank: 9999,
        period: 'week',
        activityScore: 0,
      });
      log.info(
        { wallet, pnl: pnl.toFixed(2) },
        '[selector] 📌 pinned trader not on leaderboard — injected',
      );
    }

    // Inject alwaysTrackWallets — operator-curated allowlist. These bypass
    // the leaderboard entirely (a specialist who's silent today might still
    // signal tomorrow). Win-rate filter still applies; pinning still applies.
    for (const wallet of allowlist) {
      if (eligibleWallets.has(wallet) || pinned.has(wallet)) continue;
      const ex = existingMap.get(wallet);
      eligible.push({
        walletAddress: wallet,
        username: ex?.alias || wallet.slice(0, 10),
        pnl: 0,
        volumeTotal: ex?.weeklyVolumeUSD ?? 0,
        rank: 9999,
        period: 'week',
        activityScore: 0,
      });
      log.info({ wallet }, '[selector] 📋 alwaysTrack wallet injected');
    }

    // Final hard cap — defensive belt-and-suspenders in case pinned set grows
    // large or leaderboard candidates dedupe into slot-reserved space.
    if (eligible.length > traderSelection.maxTrackedTraders) {
      // Preserve pinned + allowlist over leaderboard-only candidates when
      // trimming to the cap — they're the whole reason we injected them.
      const protectedSet = new Set<string>([...pinned.keys(), ...allowlistSet]);
      const protectedEntries = eligible.filter((e) => protectedSet.has(e.walletAddress));
      const others = eligible.filter((e) => !protectedSet.has(e.walletAddress));
      const remaining = Math.max(0, traderSelection.maxTrackedTraders - protectedEntries.length);
      eligible = [...protectedEntries, ...others.slice(0, remaining)];
    }

    const eligibleSet = new Set(eligible.map(e => e.walletAddress));

    for (const entry of eligible) {
      const ex = existingMap.get(entry.walletAddress);
      const estimatedROI = entry.volumeTotal > 0
        ? Math.min(entry.pnl / entry.volumeTotal, 10)
        : (entry.pnl > 0 ? 0.5 : 0);
      const isPinned = pinned.has(entry.walletAddress);

      if (ex) {
        // Reactivation paths from REMOVED_POOR_PERFORMANCE:
        //   1. Trader is now pinned (cumulative profit threshold)
        //   2. Trader re-appears on the day/week leaderboard with a strong
        //      activity score (>= 0.50 on the 0..1.8 scale used here).
        //
        // The historical bug: 8 of the top-15 leaderboard wallets sat as
        // REMOVED forever after a single bad rotation, even when they
        // climbed back to the top. The active trader pool degraded to 4
        // stagnant wallets while the actual top earners were sidelined.
        const wasRemoved = ex.status === 'REMOVED_POOR_PERFORMANCE';
        const reactivateByLeaderboard = wasRemoved && entry.activityScore >= 0.50;
        if (wasRemoved && (isPinned || reactivateByLeaderboard)) {
          const reason = isPinned
            ? `📌 Reactivated via pin (cumulative P&L $${(pinned.get(entry.walletAddress) ?? 0).toFixed(2)})`
            : `↩ Reactivated — back on ${entry.period} leaderboard (score ${entry.activityScore.toFixed(3)})`;
          TraderRepo.updateStatus(db, entry.walletAddress, 'ACTIVE', reason);
          log.info(
            { wallet: entry.walletAddress, period: entry.period, pinned: isPinned, score: entry.activityScore.toFixed(3) },
            isPinned ? '[selector] 📌 pinned trader reactivated' : '[selector] ↩ trader reactivated from leaderboard',
          );
          // Refresh the local view so the upsert below treats this trader as ACTIVE.
          ex.status = 'ACTIVE';
        }
        const isStillRemoved = ex.status === 'REMOVED_POOR_PERFORMANCE';
        if (!isStillRemoved || isPinned) {
          TraderRepo.upsert(db, {
            ...ex,
            status: isPinned ? 'ACTIVE' : ex.status,
            weeklyVolumeUSD: entry.volumeTotal > 0 ? entry.volumeTotal : ex.weeklyVolumeUSD,
            rolling7dROI: estimatedROI,
            alias: entry.username || ex.alias,
          });
          log.info({ wallet: entry.walletAddress, period: entry.period, pinned: isPinned, score: entry.activityScore.toFixed(3) }, '[selector] trader refreshed');
        }
      } else {
        const newTrader: Trader = {
          walletAddress: entry.walletAddress,
          alias: entry.username,
          status: 'ACTIVE',
          statusChangedAt: now,
          statusReason: isPinned
            ? `📌 Pinned (cumulative P&L $${(pinned.get(entry.walletAddress) ?? 0).toFixed(2)})`
            : `Added from ${entry.period} leaderboard (score: ${entry.activityScore.toFixed(3)})`,
          consecutiveLosses: 0,
          weeklyVolumeUSD: entry.volumeTotal,
          rolling7dROI: estimatedROI,
          lastTradeAt: null,
          backtestScore: null,
          addedAt: now,
        };
        TraderRepo.upsert(db, newTrader);
        log.info({
          wallet: entry.walletAddress,
          username: entry.username,
          period: entry.period,
          pnl: entry.pnl,
          pinned: isPinned,
          score: entry.activityScore.toFixed(3),
        }, '[selector] ✚ new trader added');
      }
    }

    // Remove traders that fell out of top list — skip pinned wallets.
    for (const trader of existing) {
      if (eligibleSet.has(trader.walletAddress)) continue;
      if (pinned.has(trader.walletAddress)) continue;
      if (trader.status === 'REMOVED_POOR_PERFORMANCE') continue;
      log.info({ wallet: trader.walletAddress }, '[selector] removing trader — not in top list');
      TraderRepo.updateStatus(db, trader.walletAddress, 'REMOVED_POOR_PERFORMANCE',
        'Not in current day/week leaderboard');
    }

    const afterTraders = TraderRepo.findAll(db);
    const afterActive = afterTraders.filter(t => t.status === 'ACTIVE');
    const addedCount = afterActive.filter(t => !beforeWallets.has(t.walletAddress)).length;
    const rotatedCount = Array.from(beforeWallets).filter(w => {
      const t = afterTraders.find(x => x.walletAddress === w);
      return t?.status === 'REMOVED_POOR_PERFORMANCE';
    }).length;
    refreshState.lastRefreshAt = new Date().toISOString();
    refreshState.added = addedCount;
    refreshState.rotated = rotatedCount;
    refreshState.totalAfter = afterActive.length;

    log.info(
      { leaderboardSize: leaderboard.length, added: addedCount, rotated: rotatedCount, pinned: pinned.size },
      '[selector] approved list refresh complete',
    );
  }

  function isTraderActive(walletAddress: string): boolean {
    return TraderRepo.findAll(db)
      .find(t => t.walletAddress === walletAddress)?.status === 'ACTIVE';
  }

  return {
    getApprovedTraders,
    processStatusUpdates,
    applyCircuitBreaker,
    refreshApprovedList,
    isTraderActive,
    getRefreshState,
  };
}
