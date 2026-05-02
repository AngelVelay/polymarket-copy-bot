# Polymarket Copy Bot

Production-grade automated copy trading bot for Polymarket. Copies top-ranked traders using intelligent risk management, walk-forward backtesting, and defensive engineering.

## Quick Start

### 1. Prerequisites
- Node.js ≥ 20
- Bullpen CLI (`npm install -g @bullpenfi/cli`)
- A Polymarket wallet funded with USDC

### 2. Setup
```bash
cd ~/Desktop/polymarket-copy-bot
cp .env.example .env
# Edit .env with your credentials
npm install
```

### 3. Authenticate Bullpen
```bash
bullpen login
bullpen polymarket auth
```

### 4. Run in Shadow Mode (paper trading — required before Live)
```bash
npm run dev
```

The dashboard opens automatically at http://localhost:3000.  
Shadow mode runs all bot logic with no real orders. Required for 48 hours before Live Mode.

### 5. Run Backtest
```bash
npm run backtest
```
Outputs `backtest_report.json` and `backtest_report.html`.

### 6. Switch to Live Mode
Edit `config.json`:
```json
{ "bot": { "mode": "live" } }
```
The bot will display a confirmation before placing real orders.

---

## Configuration

All tunable parameters are in `config.json`, validated against `config.schema.json` on startup.

| Parameter | Default | Description |
|---|---|---|
| `bot.pollIntervalSeconds` | 30 | How often to check trader activity |
| `risk.defaultTradeAmountUSD` | 5 | Base trade size |
| `risk.absolutePositionCapUSD` | 500 | Max total open exposure |
| `risk.dailyLossKillSwitchUSD` | 50 | Daily loss that halts the bot |
| `risk.allowedCategories` | politics, crypto | Markets to trade |
| `backtester.minWinRate` | 0.55 | Minimum in-sample win rate for approval |
| `traderSelection.maxTrackedTraders` | 10 | Max approved traders at once |

See `config.schema.json` for all options with types and bounds.

---

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for full system diagrams, module responsibilities, data flow, and failure recovery strategies.

See [CONTRACTS.md](./CONTRACTS.md) for all TypeScript interfaces shared between modules.

```
src/
├── index.ts              # Bot core — startup + poll loop
├── config.ts             # Config loader (zod validation)
├── types/                # Shared TypeScript types
├── logger/               # pino JSON logging
├── error-handler/        # Error categorization + retry logic
├── health-checks/        # bullpen approve + preflight
├── risk-engine/          # Trade filters + position sizing
├── trader-selector/      # Leaderboard + trader FSM
├── backtester/           # Walk-forward validation
├── persistence/          # SQLite (better-sqlite3)
├── modes/                # Shadow / Live / Replay
├── alerts/               # Discord webhooks
└── dashboard/            # Express + WebSocket UI
```

---

## Testing

```bash
npm run test              # Run all tests
npm run test:coverage     # With coverage report
```

Tests cover:
- Risk engine: all 11 filters + position sizing + circuit breakers
- Error handler: categorization + retry logic
- Config: schema validation for all invalid inputs
- Integration: full shadow trade flow with in-memory SQLite

**Live Mode is blocked until `npm run test` passes 100%.**

---

## Dashboard Panels

| Panel | Shows |
|---|---|
| Startup Health | approve/preflight check status with timestamps |
| Risk Overview | balance, exposure, session P&L, circuit breakers |
| Trader Status | each approved trader with status FSM and recent activity |
| Open Positions | unrealized P&L, stop-loss distance |
| Trade Log | last 50 decisions with expandable filter traces |
| Performance | total P&L, win rate, executed/skipped counts |
| Event Log | last 20 structured events filterable by level |

Metrics endpoint: `GET /metrics` (Prometheus format)  
Health endpoint: `GET /health`

---

## Alerts (Discord)

Set up a Discord webhook:
1. Server Settings → Integrations → Webhooks → New Webhook
2. Copy the URL
3. Add to `.env`: `DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...`
4. Set in `config.json`: `"alerts": { "discord": { "enabled": true } }`

Alert triggers:
- Stop-loss triggered (any position)
- Daily kill-switch activated
- Trader status changed (paused/removed)
- Bot halted for any reason
- Large trade executed (> `largeTradeSThresholdUSD`)
- Daily summary (end of day)

---

## Safety Guarantees

- **Every startup**: `bullpen polymarket approve` + `preflight` must pass or the bot halts
- **Every trade**: passes through 11 risk engine filters before execution
- **Crash recovery**: on restart, reconciles DB state with Polymarket actual positions
- **Schema migrations**: additive-only, never destroy data
- **Credentials**: only in `.env`, never in code or git history
- **Kill switches**: session-level (25% loss), daily-level ($50), per-trader (3 consecutive losses)

---

## Troubleshooting

**Bot halts on startup**
- Check `bullpen login` — re-authenticate if token expired
- Verify `POLYMARKET_PRIVATE_KEY` in `.env` is correct
- Run `bullpen polymarket preflight` manually to see the error

**Dashboard shows no traders**
- Run the backtester first: `npm run backtest`
- Check `data/bot.db` exists (created on first run)

**Tests fail**
- Run `npm run typecheck` to see TypeScript errors first
- Check `data/` directory is writable

**Discord alerts not sending**
- Verify `DISCORD_WEBHOOK_URL` in `.env`
- Set `alerts.discord.enabled: true` in `config.json`
- Check `data/logs/` for error details
