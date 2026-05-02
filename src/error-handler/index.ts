import type { ErrorCategory } from '../types';
import { logger } from '../logger';

interface CategorizedError {
  category: ErrorCategory;
  message: string;
  retryable: boolean;
}

export function categorizeError(err: unknown): CategorizedError {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : String(err);

  const lower = message.toLowerCase();

  if (
    lower.includes('timeout') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('rate limit')
  ) {
    return { category: 'RECOVERABLE', message, retryable: true };
  }

  if (lower.includes('market closed') || lower.includes('market not found')) {
    return { category: 'MARKET_CLOSED', message, retryable: false };
  }

  if (lower.includes('insufficient funds') || lower.includes('balance')) {
    return { category: 'INSUFFICIENT_FUNDS', message, retryable: false };
  }

  if (
    lower.includes('auth') ||
    lower.includes('unauthorized') ||
    lower.includes('401') ||
    lower.includes('403')
  ) {
    return { category: 'AUTH_FAILED', message, retryable: false };
  }

  if (lower.includes('slippage')) {
    return { category: 'SLIPPAGE_EXCEEDED', message, retryable: false };
  }

  if (lower.includes('nonce')) {
    return { category: 'NONCE_CONFLICT', message, retryable: true };
  }

  return { category: 'UNKNOWN', message, retryable: false };
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts: number,
  label: string,
): Promise<T> {
  const baseDelayMs = 1000;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const { category, message, retryable } = categorizeError(err);

      if (!retryable || attempt === maxAttempts) {
        logger.error(
          { label, attempt, category, message },
          `withRetry: giving up after ${attempt} attempt(s)`,
        );
        throw err;
      }

      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      logger.warn(
        { label, attempt, maxAttempts, category, message, delayMs },
        `withRetry: attempt ${attempt} failed, retrying in ${delayMs}ms`,
      );

      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }

  // Unreachable, but satisfies the compiler.
  throw new Error(`withRetry: exhausted all ${maxAttempts} attempts for "${label}"`);
}

export function handleFatalError(
  category: ErrorCategory,
  message: string,
  halt: () => void,
): void {
  if (category === 'AUTH_FAILED' || category === 'INSUFFICIENT_FUNDS') {
    logger.fatal({ category, message }, 'Fatal error — halting bot');
    halt();
    return;
  }

  logger.error({ category, message }, 'Non-halting error encountered');
}
