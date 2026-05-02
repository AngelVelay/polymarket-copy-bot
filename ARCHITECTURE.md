# Architecture — Polymarket Copy Bot

## System Diagram

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        POLYMARKET COPY BOT                              │
│                                                                         │
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────────────────┐  │
│  │  Health      │    │  Config      │    │  Logger (pino)           │  │
│  │  Checks      │    │  Loader (zod)│    │  JSON + daily rotation   │  │
│  └──────┬───────┘    └──────┬───────┘    └──────────────────────────┘  │
│         │                   │                                           │
│         ▼                   ▼                                           │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │                      BOT CORE (index.ts)                         │  │
│  │  startup → reconcile → poll loop (30s) → emit events            │  │
│  └────┬──────────────┬──────────────────────────┬───────────────────┘  │
│       │              │                          │                       │
│       ▼              ▼                          ▼                       │
│  ┌─────────┐  ┌──────────────┐        ┌─────────────────┐             │
│  │ Trader  │  │  Risk Engine │        │  Mode Runner    │             │
│  │Selector │  │  (filters +  │        │  shadow/live/   │             │
│  │         │  │   sizing)    │        │  replay         │             │
│  └────┬────┘  └──────┬───────┘        └────────┬────────┘             │
│       │              │                          │                       │
│       ▼              ▼                          ▼                       │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │                   PERSISTENCE (SQLite)                           │  │
│  │  trades | positions | traders | sessions | events | schema_ver  │  │
│  └──────────────────────────────┬───────────────────────────────────┘  │
│                                 │                                       │
│       ┌─────────────────────────┼──────────────────────┐               │
│       ▼                         ▼                      ▼               │
│  ┌──────────┐           ┌───────────────┐     ┌──────────────┐        │
│  │Backtester│           │   Dashboard   │     │  Alerter     │        │
│  │ (Phase 0)│           │ (Express+WS)  │     │  (Discord)   │        │
│  └──────────┘           └───────────────┘     └──────────────┘        │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘

External:
  Bullpen CLI ──► Polymarket CLOB API
  Polymarket Data API ──► Backtester (historical trades)
```

## Module Responsibilities

| Module | Path | Responsibility |
|---|---|---|
| Bot Core | `src/index.ts` | Startup, poll loop, event emission, orchestration |
| Health Checks | `src/health-checks/` | `bullpen polymarket approve` + `preflight` on every start |
| Config Loader | `src/config.ts` | Load + validate `config.json` against schema via zod |
| Risk Engine | `src/risk-engine/` | All trade filters, position sizing, circuit breakers |
| Trader Selector | `src/trader-selector/` | Leaderboard fetch, backtest cross-reference, status FSM |
| Backtester | `src/backtester/` | Walk-forward validation, metrics, HTML/JSON reports |
| Persistence | `src/persistence/` | SQLite layer, schema migrations, state recovery |
| Modes | `src/modes/` | Shadow (paper), Live (real orders), Replay (historical) |
| Error Handler | `src/error-handler/` | Categorize + route every exception |
| Logger | `src/logger/` | pino with JSON output, daily rotation, correlation IDs |
| Alerts | `src/alerts/` | Discord webhook dispatcher |
| Dashboard | `src/dashboard/` | Express server + WebSocket + static HTML UI |

## Data Flow

```
Bullpen CLI polls trader activity
        │
        ▼
Bot Core extracts: slug, outcome, amount, wallet, timestamp
        │
        ▼
Trader Selector: is this trader ACTIVE on approved list?
        │ YES
        ▼
Risk Engine: run all filters → RiskDecision {EXECUTE|SKIP|REJECTED}
        │
        ├─ EXECUTE ──► Mode Runner ──► Bullpen place-order (live) / log (shadow)
        │                    │
        │                    ▼
        │              Persistence.saveTrade()
        │              Alerter.notify() (if threshold)
        │
        └─ SKIP/REJECTED ──► Persistence.saveDecisionTrace()
                             Logger.info(reason)
```

## External Dependencies

| Dependency | Purpose | Failure mode |
|---|---|---|
| Bullpen CLI | Place orders, approve, preflight | AUTH_FAILED → halt; timeout → retry |
| Polymarket Data API | Historical trade data for backtester | Cached in SQLite; stale cache used on API failure |
| SQLite (better-sqlite3) | Persistence | File corruption → halt + alert |
| Discord Webhook | Alerts | Best-effort; failures logged but don't affect trading |
| Filesystem | Logs, exports | Log failure → stderr fallback |

## Failure Modes & Recovery

| Scenario | Detection | Recovery |
|---|---|---|
| Bot crashes mid-trade | On restart: reconcile DB vs Polymarket API | Prefer Polymarket truth; update DB |
| Schema outdated | `schema_version` table check on startup | Run migrations in order from `/migrations/` |
| `approve` fails on startup | `startupHealthCheck()` returns failure | Halt bot; show error on dashboard |
| `preflight` fails on startup | Same | Halt bot; show error on dashboard |
| Network timeout | Error categorizer → RECOVERABLE | Retry ×3 with exponential backoff |
| Insufficient funds | Error categorizer → INSUFFICIENT_FUNDS | Pause bot; Discord alert; wait for manual fix |
| Daily loss kill-switch | Risk engine checks after every trade | Halt all new trades; alert; require manual restart |
| Session circuit breaker | Risk engine: session P&L < −25% | Pause new trades for remainder of session |
| Per-trader circuit breaker | 3 consecutive losses | Pause that trader for 48h; log status change |
| DB wallet balance mismatch | On startup reconciliation | Pause bot; alert; log discrepancy |
