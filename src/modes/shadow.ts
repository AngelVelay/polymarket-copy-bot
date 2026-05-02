import type { BotMode, RiskDecision } from '../types';
import { createChildLogger } from '../logger';

const log = createChildLogger('shadow-mode');

/**
 * Returns true when the bot is running in shadow (paper-trading) mode.
 */
export function isShadowMode(mode: BotMode): boolean {
  return mode === 'shadow';
}

/**
 * Logs the details of a shadow-mode trade without executing anything on-chain.
 */
export function shadowLog(decision: RiskDecision): void {
  log.info(
    {
      id: decision.id,
      timestamp: decision.timestamp,
      traderWallet: decision.traderWallet,
      marketSlug: decision.marketSlug,
      side: decision.side,
      proposedAmountUSD: decision.proposedAmountUSD,
      finalAmountUSD: decision.finalAmountUSD,
      decision: decision.decision,
      decisionReason: decision.decisionReason,
      mode: decision.mode,
      filtersTotal: decision.filters.length,
      filtersPassed: decision.filters.filter((f) => f.passed).length,
    },
    'SHADOW TRADE',
  );
}
