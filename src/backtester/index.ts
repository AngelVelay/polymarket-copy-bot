import fs from 'fs';
import path from 'path';
import type {
  BacktestReport,
  BacktestTraderScore,
  BacktestWindow,
  BotConfig,
  RawTraderActivity,
} from '../types/index';
import { fetchTraderTrades } from '../trader-selector/index';
import { getConfig } from '../config';
import { log } from '../logger/index';

// ─── Internal helpers ────────────────────────────────────────────────────────

/**
 * Returns the per-trade estimated return used in Sharpe and equity-curve math.
 *
 * Potential ROI if the bet resolves as a win: (1/price - 1).
 * We scale it by the win heuristic (1 = win, 0 = loss) so that a "loss"
 * trade contributes −amountUSD / 100 as a rough equity impact instead.
 */
function perTradeReturn(trade: RawTraderActivity, isWin: boolean): number {
  if (isWin) {
    // Potential ROI on a winning position.
    return 1 / trade.price - 1;
  }
  // Loss: we model the loss as a fractional equity hit.
  return -(trade.amountUSD / 100);
}

/**
 * Win heuristic: a trade is considered a "win" when price is in [0.4, 0.9].
 * Prices in this band represent moderate-confidence bets that are plausibly
 * resolved in-the-money.  Very low prices (<0.1) or very high prices (>0.9)
 * are treated as losses because they indicate either long-shot bets or
 * near-certain outcomes that rarely yield meaningful ROI in this dataset.
 *
 * NOTE: This is a heuristic — real PnL data is not available in RawTraderActivity.
 */
function isWinHeuristic(price: number): boolean {
  return price >= 0.4 && price <= 0.9;
}

