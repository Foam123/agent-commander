import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { WorkflowEngine } from '../src/server/workflows/engine.js';
import type {
  AgentConfig,
  DashboardState,
  TaskRecord,
  WorkflowRecord,
} from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const managers: TaskManager[] = [];
const engines: WorkflowEngine[] = [];
const servers: McpServer[] = [];
const clients: Client[] = [];

const MODEL_VISIBLE_TOOLS = [
  'list_agents',
  'get_usage_stats',
  'dispatch_task',
  'wait_task',
  'get_task_status',
  'cancel_task',
  'complete_host_task',
  'resolve_approval',
  'inspect_task_diff',
  'merge_task',
  'discard_task',
  'manage_worktree',
  'open_commander_panel',
  'dispatch_workflow',
  'wait_workflow',
  'manage_workflow',
  'merge_workflow',
];

const TEST_USAGE = {
  used: 20,
  size: 1000,
  totalTokens: 20,
  inputTokens: 10,
  outputTokens: 10,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  const dir = await makeTempDir('ac-history-delete-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

interface SharedTestState {
  requests: Array<{ prompt: string; cwd: string }>;
}

class MockAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;

  constructor(
    config: AgentConfig,
    private readonly state: SharedTestState,
  ) {
    this.config = config;
  }

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.counter += 1;
    const sessionId =
      request.sessionId ?? `ses_${this.config.id}_${this.counter}_${this.state.requests.length + 1}`;
    callbacks.onSessionCreated?.(sessionId);
    this.state.requests.push({ prompt: request.prompt, cwd: request.cwd });
    const prompt = request.prompt;

    const sleepMatch = /SLEEP_(\d+)/.exec(prompt);
    if (sleepMatch) {
      await sleep(Number(sleepMatch[1]));
    }

    if (prompt.includes('FAIL_TURN')) {
      throw new Error('mock adapter failure');
    }

    if (prompt.includes('APPROVAL_TURN')) {
      const ac = new AbortController();
      callbacks.onToolCall?.({
        callId: 'call_perm',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'git push origin main' },
        startedAt: Date.now(),
      });
      const decision = await callbacks.onPermissionRequest(
        {
          sessionId,
          toolCallId: 'call_perm',
          toolName: 'bash',
          rawInput: { command: 'git push origin main' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
          ],
        },
        ac.signal,
      );
      callbacks.onToolResult?.('call_perm', decision === 'allow' ? 'completed' : 'failed');
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: `decision:${decision}`,
        usage: { ...TEST_USAGE },
      };
    }

    if (prompt.includes('WRITE_SHARED_A')) {
      await writeFile(path.join(request.cwd, 'shared.txt'), 'from A\n', 'utf8');
    } else if (prompt.includes('WRITE_SHARED_B')) {
      await writeFile(path.join(request.cwd, 'shared.txt'), 'from B\n', 'utf8');
    } else {
      const writeMatch = /WRITE_([A-Za-z0-9_]+)/.exec(prompt);
      if (writeMatch?.[1]) {
        const name = writeMatch[1].toLowerCase();
        await writeFile(path.join(request.cwd, `${name}.txt`), `content ${name}\n`, 'utf8');
      }
    }

    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `done:${prompt}`,
      usage: { ...TEST_USAGE },
    };
  }

  async cancel(): Promise<void> {}

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {}
}

async function createHarness() {
  const dataDir = await makeTempDir('ac-history-delete-data-');
  const repoDir = await initRepo();
  const store = new ConfigStore(dataDir);
  await store.load();
  await store.updateSettings({
    autoWorktree: false,
    defaultPermission: 'workspace-write',
    defaultAgentId: 'dsh',
    scheduling: {
      maxConcurrentTasks: 8,
      perAgentMaxConcurrency: { dsh: 8 },
      rpmBackoffEnabled: false,
    },
  });
  const state: SharedTestState = { requests: [] };
  const registry = new AdapterRegistry(store, (cfg) => new MockAdapter(cfg, state));
  const manager = new TaskManager(store, registry);
  await manager.load();
  const engine = new WorkflowEngine(store, manager);
  await engine.load();
  managers.push(manager);
  engines.push(engine);
  return { dataDir, repoDir, store, registry, manager, engine, state };
}

async function reloadHarness(dataDir: string) {
  const store = new ConfigStore(dataDir);
  await store.load();
  const state: SharedTestState = { requests: [] };
  const registry = new AdapterRegistry(store, (cfg) => new MockAdapter(cfg, state));
  const manager = new TaskManager(store, registry);
  await manager.load();
  const engine = new WorkflowEngine(store, manager);
  await engine.load();
  managers.push(manager);
  engines.push(engine);
  return { store, registry, manager, engine };
}

