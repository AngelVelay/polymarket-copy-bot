import pino from 'pino';
import PinoPretty from 'pino-pretty';
import fs from 'fs';
import path from 'path';
import { Writable } from 'stream';

const LOG_LEVEL = process.env.LOG_LEVEL ?? 'info';
const LOG_DIR = process.env.LOG_DIR ?? './data/logs';
const NODE_ENV = process.env.NODE_ENV;

fs.mkdirSync(LOG_DIR, { recursive: true });

const today = new Date().toISOString().slice(0, 10);
const logFilePath = path.join(LOG_DIR, `bot-${today}.log`);

const usePretty = LOG_LEVEL === 'debug' || NODE_ENV === 'development';

// ─── Error → Telegram bridge ────────────────────────────────────────────────
// Index.ts wires this up after Telegram is initialized (it can't be done at
// import time because the Telegram client depends on env vars + config).
// Each error log line is JSON-stringified and passed; the handler is expected
// to dedupe and rate-limit so we don't spam on a stuck failure mode.

type ErrorAlertHandler = (record: { msg: string; module?: string; details?: unknown }) => void;
let errorAlertHandler: ErrorAlertHandler | null = null;
export function setErrorAlertHandler(fn: ErrorAlertHandler | null): void {
  errorAlertHandler = fn;
}

class ErrorAlertStream extends Writable {
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    if (!errorAlertHandler) { cb(); return; }
    try {
      // Pino writes one JSON line per log, sometimes batched. Split safely.
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line) as { msg?: string; module?: string; level?: number; [k: string]: unknown };
        if (typeof rec.level !== 'number' || rec.level < 50) continue; // 50 = error, 60 = fatal
        const { msg, module, level, time, pid, hostname, ...rest } = rec;
        errorAlertHandler({ msg: msg ?? '(no msg)', module, details: rest });
      }
    } catch {
      // never throw from a log stream — just drop the malformed chunk
    }
    cb();
  }
}

function buildStreams(): pino.StreamEntry[] {
  const stdoutStream: pino.StreamEntry = {
    level: LOG_LEVEL as pino.Level,
    stream: usePretty
      ? PinoPretty({ colorize: true, sync: true })
      : process.stdout,
  };

  const fileStream: pino.StreamEntry = {
    level: LOG_LEVEL as pino.Level,
    stream: pino.destination({ dest: logFilePath, sync: false }),
  };

  // Bridge stream — only level >= 50 (error/fatal) reach here. The handler is
  // installed lazily; before installation the stream is a no-op.
  const alertStream: pino.StreamEntry = {
    level: 'error',
    stream: new ErrorAlertStream(),
  };

  return [stdoutStream, fileStream, alertStream];
}

export const logger = pino(
  { level: LOG_LEVEL },
  pino.multistream(buildStreams()),
);

export function createChildLogger(
  module: string,
  correlationId?: string,
): pino.Logger {
  const bindings: Record<string, string> = { module };
  if (correlationId !== undefined) {
    bindings.correlationId = correlationId;
  }
  return logger.child(bindings);
}

export const log = {
  debug: (msg: string, obj?: object): void => {
    obj ? logger.debug(obj, msg) : logger.debug(msg);
  },
  info: (msg: string, obj?: object): void => {
    obj ? logger.info(obj, msg) : logger.info(msg);
  },
  warn: (msg: string, obj?: object): void => {
    obj ? logger.warn(obj, msg) : logger.warn(msg);
  },
  error: (msg: string, obj?: object): void => {
    obj ? logger.error(obj, msg) : logger.error(msg);
  },
  critical: (msg: string, obj?: object): void => {
    obj ? logger.fatal(obj, msg) : logger.fatal(msg);
  },
};
