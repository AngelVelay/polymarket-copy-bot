import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { createChildLogger } from '../logger';
import { CLOB_WS } from './client';

const log = createChildLogger('pm-ws');

export interface PriceUpdate {
  assetId: string;
  price: number;
  side: 'BUY' | 'SELL';
  size: number;
  timestamp: number;
}

export interface LastTradeEvent {
  assetId: string;
  price: number;
  size: number;
  side: 'BUY' | 'SELL';
  fee_rate_bps: number;
  timestamp: number;
}

export interface BookSnapshot {
  assetId: string;
  bids: Array<{ price: number; size: number }>;
  asks: Array<{ price: number; size: number }>;
  timestamp: number;
}

type Events = {
  price_change: (e: PriceUpdate) => void;
  last_trade_price: (e: LastTradeEvent) => void;
  book: (e: BookSnapshot) => void;
  open: () => void;
  close: () => void;
  error: (err: Error) => void;
};

export declare interface MarketWsClient {
  on<E extends keyof Events>(event: E, listener: Events[E]): this;
  emit<E extends keyof Events>(event: E, ...args: Parameters<Events[E]>): boolean;
}

export class MarketWsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private readonly assetIds = new Set<string>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private closedByUser = false;
  private readonly latestByAsset = new Map<string, { price: number; at: number }>();
  private readonly latestBookByAsset = new Map<string, BookSnapshot>();

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  private openSocket(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    log.info({ count: this.assetIds.size }, 'Connecting CLOB WebSocket');
    this.ws = new WebSocket(CLOB_WS);

    this.ws.on('open', () => {
      log.info('CLOB WS open');
      this.emit('open');
      this.sendSubscribe();
      this.startHeartbeat();
    });

    this.ws.on('message', (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString()) as unknown;
        const messages = Array.isArray(parsed) ? parsed : [parsed];
        for (const m of messages) this.handleMessage(m);
      } catch (err) {
        log.debug({ err: String(err) }, 'WS parse error');
      }
    });

    this.ws.on('close', () => {
      log.info('CLOB WS closed');
      this.stopHeartbeat();
      this.emit('close');
      if (!this.closedByUser) this.scheduleReconnect();
    });

    this.ws.on('error', (err: Error) => {
      log.warn({ err: err.message }, 'CLOB WS error');
      this.emit('error', err);
    });
  }

  private handleMessage(m: unknown): void {
    if (typeof m !== 'object' || m === null) return;
    const obj = m as Record<string, unknown>;
    const type = obj['event_type'] ?? obj['type'];
    const assetId = String(obj['asset_id'] ?? '');
    if (!assetId) return;

    if (type === 'price_change') {
      const changes = obj['changes'];
      if (Array.isArray(changes)) {
        for (const c of changes) {
          const cc = c as Record<string, unknown>;
          const price = Number(cc['price']);
          const size = Number(cc['size']);
          const side = String(cc['side'] ?? 'BUY').toUpperCase() as 'BUY' | 'SELL';
          if (Number.isFinite(price)) {
            this.latestByAsset.set(assetId, { price, at: Date.now() });
            this.emit('price_change', { assetId, price, side, size, timestamp: Date.now() });
          }
        }
      }
    } else if (type === 'last_trade_price') {
      const price = Number(obj['price']);
      const size = Number(obj['size']);
      const side = String(obj['side'] ?? 'BUY').toUpperCase() as 'BUY' | 'SELL';
      const fee_rate_bps = Number(obj['fee_rate_bps'] ?? 0);
      if (Number.isFinite(price)) {
        this.latestByAsset.set(assetId, { price, at: Date.now() });
        this.emit('last_trade_price', { assetId, price, size, side, fee_rate_bps, timestamp: Date.now() });
      }
    } else if (type === 'book') {
      const parseLevels = (arr: unknown): Array<{ price: number; size: number }> => {
        if (!Array.isArray(arr)) return [];
        return arr.map((l) => {
          const ll = l as Record<string, unknown>;
          return { price: Number(ll['price']), size: Number(ll['size']) };
        }).filter((l) => Number.isFinite(l.price));
      };
      const snap: BookSnapshot = {
        assetId,
        bids: parseLevels(obj['bids']),
        asks: parseLevels(obj['asks']),
        timestamp: Date.now(),
      };
      this.latestBookByAsset.set(assetId, snap);
      this.emit('book', snap);
    }
  }

  subscribe(assetIds: string[]): void {
    let changed = false;
    for (const id of assetIds) if (!this.assetIds.has(id)) { this.assetIds.add(id); changed = true; }
    if (changed && this.ws?.readyState === WebSocket.OPEN) this.sendSubscribe();
  }

  unsubscribe(assetIds: string[]): void {
    for (const id of assetIds) this.assetIds.delete(id);
    // CLOB WS doesn't natively support unsub; reconnect to reset subscription.
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }

  private sendSubscribe(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.assetIds.size === 0) return;
    const msg = { assets_ids: Array.from(this.assetIds), type: 'market' };
    try { this.ws.send(JSON.stringify(msg)); }
    catch (err) { log.warn({ err: String(err) }, 'subscribe send failed'); }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        try { this.ws.ping(); } catch { /* ignore */ }
      }
    }, 20_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, 3_000);
  }

  getLatestPrice(assetId: string): number | null {
    return this.latestByAsset.get(assetId)?.price ?? null;
  }

  getLatestBook(assetId: string): BookSnapshot | null {
    return this.latestBookByAsset.get(assetId) ?? null;
  }

  /**
   * Notional depth on the ask side for a BUY (or bid side for a SELL), summed
   * across the top N levels. Used for slippage-aware position sizing.
   */
  getBookDepthUSD(assetId: string, side: 'BUY' | 'SELL', levels = 5): number {
    const book = this.latestBookByAsset.get(assetId);
    if (!book) return 0;
    const ladder = side === 'BUY' ? book.asks : book.bids;
    let notional = 0;
    for (let i = 0; i < Math.min(levels, ladder.length); i++) {
      const lvl = ladder[i];
      if (lvl) notional += lvl.price * lvl.size;
    }
    return notional;
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.stopHeartbeat();
    this.ws?.close();
  }
}