async function createMcpHarness() {
  const harness = await createHarness();
  const server = createCommanderMcpServer({
    configStore: harness.store,
    registry: harness.registry,
    taskManager: harness.manager,
    workflowEngine: harness.engine,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client(
    { name: 'history-delete-test-client', version: '0.1.0' },
    { capabilities: {} },
  );
  await client.connect(clientTransport);
  clients.push(client);
  servers.push(server);
  return { ...harness, server, client };
}

interface ToolResponse {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
}

function responseText(result: ToolResponse): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  return blocks
    .map((block) => {
      if (block && typeof block === 'object' && 'text' in block) {
        const text = (block as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      }
      return '';
    })
    .join('\n');
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResponse & { text: string; structured: Record<string, unknown> }> {
  const raw = (await client.callTool({ name, arguments: args })) as unknown as ToolResponse;
  expect(raw.isError, `${name} returned an error: ${responseText(raw)}`).not.toBe(true);
  return {
    ...raw,
    text: responseText(raw),
    structured: (raw.structuredContent ?? {}) as Record<string, unknown>,
  };
}

function completedTaskIds(workflow: WorkflowRecord): string[] {
  const ids = new Set<string>();
  for (const node of workflow.nodes) {
    if (node.taskId) ids.add(node.taskId);
    for (const taskId of node.attemptTaskIds) ids.add(taskId);
  }
  return [...ids];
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
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined);
    }
  }
});

