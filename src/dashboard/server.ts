import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import http from 'http';
import path from 'path';
import open from 'open';
import type { DashboardSnapshot, DashboardCommand, BotMode } from '../types';
import { getConfig } from '../config';
import { createChildLogger } from '../logger';
import { runBullpenDiagnostics } from '../diagnostics';
import * as btc from '../btc-strategy';
import { fetchPricesHistory, type PricesHistoryInterval } from '../polymarket-api';
import { getDb } from '../persistence/database';
import { TradeRepo } from '../persistence/repositories';

const log = createChildLogger('dashboard');

export interface BtcHandle {
  getStatus: () => btc.BtcBotStatus;
  getCandles: () => btc.Candle[];
  getRecentBets: (limit?: number) => btc.BtcBet[];
  getLiveTick: () => btc.BtcLiveTick;
  enable: () => Promise<void>;
  disable: () => void;
  setTimeframe: (tf: btc.Timeframe) => Promise<void>;
  setMode: (mode: BotMode) => void;
  trainBot: () => Promise<btc.BacktestResult>;
}

interface DashboardParams {
  getSnapshot: () => DashboardSnapshot;
  onCommand: (cmd: DashboardCommand) => void;
  btc?: BtcHandle;
  sol?: BtcHandle;
  eth?: BtcHandle;
}

interface DashboardHandle {
  start: () => void;
  broadcast: (snapshot: DashboardSnapshot) => void;
}

