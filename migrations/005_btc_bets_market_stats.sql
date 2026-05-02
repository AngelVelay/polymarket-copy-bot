-- Persist prices-history snapshot at entry so we can post-hoc evaluate
-- whether the edge/momentum/stddev filters separate winners from losers.
ALTER TABLE btc_bets ADD COLUMN market_prob_at_entry REAL;
ALTER TABLE btc_bets ADD COLUMN market_momentum REAL;
ALTER TABLE btc_bets ADD COLUMN market_stddev REAL;

INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (5, datetime('now'));
