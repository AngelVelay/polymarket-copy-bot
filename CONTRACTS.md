# Contracts — Cross-Module TypeScript Interfaces

All types are exported from `src/types/index.ts` and shared across modules.
No module may define its own version of these types.

---

## Core Trading Types

```typescript
// A single outcome on a Polymarket binary market
type OutcomeSide = 'YES' | 'NO';

// Trader approval status FSM
type TraderStatus =
  | 'ACTIVE'
  | 'PAUSED_CONSECUTIVE_LOSSES'
  | 'REMOVED_POOR_PERFORMANCE'
  | 'PENDING_REVIEW';

// Final trade decision from the risk engine
type TradeDecision = 'EXECUTE' | 'SKIP' | 'REJECTED';

// Bot operating mode
type BotMode = 'shadow' | 'live' | 'replay';

// Error category for granular handling
type ErrorCategory =
  | 'RECOVERABLE'
  | 'MARKET_CLOSED'
  | 'INSUFFICIENT_FUNDS'
  | 'AUTH_FAILED'
  | 'SLIPPAGE_EXCEEDED'
  | 'NONCE_CONFLICT'
  | 'UNKNOWN';
```

---

## Trader

```typescript
interface Trader {
  walletAddress: string;
  alias?: string;                        // Optional label
  status: TraderStatus;
  statusChangedAt: string;              // ISO 8601
  statusReason: string;
  consecutiveLosses: number;
  weeklyVolumeUSD: number;
  rolling7dROI: number;                 // e.g. 0.32 = 32%
  lastTradeAt: string | null;           // ISO 8601
  backtestScore: BacktestTraderScore | null;
  addedAt: string;                      // ISO 8601
}
```

---

## Backtest

```typescript
interface BacktestTraderScore {
  traderWallet: string;
  inSample: BacktestWindow;
  outOfSample: BacktestWindow;
  degradationRate: number;             // (inSample.roi - outSample.roi) / inSample.roi
  approved: boolean;
  rejectionReason: string | null;
  evaluatedAt: string;                 // ISO 8601
}

interface BacktestWindow {
  winRate: number;                     // 0-1
  avgROI: number;                      // ratio, e.g. 0.25
  maxDrawdown: number;                 // ratio, e.g. 0.15
  sharpeRatio: number;
  consistencyScore: number;            // 0-1
  tradeCount: number;
  startDate: string;
  endDate: string;
}

interface BacktestReport {
  generatedAt: string;
  traders: BacktestTraderScore[];
  approvedCount: number;
  rejectedCount: number;
  configSnapshot: object;
}
```

---

## Trade & Position

```typescript
interface RawTraderActivity {
  traderWallet: string;
  marketSlug: string;
  outcomeTokenId: string;
  side: OutcomeSide;
  amountUSD: number;
  price: number;                       // 0-1
  timestamp: string;                   // ISO 8601
  txHash: string;
}

interface RiskDecision {
  id: string;                          // UUID / correlation ID
  timestamp: string;
  traderWallet: string;
  marketSlug: string;
  side: OutcomeSide;
  proposedAmountUSD: number;
  finalAmountUSD: number;
  decision: TradeDecision;
  decisionReason: string;
  filters: FilterResult[];
  mode: BotMode;
}

interface FilterResult {
  name: string;
  passed: boolean;
  value: number | string | boolean;
  threshold: number | string | boolean | null;
  reason?: string;
}

interface Trade {
  id: string;
  correlationId: string;
  mode: BotMode;
  traderWallet: string;
  marketSlug: string;
  outcomeTokenId: string;
  side: OutcomeSide;
  amountUSD: number;
  price: number;
  decision: TradeDecision;
  executedAt: string | null;
  txHash: string | null;
  status: 'pending' | 'filled' | 'failed' | 'skipped' | 'rejected';
  pnlUSD: number | null;
  closedAt: string | null;
  errorCategory: ErrorCategory | null;
  errorMessage: string | null;
}

interface Position {
  id: string;
  tradeId: string;
  marketSlug: string;
  outcomeTokenId: string;
  side: OutcomeSide;
  amountUSD: number;
  entryPrice: number;
  currentPrice: number | null;
  unrealizedPnlUSD: number | null;
  stopLossPrice: number;               // entryPrice * (1 - config.positionStopLossPercent)
  openedAt: string;
  closedAt: string | null;
  closeReason: 'resolved' | 'stop_loss' | 'manual' | null;
  mode: BotMode;
}
```

---

## Health Check

```typescript
interface HealthCheckResult {
  approve: {
    passed: boolean;
    output: string;
    checkedAt: string;
  };
  preflight: {
    passed: boolean;
    output: string;
    checkedAt: string;
  };
  overallPassed: boolean;
}
```

---

## Session & Events

```typescript
interface Session {
  id: string;
  mode: BotMode;
  startedAt: string;
  endedAt: string | null;
  startingBalanceUSD: number;
  endingBalanceUSD: number | null;
  pnlUSD: number | null;
  tradesExecuted: number;
  tradesSkipped: number;
  haltReason: string | null;
}

type EventLevel = 'debug' | 'info' | 'warn' | 'error' | 'critical';

interface BotEvent {
  id: string;
  level: EventLevel;
  module: string;
  message: string;
  payload: object | null;
  correlationId: string | null;
  timestamp: string;
}
```

---

## Dashboard WebSocket Messages

```typescript
// Server → Client (pushed every refreshIntervalSeconds)
interface DashboardSnapshot {
  type: 'snapshot';
  timestamp: string;
  mode: BotMode;
  health: HealthCheckResult;
  balance: number;
  openExposureUSD: number;
  sessionPnlUSD: number;
  dailyPnlUSD: number;
  circuitBreakerActive: boolean;
  killSwitchActive: boolean;
  traders: Trader[];
  openPositions: Position[];
  recentTrades: Trade[];
  recentEvents: BotEvent[];
}

// Client → Server (commands)
interface DashboardCommand {
  type: 'set_mode' | 'start' | 'stop' | 'run_backtest' | 'run_replay'
      | 'pause_trader' | 'resume_trader';
  payload?: { mode?: BotMode; traderWallet?: string };
}
```
