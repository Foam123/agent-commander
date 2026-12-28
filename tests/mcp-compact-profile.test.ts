import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostAdapter } from '../src/server/adapters/host-adapter.js';
import { HostBridge } from '../src/server/adapters/host-bridge.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import {
  COMPACT_MODEL_TOOLS,
  createCommanderMcpServer,
  FULL_MODEL_TOOLS,
  MODEL_DIFF_DEFAULT_MAX_CHARS,
  MODEL_TASK_OUTPUT_STRUCTURED_LIMIT,
  MODEL_TASK_OUTPUT_TEXT_LIMIT,
} from '../src/server/mcp/server.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import { TaskStore } from '../src/server/tasks/task-store.js';
import { UsageLedger } from '../src/server/usage/ledger.js';
import { WorkflowEngine } from '../src/server/workflows/engine.js';
import type { AgentConfig } from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tempDirs: string[] = [];
const managers: TaskManager[] = [];
const engines: WorkflowEngine[] = [];
const servers: McpServer[] = [];
const clients: Client[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function initRepo(): Promise<string> {
  const dir = await makeTempDir('ac-compact-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

class CompactTestAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;
  private readonly cancelResolvers = new Map<string, () => void>();

  constructor(
    config: AgentConfig,
    private readonly installedIds: Set<string>,
  ) {
    this.config = config;
  }

  isConnected(): boolean {
    return this.installedIds.has(this.config.id);
  }

  async probe(): Promise<AdapterProbeResult> {
    const installed = this.installedIds.has(this.config.id);
    return {
      installed,
      connected: installed,
      models: installed ? [{ value: `${this.config.id}-model`, name: 'Model 1' }] : [],
      currentModel: installed ? `${this.config.id}-model` : undefined,
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.counter += 1;
    const sessionId = request.sessionId ?? `ses_${this.config.id}_${this.counter}`;
    callbacks.onSessionCreated?.(sessionId);

    if (request.prompt.includes('HOLD_FOR_CANCEL')) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.cancelResolvers.delete(sessionId);
          resolve();
        }, 10_000);
        this.cancelResolvers.set(sessionId, () => {
          clearTimeout(timer);
          this.cancelResolvers.delete(sessionId);
          resolve();
        });
      });
      return { sessionId, stopReason: 'cancelled', outputText: 'cancelled' };
    }

    if (request.prompt.includes('HUGE_OUTPUT')) {
      await writeFile(path.join(request.cwd, 'summary.ts'), 'export const ok = true;\n', 'utf8');
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: 'X'.repeat(25_000),
        usage: { used: 300, size: 10_000, totalTokens: 300, inputTokens: 100, outputTokens: 200 },
      };
    }

    if (request.prompt.includes('HUGE_DIFF')) {
      const bigBody = Array.from({ length: 500 }, (_v, i) => `export const line_${i} = "${'Z'.repeat(40)}";`).join('\n');
      await writeFile(path.join(request.cwd, 'big.ts'), `${bigBody}\n`, 'utf8');
      await writeFile(path.join(request.cwd, 'small.ts'), 'export const small = 1;\n', 'utf8');
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: 'wrote huge diff',
        usage: { used: 120, size: 10_000, totalTokens: 120, inputTokens: 40, outputTokens: 80 },
      };
    }

    if (request.prompt.includes('WRITE_WF_A')) {
      await writeFile(path.join(request.cwd, 'wf-a.txt'), 'workflow A\n', 'utf8');
    } else if (request.prompt.includes('WRITE_MERGE')) {
      await writeFile(path.join(request.cwd, 'merged.ts'), 'export const merged = 1;\n', 'utf8');
    }

    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `done:${request.prompt}`,
      usage: { used: 50, size: 10_000, totalTokens: 50, inputTokens: 20, outputTokens: 30 },
    };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelResolvers.get(sessionId)?.();
  }
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

interface ToolCallResult {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
}

function getResponseText(result: ToolCallResult): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  return blocks
    .map((block) =>
      block && typeof block === 'object' && 'text' in block && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : '',
    )
    .join('\n');
}

function listModelVisibleToolNames(
  tools: Array<{ name: string; _meta?: unknown }>,
): string[] {
  return tools
    .filter((tool) => {
      const meta = tool._meta as Record<string, unknown> | undefined;
      const uiMeta = meta?.['ui'] as Record<string, unknown> | undefined;
      const visibility = uiMeta?.['visibility'];
      return !(Array.isArray(visibility) && visibility.includes('app'));
    })
    .map((tool) => tool.name);
}

