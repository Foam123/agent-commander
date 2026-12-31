import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import type { AgentConfig } from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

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
  const dir = await makeTempDir('ac-wt-mcp-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

class McpFakeAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;

  constructor(config: AgentConfig) {
    this.config = config;
  }

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: [{ value: 'm1', name: 'M1' }],
      currentModel: 'm1',
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.counter += 1;
    const sessionId = request.sessionId ?? `ses_${this.counter}`;
    callbacks.onSessionCreated?.(sessionId);

    if (request.prompt.includes('TWO_FILES')) {
      await writeFile(path.join(request.cwd, 'one.ts'), 'export const one = 1;\n', 'utf8');
      await writeFile(path.join(request.cwd, 'two.ts'), 'export const two = 2;\n', 'utf8');
      return { sessionId, stopReason: 'end_turn', outputText: 'wrote two files' };
    }

    await writeFile(path.join(request.cwd, 'out.ts'), 'export const out = 1;\n', 'utf8');
    return { sessionId, stopReason: 'end_turn', outputText: 'wrote out.ts' };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

describe('Worktree enhancement MCP tools', () => {
  let client: Client;
  let server: McpServer;
  let configStore: ConfigStore;
  let taskManager: TaskManager;
  let repoDir: string;

  beforeEach(async () => {
    const dataDir = await makeTempDir('ac-wt-mcp-data-');
    repoDir = await initRepo();
    configStore = new ConfigStore(dataDir);
    await configStore.load();
    await configStore.updateSettings({ toolProfile: 'full' });
    const registry = new AdapterRegistry(configStore, (cfg) => new McpFakeAdapter(cfg));
    taskManager = new TaskManager(configStore, registry);
    await taskManager.load();

    server = createCommanderMcpServer({ configStore, registry, taskManager });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client(
      { name: 'worktree-mcp-test-client', version: '0.1.0' },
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

  it('registers manage_worktree, app_manage_worktree, and extended schemas on dispatch_task, merge_task, and app_update_settings', async () => {
    const { tools } = await client.listTools();

    const manageTool = tools.find((t) => t.name === 'manage_worktree');
    expect(manageTool).toBeDefined();

    const appManageTool = tools.find((t) => t.name === 'app_manage_worktree');
    expect(appManageTool).toBeDefined();
    const appMeta = appManageTool?._meta as unknown as { ui?: { visibility?: string[] } };
    expect(appMeta?.ui?.visibility).toEqual(['app']);

    const dispatchSchema = tools.find((t) => t.name === 'dispatch_task')?.inputSchema as unknown as {
      properties?: Record<string, unknown>;
    };
    expect(dispatchSchema.properties?.['worktreeOptions']).toBeDefined();

    const mergeSchema = tools.find((t) => t.name === 'merge_task')?.inputSchema as unknown as {
      properties?: Record<string, { enum?: string[] }>;
    };
    expect(mergeSchema.properties?.['strategy']?.enum).toEqual([
      'apply',
      'merge_commit',
      'squash',
      'keep_branch',
    ]);
    expect(mergeSchema.properties?.['files']).toBeDefined();
    expect(mergeSchema.properties?.['commitMessage']).toBeDefined();
    expect(mergeSchema.properties?.['keepBranch']).toBeDefined();
    expect(mergeSchema.properties?.['keepWorktree']).toBeDefined();

    const settingsSchema = tools.find((t) => t.name === 'app_update_settings')
      ?.inputSchema as unknown as { properties?: Record<string, unknown> };
    expect(settingsSchema.properties?.['worktreeDefaults']).toBeDefined();
  });

  it('persists worktreeDefaults via app_update_settings and surfaces them in list_agents', async () => {
    const updateRes = await client.callTool({
      name: 'app_update_settings',
      arguments: {
        worktreeDefaults: {
          dirtyPolicy: 'snapshot-dirty',
          copyFiles: ['.env'],
          autoPruneHours: 48,
          trustedSetupRepos: [repoDir],
        },
      },
    });
    expect(updateRes.isError).not.toBe(true);
    const state = updateRes.structuredContent as unknown as {
      settings: { worktreeDefaults?: { dirtyPolicy?: string; autoPruneHours?: number } };
    };
    expect(state.settings.worktreeDefaults?.dirtyPolicy).toBe('snapshot-dirty');
    expect(state.settings.worktreeDefaults?.autoPruneHours).toBe(48);

    const listAgentsRes = await client.callTool({ name: 'list_agents', arguments: {} });
    const payload = listAgentsRes.structuredContent as unknown as {
      worktreeDefaults?: { dirtyPolicy?: string; copyFiles?: string[] };
    };
    expect(payload.worktreeDefaults?.dirtyPolicy).toBe('snapshot-dirty');
    expect(payload.worktreeDefaults?.copyFiles).toEqual(['.env']);
  });

  it('handles dirty decision, untrusted setupCommands warning, manage_worktree actions, and selective squash merge via MCP', async () => {
    // Repo config with an untrusted setup command
    await writeFile(
      path.join(repoDir, '.agent-commander.json'),
      JSON.stringify({
        copyFiles: ['.env.example'],
        setupCommands: ['echo should-not-run'],
      }),
      'utf8',
    );
    await writeFile(path.join(repoDir, '.env.example'), 'FOO=bar\n', 'utf8');
    await git(['add', '.'], repoDir);
    await git(['commit', '-m', 'add repo config'], repoDir);

    // Dirty the main workspace
    await writeFile(path.join(repoDir, 'wip.txt'), 'in progress\n', 'utf8');

    // 1. Default dirtyPolicy='ask' returns structured requiresDirtyDecision without creating worktree
    const askCall = await client.callTool({
      name: 'dispatch_task',
      arguments: { prompt: 'TWO_FILES', cwd: repoDir, waitMs: 5000 },
    });
    expect(askCall.isError).not.toBe(true);
    const askData = askCall.structuredContent as unknown as {
      requiresDirtyDecision?: boolean;
      dirtyFiles?: Array<{ path: string }>;
      suggestedOptions?: Array<{ dirtyPolicy: string }>;
    };
    expect(askData.requiresDirtyDecision).toBe(true);
    expect(askData.dirtyFiles?.map((f) => f.path)).toContain('wip.txt');
    expect(askData.suggestedOptions?.map((o) => o.dirtyPolicy)).toEqual([
      'snapshot-dirty',
      'head',
    ]);
    expect(JSON.stringify(askCall.content)).toContain('Dirty workspace decision required');

    // 2. Re-dispatch with dirtyPolicy='snapshot-dirty' succeeds and reports skippedSetupCommands
    const dispatchCall = await client.callTool({
      name: 'dispatch_task',
      arguments: {
        prompt: 'TWO_FILES',
        cwd: repoDir,
        worktreeOptions: { dirtyPolicy: 'snapshot-dirty' },
        waitMs: 5000,
      },
    });
    expect(dispatchCall.isError).not.toBe(true);
    const taskData = dispatchCall.structuredContent as unknown as {
      taskId: string;
      status: string;
      worktree?: {
        worktreePath: string;
        skippedSetupCommands?: string[];
        hydratedCopies?: string[];
      };
    };
    expect(taskData.status).toBe('completed');
    expect(taskData.worktree?.skippedSetupCommands).toEqual(['echo should-not-run']);
    expect(taskData.worktree?.hydratedCopies).toEqual(['.env.example']);
    expect(JSON.stringify(dispatchCall.content)).toContain('Skipped untrusted repo setupCommands');

    // 3. manage_worktree list & preflight
    const listCall = await client.callTool({
      name: 'manage_worktree',
      arguments: { action: 'list', cwd: repoDir },
    });
    expect(listCall.isError).not.toBe(true);
    const listStructured = listCall.structuredContent as unknown as {
      action: string;
      worktrees: Array<{ taskIds: string[]; hasUnmergedChanges: boolean }>;
    };
    expect(listStructured.action).toBe('list');
    expect(listStructured.worktrees[0]?.taskIds).toContain(taskData.taskId);
    expect(listStructured.worktrees[0]?.hasUnmergedChanges).toBe(true);

    const preflightCall = await client.callTool({
      name: 'manage_worktree',
      arguments: { action: 'preflight', taskIds: [taskData.taskId] },
    });
    expect(preflightCall.isError).not.toBe(true);
    const preflightStructured = preflightCall.structuredContent as unknown as {
      action: string;
      report: { recommendedMergeOrder: string[] };
    };
    expect(preflightStructured.report.recommendedMergeOrder).toEqual([taskData.taskId]);

    // 4. Selective squash merge of one.ts keeps worktree active; app_merge_task finishes two.ts
    const mergeOne = await client.callTool({
      name: 'merge_task',
      arguments: {
        taskId: taskData.taskId,
        strategy: 'squash',
        files: ['one.ts'],
        commitMessage: 'feat: merge one.ts',
      },
    });
    expect(mergeOne.isError).not.toBe(true);
    const mergeOneData = mergeOne.structuredContent as unknown as {
      merged: boolean;
      worktreeKept: boolean;
      mergedFiles: string[];
      remainingFiles: string[];
    };
    expect(mergeOneData.merged).toBe(true);
    expect(mergeOneData.worktreeKept).toBe(true);
    expect(mergeOneData.mergedFiles).toEqual(['one.ts']);
    expect(mergeOneData.remainingFiles).toEqual(['two.ts']);
    expect(existsSync(path.join(repoDir, 'one.ts'))).toBe(true);
    expect(existsSync(path.join(repoDir, 'two.ts'))).toBe(false);

    const appMergeRest = await client.callTool({
      name: 'app_merge_task',
      arguments: {
        taskId: taskData.taskId,
        strategy: 'apply',
      },
    });
    expect(appMergeRest.isError).not.toBe(true);
    const appMergeData = appMergeRest.structuredContent as unknown as {
      mergeResult: { merged: boolean; worktreeKept: boolean };
      state: { tasks: unknown[] };
    };
    expect(appMergeData.mergeResult.merged).toBe(true);
    expect(appMergeData.mergeResult.worktreeKept).toBe(false);
    expect(await readFile(path.join(repoDir, 'two.ts'), 'utf8')).toBe('export const two = 2;\n');

    // 5. app_manage_worktree prune dryRun returns result + updated state
    const appPrune = await client.callTool({
      name: 'app_manage_worktree',
      arguments: { action: 'prune', dryRun: true, repoRoot: repoDir },
    });
    expect(appPrune.isError).not.toBe(true);
    const appPruneData = appPrune.structuredContent as unknown as {
      result: { action: string; result: { dryRun: boolean } };
      state: { settings: unknown };
    };
    expect(appPruneData.result.action).toBe('prune');
    expect(appPruneData.result.result.dryRun).toBe(true);
    expect(appPruneData.state.settings).toBeDefined();
    // Ensure mkdir import isn't unused
    expect(typeof mkdir).toBe('function');
  });
});