describe('TaskManager history deletion', () => {
  it('deletes single tasks with active rejection, worktree protection, and intact usage ledger', async () => {
    const { repoDir, manager } = await createHarness();

    await expect(manager.deleteTask('tsk_missing')).rejects.toThrow(
      'Unknown taskId: tsk_missing',
    );

    const running = await manager.dispatchTask({
      prompt: 'SLEEP_400_RUNNING_TASK',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 0,
    });
    expect(['queued', 'running']).toContain(running.status);
    await expect(manager.deleteTask(running.taskId)).rejects.toThrow(/Cannot delete active task/);
    expect(manager.getTask(running.taskId)).toBeDefined();
    const runningDone = await manager.waitTask(running.taskId, 5000);
    expect(runningDone.status).toBe('completed');

    const waiting = await manager.dispatchTask({
      prompt: 'APPROVAL_TURN',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 5000,
    });
    expect(waiting.status).toBe('waiting_approval');
    await expect(manager.deleteTask(waiting.taskId)).rejects.toThrow(/Cannot delete active task/);
    const approvalId = waiting.pendingApprovals[0]!.approvalId;
    await manager.resolveApproval(approvalId, 'allow');
    const waitingDone = await manager.waitTask(waiting.taskId, 5000);
    expect(waitingDone.status).toBe('completed');

    const worktreeTask = await manager.dispatchTask({
      prompt: 'WRITE_SINGLE_WT',
      cwd: repoDir,
      isolation: 'worktree',
      waitMs: 10000,
    });
    expect(worktreeTask.status).toBe('completed');
    expect(worktreeTask.worktreeState).toBe('active');
    expect(worktreeTask.worktree?.worktreePath).toBeTruthy();
    const worktreePath = worktreeTask.worktree!.worktreePath;
    expect(existsSync(worktreePath)).toBe(true);

    const plainTask = await manager.dispatchTask({
      prompt: 'PLAIN_SINGLE_TASK',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10000,
    });
    expect(plainTask.status).toBe('completed');

    const ledgerBefore = manager.usageLedger.getEntries();
    expect(ledgerBefore.some((entry) => entry.taskId === worktreeTask.taskId)).toBe(true);
    expect(ledgerBefore.some((entry) => entry.taskId === plainTask.taskId)).toBe(true);
    const ledgerSnapshot = JSON.stringify(ledgerBefore);

    const protectionError = await manager.deleteTask(worktreeTask.taskId).catch((error) => error);
    expect(protectionError).toBeInstanceOf(Error);
    expect((protectionError as Error).message).toContain('active/unmerged worktree');
    expect((protectionError as Error).message).toContain('discardWorktree: true');
    expect(manager.getTask(worktreeTask.taskId)).toBeDefined();
    expect(existsSync(worktreePath)).toBe(true);

    const deletedWorktree = await manager.deleteTask(worktreeTask.taskId, {
      discardWorktree: true,
    });
    expect(deletedWorktree).toEqual({
      deleted: true,
      taskId: worktreeTask.taskId,
      worktreeDiscarded: true,
    });
    expect(manager.getTask(worktreeTask.taskId)).toBeUndefined();
    expect(existsSync(worktreePath)).toBe(false);

    const deletedPlain = await manager.deleteTask(plainTask.taskId);
    expect(deletedPlain).toEqual({
      deleted: true,
      taskId: plainTask.taskId,
      worktreeDiscarded: false,
    });
    expect(manager.getTask(plainTask.taskId)).toBeUndefined();

    // Usage accounting must stay intact after deleting task history.
    expect(JSON.stringify(manager.usageLedger.getEntries())).toBe(ledgerSnapshot);
  }, 30_000);

  it('clears task history with status filtering, worktree protection, workflow exclusion, and reload persistence', async () => {
    const { dataDir, repoDir, manager } = await createHarness();

    const worktreeTask = await manager.dispatchTask({
      prompt: 'WRITE_CLEAR_WT',
      cwd: repoDir,
      isolation: 'worktree',
      waitMs: 10000,
    });
    expect(worktreeTask.status).toBe('completed');
    expect(worktreeTask.worktreeState).toBe('active');
    const worktreePath = worktreeTask.worktree!.worktreePath;
    expect(existsSync(worktreePath)).toBe(true);

    const plainTask = await manager.dispatchTask({
      prompt: 'PLAIN_CLEAR_TASK',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10000,
    });
    expect(plainTask.status).toBe('completed');

    const failedTask = await manager.dispatchTask({
      prompt: 'FAIL_TURN',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10000,
    });
    expect(failedTask.status).toBe('failed');

    const workflowTask = await manager.dispatchTask({
      prompt: 'WORKFLOW_CHILD_TASK',
      cwd: repoDir,
      isolation: 'none',
      workflowId: 'wf_manual',
      nodeId: 'child',
      waitMs: 10000,
    });
    expect(workflowTask.status).toBe('completed');

    const runningTask = await manager.dispatchTask({
      prompt: 'SLEEP_300_CLEAR_RUNNING',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 0,
    });
    expect(['queued', 'running']).toContain(runningTask.status);

    const ledgerBefore = manager.usageLedger.getEntries();

    // Status filtering: only failed tasks are removed, and active tasks/linked tasks are untouched.
    const failedOnly = await manager.clearTaskHistory({ statuses: ['failed'] });
    expect(failedOnly.removed).toBe(1);
    expect(failedOnly.skipped).toBe(0);
    expect(failedOnly.removedTaskIds).toEqual([failedTask.taskId]);
    expect(failedOnly.skippedTaskIds).toEqual([]);
    expect(manager.getTask(failedTask.taskId)).toBeUndefined();
    expect(manager.getTask(worktreeTask.taskId)).toBeDefined();
    expect(manager.getTask(plainTask.taskId)).toBeDefined();
    expect(manager.getTask(workflowTask.taskId)).toBeDefined();
    expect(manager.getTask(runningTask.taskId)).toBeDefined();
    expect(failedOnly.remaining).toBe(manager.listTasks().length);

    // Exclude workflow tasks and protect active worktrees without discardWorktrees.
    const completedPartial = await manager.clearTaskHistory({
      statuses: ['completed'],
      excludeWorkflowTasks: true,
      discardWorktrees: false,
    });
    expect(completedPartial.removed).toBe(1);
    expect(completedPartial.skipped).toBe(1);
    expect(completedPartial.removedTaskIds).toEqual([plainTask.taskId]);
    expect(completedPartial.skippedTaskIds).toEqual([worktreeTask.taskId]);
    expect(completedPartial.remaining).toBe(3);
    expect(manager.getTask(plainTask.taskId)).toBeUndefined();
    expect(manager.getTask(worktreeTask.taskId)).toBeDefined();
    expect(manager.getTask(workflowTask.taskId)).toBeDefined();
    expect(manager.getTask(runningTask.taskId)).toBeDefined();

    // Discarding worktrees removes protected terminal tasks while active tasks stay.
    const discarded = await manager.clearTaskHistory({
      statuses: ['completed', 'failed', 'cancelled'],
      discardWorktrees: true,
    });
    expect(discarded.removed).toBe(2);
    expect(discarded.skipped).toBe(0);
    expect([...discarded.removedTaskIds].sort()).toEqual(
      [worktreeTask.taskId, workflowTask.taskId].sort(),
    );
    expect(discarded.skippedTaskIds).toEqual([]);
    expect(discarded.remaining).toBe(1);
    expect(manager.getTask(worktreeTask.taskId)).toBeUndefined();
    expect(manager.getTask(workflowTask.taskId)).toBeUndefined();
    expect(manager.getTask(runningTask.taskId)).toBeDefined();
    expect(existsSync(worktreePath)).toBe(false);

    const runningDone = await manager.waitTask(runningTask.taskId, 5000);
    expect(runningDone.status).toBe('completed');

    // Every ledger entry that existed before clearing must still be present and unchanged.
    const ledgerAfter = manager.usageLedger.getEntries();
    for (const entry of ledgerBefore) {
      const match = ledgerAfter.find((candidate) => candidate.id === entry.id);
      expect(match).toBeDefined();
      expect(match).toEqual(entry);
    }
    expect(ledgerAfter.some((entry) => entry.taskId === worktreeTask.taskId)).toBe(true);
    expect(ledgerAfter.some((entry) => entry.taskId === plainTask.taskId)).toBe(true);

    const reloaded = await reloadHarness(dataDir);
    const reloadedIds = reloaded.manager.listTasks().map((task) => task.taskId);
    expect(reloadedIds).toEqual([runningTask.taskId]);
    expect(reloaded.manager.getTask(worktreeTask.taskId)).toBeUndefined();
    expect(reloaded.manager.getTask(plainTask.taskId)).toBeUndefined();
    expect(reloaded.manager.getTask(workflowTask.taskId)).toBeUndefined();
    expect(reloaded.manager.usageLedger.getEntries().some((entry) => entry.taskId === worktreeTask.taskId)).toBe(
      true,
    );
  }, 30_000);
});

