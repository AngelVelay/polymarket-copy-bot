-- Track precise market-resolution timing on positions so the dashboard can
-- show "opened → resolved" duration accurately even when the bot detects
-- resolution after a multi-second polling delay.
--
-- resolved_at        = wall-clock time when the API first reported closed=true
-- market_resolve_at  = market's scheduled end_date (cached at insertion time)
--                      Used by the fast-resolve sweep to prioritise positions
--                      whose markets are about to expire.
ALTER TABLE positions ADD COLUMN resolved_at TEXT;
ALTER TABLE positions ADD COLUMN market_resolve_at TEXT;

-- Speeds up the fast-resolve sweep — pulls only positions still open whose
-- market_resolve_at is in the past or near future.
CREATE INDEX IF NOT EXISTS idx_positions_market_resolve
  ON positions(market_resolve_at) WHERE closed_at IS NULL;

INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (7, datetime('now'));