async function createCompactHarness(options?: {
  dataDir?: string;
  installedIds?: string[];
  autoWorktree?: boolean;
  toolProfile?: 'compact' | 'full';
}) {
  const dataDir = options?.dataDir ?? (await makeTempDir('ac-compact-data-'));
  const repoDir = await initRepo();
  const store = new ConfigStore(dataDir);
  await store.load();
  await store.updateSettings({
    autoWorktree: options?.autoWorktree ?? true,
    defaultPermission: 'workspace-write',
    defaultAgentId: 'dsh',
    ...(options?.toolProfile ? { toolProfile: options.toolProfile } : {}),
    scheduling: {
      maxConcurrentTasks: 8,
      perAgentMaxConcurrency: { dsh: 8, 'antigravity-subagent': 8 },
      rpmBackoffEnabled: false,
    },
  });

  const installedIds = new Set(options?.installedIds ?? ['dsh']);
  const bridge = new HostBridge();
  const registry = new AdapterRegistry(
    store,
    (cfg) =>
      cfg.protocol === 'host'
        ? new HostAdapter(cfg, bridge)
        : new CompactTestAdapter(cfg, installedIds),
    { hostBridge: bridge },
  );
  const ledger = new UsageLedger(dataDir);
  await ledger.load();
  const manager = new TaskManager(store, registry, ledger, { hostBridge: bridge });
  await manager.load();
  const engine = new WorkflowEngine(store, manager);
  await engine.load();
  managers.push(manager);
  engines.push(engine);

  const server = createCommanderMcpServer({
    configStore: store,
    registry,
    taskManager: manager,
    workflowEngine: engine,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client(
    { name: 'compact-profile-test-client', version: '0.1.0' },
    { capabilities: {} },
  );
  await client.connect(clientTransport);
  servers.push(server);
  clients.push(client);

  return { dataDir, repoDir, store, registry, ledger, manager, engine, server, client };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (clients.length > 0) {
    await clients.pop()?.close().catch(() => undefined);
  }
  while (servers.length > 0) {
    await servers.pop()?.close().catch(() => undefined);
  }
  while (engines.length > 0) {
    engines.pop()?.dispose();
  }
  while (managers.length > 0) {
    managers.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => undefined,
      );
    }
  }
});

describe('MCP toolProfile switching (compact 10 <-> full 17)', () => {
  it('defaults to compact (10 model-visible tools), blocks disabled legacy tools, and switches live to full (17)', async () => {
    const { client, store } = await createCompactHarness();

    const compactList = await client.listTools();
    const compactNames = listModelVisibleToolNames(compactList.tools);
    expect(compactNames).toHaveLength(10);
    expect([...compactNames].sort()).toEqual([...COMPACT_MODEL_TOOLS].sort());

    // App-only tools remain registered and hidden from model in compact mode
    for (const appTool of ['app_get_state', 'app_get_task_detail', 'app_commander_settings']) {
      const found = compactList.tools.find((t) => t.name === appTool);
      expect(found, `missing app-only tool ${appTool}`).toBeDefined();
      const meta = found?._meta as { ui?: { visibility?: string[] } };
      expect(meta?.ui?.visibility).toEqual(['app']);
    }

    // Legacy tools are rejected while in compact mode
    const legacyCall = (await client.callTool({
      name: 'get_usage_stats',
      arguments: {},
    })) as unknown as ToolCallResult;
    expect(legacyCall.isError).toBe(true);
    expect(getResponseText(legacyCall)).toContain('disabled');

    // Live switch to full profile via app_update_settings
    const switchFull = (await client.callTool({
      name: 'app_update_settings',
      arguments: { toolProfile: 'full' },
    })) as unknown as ToolCallResult;
    expect(switchFull.isError).not.toBe(true);
    expect(store.getSettings().toolProfile).toBe('full');

    const fullList = await client.listTools();
    const fullNames = listModelVisibleToolNames(fullList.tools);
    expect(fullNames).toHaveLength(17);
    expect([...fullNames].sort()).toEqual([...FULL_MODEL_TOOLS].sort());

    // Legacy tool now works, while compact-only manage_task is disabled in full mode
    const usageCall = (await client.callTool({
      name: 'get_usage_stats',
      arguments: { range: 'today' },
    })) as unknown as ToolCallResult;
    expect(usageCall.isError).not.toBe(true);

    const manageTaskDisabled = (await client.callTool({
      name: 'manage_task',
      arguments: { action: 'status' },
    })) as unknown as ToolCallResult;
    expect(manageTaskDisabled.isError).toBe(true);
    expect(getResponseText(manageTaskDisabled)).toContain('disabled');

    // Live switch back to compact restores exact 10 tools
    const switchCompact = (await client.callTool({
      name: 'app_update_settings',
      arguments: { toolProfile: 'compact' },
    })) as unknown as ToolCallResult;
    expect(switchCompact.isError).not.toBe(true);
    const backList = await client.listTools();
    expect([...listModelVisibleToolNames(backList.tools)].sort()).toEqual(
      [...COMPACT_MODEL_TOOLS].sort(),
    );
  });
});

