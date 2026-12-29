import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_VERSION } from '../shared/version.js';
import type { UsageTimeRange } from '../shared/types.js';
import {
  runExecAction,
  runExportAction,
  runProbeAction,
  runQuotaAction,
  runResetUsageAction,
  runStatsAction,
  runWarmupAction,
} from './adapter-runner.js';
import type { QuotaRequest } from './adapter-protocol.js';

const USAGE_RANGES: readonly UsageTimeRange[] = ['today', '7d', '30d', 'all'];

interface CompanionCliOptions {
  range?: UsageTimeRange;
  agentId?: string;
  format?: 'json' | 'csv';
  beforeTimestamp?: number;
}

function parseCliOptions(args: string[]): CompanionCliOptions {
  const options: CompanionCliOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index] ?? '';
    if (!raw.startsWith('--')) continue;
    let flag = raw.slice(2);
    let value: string | undefined;
    const eqIdx = flag.indexOf('=');
    if (eqIdx >= 0) {
      value = flag.slice(eqIdx + 1);
      flag = flag.slice(0, eqIdx);
    } else {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        index += 1;
      }
    }
    if (value === undefined) continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    switch (flag.toLowerCase()) {
      case 'range':
        if ((USAGE_RANGES as readonly string[]).includes(trimmed)) {
          options.range = trimmed as UsageTimeRange;
        }
        break;
      case 'agent':
        options.agentId = trimmed;
        break;
      case 'format':
        if (trimmed === 'json' || trimmed === 'csv') {
          options.format = trimmed;
        }
        break;
      case 'before': {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) {
          options.beforeTimestamp = parsed;
        }
        break;
      }
      default:
        break;
    }
  }
  return options;
}

function readAdapterVersion(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../plugin.json', '../../plugin.json', '../../package.json']) {
    const candidate = path.resolve(dir, rel);
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Ignore unreadable manifest
    }
  }
  return APP_VERSION;
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    return '';
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function emitLine(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main(): Promise<void> {
  const cliAction = (process.argv[2] ?? '').trim().toLowerCase();
  const cliArgs = process.argv.slice(3);
  const version = readAdapterVersion();

  if (cliAction === 'warmup') {
    const result = await runWarmupAction({ version });
    emitLine({ ok: true, ...result });
    return;
  }

  if (cliAction === 'stats') {
    const options = parseCliOptions(cliArgs);
    const result = await runStatsAction(
      {
        ...(options.range ? { range: options.range } : {}),
        ...(options.agentId ? { agentId: options.agentId } : {}),
      },
      { version },
    );
    emitLine(result);
    return;
  }

  if (cliAction === 'export') {
    const options = parseCliOptions(cliArgs);
    const result = await runExportAction(
      {
        ...(options.format ? { format: options.format } : {}),
        ...(options.range ? { range: options.range } : {}),
        ...(options.agentId ? { agentId: options.agentId } : {}),
      },
      { version },
    );
    process.stdout.write(result);
    if (!result.endsWith('\n')) {
      process.stdout.write('\n');
    }
    return;
  }

  if (cliAction === 'reset-usage' || cliAction === 'reset') {
    const options = parseCliOptions(cliArgs);
    const result = await runResetUsageAction(
      {
        ...(options.agentId ? { agentId: options.agentId } : {}),
        ...(options.beforeTimestamp !== undefined
          ? { beforeTimestamp: options.beforeTimestamp }
          : {}),
      },
      { version },
    );
    emitLine({ ok: true, removed: result.removed, remaining: result.remaining });
    return;
  }

  if (cliAction === 'quota') {
    const rawStdin = await readStdinText();
    let req: QuotaRequest = {};
    if (rawStdin) {
      try {
        const parsed = JSON.parse(rawStdin) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          req = parsed as QuotaRequest;
        }
      } catch {
        // Quota checks degrade gracefully to { available: false }.
      }
    }
    const res = await runQuotaAction(req, { version });
    emitLine(res);
    return;
  }

  const rawStdin = await readStdinText();
  let req: Record<string, unknown> = {};
  if (rawStdin) {
    try {
      const parsed = JSON.parse(rawStdin) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        req = parsed as Record<string, unknown>;
      }
    } catch (error) {
      emitLine({
        type: 'error',
        code: 'invalid-request-json',
        message: `Invalid JSON request on stdin: ${error instanceof Error ? error.message : String(error)}`,
      });
      process.exitCode = 1;
      return;
    }
  }

  const action =
    cliAction || (typeof req.action === 'string' ? req.action.trim().toLowerCase() : '');

  if (action === 'probe') {
    const res = await runProbeAction(req, { version });
    emitLine(res);
    return;
  }

  if (action === 'run') {
    const controller = new AbortController();
    const handleSignal = () => {
      if (!controller.signal.aborted) {
        controller.abort('terminated');
      }
    };
    process.on('SIGTERM', handleSignal);
    process.on('SIGINT', handleSignal);
    try {
      const outcome = await runExecAction(req, {
        version,
        signal: controller.signal,
        emit: emitLine,
      });
      process.exitCode = outcome.exitCode;
    } finally {
      process.off('SIGTERM', handleSignal);
      process.off('SIGINT', handleSignal);
    }
    return;
  }

  if (action === 'quota') {
    const res = await runQuotaAction(req as QuotaRequest, { version });
    emitLine(res);
    return;
  }

  emitLine({
    type: 'error',
    code: 'unsupported-action',
    message: `Unsupported companion adapter action: ${action || '(empty)'}`,
  });
  process.exitCode = 1;
}

main().catch((error) => {
  emitLine({
    type: 'error',
    code: 'adapter-fatal',
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
});
