-- Generalize the BTC bot into a per-symbol momentum strategy (BTC, SOL, …).
-- The bets table already exists from 002; we add a `symbol` column so each
-- row tags which asset it belongs to. Existing rows default to BTC.
ALTER TABLE btc_bets ADD COLUMN symbol TEXT NOT NULL DEFAULT 'BTC';
CREATE INDEX IF NOT EXISTS idx_btc_bets_symbol ON btc_bets(symbol);

-- Model weights: the old table uses a singleton id=1 row. The new table is
-- keyed by symbol so each asset maintains its own model. Migrate BTC over.
CREATE TABLE IF NOT EXISTS momentum_model_weights (
  symbol TEXT PRIMARY KEY,
  weights_json TEXT NOT NULL,
  bias REAL NOT NULL,
  trained_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO momentum_model_weights (symbol, weights_json, bias, trained_count, version, updated_at)
SELECT 'BTC', weights_json, bias, trained_count, version, updated_at
FROM btc_model_weights
WHERE id = 1;

INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (6, datetime('now'));
