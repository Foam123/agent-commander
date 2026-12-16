import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import type { TaskManager } from '../src/server/tasks/manager.js';
import { UsageLedger } from '../src/server/usage/ledger.js';
import type {
  DashboardState,
  TaskRecord,
  UsageLedgerEntry,
  UsageTimeRange,
} from '../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-usage-mcp-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeSeedTask(now: number): TaskRecord {
  return {
    taskId: 'tsk_seed',
    agentId: 'dsh',
    agentName: 'DSH',
    permission: 'workspace-write',
    prompt: 'seed',
    requestedCwd: process.cwd(),
    effectiveCwd: process.cwd(),
    isolation: 'none',
    status: 'completed',
    outputText: 'seeded output',
    toolActivities: [],
    pendingApprovals: [],
    createdAt: now - 1000,
    updatedAt: now,
    completedAt: now,
    usage: {
      used: 100,
      size: 1000,
      totalTokens: 100,
      inputTokens: 60,
      outputTokens: 40,
    },
  };
}

describe('Usage & quota MCP tools', () => {
  let client: Client;
  let server: McpServer;
  let configStore: ConfigStore;
  let ledger: UsageLedger;
  let lastDashboardOptions: { usageRange?: UsageTimeRange } | undefined;

  const agentRuntime = {
    id: 'dsh',
    name: 'DSH',
    protocol: 'acp' as const,
    enabled: true,
    builtin: true,
    command: 'dsh',
    args: [],
    installed: true,
    connected: true,
    models: [],
    reasoningOptions: [],
  };

  function buildState(usageRange: UsageTimeRange = 'today'): DashboardState {
    const settings = configStore.getSettings();
    return {
      settings,
      agents: [
        {
          ...agentRuntime,
          quotaStatus: ledger.evaluateAgentQuota('dsh', settings.quotas?.['dsh']),
        },
      ],
      tasks: [],
      pendingApprovals: [],
      usageSummary: ledger.getSummary({
        range: usageRange,
        agents: [{ id: 'dsh', name: 'DSH' }],
        quotas: settings.quotas,
      }),
      serverTime: Date.now(),
    };
  }

  beforeEach(async () => {
    const dataDir = await makeTempDir();
    configStore = new ConfigStore(dataDir);
    await configStore.load();
    await configStore.saveAgentQuota({
      agentId: 'dsh',
      dailyTokenLimit: 100,
      enforcement: 'block',
      pricing: { currency: 'USD', inputPerMillion: 2, outputPerMillion: 4 },
    });
    ledger = new UsageLedger(dataDir);
    await ledger.load();
    const settings = configStore.getSettings();
    await ledger.recordTask(
      makeSeedTask(Date.now()),
      settings.quotas?.['dsh'],
      'cli',
    );
    lastDashboardOptions = undefined;

    const registry = {
      listRuntimeInfo: async () => [agentRuntime],
    } as unknown as AdapterRegistry;
    const taskManager = {
      getDashboardState: async (options?: { usageRange?: UsageTimeRange }) => {
        lastDashboardOptions = options;
        return buildState(options?.usageRange ?? 'today');
      },
      listTasks: () => [],
      listPendingApprovals: () => [],
      getAgentQuotaStatus: (agentId: string) =>
        ledger.evaluateAgentQuota(agentId, configStore.getSettings().quotas?.[agentId]),
      getUsageSummary: (range: UsageTimeRange, agentId?: string) =>
        ledger.getSummary({
          range,
          agents: [{ id: 'dsh', name: 'DSH' }],
          quotas: configStore.getSettings().quotas,
          ...(agentId ? { agentId } : {}),
        }),
      resetUsageLedger: (options?: { agentId?: string; beforeTimestamp?: number }) =>
        ledger.reset(options),
      exportUsageLedger: (format: 'json' | 'csv', range: UsageTimeRange, agentId?: string) =>
        ledger.exportRecords(format, range, agentId),
    } as unknown as TaskManager;

    server = createCommanderMcpServer({ configStore, registry, taskManager });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client(
      { name: 'usage-mcp-test-client', version: '0.1.0' },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('registers get_usage_stats, quota app-only tools, and extended input schemas', async () => {
    const { tools } = await client.listTools();
    const usageStats = tools.find((tool) => tool.name === 'get_usage_stats');
    expect(usageStats).toBeDefined();
    expect(usageStats?.annotations?.readOnlyHint).toBe(true);

    for (const name of [
      'app_save_agent_quota',
      'app_delete_agent_quota',
      'app_reset_usage_ledger',
      'app_export_usage_ledger',
    ]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, `missing tool ${name}`).toBeDefined();
      const meta = tool?._meta as unknown as Record<string, unknown>;
      const uiMeta = meta['ui'] as Record<string, unknown>;
      expect(uiMeta['visibility']).toEqual(['app']);
    }

    const dispatchTool = tools.find((tool) => tool.name === 'dispatch_task');
    const dispatchSchema = dispatchTool?.inputSchema as unknown as {
      properties?: Record<string, unknown>;
    };
    expect(dispatchSchema.properties?.['ignoreQuota']).toBeDefined();

    const panelTool = tools.find((tool) => tool.name === 'open_commander_panel');
    const panelSchema = panelTool?.inputSchema as unknown as {
      properties?: Record<string, { enum?: string[] }>;
    };
    expect(panelSchema.properties?.['tab']?.enum).toEqual(['workers', 'agents', 'usage']);
    expect(panelSchema.properties?.['usageRange']).toBeDefined();

    const appStateTool = tools.find((tool) => tool.name === 'app_get_state');
    const appStateSchema = appStateTool?.inputSchema as unknown as {
      properties?: Record<string, unknown>;
    };
    expect(appStateSchema.properties?.['usageRange']).toBeDefined();
  });

  it('returns usage stats and surfaces quota status in list_agents', async () => {
    const statsResult = await client.callTool({
      name: 'get_usage_stats',
      arguments: { range: 'today' },
    });
    expect(statsResult.isError).not.toBe(true);
    const stats = statsResult.structuredContent as unknown as {
      range: string;
      totals: { totalTasks: number; totalTokens: number };
      byAgent: Array<{ agentId: string; quotaStatus: { blocked: boolean; level: string } }>;
    };
    expect(stats.range).toBe('today');
    expect(stats.totals.totalTasks).toBe(1);
    expect(stats.totals.totalTokens).toBe(100);
    expect(stats.byAgent[0]?.quotaStatus.blocked).toBe(true);
    const statsText = JSON.stringify(statsResult.content);
    expect(statsText).toContain('Usage (today)');
    expect(statsText).toContain('[QUOTA BLOCKED]');

    const agentsResult = await client.callTool({ name: 'list_agents', arguments: {} });
    const agentsPayload = agentsResult.structuredContent as unknown as {
      agents: Array<{ id: string; quotaStatus?: { blocked: boolean; todayTokens: number } }>;
    };
    expect(agentsPayload.agents[0]?.quotaStatus?.blocked).toBe(true);
    expect(agentsPayload.agents[0]?.quotaStatus?.todayTokens).toBe(100);
    const agentsText = JSON.stringify(agentsResult.content);
    expect(agentsText).toContain('todayTokens=100');
    expect(agentsText).toContain('[QUOTA BLOCKED]');
    expect(agentsText).toContain('Daily token limit exceeded');

    // Warning (non-blocking) enforcement shows [QUOTA WARNING] instead.
    await configStore.saveAgentQuota({
      agentId: 'dsh',
      dailyTokenLimit: 100,
      enforcement: 'warn',
    });
    const warningResult = await client.callTool({ name: 'list_agents', arguments: {} });
    const warningText = JSON.stringify(warningResult.content);
    expect(warningText).toContain('[QUOTA WARNING]');
    expect(warningText).not.toContain('[QUOTA BLOCKED]');
  });

  it('saves/deletes quotas and forwards usageRange in dashboard state tools', async () => {
    const saveResult = await client.callTool({
      name: 'app_save_agent_quota',
      arguments: {
        agentId: 'dsh',
        usageRange: '7d',
        dailyTokenLimit: 5000,
        monthlyTokenLimit: 50000,
        rpmLimit: 60,
        tpmLimit: 50000,
        warnThresholdPct: 90,
        enforcement: 'warn',
        pricing: { currency: 'EUR', inputPerMillion: 1, outputPerMillion: 2 },
      },
    });
    expect(saveResult.isError).not.toBe(true);
    const saveState = saveResult.structuredContent as unknown as {
      usageSummary?: { range: string };
    };
    expect(saveState.usageSummary?.range).toBe('7d');
    const saved = configStore.getSettings().quotas?.['dsh'];
    expect(saved).toMatchObject({
      agentId: 'dsh',
      dailyTokenLimit: 5000,
      monthlyTokenLimit: 50000,
      rpmLimit: 60,
      tpmLimit: 50000,
      warnThresholdPct: 90,
      enforcement: 'warn',
      pricing: { currency: 'EUR', inputPerMillion: 1, outputPerMillion: 2 },
    });

    const stateResult = await client.callTool({
      name: 'app_get_state',
      arguments: { usageRange: '7d' },
    });
    expect(stateResult.isError).not.toBe(true);
    expect(lastDashboardOptions?.usageRange).toBe('7d');
    const state = stateResult.structuredContent as unknown as {
      usageSummary?: { range: string };
    };
    expect(state.usageSummary?.range).toBe('7d');

    const panelResult = await client.callTool({
      name: 'open_commander_panel',
      arguments: { tab: 'usage', usageRange: '30d' },
    });
    expect(panelResult.isError).not.toBe(true);
    expect(lastDashboardOptions?.usageRange).toBe('30d');
    const panel = panelResult.structuredContent as unknown as {
      initialTab: string;
      usageSummary?: { range: string };
    };
    expect(panel.initialTab).toBe('usage');
    expect(panel.usageSummary?.range).toBe('30d');

    const deleteResult = await client.callTool({
      name: 'app_delete_agent_quota',
      arguments: { agentId: 'dsh' },
    });
    expect(deleteResult.isError).not.toBe(true);
    expect(configStore.getSettings().quotas?.['dsh']).toBeUndefined();
  });

  it('exports and resets the usage ledger through app-only tools', async () => {
    const csvResult = await client.callTool({
      name: 'app_export_usage_ledger',
      arguments: { format: 'csv', range: 'all' },
    });
    expect(csvResult.isError).not.toBe(true);
    const csvStructured = csvResult.structuredContent as unknown as {
      format: string;
      range: string;
      content: string;
    };
    expect(csvStructured.format).toBe('csv');
    expect(csvStructured.range).toBe('all');
    expect(csvStructured.content).toContain('id,taskId,sessionId,agentId,agentName');
    expect(JSON.stringify(csvResult.content)).toContain('tsk_seed');

    const jsonResult = await client.callTool({
      name: 'app_export_usage_ledger',
      arguments: { format: 'json', range: 'today' },
    });
    const jsonStructured = jsonResult.structuredContent as unknown as { content: string };
    const parsed = JSON.parse(jsonStructured.content) as UsageLedgerEntry[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.taskId).toBe('tsk_seed');

    const resetResult = await client.callTool({
      name: 'app_reset_usage_ledger',
      arguments: { agentId: 'dsh' },
    });
    expect(resetResult.isError).not.toBe(true);
    const resetStructured = resetResult.structuredContent as unknown as {
      removed: number;
      remaining: number;
      state: { usageSummary?: { totals: { totalTasks: number } } };
    };
    expect(resetStructured.removed).toBe(1);
    expect(resetStructured.remaining).toBe(0);
    expect(resetStructured.state.usageSummary?.totals.totalTasks).toBe(0);
    expect(ledger.getEntries()).toEqual([]);
  });
});
