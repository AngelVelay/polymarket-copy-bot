import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { createChildLogger } from '../logger';

const log = createChildLogger('binance-ws');

const BASE_WS = 'wss://stream.binance.com:9443/ws';

export interface BinanceTick {
  price: number;
  open: number;
  high: number;
  low: number;
  changePct: number;
  timestamp: number;
}

type Events = {
  tick: (t: BinanceTick) => void;
  open: () => void;
  close: () => void;
  error: (err: Error) => void;
};

export declare interface BinanceWsClient {
  on<E extends keyof Events>(event: E, listener: Events[E]): this;
  emit<E extends keyof Events>(event: E, ...args: Parameters<Events[E]>): boolean;
}

export class BinanceWsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private closedByUser = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private staleCheckTimer: NodeJS.Timeout | null = null;
  private latest: BinanceTick | null = null;
  private lastTickAt = 0;
  private reconnectAttempts = 0;
  private readonly url: string;
  private readonly symbolLabel: string;

  constructor(binanceSymbol = 'BTCUSDT') {
    super();
    this.symbolLabel = binanceSymbol;
    this.url = `${BASE_WS}/${binanceSymbol.toLowerCase()}@miniTicker`;
  }

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
    this.startStaleDetector();
  }

  getLatest(): BinanceTick | null {
    return this.latest;
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.staleCheckTimer) { clearInterval(this.staleCheckTimer); this.staleCheckTimer = null; }
    this.ws?.close();
  }

  private openSocket(): void {
    // Tear down any stale socket reference before opening a new one.
    if (this.ws) {
      try { this.ws.removeAllListeners(); } catch { /* ignore */ }
      try { this.ws.terminate(); } catch { /* ignore */ }
      this.ws = null;
    }

    this.ws = new WebSocket(this.url);

    this.ws.on('open', () => {
      this.reconnectAttempts = 0;
      this.lastTickAt = Date.now();
      log.info({ symbol: this.symbolLabel }, 'Binance miniTicker WS open');
      this.emit('open');
    });

    this.ws.on('message', (raw: WebSocket.RawData) => {
      try {
        const obj = JSON.parse(raw.toString()) as Record<string, unknown>;
        const price = Number(obj['c']);
        const open = Number(obj['o']);
        const high = Number(obj['h']);
        const low = Number(obj['l']);
        if (!Number.isFinite(price)) return;
        const changePct = open > 0 ? (price - open) / open : 0;
        const tick: BinanceTick = {
          price,
          open,
          high,
          low,
          changePct,
          timestamp: Date.now(),
        };
        this.latest = tick;
        this.lastTickAt = tick.timestamp;
        this.emit('tick', tick);
      } catch {
        // ignore parse errors
      }
    });

    this.ws.on('close', (code: number, reason: Buffer) => {
      log.warn(
        { symbol: this.symbolLabel, code, reason: reason.toString().slice(0, 80) },
        'Binance WS closed',
      );
      this.emit('close');
      if (!this.closedByUser) this.scheduleReconnect();
    });

    // Also reconnect on `error` — not all WS implementations fire `close`
    // after `error`, and the previous code only reconnected on `close`. That
    // was the bug that left the bot dead for hours after a single error.
    this.ws.on('error', (err: Error) => {
      log.warn({ err: err.message, symbol: this.symbolLabel }, 'Binance WS error');
      this.emit('error', err);
      if (!this.closedByUser) {
        try { this.ws?.terminate(); } catch { /* ignore */ }
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closedByUser) return;
    this.reconnectAttempts += 1;
    // Exponential backoff: 3s, 6s, 12s, 24s, 48s, then capped at 60s.
    const delay = Math.min(3_000 * Math.pow(2, this.reconnectAttempts - 1), 60_000);
    log.info(
      { attempt: this.reconnectAttempts, delayMs: delay, symbol: this.symbolLabel },
      'Binance WS reconnect scheduled',
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  // Stale-connection detector: Binance's TCP keepalive sometimes leaves the
  // socket open while no ticks arrive (network blackhole, or Binance
  // stops streaming the symbol). If we go > 60s without a tick, force
  // a reconnect.
  private startStaleDetector(): void {
    if (this.staleCheckTimer) return;
    const STALE_THRESHOLD_MS = 60_000;
    this.staleCheckTimer = setInterval(() => {
      if (this.closedByUser) return;
      if (this.lastTickAt === 0) return; // never received a tick yet
      const ageMs = Date.now() - this.lastTickAt;
      if (ageMs > STALE_THRESHOLD_MS) {
        log.warn(
          { symbol: this.symbolLabel, staleMs: ageMs },
          'Binance WS stale (no ticks recently) — forcing reconnect',
        );
        try { this.ws?.terminate(); } catch { /* ignore */ }
        this.scheduleReconnect();
      }
    }, 30_000);
  }
}
