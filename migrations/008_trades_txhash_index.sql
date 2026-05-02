-- Activity-dedup table — tracks every source-trader txHash the bot has
-- already evaluated, so the poll loop doesn't re-process the same 100
-- activities every iteration (~15k duplicate rejections/hour was the bug).
--
-- Why a separate table instead of querying trades.tx_hash:
--   * Many activities feed a single basket trade. Storing one txHash in
--     the trade row would only dedup that one — siblings would re-fire.
--   * A skipped/rejected signal doesn't always get a trade row (it does,
--     but the txHash field there is the consensus key, not source tx).
--   * We want dedup to include the "considered but filtered out" set too,
--     so dropouts (price_max, age) don't hammer fetchMarketInfo every poll.
CREATE TABLE IF NOT EXISTS seen_activities (
  tx_hash TEXT NOT NULL,
  mode    TEXT NOT NULL,
  seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tx_hash, mode)
);

-- Index for the LRU-style cleanup query (see SeenActivityRepo.purgeOlderThan).
CREATE INDEX IF NOT EXISTS idx_seen_activities_seen_at ON seen_activities(seen_at);

INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (8, datetime('now'));
