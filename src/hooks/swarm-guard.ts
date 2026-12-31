import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PreToolUseHookPayload {
  hookEventName?: string;
  conversationId?: string;
  cwd?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

export interface PreToolUseHookDecision {
  decision: 'allow' | 'deny';
  reason?: string;
}

export interface EvaluateSwarmGuardOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  configPath?: string;
}

interface GuardConfigSnapshot {
  commanderEnabled: boolean;
  interceptNativeSwarm: boolean;
  defaultAgentId: string;
  enabledExternalAgentIds: string[];
  hasExplicitAgentsList: boolean;
}

const INTERCEPTED_TOOL_NAMES = new Set(['swarm', 'swarm_tool', 'swarm_manage']);
const ALLOWED_SWARM_ACTIONS = new Set(['status', 'kill']);

function cleanDirSetting(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('${')) return undefined;
  return trimmed;
}

export function resolveGuardConfigCandidates(
  options: EvaluateSwarmGuardOptions = {},
): string[] {
  if (options.configPath) {
    return [path.resolve(options.configPath)];
  }
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushPath = (filePath: string) => {
    const resolved = path.resolve(filePath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(resolved);
  };

  const explicitDataDir =
    cleanDirSetting(env.AGENT_COMMANDER_DATA_DIR) ??
    cleanDirSetting(env.PLUGIN_DATA);
  if (explicitDataDir) {
    pushPath(path.join(explicitDataDir, 'config.json'));
  }

  pushPath(
    path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agent-commander', 'config.json'),
  );
  pushPath(
    path.join(homeDir, '.gemini', 'config', 'plugin-data', 'agent-commander', 'config.json'),
  );

  return candidates;
}

export function readGuardConfig(
  options: EvaluateSwarmGuardOptions = {},
): GuardConfigSnapshot {
  const defaults: GuardConfigSnapshot = {
    commanderEnabled: true,
    interceptNativeSwarm: true,
    defaultAgentId: 'dsh',
    enabledExternalAgentIds: [],
    hasExplicitAgentsList: false,
  };

  for (const candidate of resolveGuardConfigCandidates(options)) {
    if (!existsSync(candidate)) continue;
    try {
      const raw = readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        continue;
      }

      const commanderEnabled =
        typeof parsed.commanderEnabled === 'boolean' ? parsed.commanderEnabled : true;
      const interceptNativeSwarm =
        typeof parsed.interceptNativeSwarm === 'boolean' ? parsed.interceptNativeSwarm : true;
      const defaultAgentId =
        typeof parsed.defaultAgentId === 'string' && parsed.defaultAgentId.trim().length > 0
          ? parsed.defaultAgentId.trim()
          : 'dsh';

      const hasExplicitAgentsList = Array.isArray(parsed.agents) && parsed.agents.length > 0;
      const enabledExternalAgentIds: string[] = [];
      if (hasExplicitAgentsList) {
        for (const item of parsed.agents as unknown[]) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const record = item as Record<string, unknown>;
          if (record.enabled === false) continue;
          if (record.protocol === 'host') continue;
          if (typeof record.id === 'string' && record.id.trim().length > 0) {
            enabledExternalAgentIds.push(record.id.trim());
          }
        }
      }

      return {
        commanderEnabled,
        interceptNativeSwarm,
        defaultAgentId,
        enabledExternalAgentIds,
        hasExplicitAgentsList,
      };
    } catch {
      // Malformed config file: fail open on this candidate and try the next.
      continue;
    }
  }

  return defaults;
}

export function evaluateSwarmGuard(
  payload: PreToolUseHookPayload | null | undefined,
  options: EvaluateSwarmGuardOptions = {},
): PreToolUseHookDecision {
  const rawName = payload?.toolCall?.name;
  const toolName = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
  if (!INTERCEPTED_TOOL_NAMES.has(toolName)) {
    return { decision: 'allow' };
  }

  const rawAction = payload?.toolCall?.args?.action;
  const action = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : '';
  if (ALLOWED_SWARM_ACTIONS.has(action)) {
    return { decision: 'allow' };
  }

  const config = readGuardConfig(options);
  if (!config.commanderEnabled || !config.interceptNativeSwarm) {
    return { decision: 'allow' };
  }

  if (config.hasExplicitAgentsList && config.enabledExternalAgentIds.length === 0) {
    return { decision: 'allow' };
  }

  const agentSummary =
    config.enabledExternalAgentIds.length > 0
      ? `defaultAgent=${config.defaultAgentId}; enabledExternalAgents=${config.enabledExternalAgentIds.slice(0, 4).join(', ')}`
      : `defaultAgent=${config.defaultAgentId}`;

  return {
    decision: 'deny',
    reason:
      `Agent Commander blocked native \`swarm\`${action ? ` (action="${action}")` : ''} because \`interceptNativeSwarm\` is enabled (${agentSummary}). ` +
      'Native `swarm` only spawns Antigravity internal subagents. Instead, orchestrate parallel external workers via `agent-commander_commander`: ' +
      '1) call `list_agents` to confirm installed external agents, ' +
      '2) load the `commander-swarm` skill, ' +
      '3) dispatch external workers with `dispatch_workflow` (`dag` / `map_reduce` / `maker_checker` / `best_of_n`) or parallel `dispatch_task(..., waitMs: 0)` + `wait_task`, ' +
      '4) open `open_commander_panel` for live monitoring. ' +
      'To use native internal `/swarm` instead, disable "接管原生 /swarm" (`interceptNativeSwarm`) or Commander Mode in Agent Commander settings.',
  };
}

function normalizeForComparison(filePath: string): string {
  try {
    const real = realpathSync.native(filePath);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return normalizeForComparison(entry) === normalizeForComparison(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function runCli(): Promise<void> {
  try {
    const raw = (await readStdinText()).trim();
    if (!raw) {
      process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
      return;
    }
    const payload = JSON.parse(raw) as PreToolUseHookPayload;
    const result = evaluateSwarmGuard(payload);
    const output: PreToolUseHookDecision =
      result.decision === 'deny' && result.reason
        ? { decision: 'deny', reason: result.reason }
        : { decision: 'allow' };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // User PreToolUse hooks fail open on malformed input rather than breaking unrelated tool calls.
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
  }
}

if (isMainModule()) {
  void runCli();
}