describe('WorkflowEngine history deletion', () => {
  it('rejects active/paused/unknown workflows and cascade-deletes child tasks', async () => {
    const { repoDir, manager, engine } = await createHarness();

    await expect(engine.deleteWorkflow('wf_missing')).rejects.toThrow(
      'Unknown workflowId: wf_missing',
    );

    const activeWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'slow', promptTemplate: 'SLEEP_400_ACTIVE_WF', workspaceMode: 'none' }],
    });
    expect(activeWf.status).toBe('running');
    await expect(engine.deleteWorkflow(activeWf.workflowId)).rejects.toThrow(
      /Cannot delete workflow/,
    );
    const activeDone = await engine.waitWorkflow(activeWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(activeDone.status).toBe('completed');

    const gateWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'gate', kind: 'gate', gatePrompt: 'Hold', workspaceMode: 'none' }],
    });
    const waitingGate = await engine.waitWorkflow(gateWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(waitingGate.status).toBe('waiting_gate');
    await expect(engine.deleteWorkflow(gateWf.workflowId)).rejects.toThrow(
      /Cannot delete workflow/,
    );
    await engine.manageWorkflow({ workflowId: gateWf.workflowId, action: 'pause' });
    expect(engine.getWorkflow(gateWf.workflowId)?.status).toBe('paused');
    await expect(engine.deleteWorkflow(gateWf.workflowId)).rejects.toThrow(
      /Cannot delete workflow/,
    );
    await engine.manageWorkflow({ workflowId: gateWf.workflowId, action: 'cancel' });
    const deletedCancelled = await engine.deleteWorkflow(gateWf.workflowId);
    expect(deletedCancelled).toEqual({
      deleted: true,
      workflowId: gateWf.workflowId,
      removedTaskIds: [],
      worktreesDiscarded: false,
    });

    const cascadeWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        { nodeId: 'one', promptTemplate: 'CHILD_ONE', workspaceMode: 'none' },
        { nodeId: 'two', promptTemplate: 'CHILD_TWO', workspaceMode: 'none' },
      ],
    });
    const cascadeDone = await engine.waitWorkflow(cascadeWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(cascadeDone.status).toBe('completed');
    const childTaskIds = completedTaskIds(cascadeDone);
    expect(childTaskIds).toHaveLength(2);
    for (const taskId of childTaskIds) {
      expect(manager.getTask(taskId)).toBeDefined();
    }
    const ledgerSnapshot = JSON.stringify(manager.usageLedger.getEntries());

    const deleted = await engine.deleteWorkflow(cascadeWf.workflowId, { deleteTasks: true });
    expect(deleted.deleted).toBe(true);
    expect(deleted.workflowId).toBe(cascadeWf.workflowId);
    expect(deleted.worktreesDiscarded).toBe(false);
    expect(deleted.removedTaskIds).toHaveLength(2);
    expect([...deleted.removedTaskIds].sort()).toEqual([...childTaskIds].sort());
    expect(engine.getWorkflow(cascadeWf.workflowId)).toBeUndefined();
    for (const taskId of childTaskIds) {
      expect(manager.getTask(taskId)).toBeUndefined();
    }
    expect(JSON.stringify(manager.usageLedger.getEntries())).toBe(ledgerSnapshot);

    const keepWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'keep', promptTemplate: 'KEEP_CHILD_TASK', workspaceMode: 'none' }],
    });
    const keepDone = await engine.waitWorkflow(keepWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(keepDone.status).toBe('completed');
    const keepTaskId = completedTaskIds(keepDone)[0]!;
    const deletedKeepTasks = await engine.deleteWorkflow(keepWf.workflowId, {
      deleteTasks: false,
    });
    expect(deletedKeepTasks.removedTaskIds).toEqual([]);
    expect(engine.getWorkflow(keepWf.workflowId)).toBeUndefined();
    expect(manager.getTask(keepTaskId)).toBeDefined();
  }, 30_000);

  it('protects active node/staging worktrees and cleans them up on discard, with reload persistence', async () => {
    const { dataDir, repoDir, manager, engine } = await createHarness();

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        { nodeId: 'a', promptTemplate: 'WRITE_SHARED_A', workspaceMode: 'isolated' },
        { nodeId: 'b', promptTemplate: 'WRITE_SHARED_B', workspaceMode: 'isolated' },
      ],
    });
    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(done.status).toBe('completed');
    const nodeWorktreePaths = done.nodes
      .map((node) => node.worktree?.worktreePath)
      .filter((value): value is string => Boolean(value));
    expect(nodeWorktreePaths).toHaveLength(2);
    expect(done.nodes.every((node) => node.worktreeState === 'active')).toBe(true);
    for (const worktreePath of nodeWorktreePaths) {
      expect(existsSync(worktreePath)).toBe(true);
    }
    const childTaskIds = completedTaskIds(done);
    expect(childTaskIds).toHaveLength(2);

    const merge = await engine.mergeWorkflow({ workflowId: wf.workflowId });
    expect(merge.merged).toBe(false);
    expect(merge.conflict).toBe(true);
    expect(merge.stagingWorktree?.worktreePath).toBeTruthy();
    const stagingPath = merge.stagingWorktree!.worktreePath;
    expect(existsSync(stagingPath)).toBe(true);
    expect(engine.getWorkflow(wf.workflowId)?.stagingWorktree).toBeDefined();

    const protectionError = await engine.deleteWorkflow(wf.workflowId).catch((error) => error);
    expect(protectionError).toBeInstanceOf(Error);
    expect((protectionError as Error).message).toContain('active/unmerged worktrees');
    expect((protectionError as Error).message).toContain('discardWorktrees: true');
    expect(engine.getWorkflow(wf.workflowId)).toBeDefined();
    for (const worktreePath of nodeWorktreePaths) {
      expect(existsSync(worktreePath)).toBe(true);
    }
    expect(existsSync(stagingPath)).toBe(true);

    const deleted = await engine.deleteWorkflow(wf.workflowId, { discardWorktrees: true });
    expect(deleted.deleted).toBe(true);
    expect(deleted.workflowId).toBe(wf.workflowId);
    expect(deleted.worktreesDiscarded).toBe(true);
    expect([...deleted.removedTaskIds].sort()).toEqual([...childTaskIds].sort());
    expect(engine.getWorkflow(wf.workflowId)).toBeUndefined();
    for (const taskId of childTaskIds) {
      expect(manager.getTask(taskId)).toBeUndefined();
    }
    for (const worktreePath of nodeWorktreePaths) {
      expect(existsSync(worktreePath)).toBe(false);
    }
    expect(existsSync(stagingPath)).toBe(false);

    const persistWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'p', promptTemplate: 'PERSIST_WF_TASK', workspaceMode: 'none' }],
    });
    const persistDone = await engine.waitWorkflow(persistWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(persistDone.status).toBe('completed');
    const persistTaskId = completedTaskIds(persistDone)[0]!;
    await engine.deleteWorkflow(persistWf.workflowId);

    const reloaded = await reloadHarness(dataDir);
    expect(reloaded.engine.getWorkflow(wf.workflowId)).toBeUndefined();
    expect(reloaded.engine.getWorkflow(persistWf.workflowId)).toBeUndefined();
    expect(reloaded.manager.getTask(persistTaskId)).toBeUndefined();
    expect(reloaded.manager.getTask(childTaskIds[0]!)).toBeUndefined();
  }, 30_000);

  it('clears workflow history with status filtering, active/paused/protected skips, and reload persistence', async () => {
    const { dataDir, repoDir, manager, engine } = await createHarness();

    const completedWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'done', promptTemplate: 'CLEAR_COMPLETED', workspaceMode: 'none' }],
    });
    const completedDone = await engine.waitWorkflow(completedWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(completedDone.status).toBe('completed');
    const completedTaskId = completedTaskIds(completedDone)[0]!;

    const failedWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      onNodeError: 'fail_fast',
      nodes: [{ nodeId: 'fail', promptTemplate: 'FAIL_TURN', workspaceMode: 'none' }],
    });
    const failedDone = await engine.waitWorkflow(failedWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(failedDone.status).toBe('failed');
    const failedTaskId = completedTaskIds(failedDone)[0]!;

    const partialWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      onNodeError: 'continue_independent',
      nodes: [{ nodeId: 'partial', promptTemplate: 'FAIL_TURN', workspaceMode: 'none' }],
    });
    const partialDone = await engine.waitWorkflow(partialWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(partialDone.status).toBe('partial_failed');
    const partialTaskId = completedTaskIds(partialDone)[0]!;

    const cancelledWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'gate', kind: 'gate', gatePrompt: 'Cancel me', workspaceMode: 'none' }],
    });
    await engine.waitWorkflow(cancelledWf.workflowId, { mode: 'all_done', waitMs: 15000 });
    await engine.manageWorkflow({ workflowId: cancelledWf.workflowId, action: 'cancel' });
    expect(engine.getWorkflow(cancelledWf.workflowId)?.status).toBe('cancelled');

    const worktreeWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'wt', promptTemplate: 'WRITE_WF_CLEAR', workspaceMode: 'isolated' }],
    });
    const worktreeDone = await engine.waitWorkflow(worktreeWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(worktreeDone.status).toBe('completed');
    const worktreeTaskId = completedTaskIds(worktreeDone)[0]!;
    const worktreePath = worktreeDone.nodes[0]!.worktree!.worktreePath;
    expect(worktreeDone.nodes[0]!.worktreeState).toBe('active');
    expect(existsSync(worktreePath)).toBe(true);

    const runningWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'slow', promptTemplate: 'SLEEP_400_CLEAR_WF', workspaceMode: 'none' }],
    });
    expect(runningWf.status).toBe('running');

    const pausedWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'gate', kind: 'gate', gatePrompt: 'Pause me', workspaceMode: 'none' }],
    });
    await engine.waitWorkflow(pausedWf.workflowId, { mode: 'all_done', waitMs: 15000 });
    await engine.manageWorkflow({ workflowId: pausedWf.workflowId, action: 'pause' });
    expect(engine.getWorkflow(pausedWf.workflowId)?.status).toBe('paused');

    // Status filtering removes only failed workflows and cascades their tasks.
    const failedOnly = await engine.clearWorkflowHistory({ statuses: ['failed'] });
    expect(failedOnly.removed).toBe(1);
    expect(failedOnly.skipped).toBe(0);
    expect(failedOnly.removedWorkflowIds).toEqual([failedWf.workflowId]);
    expect(failedOnly.removedTaskIds).toEqual([failedTaskId]);
    expect(failedOnly.skippedWorkflowIds).toEqual([]);
    expect(engine.getWorkflow(failedWf.workflowId)).toBeUndefined();
    expect(manager.getTask(failedTaskId)).toBeUndefined();
    expect(engine.getWorkflow(completedWf.workflowId)).toBeDefined();
    expect(engine.getWorkflow(partialWf.workflowId)).toBeDefined();
    expect(engine.getWorkflow(cancelledWf.workflowId)).toBeDefined();

    // Default clear removes terminal unprotected workflows, skips active/paused and protected worktree ones.
    const firstClear = await engine.clearWorkflowHistory();
    expect(firstClear.removed).toBe(3);
    expect(firstClear.skipped).toBe(1);
    expect([...firstClear.removedWorkflowIds].sort()).toEqual(
      [completedWf.workflowId, partialWf.workflowId, cancelledWf.workflowId].sort(),
    );
    expect(firstClear.skippedWorkflowIds).toEqual([worktreeWf.workflowId]);
    expect([...firstClear.removedTaskIds].sort()).toEqual(
      [completedTaskId, partialTaskId].sort(),
    );
    expect(engine.getWorkflow(completedWf.workflowId)).toBeUndefined();
    expect(engine.getWorkflow(partialWf.workflowId)).toBeUndefined();
    expect(engine.getWorkflow(cancelledWf.workflowId)).toBeUndefined();
    expect(engine.getWorkflow(worktreeWf.workflowId)).toBeDefined();
    expect(manager.getTask(worktreeTaskId)).toBeDefined();
    expect(existsSync(worktreePath)).toBe(true);
    expect(engine.getWorkflow(runningWf.workflowId)).toBeDefined();
    expect(engine.getWorkflow(pausedWf.workflowId)).toBeDefined();
    expect(firstClear.remaining).toBe(engine.listWorkflows().length);

    // deleteTasks=false removes workflow records while keeping child tasks.
    const keepWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'keep', promptTemplate: 'CLEAR_KEEP_TASK', workspaceMode: 'none' }],
    });
    const keepDone = await engine.waitWorkflow(keepWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(keepDone.status).toBe('completed');
    const keepTaskId = completedTaskIds(keepDone)[0]!;
    const keepClear = await engine.clearWorkflowHistory({
      statuses: ['completed'],
      deleteTasks: false,
    });
    expect(keepClear.removed).toBe(1);
    expect(keepClear.skipped).toBe(1);
    expect(keepClear.removedWorkflowIds).toEqual([keepWf.workflowId]);
    expect(keepClear.skippedWorkflowIds).toEqual([worktreeWf.workflowId]);
    expect(keepClear.removedTaskIds).toEqual([]);
    expect(engine.getWorkflow(keepWf.workflowId)).toBeUndefined();
    expect(manager.getTask(keepTaskId)).toBeDefined();

    // Discarding worktrees removes the protected workflow and its child task.
    const finalClear = await engine.clearWorkflowHistory({ discardWorktrees: true });
    expect(finalClear.removed).toBe(1);
    expect(finalClear.skipped).toBe(0);
    expect(finalClear.removedWorkflowIds).toEqual([worktreeWf.workflowId]);
    expect(finalClear.removedTaskIds).toEqual([worktreeTaskId]);
    expect(finalClear.skippedWorkflowIds).toEqual([]);
    expect(engine.getWorkflow(worktreeWf.workflowId)).toBeUndefined();
    expect(manager.getTask(worktreeTaskId)).toBeUndefined();
    expect(existsSync(worktreePath)).toBe(false);

    const runningDone = await engine.waitWorkflow(runningWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(runningDone.status).toBe('completed');

    const reloaded = await reloadHarness(dataDir);
    expect(reloaded.engine.getWorkflow(completedWf.workflowId)).toBeUndefined();
    expect(reloaded.engine.getWorkflow(failedWf.workflowId)).toBeUndefined();
    expect(reloaded.engine.getWorkflow(partialWf.workflowId)).toBeUndefined();
    expect(reloaded.engine.getWorkflow(cancelledWf.workflowId)).toBeUndefined();
    expect(reloaded.engine.getWorkflow(worktreeWf.workflowId)).toBeUndefined();
    expect(reloaded.engine.getWorkflow(keepWf.workflowId)).toBeUndefined();
    expect(reloaded.engine.getWorkflow(runningWf.workflowId)).toBeDefined();
    expect(reloaded.engine.getWorkflow(pausedWf.workflowId)).toBeDefined();
    expect(reloaded.manager.getTask(keepTaskId)).toBeDefined();
    expect(reloaded.manager.getTask(worktreeTaskId)).toBeUndefined();
  }, 30_000);
});