describe('Response budgeting & list_agents consolidation', () => {
  it('filters unavailable/disabled presets by default, reports unavailableCount, and absorbs usage via includeUsage', async () => {
    const { client, repoDir, store } = await createCompactHarness({
      installedIds: ['dsh', 'qoder-cli'],
      autoWorktree: false,
    });
    // Disable qoder-cli so only dsh + antigravity-subagent (host) remain enabled & installed
    const qoder = store.getAgent('qoder-cli')!;
    await store.saveAgent({ ...qoder, enabled: false });
    await store.saveAgentQuota({
      agentId: 'dsh',
      dailyTokenLimit: 1000,
      enforcement: 'warn',
    });

    // Dispatch one task so usage stats are non-zero
    await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'USAGE_SEED', cwd: repoDir, waitMs: 5000 },
    });

    const compactRes = (await client.callTool({
      name: 'list_agents',
      arguments: {},
    })) as unknown as ToolCallResult;
    expect(compactRes.isError).not.toBe(true);
    const compactPayload = compactRes.structuredContent as {
      agents: Array<{ id: string; installed: boolean; enabled: boolean; quotaStatus?: { todayTokens: number } }>;
      unavailableCount: number;
      toolProfile: string;
      usageSummary?: unknown;
    };
    expect(compactPayload.toolProfile).toBe('compact');
    expect(compactPayload.agents.map((a) => a.id).sort()).toEqual([
      'antigravity-subagent',
      'dsh',
    ]);
    expect(compactPayload.agents.every((a) => a.installed && a.enabled)).toBe(true);
    expect(compactPayload.unavailableCount).toBeGreaterThan(35);
    expect(compactPayload.usageSummary).toBeUndefined();
    expect(getResponseText(compactRes)).toContain(
      `unavailableAgents=${compactPayload.unavailableCount}`,
    );

    // includeUnavailable: true returns all 43 presets; includeUsage: true returns usageSummary
    const fullAgentsRes = (await client.callTool({
      name: 'list_agents',
      arguments: {
        includeUnavailable: true,
        includeUsage: true,
        usageRange: 'today',
        agentId: 'dsh',
      },
    })) as unknown as ToolCallResult;
    expect(fullAgentsRes.isError).not.toBe(true);
    const fullPayload = fullAgentsRes.structuredContent as {
      agents: Array<{ id: string }>;
      unavailableCount: number;
      usageSummary?: { range: string; totals: { totalTasks: number; totalTokens: number } };
    };
    expect(fullPayload.agents.length).toBeGreaterThanOrEqual(43);
    expect(fullPayload.unavailableCount).toBe(compactPayload.unavailableCount);
    expect(fullPayload.usageSummary?.range).toBe('today');
    expect(fullPayload.usageSummary?.totals.totalTasks).toBe(1);
    expect(fullPayload.usageSummary?.totals.totalTokens).toBe(50);
    expect(getResponseText(fullAgentsRes)).toContain('Usage (today)');
  });

  it('caps oversized wait_task outputs (single & batch) and degrades to diffStat + panel pointer', async () => {
    const { client, repoDir } = await createCompactHarness({ autoWorktree: true });

    const dispatched = (await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'HUGE_OUTPUT', cwd: repoDir, waitMs: 0 },
    })) as unknown as ToolCallResult;
    const taskId = (dispatched.structuredContent as { taskId: string }).taskId;

    const waited = (await client.callTool({
      name: 'wait_task',
      arguments: { taskId, waitMs: 5000 },
    })) as unknown as ToolCallResult;
    expect(waited.isError).not.toBe(true);
    const waitedText = getResponseText(waited);
    const waitedSc = waited.structuredContent as {
      outputText: string;
      outputTruncated?: boolean;
      outputTotalChars?: number;
      diffStat?: string;
      panelHint?: string;
    };
    expect(waitedSc.outputTruncated).toBe(true);
    expect(waitedSc.outputTotalChars).toBe(25_000);
    expect(waitedSc.outputText.length).toBeLessThan(MODEL_TASK_OUTPUT_STRUCTURED_LIMIT + 250);
    expect(waitedSc.panelHint).toContain('open_commander_panel');
    expect(waitedSc.diffStat).toBeTruthy();
    expect(waitedText.length).toBeLessThan(MODEL_TASK_OUTPUT_TEXT_LIMIT + 1000);
    expect(waitedText).toContain('output truncated');
    expect(waitedText).toContain('open_commander_panel');
    expect(waitedText).toContain('DiffStat:');

    // Batch wait caps per-task outputs proportionally
    const second = (await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'HUGE_OUTPUT', cwd: repoDir, waitMs: 0 },
    })) as unknown as ToolCallResult;
    const secondId = (second.structuredContent as { taskId: string }).taskId;

    const batch = (await client.callTool({
      name: 'wait_task',
      arguments: { taskIds: [taskId, secondId], waitMode: 'all', waitMs: 5000 },
    })) as unknown as ToolCallResult;
    expect(batch.isError).not.toBe(true);
    const batchSc = batch.structuredContent as {
      outputTruncated?: boolean;
      panelHint?: string;
      tasks: Array<{ outputText: string; outputTruncated?: boolean }>;
    };
    expect(batchSc.outputTruncated).toBe(true);
    expect(batchSc.panelHint).toContain('open_commander_panel');
    expect(batchSc.tasks).toHaveLength(2);
    for (const entry of batchSc.tasks) {
      expect(entry.outputTruncated).toBe(true);
      expect(entry.outputText.length).toBeLessThan(6500);
    }
    expect(getResponseText(batch)).toContain('open_commander_panel');
  });

  it('caps oversized diffs in manage_worktree(action="diff") with diffStat + panel pointer and supports file filter', async () => {
    const { client, repoDir } = await createCompactHarness({ autoWorktree: true });

    const dispatched = (await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'HUGE_DIFF', cwd: repoDir, waitMs: 10_000 },
    })) as unknown as ToolCallResult;
    const taskId = (dispatched.structuredContent as { taskId: string }).taskId;

    const diffRes = (await client.callTool({
      name: 'manage_worktree',
      arguments: { action: 'diff', taskId },
    })) as unknown as ToolCallResult;
    expect(diffRes.isError).not.toBe(true);
    const diffSc = diffRes.structuredContent as {
      taskId: string;
      truncated: boolean;
      diffStat: string;
      panelHint?: string;
      diff: { diffPreview: string; changedFiles: Array<{ path: string }>; truncated: boolean };
    };
    expect(diffSc.truncated).toBe(true);
    expect(diffSc.diff.truncated).toBe(true);
    expect(diffSc.diff.diffPreview.length).toBeLessThan(MODEL_DIFF_DEFAULT_MAX_CHARS + 200);
    expect(diffSc.diffStat).toBeTruthy();
    expect(diffSc.panelHint).toContain('open_commander_panel');
    const diffText = getResponseText(diffRes);
    expect(diffText).toContain('Diff truncated');
    expect(diffText).toContain('open_commander_panel');

    // Single-file filter returns concise, non-truncated diff
    const smallDiff = (await client.callTool({
      name: 'manage_worktree',
      arguments: { action: 'diff', taskId, file: 'small.ts' },
    })) as unknown as ToolCallResult;
    expect(smallDiff.isError).not.toBe(true);
    const smallSc = smallDiff.structuredContent as {
      truncated: boolean;
      diff: { diffPreview: string };
    };
    expect(smallSc.truncated).toBe(false);
    expect(smallSc.diff.diffPreview).toContain('export const small = 1;');
  });
});

