import { execSync, ExecSyncOptionsWithStringEncoding } from 'child_process';
import type { HealthCheckResult } from '../types';

// ─── Internal helpers ──────────────────────────────────────────────────────

const EXEC_OPTIONS: ExecSyncOptionsWithStringEncoding = {
  encoding: 'utf8',
  stdio: 'pipe',
  timeout: 30_000,
};

interface SingleCheckResult {
  passed: boolean;
  output: string;
  checkedAt: string;
}

function runCheck(command: string): SingleCheckResult {
  const checkedAt = new Date().toISOString();

  try {
    const stdout = execSync(command, EXEC_OPTIONS);
    // execSync returns the stdout string when encoding is 'utf8' and stdio is 'pipe'
    return {
      passed: true,
      output: stdout.trim(),
      checkedAt,
    };
  } catch (err: unknown) {
    // execSync throws when the process exits with a non-zero code.
    // The error object carries stdout/stderr on .stdout / .stderr.
    let output = '';

    if (err instanceof Error) {
      const execError = err as Error & {
        stdout?: string;
        stderr?: string;
        status?: number;
      };

      const parts: string[] = [];
      if (execError.stdout) parts.push(execError.stdout.trim());
      if (execError.stderr) parts.push(execError.stderr.trim());
      if (parts.length === 0) parts.push(execError.message);

      output = parts.join('\n');
    } else {
      output = String(err);
    }

    return {
      passed: false,
      output,
      checkedAt,
    };
  }
}

// ─── Public API ────────────────────────────────────────────────────────────

/**
 * Runs `bullpen polymarket approve` and `bullpen polymarket preflight`,
 * capturing their output.  Never throws — any failure is surfaced through
 * the returned HealthCheckResult.
 */
export async function runStartupHealthCheck(): Promise<HealthCheckResult> {
  // Wrap the synchronous work in a Promise so callers can treat this as async
  // without blocking the event loop from the caller's perspective.
  return new Promise<HealthCheckResult>((resolve) => {
    const approve = runCheck('bullpen polymarket approve');
    const preflight = runCheck('bullpen polymarket preflight');

    resolve({
      approve,
      preflight,
      overallPassed: approve.passed && preflight.passed,
    });
  });
}

/**
 * Returns a human-readable console summary of a HealthCheckResult.
 *
 * Example output:
 *
 *   Health Check Summary
 *   ─────────────────────────────────────
 *   approve   ✓ PASSED  (2026-04-18T10:00:00.000Z)
 *   preflight ✗ FAILED  (2026-04-18T10:00:01.000Z)
 *     Error: non-zero exit …
 *   ─────────────────────────────────────
 *   Overall: FAILED
 */
export function formatHealthStatus(result: HealthCheckResult): string {
  const separator = '─'.repeat(45);
  const lines: string[] = [];

  lines.push('Health Check Summary');
  lines.push(separator);

  const checks: Array<{ label: string; check: HealthCheckResult['approve'] | HealthCheckResult['preflight'] }> = [
    { label: 'approve  ', check: result.approve },
    { label: 'preflight', check: result.preflight },
  ];

  for (const { label, check } of checks) {
    const icon = check.passed ? '✓' : '✗';
    const status = check.passed ? 'PASSED' : 'FAILED';
    lines.push(`${label}  ${icon} ${status}  (${check.checkedAt})`);

    if (!check.passed && check.output.length > 0) {
      // Indent each line of the captured output for readability
      for (const outputLine of check.output.split('\n')) {
        lines.push(`  ${outputLine}`);
      }
    }
  }

  lines.push(separator);
  lines.push(`Overall: ${result.overallPassed ? 'PASSED' : 'FAILED'}`);

  return lines.join('\n');
}
