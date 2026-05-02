import { categorizeError, withRetry } from '../../src/error-handler';

describe('categorizeError()', () => {
  it('maps connection timeout to RECOVERABLE', () => {
    const result = categorizeError(new Error('connection timeout'));
    expect(result.category).toBe('RECOVERABLE');
    expect(result.retryable).toBe(true);
  });

  it('maps rate limit exceeded to RECOVERABLE', () => {
    const result = categorizeError(new Error('rate limit exceeded'));
    expect(result.category).toBe('RECOVERABLE');
    expect(result.retryable).toBe(true);
  });

  it('maps ECONNRESET to RECOVERABLE', () => {
    const result = categorizeError(new Error('ECONNRESET'));
    expect(result.category).toBe('RECOVERABLE');
    expect(result.retryable).toBe(true);
  });

  it('maps market closed to MARKET_CLOSED', () => {
    const result = categorizeError(new Error('market closed'));
    expect(result.category).toBe('MARKET_CLOSED');
    expect(result.retryable).toBe(false);
  });

  it('maps insufficient funds to INSUFFICIENT_FUNDS', () => {
    const result = categorizeError(new Error('insufficient funds in wallet'));
    expect(result.category).toBe('INSUFFICIENT_FUNDS');
    expect(result.retryable).toBe(false);
  });

  it('maps unauthorized 401 to AUTH_FAILED', () => {
    const result = categorizeError(new Error('unauthorized 401'));
    expect(result.category).toBe('AUTH_FAILED');
    expect(result.retryable).toBe(false);
  });

  it('maps nonce too low to NONCE_CONFLICT', () => {
    const result = categorizeError(new Error('nonce too low'));
    expect(result.category).toBe('NONCE_CONFLICT');
    expect(result.retryable).toBe(true);
  });

  it('maps slippage exceeded to SLIPPAGE_EXCEEDED', () => {
    const result = categorizeError(new Error('slippage exceeded'));
    expect(result.category).toBe('SLIPPAGE_EXCEEDED');
    expect(result.retryable).toBe(false);
  });

  it('maps unknown messages to UNKNOWN', () => {
    const result = categorizeError(new Error('something weird happened'));
    expect(result.category).toBe('UNKNOWN');
    expect(result.retryable).toBe(false);
  });

  it('handles plain string errors', () => {
    const result = categorizeError('plain string error');
    expect(result.category).toBe('UNKNOWN');
  });

  it('handles null gracefully', () => {
    const result = categorizeError(null);
    expect(result.category).toBe('UNKNOWN');
  });
});

describe('withRetry()', () => {
  it('resolves immediately on first success', async () => {
    let calls = 0;
    const result = await withRetry(async () => { calls++; return 42; }, 3, 'test');
    expect(result).toBe(42);
    expect(calls).toBe(1);
  });

  it('retries on RECOVERABLE error and eventually succeeds', async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      if (calls < 3) throw new Error('connection timeout');
      return 'ok';
    }, 3, 'test');
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  }, 15000);

  it('does NOT retry non-retryable errors', async () => {
    let calls = 0;
    await expect(withRetry(async () => {
      calls++;
      throw new Error('market closed');
    }, 3, 'test')).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('throws after maxAttempts on persistent RECOVERABLE errors', async () => {
    let calls = 0;
    await expect(withRetry(async () => {
      calls++;
      throw new Error('connection timeout');
    }, 3, 'test')).rejects.toThrow();
    expect(calls).toBe(3);
  }, 15000);
});
