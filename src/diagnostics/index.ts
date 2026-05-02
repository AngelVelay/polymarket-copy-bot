import { execFile } from 'child_process';
import { promisify } from 'util';
import { createChildLogger } from '../logger';

const execFileAsync = promisify(execFile);
const log = createChildLogger('diagnostics');

export interface ProbeResult {
  command: string;
  ok: boolean;
  recordsFound: number;
  sampleRecord: unknown;
  rawPreview: string;
  error?: string;
  durationMs: number;
}

export interface BullpenDiagnostics {
  timestamp: string;
  leaderboard: ProbeResult;
  ownActivity: ProbeResult;
  preflight: ProbeResult;
  overallOk: boolean;
}

async function probe(
  label: string,
  args: string[],
  parseCount: (parsed: unknown) => number,
  parseSample: (parsed: unknown) => unknown,
): Promise<ProbeResult> {
  const command = `bullpen ${args.join(' ')}`;
  const t0 = Date.now();

  let stdout = '';
  try {
    const result = await execFileAsync('bullpen', args, { timeout: 15000 });
    stdout = result.stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ command, error: msg }, `[probe] FAIL — ${label}`);
    return {
      command, ok: false, recordsFound: 0, sampleRecord: null,
      rawPreview: msg.slice(0, 300), error: msg, durationMs: Date.now() - t0,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const preview = stdout.slice(0, 300);
    log.error({ command, preview }, `[probe] JSON parse failed — ${label}`);
    return {
      command, ok: false, recordsFound: 0, sampleRecord: null,
      rawPreview: preview, error: 'JSON parse failed', durationMs: Date.now() - t0,
    };
  }

  const count = parseCount(parsed);
  const sample = parseSample(parsed);
  const durationMs = Date.now() - t0;

  log.info({ command, count, durationMs, sample }, `[probe] OK — ${label}`);

  return {
    command, ok: true, recordsFound: count,
    sampleRecord: sample, rawPreview: stdout.slice(0, 500),
    durationMs,
  };
}

export async function runBullpenDiagnostics(): Promise<BullpenDiagnostics> {
  log.info({}, '═══ Bullpen API diagnostics starting ═══');

  const [leaderboard, ownActivity, preflight] = await Promise.all([
    probe(
      'leaderboard',
      ['polymarket', 'data', 'leaderboard', '--output', 'json', '--limit', '5'],
      (p) => (Array.isArray(p) ? p.length : 0),
      (p) => (Array.isArray(p) && p.length > 0 ? p[0] : null),
    ),
    probe(
      'own-activity',
      ['polymarket', 'activity', '--output', 'json', '--limit', '5', '--type', 'trade'],
      (p) => (Array.isArray(p) ? p.length : 0),
      (p) => (Array.isArray(p) && p.length > 0 ? p[0] : null),
    ),
    probe(
      'preflight',
      ['polymarket', 'preflight', '--output', 'json'],
      () => 1,
      (p) => p,
    ),
  ]);

  const overallOk = leaderboard.ok && preflight.ok;

  const result: BullpenDiagnostics = {
    timestamp: new Date().toISOString(),
    leaderboard,
    ownActivity,
    preflight,
    overallOk,
  };

  log.info(
    {
      leaderboard: { ok: leaderboard.ok, records: leaderboard.recordsFound },
      ownActivity: { ok: ownActivity.ok, records: ownActivity.recordsFound },
      preflight: { ok: preflight.ok },
      overallOk,
    },
    '═══ Bullpen API diagnostics complete ═══',
  );

  return result;
}

export async function probeTraderActivity(
  walletAddress: string,
  limit = 5,
): Promise<ProbeResult> {
  log.info({ wallet: walletAddress }, '[probe] fetching trader activity');
  return probe(
    `trader-activity:${walletAddress.slice(0, 8)}`,
    ['polymarket', 'activity', '--address', walletAddress, '--output', 'json', '--limit', String(limit), '--type', 'trade'],
    (p) => (Array.isArray(p) ? p.length : 0),
    (p) => (Array.isArray(p) && p.length > 0 ? p[0] : null),
  );
}
