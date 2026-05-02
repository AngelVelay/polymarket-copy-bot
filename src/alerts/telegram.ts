import { createChildLogger } from '../logger';

const log = createChildLogger('telegram');
const API = 'https://api.telegram.org';

export interface TelegramHandlers {
  status: () => string;
  pnl: () => string;
  enableBtc: () => Promise<void>;
  disableBtc: () => void;
  enableSol: () => Promise<void>;
  disableSol: () => void;
  enableEth: () => Promise<void>;
  disableEth: () => void;
  stop: () => Promise<void>;
  panic: (reason: string) => Promise<{ attempted: number; filled: number; failed: number; errors: string[] }>;
  resetKillSwitch: () => void;
  resetCircuitBreaker: () => void;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string };
    chat: { id: number };
    text?: string;
  };
}

export interface TelegramBot {
  start: () => void;
  stop: () => void;
  sendMessage: (text: string) => Promise<void>;
}

function parseChatIds(raw: string | undefined): Set<number> {
  const out = new Set<number>();
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const n = Number(part.trim());
    if (Number.isFinite(n)) out.add(n);
  }
  return out;
}

export function createTelegramBot(
  handlers: TelegramHandlers,
  pollTimeoutSec: number,
): TelegramBot | null {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const allowedChatIds = parseChatIds(process.env.TELEGRAM_CHAT_IDS);

  if (!token || allowedChatIds.size === 0) {
    log.warn(
      { hasToken: Boolean(token), chatIds: allowedChatIds.size },
      'Telegram disabled — TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_IDS missing',
    );
    return null;
  }

  let stopped = false;
  let offset = 0;

  async function api<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    });
    const json = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!json.ok) throw new Error(`${method}: ${json.description ?? res.status}`);
    return json.result;
  }

  async function sendMessageTo(chatId: number, text: string): Promise<void> {
    try {
      await api('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'Markdown',
        disable_web_page_preview: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Markdown parse errors are the most common failure (stray `_`, `*`, `[` in
      // market slugs or trader names). Retry without parse_mode so the alert
      // still ships rather than going silent.
      if (/parse|entit|markdown/i.test(msg)) {
        try {
          await api('sendMessage', {
            chat_id: chatId,
            text,
            disable_web_page_preview: true,
          });
          return;
        } catch (fallbackErr) {
          log.warn(
            { err: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr), chat: chatId },
            'sendMessage plain-text fallback failed',
          );
          return;
        }
      }
      log.warn({ err: msg, chat: chatId }, 'sendMessage failed');
    }
  }

  async function broadcast(text: string): Promise<void> {
    await Promise.all([...allowedChatIds].map((id) => sendMessageTo(id, text)));
  }

  const COMMANDS: Array<{ command: string; description: string }> = [
    { command: 'status', description: 'Estado general del bot' },
    { command: 'pnl', description: 'P&L momentum + copy-trading' },
    { command: 'enable_btc', description: 'Encender BTC bot' },
    { command: 'disable_btc', description: 'Apagar BTC bot' },
    { command: 'enable_sol', description: 'Encender SOL bot' },
    { command: 'disable_sol', description: 'Apagar SOL bot' },
    { command: 'enable_eth', description: 'Encender ETH bot' },
    { command: 'disable_eth', description: 'Apagar ETH bot' },
    { command: 'stop', description: 'Halt de emergencia' },
    { command: 'panic', description: '🚨 PANIC — cierra TODAS las positions y sale' },
    { command: 'reset_killswitch', description: 'Desactivar kill switch' },
    { command: 'reset_circuitbreaker', description: 'Desactivar circuit breaker' },
    { command: 'help', description: 'Mostrar ayuda' },
  ];

  async function registerCommandMenu(): Promise<void> {
    try {
      await api('setMyCommands', { commands: COMMANDS });
      log.info({ count: COMMANDS.length }, 'Telegram command menu registered');
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'setMyCommands failed — menu button will not show',
      );
    }
  }

  const HELP = [
    '*Momentum + Copy-Trading Bot*',
    '',
    '`/status` — estado general',
    '`/pnl` — P&L momentum + copy-trading',
    '`/enable_btc` — encender BTC bot',
    '`/disable_btc` — apagar BTC bot',
    '`/enable_sol` — encender SOL bot',
    '`/disable_sol` — apagar SOL bot',
    '`/enable_eth` — encender ETH bot',
    '`/disable_eth` — apagar ETH bot',
    '`/stop` — halt de emergencia (deja open positions)',
    '`/panic` — 🚨 cierra TODAS las positions + sale',
    '`/reset_killswitch` — desactivar kill switch',
    '`/reset_circuitbreaker` — desactivar circuit breaker',
  ].join('\n');

  async function handleCommand(raw: string, chatId: number): Promise<void> {
    const root = raw.toLowerCase().trim().split(/\s+/)[0].replace(/@.*$/, '');
    log.info({ cmd: root, chat: chatId }, 'command');
    try {
      switch (root) {
        case '/start':
        case '/help':
          await sendMessageTo(chatId, HELP);
          break;
        case '/status':
          await sendMessageTo(chatId, handlers.status());
          break;
        case '/pnl':
          await sendMessageTo(chatId, handlers.pnl());
          break;
        case '/enable_btc':
          await handlers.enableBtc();
          await sendMessageTo(chatId, '✅ BTC bot encendido');
          break;
        case '/disable_btc':
          handlers.disableBtc();
          await sendMessageTo(chatId, '⏸ BTC bot apagado');
          break;
        case '/enable_sol':
          await handlers.enableSol();
          await sendMessageTo(chatId, '✅ SOL bot encendido');
          break;
        case '/disable_sol':
          handlers.disableSol();
          await sendMessageTo(chatId, '⏸ SOL bot apagado');
          break;
        case '/enable_eth':
          await handlers.enableEth();
          await sendMessageTo(chatId, '✅ ETH bot encendido');
          break;
        case '/disable_eth':
          handlers.disableEth();
          await sendMessageTo(chatId, '⏸ ETH bot apagado');
          break;
        case '/stop':
          await handlers.stop();
          await sendMessageTo(chatId, '🛑 Bot detenido (halt manual). Positions abiertas siguen.');
          break;
        case '/panic':
          await sendMessageTo(chatId, '🚨 PANIC ACTIVADO — liquidando TODAS las positions…');
          {
            const result = await handlers.panic('telegram /panic');
            const errLines = result.errors.length > 0 ? '\n' + result.errors.slice(0, 5).map((e) => `• ${e}`).join('\n') : '';
            await sendMessageTo(
              chatId,
              `Resultado: ${result.filled}/${result.attempted} cerradas, ${result.failed} fallidas${errLines}\n\nProceso saldrá en 3s.`,
            );
          }
          break;
        case '/reset_killswitch':
          handlers.resetKillSwitch();
          await sendMessageTo(chatId, '🔓 Kill switch reseteado');
          break;
        case '/reset_circuitbreaker':
          handlers.resetCircuitBreaker();
          await sendMessageTo(chatId, '🔓 Circuit breaker reseteado');
          break;
        default:
          await sendMessageTo(chatId, `Comando no reconocido: \`${root}\`. Usa /help.`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error({ err: msg, cmd: root }, 'Handler failed');
      await sendMessageTo(chatId, `❌ Error: ${msg}`).catch(() => undefined);
    }
  }

  async function pollLoop(): Promise<void> {
    let conflictCount = 0;
    while (!stopped) {
      try {
        const updates = await api<TelegramUpdate[]>('getUpdates', {
          offset,
          timeout: pollTimeoutSec,
          allowed_updates: ['message'],
        });
        conflictCount = 0; // reset on successful poll
        for (const u of updates) {
          offset = Math.max(offset, u.update_id + 1);
          const msg = u.message;
          if (!msg || !msg.text) continue;
          const chatId = msg.chat.id;
          if (!allowedChatIds.has(chatId)) {
            log.warn(
              { chat: chatId, user: msg.from?.username },
              'Rejected command — chat not in allowlist',
            );
            continue;
          }
          if (msg.text.startsWith('/')) await handleCommand(msg.text, chatId);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 409 Conflict = another instance is polling the same bot. Two bots
        // sharing one token corrupts state (commands route to whoever wins
        // each round). After 6 conflicts in a row (~30s of overlap) abort
        // this instance — only one should live, and the winner is the one
        // currently polling, so we self-evict.
        if (/Conflict|409/i.test(msg)) {
          conflictCount += 1;
          log.warn({ err: msg, conflictCount }, 'Telegram polling conflict — another bot instance is active');
          if (conflictCount >= 6) {
            log.error(
              { err: msg },
              'Telegram conflict persistent — another bot owns the token. Aborting this instance to avoid command-routing corruption.',
            );
            // Pause briefly to let the error log flush + the alert bridge
            // dispatch to Telegram (via the OTHER instance, ironically).
            await new Promise<void>((r) => setTimeout(r, 2000));
            process.exit(2);
          }
        } else {
          log.warn({ err: msg }, 'poll error — retrying in 5s');
        }
        await new Promise<void>((r) => { setTimeout(r, 5000); });
      }
    }
  }

  return {
    start(): void {
      stopped = false;
      void registerCommandMenu();
      void pollLoop();
      log.info(
        { allowedChats: allowedChatIds.size, pollTimeoutSec },
        'Telegram bot started (long-polling)',
      );
    },
    stop(): void { stopped = true; },
    sendMessage: broadcast,
  };
}