describe('History deletion MCP tools', () => {
  it('registers four app-only tools and leaves the 17 model-visible tools untouched', async () => {
    const { client } = await createMcpHarness();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const modelVisible = tools
      .filter((tool) => {
        const meta = tool._meta as unknown as Record<string, unknown> | undefined;
        const uiMeta = meta?.['ui'] as Record<string, unknown> | undefined;
        const visibility = uiMeta?.['visibility'];
        return !(Array.isArray(visibility) && visibility.includes('app'));
      })
      .map((tool) => tool.name);
    expect(modelVisible).toHaveLength(17);
    expect([...modelVisible].sort()).toEqual([...MODEL_VISIBLE_TOOLS].sort());

    const expectedProps: Record<string, string[]> = {
      app_delete_task: ['discardWorktree', 'includeUsage', 'taskId', 'usageRange'],
      app_clear_task_history: [
        'discardWorktrees',
        'excludeWorkflowTasks',
        'includeUsage',
        'statuses',
        'usageRange',
      ],
      app_delete_workflow: [
        'deleteTasks',
        'discardWorktrees',
        'includeUsage',
        'usageRange',
        'workflowId',
      ],
      app_clear_workflow_history: [
        'deleteTasks',
        'discardWorktrees',
        'includeUsage',
        'statuses',
        'usageRange',
      ],
    };

    for (const [name, props] of Object.entries(expectedProps)) {
      const tool = byName.get(name);
      expect(tool, `missing app-only tool ${name}`).toBeDefined();
      const meta = tool?._meta as unknown as Record<string, unknown>;
      const uiMeta = meta['ui'] as Record<string, unknown>;
      expect(uiMeta['visibility']).toEqual(['app']);
      const schema = tool?.inputSchema as unknown as {
        properties?: Record<string, unknown>;
      };
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(props);
    }
  });

  it('deletes and clears tasks through app-only tools with forwarded usage options and refreshed state', async () => {
    const { repoDir, manager, client } = await createMcpHarness();
    const stateSpy = vi.spyOn(manager, 'getDashboardState');

    const worktreeTask = await manager.dispatchTask({
      prompt: 'WRITE_MCP_SINGLE_WT',
      cwd: repoDir,
      isolation: 'worktree',
      waitMs: 10000,
    });
    expect(worktreeTask.status).toBe('completed');
    const worktreePath = worktreeTask.worktree!.worktreePath;

    const plainTask = await manager.dispatchTask({
      prompt: 'PLAIN_MCP_TASK',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10000,
    });
    expect(plainTask.status).toBe('completed');

    const failedTask = await manager.dispatchTask({
      prompt: 'FAIL_TURN',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10000,
    });
    expect(failedTask.status).toBe('failed');

    const extraWorktreeTask = await manager.dispatchTask({
      prompt: 'WRITE_MCP_EXTRA_WT',
      cwd: repoDir,
      isolation: 'worktree',
      waitMs: 10000,
    });
    expect(extraWorktreeTask.status).toBe('completed');
    const extraWorktreePath = extraWorktreeTask.worktree!.worktreePath;

    // app_delete_task without discardWorktree fails on an active worktree.
    const protectedResult = (await client.callTool({
      name: 'app_delete_task',
      arguments: { taskId: worktreeTask.taskId },
    })) as unknown as ToolResponse;
    expect(protectedResult.isError).toBe(true);
    expect(responseText(protectedResult)).toContain('active/unmerged worktree');
    expect(manager.getTask(worktreeTask.taskId)).toBeDefined();

    const deleteResult = await callTool(client, 'app_delete_task', {
      taskId: worktreeTask.taskId,
      discardWorktree: true,
      usageRange: '7d',
      includeUsage: true,
    });
    expect(deleteResult.structured['deleted']).toBe(true);
    expect(deleteResult.structured['taskId']).toBe(worktreeTask.taskId);
    expect(deleteResult.structured['worktreeDiscarded']).toBe(true);
    const deleteState = deleteResult.structured['state'] as DashboardState;
    expect(deleteState.usageSummary?.range).toBe('7d');
    expect(deleteState.tasks.some((task) => task.taskId === worktreeTask.taskId)).toBe(false);
    expect(existsSync(worktreePath)).toBe(false);
    expect(stateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      usageRange: '7d',
      includeUsage: true,
      backgroundProbe: true,
    });

    const clearPartial = await callTool(client, 'app_clear_task_history', {
      statuses: ['completed'],
      discardWorktrees: false,
      excludeWorkflowTasks: true,
      usageRange: '30d',
      includeUsage: false,
    });
    expect(clearPartial.structured['removed']).toBe(1);
    expect(clearPartial.structured['skipped']).toBe(1);
    expect(clearPartial.structured['removedTaskIds']).toEqual([plainTask.taskId]);
    expect(clearPartial.structured['skippedTaskIds']).toEqual([extraWorktreeTask.taskId]);
    const partialState = clearPartial.structured['state'] as DashboardState;
    expect(partialState.usageSummary).toBeUndefined();
    expect(partialState.tasks.some((task) => task.taskId === plainTask.taskId)).toBe(false);
    expect(partialState.tasks.some((task) => task.taskId === extraWorktreeTask.taskId)).toBe(true);
    expect(stateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      usageRange: '30d',
      includeUsage: false,
      backgroundProbe: true,
    });

    const clearDiscard = await callTool(client, 'app_clear_task_history', {
      statuses: ['completed', 'failed'],
      discardWorktrees: true,
      excludeWorkflowTasks: true,
      usageRange: 'today',
      includeUsage: true,
    });
    expect(clearDiscard.structured['removed']).toBe(2);
    expect(clearDiscard.structured['skipped']).toBe(0);
    expect([...(clearDiscard.structured['removedTaskIds'] as string[])].sort()).toEqual(
      [failedTask.taskId, extraWorktreeTask.taskId].sort(),
    );
    const discardState = clearDiscard.structured['state'] as DashboardState;
    expect(discardState.usageSummary?.range).toBe('today');
    expect(discardState.tasks.some((task) => task.taskId === failedTask.taskId)).toBe(false);
    expect(existsSync(extraWorktreePath)).toBe(false);
    expect(stateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      usageRange: 'today',
      includeUsage: true,
      backgroundProbe: true,
    });
    expect(manager.usageLedger.getEntries().some((entry) => entry.taskId === worktreeTask.taskId)).toBe(
      true,
    );
  }, 30_000);

  it('deletes and clears workflows through app-only tools with refreshed state', async () => {
    const { repoDir, manager, engine, client } = await createMcpHarness();
    const stateSpy = vi.spyOn(manager, 'getDashboardState');

    const plainWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'plain', promptTemplate: 'MCP_WF_PLAIN', workspaceMode: 'none' }],
    });
    const plainDone = await engine.waitWorkflow(plainWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(plainDone.status).toBe('completed');
    const plainTaskId = completedTaskIds(plainDone)[0]!;

    const keepWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'keep', promptTemplate: 'MCP_WF_KEEP', workspaceMode: 'none' }],
    });
    const keepDone = await engine.waitWorkflow(keepWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(keepDone.status).toBe('completed');
    const keepTaskId = completedTaskIds(keepDone)[0]!;

    const worktreeWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'wt', promptTemplate: 'WRITE_MCP_WF', workspaceMode: 'isolated' }],
    });
    const worktreeDone = await engine.waitWorkflow(worktreeWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(worktreeDone.status).toBe('completed');
    const worktreeTaskId = completedTaskIds(worktreeDone)[0]!;
    const worktreePath = worktreeDone.nodes[0]!.worktree!.worktreePath;

    const deleteResult = await callTool(client, 'app_delete_workflow', {
      workflowId: plainWf.workflowId,
      usageRange: '7d',
      includeUsage: true,
    });
    expect(deleteResult.structured['deleted']).toBe(true);
    expect(deleteResult.structured['workflowId']).toBe(plainWf.workflowId);
    expect(deleteResult.structured['removedTaskIds']).toEqual([plainTaskId]);
    expect(deleteResult.structured['worktreesDiscarded']).toBe(false);
    const deleteState = deleteResult.structured['state'] as DashboardState & {
      workflows?: WorkflowRecord[];
    };
    expect(deleteState.usageSummary?.range).toBe('7d');
    expect(deleteState.workflows?.some((wf) => wf.workflowId === plainWf.workflowId)).toBe(false);
    expect(deleteState.tasks.some((task) => task.taskId === plainTaskId)).toBe(false);
    expect(manager.getTask(plainTaskId)).toBeUndefined();
    expect(stateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      usageRange: '7d',
      includeUsage: true,
      backgroundProbe: true,
    });

    const protectedResult = (await client.callTool({
      name: 'app_delete_workflow',
      arguments: { workflowId: worktreeWf.workflowId },
    })) as unknown as ToolResponse;
    expect(protectedResult.isError).toBe(true);
    expect(responseText(protectedResult)).toContain('active/unmerged worktrees');

    const clearPartial = await callTool(client, 'app_clear_workflow_history', {
      statuses: ['completed'],
      discardWorktrees: false,
      deleteTasks: true,
      usageRange: 'all',
      includeUsage: true,
    });
    expect(clearPartial.structured['removed']).toBe(1);
    expect(clearPartial.structured['skipped']).toBe(1);
    expect(clearPartial.structured['removedWorkflowIds']).toEqual([keepWf.workflowId]);
    expect(clearPartial.structured['skippedWorkflowIds']).toEqual([worktreeWf.workflowId]);
    expect(clearPartial.structured['removedTaskIds']).toEqual([keepTaskId]);
    const partialState = clearPartial.structured['state'] as DashboardState & {
      workflows?: WorkflowRecord[];
    };
    expect(partialState.usageSummary?.range).toBe('all');
    expect(partialState.workflows?.map((wf) => wf.workflowId)).toEqual([worktreeWf.workflowId]);
    expect(partialState.tasks.some((task) => task.taskId === keepTaskId)).toBe(false);
    expect(partialState.tasks.some((task) => task.taskId === worktreeTaskId)).toBe(true);
    expect(manager.getTask(keepTaskId)).toBeUndefined();
    expect(engine.getWorkflow(keepWf.workflowId)).toBeUndefined();
    expect(stateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      usageRange: 'all',
      includeUsage: true,
      backgroundProbe: true,
    });

    const clearFinal = await callTool(client, 'app_clear_workflow_history', {
      discardWorktrees: true,
      deleteTasks: true,
      usageRange: '7d',
      includeUsage: false,
    });
    expect(clearFinal.structured['removed']).toBe(1);
    expect(clearFinal.structured['skipped']).toBe(0);
    expect(clearFinal.structured['removedWorkflowIds']).toEqual([worktreeWf.workflowId]);
    expect(clearFinal.structured['removedTaskIds']).toEqual([worktreeTaskId]);
    const finalState = clearFinal.structured['state'] as DashboardState & {
      workflows?: WorkflowRecord[];
    };
    expect(finalState.usageSummary).toBeUndefined();
    expect(finalState.workflows).toEqual([]);
    expect(finalState.tasks).toEqual([]);
    expect(engine.getWorkflow(worktreeWf.workflowId)).toBeUndefined();
    expect(manager.getTask(worktreeTaskId)).toBeUndefined();
    expect(existsSync(worktreePath)).toBe(false);
    expect(stateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      usageRange: '7d',
      includeUsage: false,
      backgroundProbe: true,
    });
    expect(manager.usageLedger.getEntries().some((entry) => entry.taskId === worktreeTaskId)).toBe(
      true,
    );
  }, 30_000);
});
