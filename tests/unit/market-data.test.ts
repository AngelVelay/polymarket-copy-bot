import { describe, it, expect } from 'vitest';
import { inferResolveAtFromSlug } from '../../src/market-data';

describe('inferResolveAtFromSlug', () => {
  it('extracts unix timestamp from updown slugs', () => {
    // Real production slugs from the prod DB
    expect(inferResolveAtFromSlug('eth-updown-5m-1777370100')).toBe('2026-04-28T09:55:00.000Z');
    expect(inferResolveAtFromSlug('sol-updown-15m-1777332600')).toBe('2026-04-27T23:30:00.000Z');
    expect(inferResolveAtFromSlug('xrp-updown-4h-1777348800')).toBe('2026-04-28T04:00:00.000Z');
  });

  it('parses hourly up-or-down slugs (ET → UTC, DST)', () => {
    // 3am ET = 7am UTC (DST, March-November)
    expect(inferResolveAtFromSlug('bitcoin-up-or-down-april-28-2026-3am-et')).toBe('2026-04-28T07:00:00.000Z');
    expect(inferResolveAtFromSlug('ethereum-up-or-down-april-28-2026-1am-et')).toBe('2026-04-28T05:00:00.000Z');
    // pm conversion: 8pm ET = 24+0 → next day 00:00 UTC
    expect(inferResolveAtFromSlug('xrp-up-or-down-april-27-2026-8pm-et')).toBe('2026-04-28T00:00:00.000Z');
  });

  it('falls back to end-of-day for ISO date sports slugs', () => {
    expect(inferResolveAtFromSlug('atp-tsitsip-ruud-2026-04-28')).toBe('2026-04-28T23:59:00.000Z');
    expect(inferResolveAtFromSlug('mlb-laa-cws-2026-04-27')).toBe('2026-04-27T23:59:00.000Z');
  });

  it('returns null for non-time-bound slugs', () => {
    expect(inferResolveAtFromSlug('will-shai-gilgeous-alexander-win-the-20252026-nba-mvp')).toBeNull();
  });

  it('rejects slugs with bogus pre-2017 timestamps', () => {
    // 1000000000 = 2001-09-09 — pre-Polymarket, almost certainly a regex
    // false-positive against an unrelated 10-digit number embedded in a slug.
    expect(inferResolveAtFromSlug('eth-updown-5m-1000000000')).toBeNull();
  });
});
