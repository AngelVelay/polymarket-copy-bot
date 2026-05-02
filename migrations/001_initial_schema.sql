CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  starting_balance_usd REAL NOT NULL,
  ending_balance_usd REAL,
  pnl_usd REAL,
  trades_executed INTEGER NOT NULL DEFAULT 0,
  trades_skipped INTEGER NOT NULL DEFAULT 0,
  halt_reason TEXT
);

CREATE TABLE IF NOT EXISTS traders (
  wallet_address TEXT PRIMARY KEY,
  alias TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
  status_changed_at TEXT NOT NULL,
  status_reason TEXT NOT NULL DEFAULT '',
  consecutive_losses INTEGER NOT NULL DEFAULT 0,
  weekly_volume_usd REAL NOT NULL DEFAULT 0,
  rolling_7d_roi REAL NOT NULL DEFAULT 0,
  last_trade_at TEXT,
  backtest_score_json TEXT,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  trader_wallet TEXT NOT NULL,
  market_slug TEXT NOT NULL,
  outcome_token_id TEXT NOT NULL,
  side TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  price REAL NOT NULL,
  decision TEXT NOT NULL,
  executed_at TEXT,
  tx_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  pnl_usd REAL,
  closed_at TEXT,
  error_category TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  trade_id TEXT NOT NULL REFERENCES trades(id),
  market_slug TEXT NOT NULL,
  outcome_token_id TEXT NOT NULL,
  side TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  entry_price REAL NOT NULL,
  current_price REAL,
  unrealized_pnl_usd REAL,
  stop_loss_price REAL NOT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  close_reason TEXT,
  mode TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL,
  module TEXT NOT NULL,
  message TEXT NOT NULL,
  payload_json TEXT,
  correlation_id TEXT,
  timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trades_trader ON trades(trader_wallet);
CREATE INDEX IF NOT EXISTS idx_trades_mode ON trades(mode);
CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status);
CREATE INDEX IF NOT EXISTS idx_positions_market ON positions(market_slug);
CREATE INDEX IF NOT EXISTS idx_events_level ON events(level);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);

INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (1, datetime('now'));
