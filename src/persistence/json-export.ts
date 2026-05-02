import fs from 'fs';
import path from 'path';
import type { Trade, Position, Trader, BotEvent } from '../types';

const DATA_DIR = path.resolve(process.cwd(), 'data');

function write(filename: string, data: unknown): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(DATA_DIR, filename),
    JSON.stringify(data, null, 2),
    'utf8',
  );
}

export function exportTrades(trades: Trade[]): void {
  write('trades.json', {
    exportedAt: new Date().toISOString(),
    total: trades.length,
    filled: trades.filter(t => t.status === 'filled').length,
    rejected: trades.filter(t => t.status === 'rejected').length,
    skipped: trades.filter(t => t.status === 'skipped').length,
    trades,
  });
}

export function exportState(data: {
  mode: string;
  balance: number;
  openExposureUSD: number;
  sessionPnlUSD: number;
  dailyPnlUSD: number;
  circuitBreakerActive: boolean;
  killSwitchActive: boolean;
  traders: Trader[];
  openPositions: Position[];
  recentEvents: BotEvent[];
}): void {
  write('state.json', {
    exportedAt: new Date().toISOString(),
    ...data,
  });
}