describe('Consolidated compact tools (manage_task, manage_worktree, manage_workflow)', () => {
  it('handles manage_task actions: status (index-only list + lazy detail), cancel, discard, and complete_host', async () => {
    const { client, repoDir, dataDir } = await createCompactHarness({ autoWorktree: true });

    // 1. Complete a write task, reload to verify Stage A lazy detail integration on manage_task(action="status")
    const doneDispatch = (await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'WRITE_MERGE', cwd: repoDir, waitMs: 10_000 },
    })) as unknown as ToolCallResult;
    const doneTaskId = (doneDispatch.structuredContent as { taskId: string }).taskId;

    const reloaded = await createCompactHarness({ dataDir, autoWorktree: true });
    const spy = vi.spyOn(TaskStore.prototype, 'loadTaskDetail');
    const listStatus = (await reloaded.client.callTool({
      name: 'manage_task',
      arguments: { action: 'status' },
    })) as unknown as ToolCallResult;
    expect(listStatus.isError).not.toBe(true);
    expect(spy).not.toHaveBeenCalled();

    const singleStatus = (await reloaded.client.callTool({
      name: 'manage_task',
      arguments: { action: 'status', taskId: doneTaskId },
    })) as unknown as ToolCallResult;
    expect(singleStatus.isError).not.toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((singleStatus.structuredContent as { outputText: string }).outputText).toContain(
      'WRITE_MERGE',
    );

    // 2. Cancel + discard on the active client
    const slowDispatch = (await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'HOLD_FOR_CANCEL', cwd: repoDir, waitMs: 0 },
    })) as unknown as ToolCallResult;
    const slowTaskId = (slowDispatch.structuredContent as { taskId: string }).taskId;

    const cancelRes = (await client.callTool({
      name: 'manage_task',
      arguments: { action: 'cancel', taskId: slowTaskId },
    })) as unknown as ToolCallResult;
    expect(cancelRes.isError).not.toBe(true);
    expect((cancelRes.structuredContent as { status: string }).status).toBe('cancelled');

    const discardRes = (await client.callTool({
      name: 'manage_task',
      arguments: { action: 'discard', taskId: doneTaskId },
    })) as unknown as ToolCallResult;
    expect(discardRes.isError).not.toBe(true);
    expect((discardRes.structuredContent as { worktreeState?: string }).worktreeState).toBe(
      'discarded',
    );

    // 3. Host handoff text in compact mode points to manage_task(action="complete_host") and completes cleanly
    const hostDispatch = (await client.callTool({
      name: 'dispatch_task',
      arguments: {
        prompt: 'COMPACT_HOST_TASK',
        cwd: repoDir,
        agentId: 'antigravity-subagent',
        isolation: 'none',
        waitMs: 5000,
      },
    })) as unknown as ToolCallResult;
    expect(hostDispatch.isError).not.toBe(true);
    const hostTaskId = (hostDispatch.structuredContent as { taskId: string }).taskId;
    expect(getResponseText(hostDispatch)).toContain(
      `manage_task(action="complete_host", taskId="${hostTaskId}"`,
    );

    const completeHost = (await client.callTool({
      name: 'manage_task',
      arguments: {
        action: 'complete_host',
        taskId: hostTaskId,
        status: 'completed',
        outputText: 'Compact host report',
        subagentConversationId: 'conv_compact_1',
        waitMs: 5000,
      },
    })) as unknown as ToolCallResult;
    expect(completeHost.isError).not.toBe(true);
    const hostSc = completeHost.structuredContent as { status: string; outputText: string };
    expect(hostSc.status).toBe('completed');
    expect(hostSc.outputText).toBe('Compact host report');
  });

  it('merges a single task via manage_worktree(action="merge") and a workflow via manage_workflow(action="merge")', async () => {
    const { client, repoDir } = await createCompactHarness({ autoWorktree: true });

    // Single task merge via manage_worktree
    const taskRes = (await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'WRITE_MERGE', cwd: repoDir, waitMs: 10_000 },
    })) as unknown as ToolCallResult;
    const taskId = (taskRes.structuredContent as { taskId: string }).taskId;

    const mergeTaskRes = (await client.callTool({
      name: 'manage_worktree',
      arguments: { action: 'merge', taskId, strategy: 'apply' },
    })) as unknown as ToolCallResult;
    expect(mergeTaskRes.isError).not.toBe(true);
    expect((mergeTaskRes.structuredContent as { merged: boolean }).merged).toBe(true);
    expect(await readFile(path.join(repoDir, 'merged.ts'), 'utf8')).toBe('export const merged = 1;\n');

    // Workflow merge via manage_workflow(action="merge")
    const wfDispatch = (await client.callTool({
      name: 'dispatch_workflow',
      arguments: {
        pattern: 'dag',
        name: 'Compact Merge WF',
        cwd: repoDir,
        waitMs: 0,
        nodes: [{ nodeId: 'a', promptTemplate: 'WRITE_WF_A', workspaceMode: 'isolated' }],
      },
    })) as unknown as ToolCallResult;
    const workflowId = (wfDispatch.structuredContent as { workflowId: string }).workflowId;

    const wfDone = (await client.callTool({
      name: 'wait_workflow',
      arguments: { workflowId, mode: 'all_done', waitMs: 10_000 },
    })) as unknown as ToolCallResult;
    expect(wfDone.isError).not.toBe(true);
    expect(getResponseText(wfDone)).toContain(
      `manage_workflow(workflowId="${workflowId}", action="merge")`,
    );

    const wfDryRun = (await client.callTool({
      name: 'manage_workflow',
      arguments: { workflowId, action: 'merge', dryRun: true },
    })) as unknown as ToolCallResult;
    expect(wfDryRun.isError).not.toBe(true);
    expect((wfDryRun.structuredContent as { ok: boolean; dryRun: boolean; merged: boolean })).toMatchObject({
      ok: true,
      dryRun: true,
      merged: false,
    });
    expect(existsSync(path.join(repoDir, 'wf-a.txt'))).toBe(false);

    const wfMerged = (await client.callTool({
      name: 'manage_workflow',
      arguments: { workflowId, action: 'merge', dryRun: false, strategy: 'apply' },
    })) as unknown as ToolCallResult;
    expect(wfMerged.isError).not.toBe(true);
    expect((wfMerged.structuredContent as { ok: boolean; merged: boolean })).toMatchObject({
      ok: true,
      merged: true,
    });
    expect(await readFile(path.join(repoDir, 'wf-a.txt'), 'utf8')).toBe('workflow A\n');
  });
});

