CREATE TABLE IF NOT EXISTS btc_bets (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  market_slug TEXT NOT NULL,
  outcome_token_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  entry_price REAL NOT NULL,
  btc_price_at_entry REAL NOT NULL,
  resolve_at TEXT,
  signal_confidence REAL NOT NULL,
  signal_rationale TEXT NOT NULL,
  timeframe_minutes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  pnl_usd REAL,
  closed_at TEXT,
  exit_price REAL,
  btc_price_at_exit REAL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_btc_bets_status ON btc_bets(status);
CREATE INDEX IF NOT EXISTS idx_btc_bets_created ON btc_bets(created_at);

INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (2, datetime('now'));
