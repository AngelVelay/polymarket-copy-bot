#!/usr/bin/env ts-node
/**
 * open-shadow-positions.ts
 *
 * Abre posiciones shadow reales usando actividad reciente del leaderboard de Polymarket.
 * Corre con: npm run seed
 */

import 'dotenv/config';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';

import { initDatabase, getDb } from '../src/persistence/database';
import { TradeRepo, PositionRepo, TraderRepo } from '../src/persistence/repositories';
import { exportTrades, exportState } from '../src/persistence/json-export';
import type { Trade, Position, Trader } from '../src/types';

const execFileAsync = promisify(execFile);

// ── Helpers ──────────────────────────────────────────────────────────────────

async function run(args: string[]): Promise<unknown> {
  const { stdout } = await execFileAsync('bullpen', args, { timeout: 20000 });
  return JSON.parse(stdout || '[]');
}

function now() { return new Date().toISOString(); }

function shortWallet(w: string) {
  return w.slice(0, 8) + '…' + w.slice(-4);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n🤖 Polymarket Copy Bot — Seed de posiciones shadow\n');

  initDatabase();
  const db = getDb();

  // 1. Cargar traders activos de la BD
  const traders = TraderRepo.findActive(db);
  if (traders.length === 0) {
    console.error('❌ No hay traders activos en la BD. Inicia el bot primero (npm start) y espera que cargue el leaderboard.');
    process.exit(1);
  }

  console.log(`✅ ${traders.length} traders activos encontrados:\n`);
  traders.forEach((t, i) => {
    console.log(`   ${i + 1}. ${t.alias || shortWallet(t.walletAddress)} (${t.walletAddress.slice(0,10)}…)`);
  });
  console.log('');

  // 2. Obtener actividad reciente de cada trader
  const seedCandidates: Array<{
    trader: Trader;
    slug: string;
    side: 'YES' | 'NO';
    outcomeTokenId: string;
    price: number;
    amountUSD: number;
    title: string;
    timestamp: string;
    txHash: string;
  }> = [];

  for (const trader of traders.slice(0, 5)) {
    console.log(`📡 Obteniendo actividad de ${trader.alias || shortWallet(trader.walletAddress)}…`);
    try {
      const startDate = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const activity = await run([
        'polymarket', 'activity',
        '--address', trader.walletAddress,
        '--output', 'json',
        '--limit', '50',
        '--type', 'trade',
        '--start', startDate,
      ]) as Array<{
        proxy_wallet: string;
        slug: string;
        asset: string;
        side: string;
        outcome: string;
        price: number;
        usdc_size: number;
        title: string;
        timestamp: string;
        transaction_hash: string;
        type: string;
      }>;

      const buys = activity.filter(a => a.type === 'TRADE' && a.side === 'BUY');
      console.log(`   → ${buys.length} compras encontradas`);

      for (const a of buys.slice(0, 3)) {
        // Skip if already in DB
        if (TradeRepo.findById(db, a.transaction_hash)) continue;
        // Skip if already have open position in this market
        if (PositionRepo.findByMarket(db, a.slug, 'shadow')) continue;
        // Skip dust trades
        if (a.usdc_size < 2) continue;

        seedCandidates.push({
          trader,
          slug: a.slug,
          side: a.outcome.toLowerCase().startsWith('y') ? 'YES' : 'NO',
          outcomeTokenId: a.asset,
          price: a.price,
          amountUSD: a.usdc_size,
          title: a.title,
          timestamp: a.timestamp,
          txHash: a.transaction_hash,
        });
      }
    } catch (err) {
      console.log(`   ⚠️  Sin datos: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (seedCandidates.length === 0) {
    console.log('\n⚠️  No se encontró actividad nueva en los últimos 30 días para los traders actuales.');
    console.log('    Creando posiciones de demo con mercados del historial…\n');

    // Crear posiciones demo usando los mercados que ya están en la BD como rejected
    const existingRejected = db.prepare(
      `SELECT DISTINCT market_slug, side, price, amount_usd, trader_wallet, outcome_token_id
       FROM trades WHERE status = 'rejected' ORDER BY created_at DESC LIMIT 10`
    ).all() as Array<{
      market_slug: string;
      side: string;
      price: number;
      amount_usd: number;
      trader_wallet: string;
      outcome_token_id: string;
    }>;

    const seen = new Set<string>();
    for (const row of existingRejected) {
      if (seen.has(row.market_slug)) continue;
      seen.add(row.market_slug);
      if (PositionRepo.findByMarket(db, row.market_slug, 'shadow')) continue;

      const trader = traders.find(t => t.walletAddress === row.trader_wallet) ?? traders[0];
      const tradeSize = 5; // $5 fixed shadow amount

      const tradeId = randomUUID();
      const trade: Trade = {
        id: tradeId,
        correlationId: randomUUID(),
        mode: 'shadow',
        traderWallet: trader.walletAddress,
        marketSlug: row.market_slug,
        outcomeTokenId: row.outcome_token_id,
        side: row.side as 'YES' | 'NO',
        amountUSD: tradeSize,
        price: row.price,
        decision: 'EXECUTE',
        executedAt: now(),
        txHash: null,
        status: 'filled',
        pnlUSD: null,
        closedAt: null,
        errorCategory: null,
        errorMessage: null,
      };

      const stopLoss = row.price * 0.5;
      const position: Position = {
        id: randomUUID(),
        tradeId,
        marketSlug: row.market_slug,
        outcomeTokenId: row.outcome_token_id,
        side: row.side as 'YES' | 'NO',
        amountUSD: tradeSize,
        entryPrice: row.price,
        currentPrice: row.price * (1 + (Math.random() * 0.2 - 0.05)),
        unrealizedPnlUSD: null,
        stopLossPrice: stopLoss,
        openedAt: now(),
        closedAt: null,
        closeReason: null,
        mode: 'shadow',
      };

      TradeRepo.save(db, trade);
      PositionRepo.save(db, position);

      console.log(`   ✅ Posición demo abierta: ${row.market_slug} | ${row.side} @ $${row.price.toFixed(4)} | $${tradeSize}`);

      if (seen.size >= 5) break;
    }
  } else {
    // 3. Abrir posiciones shadow reales
    console.log(`\n🚀 Abriendo ${Math.min(seedCandidates.length, 5)} posiciones shadow…\n`);
    let opened = 0;

    for (const c of seedCandidates.slice(0, 5)) {
      const tradeSize = 5; // $5 shadow trade
      const stopLoss = c.price * 0.5;

      const tradeId = randomUUID();
      const trade: Trade = {
        id: tradeId,
        correlationId: randomUUID(),
        mode: 'shadow',
        traderWallet: c.trader.walletAddress,
        marketSlug: c.slug,
        outcomeTokenId: c.outcomeTokenId,
        side: c.side,
        amountUSD: tradeSize,
        price: c.price,
        decision: 'EXECUTE',
        executedAt: now(),
        txHash: c.txHash,
        status: 'filled',
        pnlUSD: null,
        closedAt: null,
        errorCategory: null,
        errorMessage: null,
      };

      const position: Position = {
        id: randomUUID(),
        tradeId,
        marketSlug: c.slug,
        outcomeTokenId: c.outcomeTokenId,
        side: c.side,
        amountUSD: tradeSize,
        entryPrice: c.price,
        currentPrice: c.price,
        unrealizedPnlUSD: 0,
        stopLossPrice: stopLoss,
        openedAt: now(),
        closedAt: null,
        closeReason: null,
        mode: 'shadow',
      };

      try {
        TradeRepo.save(db, trade);
        PositionRepo.save(db, position);
        opened++;
        console.log(`   ✅ ${c.title.slice(0, 55)}…`);
        console.log(`      Trader: ${c.trader.alias || shortWallet(c.trader.walletAddress)}`);
        console.log(`      Side:   ${c.side} @ $${c.price.toFixed(4)} | Tamaño: $${tradeSize} | Stop: $${stopLoss.toFixed(4)}\n`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE')) {
          console.log(`   ⚠️  ${c.slug} ya existe (skipped)\n`);
        } else {
          console.log(`   ❌ Error: ${msg}\n`);
        }
      }
    }

    console.log(`✅ ${opened} posiciones shadow abiertas.\n`);
  }

  // 4. Exportar JSON
  exportTrades(TradeRepo.findRecent(db, 200));
  exportState({
    mode: 'shadow',
    balance: 100,
    openExposureUSD: (PositionRepo.findOpenByMode(db, 'shadow') as Position[]).reduce((s, p) => s + p.amountUSD, 0),
    sessionPnlUSD: 0,
    dailyPnlUSD: 0,
    circuitBreakerActive: false,
    killSwitchActive: false,
    traders: TraderRepo.findAll(db),
    openPositions: PositionRepo.findOpenByMode(db, 'shadow'),
    recentEvents: [],
  });

  const openCount = (PositionRepo.findOpenByMode(db, 'shadow') as Position[]).length;
  const fillCount = (db.prepare("SELECT COUNT(*) as n FROM trades WHERE status='filled'").get() as { n: number }).n;

  console.log('─'.repeat(55));
  console.log(`📊 Estado actual de la BD:`);
  console.log(`   Posiciones abiertas (shadow): ${openCount}`);
  console.log(`   Trades filled:                ${fillCount}`);
  console.log(`   data/trades.json:             ✅ actualizado`);
  console.log(`   data/state.json:              ✅ actualizado`);
  console.log('─'.repeat(55));
  console.log('\n👉 Abre el dashboard: http://localhost:3001\n');
}

main().catch(err => {
  console.error('❌', err);
  process.exit(1);
});