describe('Distribution rules, skills, and Powertools zero-rule-injection invariants', () => {
  it('keeps plugin/rules/AGENTS.md slim (~15-25 lines) with core delegation, Prompt Cache, and confirmation rules', async () => {
    const agentsMd = await readFile(path.join(rootDir, 'plugin', 'rules', 'AGENTS.md'), 'utf8');
    const lines = agentsMd.trimEnd().split(/\r?\n/);
    expect(lines.length).toBeGreaterThanOrEqual(15);
    expect(lines.length).toBeLessThanOrEqual(25);
    expect(agentsMd.length).toBeLessThan(2500);
    expect(agentsMd).toContain('Prompt Cache');
    expect(agentsMd).toContain('list_agents');
    expect(agentsMd).toContain('Default to external delegation');
    expect(agentsMd).toContain('transient probe timeout');
    expect(agentsMd).toContain('manage_task(action="complete_host")');
    expect(agentsMd).toContain('resolve_approval');
    expect(agentsMd).toContain('SKILL.md');
  });

  it('updates Antigravity and Qoder SKILL.md / commands to compact tools and keeps Qoder without AGENTS.md', async () => {
    const agySkill = await readFile(
      path.join(rootDir, 'plugin', 'skills', 'agent-commander', 'SKILL.md'),
      'utf8',
    );
    const qoderSkill = await readFile(
      path.join(rootDir, 'qoder-plugin', 'skills', 'agent-commander', 'SKILL.md'),
      'utf8',
    );
    const qoderCmd = await readFile(
      path.join(rootDir, 'qoder-plugin', 'commands', 'commander.md'),
      'utf8',
    );

    for (const doc of [agySkill, qoderSkill, qoderCmd]) {
      expect(doc).toContain('manage_task');
      expect(doc).toContain('manage_worktree');
      expect(doc).toContain('manage_workflow');
      expect(doc).toContain('toolProfile');
    }
    expect(existsSync(path.join(rootDir, 'qoder-plugin', 'rules'))).toBe(false);
    expect(existsSync(path.join(rootDir, 'qoder-plugin', 'AGENTS.md'))).toBe(false);
  });

  it('preserves strict zero-rule-injection in powertools-mod/', async () => {
    const entries = (await readdir(path.join(rootDir, 'powertools-mod'))).sort();
    expect(entries).toEqual(['README.md', 'plugin.json', 'subagent-adapter.json']);
    expect(existsSync(path.join(rootDir, 'powertools-mod', 'rules'))).toBe(false);
    expect(existsSync(path.join(rootDir, 'powertools-mod', 'skills'))).toBe(false);
    expect(existsSync(path.join(rootDir, 'powertools-mod', 'AGENTS.md'))).toBe(false);
    expect(existsSync(path.join(rootDir, 'powertools-mod', 'SKILL.md'))).toBe(false);
  });
});