export function createDashboard(params: DashboardParams): DashboardHandle {
  const { getSnapshot, onCommand, btc: btcHandle, sol: solHandle, eth: ethHandle } = params;
  const config = getConfig();
  const { port, autoOpen, refreshIntervalSeconds } = config.dashboard;

  const app = express();
  app.use(express.json());

  // ── Static files ─────────────────────────────────────────────────────────
  app.use(express.static(path.join(__dirname, 'public')));

  // ── GET /health ───────────────────────────────────────────────────────────
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  // ── GET /metrics (Prometheus text format) ────────────────────────────────
  app.get('/metrics', (_req, res) => {
    const snap = getSnapshot();

    const lines: string[] = [
      '# HELP polymarket_bot_trades_executed Total trades executed this session',
      '# TYPE polymarket_bot_trades_executed gauge',
      `polymarket_bot_trades_executed ${snap.recentTrades.filter((t) => t.status === 'filled').length}`,

      '# HELP polymarket_bot_open_positions Number of currently open positions',
      '# TYPE polymarket_bot_open_positions gauge',
      `polymarket_bot_open_positions ${snap.openPositions.length}`,

      '# HELP polymarket_bot_balance_usd Current wallet balance in USD',
      '# TYPE polymarket_bot_balance_usd gauge',
      `polymarket_bot_balance_usd ${snap.balance}`,

      '# HELP polymarket_bot_session_pnl_usd Session profit and loss in USD',
      '# TYPE polymarket_bot_session_pnl_usd gauge',
      `polymarket_bot_session_pnl_usd ${snap.sessionPnlUSD}`,

      '# HELP polymarket_bot_circuit_breaker_active 1 if circuit breaker is active, 0 otherwise',
      '# TYPE polymarket_bot_circuit_breaker_active gauge',
      `polymarket_bot_circuit_breaker_active ${snap.circuitBreakerActive ? 1 : 0}`,
    ];

    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(lines.join('\n') + '\n');
  });

  // ── GET /api/snapshot ─────────────────────────────────────────────────────
  app.get('/api/snapshot', (_req, res) => {
    try {
      res.json(getSnapshot());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── GET /api/trades ───────────────────────────────────────────────────────
  app.get('/api/trades', (_req, res) => {
    try { res.json(getSnapshot().recentTrades); }
    catch (err) { res.status(500).json({ error: String(err) }); }
  });

  // ── GET /api/trades/resolved ─────────────────────────────────────────────
  app.get('/api/trades/resolved', (req, res) => {
    const limitRaw = Number(req.query['limit'] ?? 500);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 2000) : 500;
    try {
      res.json(TradeRepo.findResolved(getDb(), limit));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── GET /api/traders ──────────────────────────────────────────────────────
  app.get('/api/traders', (_req, res) => {
    try { res.json(getSnapshot().traders); }
    catch (err) { res.status(500).json({ error: String(err) }); }
  });

  // ── GET /api/positions ────────────────────────────────────────────────────
  app.get('/api/positions', (_req, res) => {
    try { res.json(getSnapshot().openPositions); }
    catch (err) { res.status(500).json({ error: String(err) }); }
  });

  // ── GET /api/bullpen-status ───────────────────────────────────────────────
  app.get('/api/bullpen-status', (_req, res) => {
    runBullpenDiagnostics()
      .then((diag) => res.json(diag))
      .catch((err: unknown) => {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
  });

  // ── Risk engine reset endpoints ──────────────────────────────────────────
  app.post('/api/risk/reset-kill-switch', (_req, res) => {
    try {
      onCommand({ type: 'reset_kill_switch' });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/risk/reset-circuit-breaker', (_req, res) => {
    try {
      onCommand({ type: 'reset_circuit_breaker' });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Emergency stop — liquidates ALL open positions and exits the process.
  // Acknowledges immediately and runs the actual liquidation in the background
  // so the HTTP request doesn't hang for 30+ seconds while bullpen sells.
  app.post('/api/emergency-stop', (req, res) => {
    const reason = (req.body as { reason?: string } | undefined)?.reason ?? 'dashboard';
    res.json({ ok: true, reason, message: 'Emergency stop initiated — liquidating positions in background' });
    onCommand({ type: 'emergency_stop', payload: { reason } });
  });

  // ── Rejections analytics ─────────────────────────────────────────────────
  app.get('/api/rejections', (req, res) => {
    const hoursRaw = Number(req.query['hours'] ?? 24);
    const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 24;
    try {
      const grouped = TradeRepo.countRejectionsByFilter(getDb(), hours);
      res.json({ windowHours: hours, filters: grouped });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Ex-post simulator ────────────────────────────────────────────────────
  // Replays closed positions against the current config to show the
  // counterfactual P&L if we had applied today's filters historically.
  app.get('/api/ex-post-simulator', (_req, res) => {
    try {
      const db = getDb();
      const rows = db.prepare<[], {
        id: string;
        market_slug: string;
        amount_usd: number;
        unrealized_pnl_usd: number | null;
        close_reason: string | null;
      }>(
        `SELECT p.id, t.market_slug, p.amount_usd, p.unrealized_pnl_usd, p.close_reason
         FROM positions p JOIN trades t ON t.id = p.trade_id
         WHERE p.closed_at IS NOT NULL`,
      ).all();

      const cfg = config;
      const shortTermRe = /-updown-\d+[hm]-/i;

      let actualPnl = 0;
      let counterPnl = 0;
      let keptCount = 0;
      let droppedCount = 0;
      const droppedSlugs: Array<{ slug: string; pnl: number; reason: string }> = [];

      for (const r of rows) {
        const pnl = r.unrealized_pnl_usd ?? 0;
        actualPnl += pnl;

        let dropped = false;
        let reason = '';

        if (cfg.risk.blockShortTermUpDown && shortTermRe.test(r.market_slug)) {
          dropped = true;
          reason = 'short_term_updown';
        }

        if (dropped) {
          droppedCount++;
          droppedSlugs.push({ slug: r.market_slug, pnl, reason });
        } else {
          keptCount++;
          counterPnl += pnl;
        }
      }

      res.json({
        actual: { pnl: actualPnl, count: rows.length },
        counterfactual: { pnl: counterPnl, kept: keptCount, dropped: droppedCount },
        droppedSample: droppedSlugs.slice(0, 20),
        improvement: counterPnl - actualPnl,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── BTC betting endpoints ────────────────────────────────────────────────
  app.get('/api/btc/status', (_req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    try { res.json(btcHandle.getStatus()); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.get('/api/btc/candles', (_req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    try { res.json(btcHandle.getCandles()); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.get('/api/btc/market-history', (req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    const tokenId = String(req.query['tokenId'] ?? '').trim();
    if (!tokenId) { res.status(400).json({ error: 'tokenId is required' }); return; }
    const intervalRaw = String(req.query['interval'] ?? '1h');
    const allowed: PricesHistoryInterval[] = ['1h', '6h', '1d', '1w', 'max'];
    const interval = (allowed as string[]).includes(intervalRaw)
      ? (intervalRaw as PricesHistoryInterval)
      : '1h';
    const fidelityRaw = Number(req.query['fidelity'] ?? 1);
    const fidelity = Number.isFinite(fidelityRaw) && fidelityRaw > 0 ? fidelityRaw : 1;

    fetchPricesHistory(tokenId, interval, fidelity)
      .then((history) => res.json({ history, tokenId, interval, fidelity }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  app.get('/api/btc/bets', (req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    try {
      const limit = Number(req.query['limit'] ?? 50);
      res.json(btcHandle.getRecentBets(Number.isFinite(limit) ? limit : 50));
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/btc/timeframe', (req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    const body = req.body as { timeframe?: number };
    const tf = Number(body.timeframe);
    if (tf !== 5 && tf !== 15) { res.status(400).json({ error: 'timeframe must be 5 or 15' }); return; }
    btcHandle.setTimeframe(tf as btc.Timeframe)
      .then(() => res.json({ ok: true, timeframe: tf }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  app.post('/api/btc/enable', (_req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    btcHandle.enable()
      .then(() => res.json({ ok: true, enabled: true }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  app.post('/api/btc/disable', (_req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    try { btcHandle.disable(); res.json({ ok: true, enabled: false }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/btc/mode', (req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    const body = req.body as { mode?: string };
    if (body.mode !== 'shadow' && body.mode !== 'live' && body.mode !== 'replay') {
      res.status(400).json({ error: 'mode must be shadow|live|replay' }); return;
    }
    try { btcHandle.setMode(body.mode); res.json({ ok: true, mode: body.mode }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/btc/train', (_req, res) => {
    if (!btcHandle) { res.status(503).json({ error: 'BTC bot not configured' }); return; }
    btcHandle.trainBot()
      .then((result) => res.json({ ok: true, result }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  // ── SOL betting endpoints (parallel to BTC) ──────────────────────────────
  app.get('/api/sol/status', (_req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    try { res.json(solHandle.getStatus()); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.get('/api/sol/candles', (_req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    try { res.json(solHandle.getCandles()); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.get('/api/sol/bets', (req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    try {
      const limit = Number(req.query['limit'] ?? 50);
      res.json(solHandle.getRecentBets(Number.isFinite(limit) ? limit : 50));
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/sol/timeframe', (req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    const body = req.body as { timeframe?: number };
    const tf = Number(body.timeframe);
    if (tf !== 5 && tf !== 15) { res.status(400).json({ error: 'timeframe must be 5 or 15' }); return; }
    solHandle.setTimeframe(tf as btc.Timeframe)
      .then(() => res.json({ ok: true, timeframe: tf }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  app.post('/api/sol/enable', (_req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    solHandle.enable()
      .then(() => res.json({ ok: true, enabled: true }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  app.post('/api/sol/disable', (_req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    try { solHandle.disable(); res.json({ ok: true, enabled: false }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/sol/mode', (req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    const body = req.body as { mode?: string };
    if (body.mode !== 'shadow' && body.mode !== 'live' && body.mode !== 'replay') {
      res.status(400).json({ error: 'mode must be shadow|live|replay' }); return;
    }
    try { solHandle.setMode(body.mode); res.json({ ok: true, mode: body.mode }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/sol/train', (_req, res) => {
    if (!solHandle) { res.status(503).json({ error: 'SOL bot not configured' }); return; }
    solHandle.trainBot()
      .then((result) => res.json({ ok: true, result }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  // ── ETH betting endpoints (parallel to SOL) ──────────────────────────────
  app.get('/api/eth/status', (_req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    try { res.json(ethHandle.getStatus()); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.get('/api/eth/candles', (_req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    try { res.json(ethHandle.getCandles()); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.get('/api/eth/bets', (req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    try {
      const limit = Number(req.query['limit'] ?? 50);
      res.json(ethHandle.getRecentBets(Number.isFinite(limit) ? limit : 50));
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/eth/timeframe', (req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    const body = req.body as { timeframe?: number };
    const tf = Number(body.timeframe);
    if (tf !== 5 && tf !== 15) { res.status(400).json({ error: 'timeframe must be 5 or 15' }); return; }
    ethHandle.setTimeframe(tf as btc.Timeframe)
      .then(() => res.json({ ok: true, timeframe: tf }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  app.post('/api/eth/enable', (_req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    ethHandle.enable()
      .then(() => res.json({ ok: true, enabled: true }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  app.post('/api/eth/disable', (_req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    try { ethHandle.disable(); res.json({ ok: true, enabled: false }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/eth/mode', (req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    const body = req.body as { mode?: string };
    if (body.mode !== 'shadow' && body.mode !== 'live' && body.mode !== 'replay') {
      res.status(400).json({ error: 'mode must be shadow|live|replay' }); return;
    }
    try { ethHandle.setMode(body.mode); res.json({ ok: true, mode: body.mode }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post('/api/eth/train', (_req, res) => {
    if (!ethHandle) { res.status(503).json({ error: 'ETH bot not configured' }); return; }
    ethHandle.trainBot()
      .then((result) => res.json({ ok: true, result }))
      .catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
  });

  // ── WebSocket server ──────────────────────────────────────────────────────
  const wss = new WebSocketServer({ noServer: true });
  const intervals = new Map<WebSocket, ReturnType<typeof setInterval>>();

  // Global 2 Hz high-frequency tick broadcaster — pushes live BTC + UP/DOWN
  // prices to every connected client without the 5s snapshot cadence.
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  function startTickBroadcaster(): void {
    if (tickTimer !== null) return;
    tickTimer = setInterval(() => {
      if (wss.clients.size === 0) return;
      const payloads: string[] = [];
      if (btcHandle) {
        try {
          const tick = btcHandle.getLiveTick();
          payloads.push(JSON.stringify({ type: 'btc_tick', ...tick }));
        } catch { /* ignore */ }
      }
      if (solHandle) {
        try {
          const tick = solHandle.getLiveTick();
          payloads.push(JSON.stringify({ type: 'sol_tick', ...tick }));
        } catch { /* ignore */ }
      }
      if (ethHandle) {
        try {
          const tick = ethHandle.getLiveTick();
          payloads.push(JSON.stringify({ type: 'eth_tick', ...tick }));
        } catch { /* ignore */ }
      }
      if (payloads.length === 0) return;
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          for (const payload of payloads) {
            try { client.send(payload); } catch { /* ignore */ }
          }
        }
      }
    }, 500);
  }

  wss.on('connection', (ws) => {
    log.info('Dashboard WebSocket client connected');

    // Send current snapshot immediately on connect
    const sendSnapshot = (): void => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(getSnapshot()));
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to send snapshot to WS client');
        }
      }
    };

    sendSnapshot();

    // Periodic refresh
    const timer = setInterval(sendSnapshot, refreshIntervalSeconds * 1_000);
    intervals.set(ws, timer);

    ws.on('message', (raw) => {
      try {
        const cmd = JSON.parse(raw.toString()) as DashboardCommand;
        log.info({ type: cmd.type }, 'Received dashboard command');
        onCommand(cmd);
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to parse dashboard command');
      }
    });

    ws.on('close', () => {
      log.info('Dashboard WebSocket client disconnected');
      const timer = intervals.get(ws);
      if (timer !== undefined) {
        clearInterval(timer);
        intervals.delete(ws);
      }
    });

    ws.on('error', (err) => {
      log.error({ err: err.message }, 'WebSocket client error');
    });
  });

  // ── broadcast ─────────────────────────────────────────────────────────────
  function broadcast(snapshot: DashboardSnapshot): void {
    const payload = JSON.stringify(snapshot);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload);
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'broadcast send failed');
        }
      }
    }
  }

  // ── start ─────────────────────────────────────────────────────────────────
  function start(): void {
    const server = http.createServer(app);

    // Attach WS upgrade handling
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket as import('net').Socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    server.listen(port, () => {
      const url = `http://localhost:${port}`;
      log.info(`Dashboard listening on ${url}`);
      startTickBroadcaster();

      if (autoOpen) {
        open(url).catch((err: unknown) => {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to open dashboard in browser');
        });
      }
    });

    server.on('error', (err) => {
      log.error({ err: err.message }, 'Dashboard HTTP server error');
    });
  }

  return { start, broadcast };
}