function stddev(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

// ─── 1. computeWindowMetrics ─────────────────────────────────────────────────

/**
 * Computes backtest metrics for a slice of a trader's activity.
 *
 * Win heuristic assumption is logged once here so it is visible in the run log.
 */
export function computeWindowMetrics(
  trades: RawTraderActivity[],
  startDate: string,
  endDate: string,
): BacktestWindow {
  log.debug('[backtester] computeWindowMetrics called', {
    startDate,
    endDate,
    totalTradesProvided: trades.length,
    winHeuristicAssumption:
      'A trade is a WIN when 0.4 <= price <= 0.9; otherwise a LOSS. ' +
      'This is an approximation — no direct PnL field is available.',
  });

  const start = new Date(startDate).getTime();
  const end = new Date(endDate).getTime();

  const window = trades.filter((t) => {
    const ts = new Date(t.timestamp).getTime();
    return ts >= start && ts <= end;
  });

  const tradeCount = window.length;

  if (tradeCount === 0) {
    log.warn('[backtester] no trades in window', { startDate, endDate });
    return {
      winRate: 0,
      avgROI: 0,
      maxDrawdown: 0,
      sharpeRatio: 0,
      consistencyScore: 1,
      tradeCount: 0,
      startDate,
      endDate,
    };
  }

  // ── Win rate ─────────────────────────────────────────────────────────────

  const winFlags = window.map((t) => isWinHeuristic(t.price));
  const winCount = winFlags.filter(Boolean).length;
  const winRate = winCount / tradeCount;

  // ── Average ROI ───────────────────────────────────────────────────────────

  // Potential ROI if win: (1/price - 1).  Scale by win rate to get expected ROI.
  const potentialROIs = window.map((t) => 1 / t.price - 1);
  const meanPotentialROI =
    potentialROIs.reduce((a, b) => a + b, 0) / tradeCount;
  const avgROI = meanPotentialROI * winRate;

  // ── Per-trade returns for Sharpe ──────────────────────────────────────────

  const returns = window.map((t, i) => perTradeReturn(t, winFlags[i] ?? false));
  const meanReturn = returns.reduce((a, b) => a + b, 0) / returns.length;
  const sd = stddev(returns);
  const sharpeRatio = sd === 0 ? 0 : meanReturn / sd;

  // ── Max drawdown (equity curve simulation) ────────────────────────────────

  let equity = 100;
  let peak = 100;
  let maxDrawdown = 0;

  for (let i = 0; i < window.length; i++) {
    const trade = window[i];
    if (trade === undefined) continue;
    const isWin = winFlags[i] ?? false;

    if (isWin) {
      equity += avgROI * 100; // approximate gain on a $100-scaled position
    } else {
      equity -= trade.amountUSD / 100; // proportional loss relative to equity base
    }

    if (equity > peak) {
      peak = equity;
    }

    const drawdown = peak > 0 ? (peak - equity) / peak : 0;
    if (drawdown > maxDrawdown) {
      maxDrawdown = drawdown;
    }
  }

  // ── Consistency score ─────────────────────────────────────────────────────
  // Measures whether wins are spread across the window or bunched in a streak.
  // consistencyScore = 1 − (longestWinStreak / totalTrades), clamped [0, 1].

  let longestWinStreak = 0;
  let currentStreak = 0;
  for (const flag of winFlags) {
    if (flag) {
      currentStreak++;
      if (currentStreak > longestWinStreak) {
        longestWinStreak = currentStreak;
      }
    } else {
      currentStreak = 0;
    }
  }

  const consistencyScore = Math.min(
    1,
    Math.max(0, 1 - longestWinStreak / tradeCount),
  );

  return {
    winRate,
    avgROI,
    maxDrawdown,
    sharpeRatio,
    consistencyScore,
    tradeCount,
    startDate,
    endDate,
  };
}

// ─── 2. evaluateTrader ────────────────────────────────────────────────────────

export async function evaluateTrader(
  walletAddress: string,
  config: BotConfig,
): Promise<BacktestTraderScore> {
  const { backtester } = config;

  log.info('[backtester] evaluating trader', {
    wallet: walletAddress,
    lookbackDays: backtester.lookbackDays,
    inSampleDays: backtester.inSampleDays,
  });

  const trades = await fetchTraderTrades(walletAddress, backtester.lookbackDays);

  // Determine date boundaries.
  const now = new Date();
  const lookbackStart = new Date(now);
  lookbackStart.setDate(lookbackStart.getDate() - backtester.lookbackDays);

  const inSampleEnd = new Date(lookbackStart);
  inSampleEnd.setDate(inSampleEnd.getDate() + backtester.inSampleDays);

  const inSampleStartDate = lookbackStart.toISOString();
  const inSampleEndDate = inSampleEnd.toISOString();
  const outOfSampleStartDate = inSampleEnd.toISOString();
  const outOfSampleEndDate = now.toISOString();

  const inSample = computeWindowMetrics(trades, inSampleStartDate, inSampleEndDate);
  const outOfSample = computeWindowMetrics(trades, outOfSampleStartDate, outOfSampleEndDate);

  // Degradation: how much worse the out-of-sample ROI is relative to in-sample.
  const degradationRate =
    (inSample.avgROI - outOfSample.avgROI) /
    Math.max(inSample.avgROI, 0.001);

  // Approval gate — all criteria must pass.
  let rejectionReason: string | null = null;

  if (inSample.winRate < backtester.minWinRate) {
    rejectionReason = `In-sample win rate ${(inSample.winRate * 100).toFixed(1)}% is below minimum ${(backtester.minWinRate * 100).toFixed(1)}%`;
  } else if (inSample.avgROI < backtester.minAvgROI) {
    rejectionReason = `In-sample avg ROI ${(inSample.avgROI * 100).toFixed(2)}% is below minimum ${(backtester.minAvgROI * 100).toFixed(2)}%`;
  } else if (inSample.maxDrawdown > backtester.maxDrawdown) {
    rejectionReason = `In-sample max drawdown ${(inSample.maxDrawdown * 100).toFixed(2)}% exceeds maximum ${(backtester.maxDrawdown * 100).toFixed(2)}%`;
  } else if (degradationRate > backtester.maxOutOfSampleDegradation) {
    rejectionReason = `Out-of-sample degradation ${(degradationRate * 100).toFixed(2)}% exceeds maximum ${(backtester.maxOutOfSampleDegradation * 100).toFixed(2)}%`;
  }

  const approved = rejectionReason === null;

  log.info('[backtester] trader evaluation complete', {
    wallet: walletAddress,
    approved,
    rejectionReason,
    inSampleWinRate: inSample.winRate,
    inSampleAvgROI: inSample.avgROI,
    inSampleMaxDrawdown: inSample.maxDrawdown,
    outOfSampleWinRate: outOfSample.winRate,
    outOfSampleAvgROI: outOfSample.avgROI,
    degradationRate,
  });

  return {
    traderWallet: walletAddress,
    inSample,
    outOfSample,
    degradationRate,
    approved,
    rejectionReason,
    evaluatedAt: now.toISOString(),
  };
}

// ─── 3. runBacktest ───────────────────────────────────────────────────────────

export async function runBacktest(
  walletAddresses: string[],
  config: BotConfig,
): Promise<BacktestReport> {
  log.info('[backtester] starting backtest run', {
    traderCount: walletAddresses.length,
  });

  const results = await Promise.allSettled(
    walletAddresses.map((wallet) => evaluateTrader(wallet, config)),
  );

  const scores: BacktestTraderScore[] = [];

  for (const result of results) {
    if (result.status === 'fulfilled') {
      scores.push(result.value);
    } else {
      log.error('[backtester] evaluateTrader rejected for a wallet', {
        reason:
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
      });
    }
  }

  const approvedCount = scores.filter((s) => s.approved).length;
  const rejectedCount = scores.length - approvedCount;

  const report: BacktestReport = {
    generatedAt: new Date().toISOString(),
    traders: scores,
    approvedCount,
    rejectedCount,
    configSnapshot: config as object,
  };

  log.info('[backtester] backtest run complete', {
    total: scores.length,
    approvedCount,
    rejectedCount,
  });

  return report;
}

// ─── 4. generateHTMLReport ───────────────────────────────────────────────────

function shortenWallet(wallet: string): string {
  if (wallet.length <= 13) return wallet;
  return `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
}

function pct(n: number, decimals = 1): string {
  return `${(n * 100).toFixed(decimals)}%`;
}

function fmtROI(n: number): string {
  return `${(n * 100).toFixed(2)}%`;
}

function configSnapshotHTML(config: object): string {
  const lines = JSON.stringify(config, null, 2)
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n');
  return `<pre class="config-snapshot">${lines}</pre>`;
}

export function generateHTMLReport(report: BacktestReport): string {
  const cfg = getConfig();

  const rows = report.traders
    .map((score) => {
      const rowClass = score.approved ? 'approved' : 'rejected';
      const statusCell = score.approved
        ? `<span class="badge badge-ok">&#x2705; Approved</span>`
        : `<span class="badge badge-fail">&#x274C; Rejected</span><br><small class="reason">${score.rejectionReason ?? ''}</small>`;

      return `
      <tr class="${rowClass}">
        <td class="wallet" title="${score.traderWallet}">${shortenWallet(score.traderWallet)}</td>
        <td>${pct(score.inSample.winRate)}</td>
        <td>${fmtROI(score.inSample.avgROI)}</td>
        <td>${pct(score.inSample.maxDrawdown)}</td>
        <td>${score.inSample.tradeCount}</td>
        <td>${pct(score.outOfSample.winRate)}</td>
        <td>${fmtROI(score.outOfSample.avgROI)}</td>
        <td>${pct(score.outOfSample.maxDrawdown)}</td>
        <td>${score.outOfSample.tradeCount}</td>
        <td class="${score.degradationRate > cfg.backtester.maxOutOfSampleDegradation ? 'bad' : ''}">${pct(score.degradationRate)}</td>
        <td>${statusCell}</td>
      </tr>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Polymarket Copy Bot &mdash; Backtest Report</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
        Helvetica, Arial, sans-serif;
      font-size: 14px;
      color: #1a1a2e;
      background: #f4f6fb;
      padding: 32px 24px 64px;
    }

    h1 {
      font-size: 22px;
      font-weight: 700;
      letter-spacing: -0.3px;
      color: #0f3460;
      margin-bottom: 4px;
    }

    .meta {
      font-size: 12px;
      color: #666;
      margin-bottom: 28px;
    }

    .summary {
      display: flex;
      gap: 16px;
      margin-bottom: 28px;
    }

    .summary-card {
      background: #fff;
      border-radius: 8px;
      padding: 16px 24px;
      box-shadow: 0 1px 4px rgba(0,0,0,.08);
      flex: 0 0 auto;
      min-width: 120px;
    }

    .summary-card .label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: .5px;
      color: #888;
      margin-bottom: 6px;
    }

    .summary-card .value {
      font-size: 28px;
      font-weight: 700;
    }

    .summary-card.ok   .value { color: #1e8a4a; }
    .summary-card.fail .value { color: #c0392b; }
    .summary-card.neutral .value { color: #0f3460; }

    .section-title {
      font-size: 13px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: .5px;
      color: #555;
      margin-bottom: 10px;
    }

    .table-wrapper {
      overflow-x: auto;
      border-radius: 8px;
      box-shadow: 0 1px 4px rgba(0,0,0,.08);
      margin-bottom: 36px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      background: #fff;
      min-width: 900px;
    }

    thead th {
      background: #0f3460;
      color: #fff;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: .4px;
      padding: 10px 12px;
      text-align: left;
      white-space: nowrap;
    }

    tbody tr:nth-child(even) { background: #fafbfd; }

    tbody td {
      padding: 9px 12px;
      border-bottom: 1px solid #e8ecf3;
      vertical-align: middle;
    }

    tbody tr.approved { border-left: 3px solid #1e8a4a; }
    tbody tr.rejected { border-left: 3px solid #c0392b; }

    tbody tr.approved td:first-child { color: #1e8a4a; }
    tbody tr.rejected td:first-child { color: #c0392b; }

    .wallet { font-family: "SF Mono", "Fira Mono", "Menlo", monospace; font-size: 12px; }

    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 12px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }

    .badge-ok   { background: #d4edda; color: #155724; }
    .badge-fail { background: #f8d7da; color: #721c24; }

    .reason {
      color: #888;
      font-size: 11px;
      display: block;
      margin-top: 2px;
      max-width: 220px;
      line-height: 1.4;
    }

    td.bad { color: #c0392b; font-weight: 600; }

    .config-snapshot {
      background: #1a1a2e;
      color: #a8d8ea;
      font-family: "SF Mono", "Fira Mono", "Menlo", monospace;
      font-size: 12px;
      line-height: 1.6;
      border-radius: 8px;
      padding: 20px 24px;
      overflow-x: auto;
      box-shadow: 0 1px 4px rgba(0,0,0,.15);
    }

    .col-group {
      border-right: 2px solid #2a4a7f;
    }
  </style>
</head>
<body>

  <h1>Polymarket Copy Bot &mdash; Backtest Report</h1>
  <p class="meta">Generated: ${report.generatedAt}</p>

  <div class="summary">
    <div class="summary-card neutral">
      <div class="label">Total Evaluated</div>
      <div class="value">${report.traders.length}</div>
    </div>
    <div class="summary-card ok">
      <div class="label">Approved</div>
      <div class="value">${report.approvedCount}</div>
    </div>
    <div class="summary-card fail">
      <div class="label">Rejected</div>
      <div class="value">${report.rejectedCount}</div>
    </div>
  </div>

  <div class="section-title">Trader Results</div>
  <div class="table-wrapper">
    <table>
      <thead>
        <tr>
          <th rowspan="2" style="vertical-align:bottom;">Wallet</th>
          <th colspan="4" class="col-group" style="text-align:center;background:#16497a;">In-Sample</th>
          <th colspan="4" class="col-group" style="text-align:center;background:#0f3460;">Out-of-Sample</th>
          <th rowspan="2" style="vertical-align:bottom;">Degradation</th>
          <th rowspan="2" style="vertical-align:bottom;">Status</th>
        </tr>
        <tr>
          <th style="background:#16497a;">Win Rate</th>
          <th style="background:#16497a;">Avg ROI</th>
          <th style="background:#16497a;" class="col-group">Max DD</th>
          <th style="background:#16497a;" class="col-group">Trades</th>
          <th style="background:#0f3460;">Win Rate</th>
          <th style="background:#0f3460;">Avg ROI</th>
          <th style="background:#0f3460;" class="col-group">Max DD</th>
          <th style="background:#0f3460;" class="col-group">Trades</th>
        </tr>
      </thead>
      <tbody>
        ${rows.trim()}
      </tbody>
    </table>
  </div>

  <div class="section-title">Config Snapshot</div>
  ${configSnapshotHTML(report.configSnapshot)}

</body>
</html>`;
}

// ─── 5. saveBacktestReport ────────────────────────────────────────────────────

export async function saveBacktestReport(
  report: BacktestReport,
  outputDir: string,
): Promise<void> {
  await fs.promises.mkdir(outputDir, { recursive: true });

  const jsonPath = path.join(outputDir, 'backtest_report.json');
  const htmlPath = path.join(outputDir, 'backtest_report.html');

  const jsonContent = JSON.stringify(report, null, 2);
  const htmlContent = generateHTMLReport(report);

  await Promise.all([
    fs.promises.writeFile(jsonPath, jsonContent, 'utf-8'),
    fs.promises.writeFile(htmlPath, htmlContent, 'utf-8'),
  ]);

  log.info('[backtester] reports saved', { jsonPath, htmlPath });
}
