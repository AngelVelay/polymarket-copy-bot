-- Track high-water mark for trailing stop-loss and record partial exits.
ALTER TABLE positions ADD COLUMN high_water_mark REAL;
ALTER TABLE positions ADD COLUMN partial_exited_at TEXT;

INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (4, datetime('now'));
