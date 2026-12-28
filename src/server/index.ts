import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { HostBridge } from './adapters/host-bridge.js';
import { AdapterRegistry } from './adapters/registry.js';
import { detectHostPlatform } from './config/host-platform.js';
import { ConfigStore, resolveDefaultDataDir } from './config/store.js';
import { createCommanderMcpServer } from './mcp/server.js';
import { TaskManager } from './tasks/manager.js';
import { UsageLedger } from './usage/ledger.js';
import { WorkflowEngine } from './workflows/engine.js';

/**
 * Hosts (notably Antigravity and Qoder) hand MCP servers unexpanded
 * `${VAR}` templates when a plugin variable is not set. Treat those as absent
 * so the resolver can fall back to a host-appropriate directory.
 */
function normalizeArgValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('${')) return undefined;
  return trimmed;
}

function parseArgValue(argv: string[], flagName: string): string | undefined {
  const inlinePrefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith(inlinePrefix)) {
      const value = normalizeArgValue(arg.slice(inlinePrefix.length));
      if (value) return value;
      continue;
    }
    if (arg === flagName) {
      const value = normalizeArgValue(argv[i + 1]);
      if (value) return value;
    }
  }
  return undefined;
}

function parseBooleanFlag(argv: string[], flagName: string): boolean | undefined {
  const inlinePrefix = `${flagName}=`;
  const parseBool = (value: string | undefined): boolean | undefined => {
    const normalized = normalizeArgValue(value)?.toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
    return undefined;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith(inlinePrefix)) {
      const parsed = parseBool(arg.slice(inlinePrefix.length));
      if (parsed !== undefined) return parsed;
      continue;
    }
    if (arg === flagName) {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        const parsed = parseBool(next);
        if (parsed !== undefined) return parsed;
      }
      return true;
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const hostHint = parseArgValue(argv, '--host');
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const hostPlatform = detectHostPlatform({ hostHint, moduleDir });
  const dataDir =
    parseArgValue(argv, '--data-dir') ?? resolveDefaultDataDir({ hostHint, moduleDir });
  const webUiFlag = parseBooleanFlag(argv, '--web-ui');
  const configStore = new ConfigStore(dataDir);
  await configStore.load();

  const hostBridge = new HostBridge();
  const registry = new AdapterRegistry(configStore, undefined, { hostBridge, hostPlatform });
  const usageLedger = new UsageLedger(configStore.dataDir);
  const taskManager = new TaskManager(configStore, registry, usageLedger, { hostBridge });
  await taskManager.load();
  const workflowEngine = new WorkflowEngine(configStore, taskManager);
  await workflowEngine.load();

  const mcpServer = createCommanderMcpServer({
    configStore,
    registry,
    taskManager,
    workflowEngine,
    hostPlatform,
    enableWebPanel: webUiFlag,
    openBrowser: true,
  });

  const transport = new StdioServerTransport();
  let shuttingDown = false;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    workflowEngine.dispose();
    taskManager.dispose();
    await registry.dispose().catch(() => undefined);
    await mcpServer.close().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.stdin.on('close', () => void shutdown());

  await mcpServer.connect(transport);
  process.stderr.write(
    `[agent-commander] MCP server connected (host=${hostPlatform} dataDir=${configStore.dataDir})\n`,
  );

  // Warm up enabled external agents asynchronously after MCP handshake so the
  // first list_agents call avoids full ACP cold-start latency.
  if (configStore.getSettings().commanderEnabled) {
    void registry.listRuntimeInfo({ backgroundProbe: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  process.stderr.write(
    `[agent-commander] Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
