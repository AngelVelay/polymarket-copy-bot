#!/usr/bin/env bash
# eval-15m-boost.sh
#
# Decides whether the 15m updown bucket has earned a boost upgrade
# from 1.5x to 2.0x. Run weekly during the validation period.
#
# Criteria (set 2026-04-27, validated against the day's live shadow data):
#   - At least 25 closed trades in the bucket since the boost was applied
#   - Win rate >= 75%
#   - Net P&L >= +$300
#
# If all three pass, edit config.json:
#   "eth-updown-15m": 1.5  →  2.0
#   "sol-updown-15m": 1.5  →  2.0
# Then restart the bot.
#
# If any fails, leave at 1.5 and re-run next week.

set -e
DB="${POLYMARKET_DB:-/Users/angelvelay/Desktop/polymarket-copy-bot/data/bot.db}"
SINCE="${1:-2026-04-27T22:00:00.000Z}"

echo "Evaluating 15m updown bucket since $SINCE"
echo "DB: $DB"
echo

sqlite3 "$DB" <<SQL
.headers on
.mode column

SELECT
  CASE
    WHEN market_slug LIKE 'eth-updown-15m%' THEN 'eth-15m'
    WHEN market_slug LIKE 'sol-updown-15m%' THEN 'sol-15m'
  END bucket,
  COUNT(*) trades,
  SUM(CASE WHEN unrealized_pnl_usd > 0 THEN 1 ELSE 0 END) wins,
  SUM(CASE WHEN unrealized_pnl_usd < 0 THEN 1 ELSE 0 END) losses,
  ROUND(SUM(CASE WHEN unrealized_pnl_usd > 0 THEN 1.0 ELSE 0 END) * 100 / COUNT(*), 1) win_rate_pct,
  ROUND(SUM(unrealized_pnl_usd), 2) pnl_usd,
  CASE
    WHEN COUNT(*) >= 25
     AND SUM(CASE WHEN unrealized_pnl_usd > 0 THEN 1 ELSE 0 END) * 100 / COUNT(*) >= 75
     AND SUM(unrealized_pnl_usd) >= 300
    THEN '✅ READY for 2.0x'
    ELSE '⏳ keep 1.5x'
  END verdict
FROM positions
WHERE closed_at >= '$SINCE'
  AND (market_slug LIKE 'eth-updown-15m%' OR market_slug LIKE 'sol-updown-15m%')
GROUP BY bucket;
SQL
