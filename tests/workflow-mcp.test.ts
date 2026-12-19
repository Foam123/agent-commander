import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { WorkflowEngine } from '../src/server/workflows/engine.js';
import type {
  AgentConfig,
  DashboardState,
  SchedulingSettings,
  WorkflowRecord,
} from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const managers: TaskManager[] = [];
const engines: WorkflowEngine[] = [];
const servers: McpServer[] = [];
const clients: Client[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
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
  const dir = await makeTempDir('ac-wf-mcp-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

const DEFAULT_TEST_USAGE = {
  used: 10,
  size: 1000,
  totalTokens: 10,
  inputTokens: 5,
  outputTokens: 5,
};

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

    if (prompt.includes('APPROVAL')) {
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
        outputText: decision === 'allow' ? 'approved' : 'denied',
        usage: { ...DEFAULT_TEST_USAGE },
      };
    }

    if (prompt.includes('WRITE_A')) {
      await writeFile(path.join(request.cwd, 'a.txt'), 'from A\n', 'utf8');
    }
    if (prompt.includes('WRITE_B')) {
      await writeFile(path.join(request.cwd, 'b.txt'), 'from B\n', 'utf8');
    }
    if (prompt.includes('WRITE_C')) {
      await writeFile(path.join(request.cwd, 'c.txt'), 'from C\n', 'utf8');
    }
    if (prompt.includes('WRITE_SOLO')) {
      await writeFile(path.join(request.cwd, 'solo.txt'), 'from solo\n', 'utf8');
    }

    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `done:${prompt}`,
      usage: { ...DEFAULT_TEST_USAGE },
    };
  }

  async cancel(): Promise<void> {}

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {}
}

interface ToolResponse {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
}

interface CompactNode {
  nodeId: string;
  status: string;
  taskId?: string;
  outputText?: string;
  gatePrompt?: string;
  gateDecision?: { action: string; note?: string };
  diffSummary?: { changedFiles: Array<{ path: string; status: string }> };
  worktreeState?: string;
}

interface CompactWorkflow {
  workflowId: string;
  name: string;
  pattern: string;
  cwd: string;
  status: string;
  mergeState?: string;
  nodes: CompactNode[];
}

interface ManageResultPayload {
  ok: boolean;
  action: string;
  workflow: CompactWorkflow;
  pendingApprovals?: Array<{
    approvalId: string;
    taskId: string;
    toolName?: string;
    summary?: string;
  }>;
  usageTotals?: { totalTasks: number; totalTokens: number };
  scheduling?: { maxConcurrentTasks: number; runningGlobal: number; queuedCount: number };
  node?: CompactNode;
  mergeResult?: MergeResultPayload;
  merge?: MergeResultPayload;
  orphans?: unknown[];
  pruned?: { removedDirs: string[]; removedBranches: string[]; errors: string[] };
}

interface MergeResultPayload {
  ok: boolean;
  dryRun: boolean;
  merged: boolean;
  conflict?: boolean;
  workflowId: string;
  nodeIds: string[];
  changedFiles: Array<{ path: string; status: string }>;
  conflictMatrix?: {
    hasConflict: boolean;
    conflictFiles: string[];
    checkedNodeIds: string[];
  };
  verifyOutput?: string;
  error?: string;
  note?: string;
}

interface WaitTaskPayload {
  taskId?: string;
  taskIds?: string[];
  status?: string;
  outputText?: string;
  waitMode?: string;
  tasks?: Array<{ taskId: string; status: string; pendingApprovals: Array<{ approvalId: string }> }>;
}

interface ApprovalTaskPayload {
  taskId: string;
  status: string;
  pendingApprovals: Array<{ approvalId: string }>;
}

interface DashboardWithWorkflows extends DashboardState {
  workflows?: WorkflowRecord[];
}

describe('Workflow & scheduling MCP tools', () => {
  let store: ConfigStore;
  let manager: TaskManager;
  let engine: WorkflowEngine;
  let server: McpServer;
  let client: Client;
  let repoDir: string;
  let adapterState: SharedTestState;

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

  beforeEach(async () => {
    const dataDir = await makeTempDir('ac-wf-mcp-data-');
    repoDir = await initRepo();
    store = new ConfigStore(dataDir);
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
    adapterState = { requests: [] };
    const registry = new AdapterRegistry(store, (cfg) => new MockAdapter(cfg, adapterState));
    manager = new TaskManager(store, registry);
    await manager.load();
    engine = new WorkflowEngine(store, manager);
    await engine.load();
    managers.push(manager);
    engines.push(engine);

    server = createCommanderMcpServer({
      configStore: store,
      registry,
      taskManager: manager,
      workflowEngine: engine,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client(
      { name: 'workflow-mcp-test-client', version: '0.1.0' },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
    clients.push(client);
    servers.push(server);
  });

  afterEach(async () => {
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

  it('exposes all model-visible and app-only workflow/scheduling tools and extended input schemas', async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const modelVisibleTools = [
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
    for (const name of modelVisibleTools) {
      expect(byName.has(name), `missing model-visible tool ${name}`).toBe(true);
    }

    const newAppTools = [
      'app_get_workflows',
      'app_manage_workflow',
      'app_merge_workflow',
      'app_resolve_approvals_batch',
      'app_update_scheduling',
    ];
    for (const name of newAppTools) {
      const tool = byName.get(name);
      expect(tool, `missing app-only tool ${name}`).toBeDefined();
      const meta = tool?._meta as unknown as Record<string, unknown>;
      const uiMeta = meta['ui'] as Record<string, unknown>;
      expect(uiMeta['visibility']).toEqual(['app']);
    }

    for (const name of [
      'dispatch_workflow',
      'wait_workflow',
      'manage_workflow',
      'merge_workflow',
    ]) {
      const tool = byName.get(name);
      const meta = tool?._meta as unknown as Record<string, unknown> | undefined;
      const uiMeta = meta?.['ui'] as Record<string, unknown> | undefined;
      expect(uiMeta?.['visibility']).toBeUndefined();
    }

    const dispatchTaskProps = (
      byName.get('dispatch_task')?.inputSchema as unknown as {
        properties?: Record<string, unknown>;
      }
    ).properties;
    expect(dispatchTaskProps?.['priority']).toBeDefined();
    expect(dispatchTaskProps?.['timeoutMs']).toBeDefined();

    const waitTaskProps = (
      byName.get('wait_task')?.inputSchema as unknown as {
        properties?: Record<string, unknown>;
      }
    ).properties;
    expect(waitTaskProps?.['taskId']).toBeDefined();
    expect(waitTaskProps?.['taskIds']).toBeDefined();
    expect(waitTaskProps?.['waitMode']).toBeDefined();

    const resolveApprovalProps = (
      byName.get('resolve_approval')?.inputSchema as unknown as {
        properties?: Record<string, unknown>;
      }
    ).properties;
    expect(resolveApprovalProps?.['approvalId']).toBeDefined();
    expect(resolveApprovalProps?.['approvalIds']).toBeDefined();
    expect(resolveApprovalProps?.['workflowId']).toBeDefined();

    const mergeTaskTool = byName.get('merge_task');
    const mergeTaskProps = (
      mergeTaskTool?.inputSchema as unknown as { properties?: Record<string, unknown> }
    ).properties;
    expect(Object.keys(mergeTaskProps ?? {}).sort()).toEqual([
      'commitMessage',
      'files',
      'keepBranch',
      'keepWorktree',
      'strategy',
      'taskId',
    ]);
    const mergeTaskText = JSON.stringify(mergeTaskTool);
    expect(mergeTaskText).not.toContain('dryRun');
  });

  it('runs a DAG workflow through dispatch, wait, manage, and merge_workflow', async () => {
    const dispatched = await callTool('dispatch_workflow', {
      pattern: 'dag',
      name: 'MCP DAG Workflow',
      cwd: repoDir,
      waitMs: 0,
      nodes: [
        { nodeId: 'a', promptTemplate: 'WRITE_A', workspaceMode: 'isolated' },
        { nodeId: 'b', promptTemplate: 'WRITE_B', dependsOn: ['a'], workspaceMode: 'isolated' },
        {
          nodeId: 'g',
          kind: 'gate',
          dependsOn: ['b'],
          workspaceMode: 'none',
          gatePrompt: 'Approve workflow output',
        },
      ],
    });
    const initial = dispatched.structured as unknown as CompactWorkflow;
    expect(initial.pattern).toBe('dag');
    expect(initial.name).toBe('MCP DAG Workflow');
    expect(initial.workflowId).toMatch(/^wf_/);
    const workflowId = initial.workflowId;
    expect(dispatched.text).toContain(workflowId);

    const waitedResult = await callTool('wait_workflow', {
      workflowId,
      mode: 'all_done',
      waitMs: 10000,
    });
    const waiting = waitedResult.structured as unknown as CompactWorkflow;
    expect(waiting.status).toBe('waiting_gate');
    const nodeB = waiting.nodes.find((node) => node.nodeId === 'b');
    expect(nodeB?.status).toBe('completed');
    expect(nodeB?.outputText).toContain('WRITE_B');
    expect(waiting.nodes.find((node) => node.nodeId === 'g')?.status).toBe('waiting_gate');
    expect(waitedResult.text).toContain('waiting_gate');

    const statusResult = await callTool('manage_workflow', { workflowId, action: 'status' });
    const statusData = statusResult.structured as unknown as ManageResultPayload;
    expect(statusData.ok).toBe(true);
    expect(statusData.action).toBe('status');
    expect(statusData.workflow.workflowId).toBe(workflowId);
    expect(statusData.workflow.status).toBe('waiting_gate');
    expect(statusData.usageTotals?.totalTasks).toBeGreaterThanOrEqual(2);
    expect(statusData.scheduling?.maxConcurrentTasks).toBe(8);

    const addResult = await callTool('manage_workflow', {
      workflowId,
      action: 'add_nodes',
      nodes: [
        {
          nodeId: 'c',
          promptTemplate: 'WRITE_C',
          dependsOn: ['g'],
          workspaceMode: 'isolated',
        },
      ],
    });
    const addData = addResult.structured as unknown as ManageResultPayload;
    expect(addData.ok).toBe(true);
    expect(addData.action).toBe('add_nodes');
    expect(addData.workflow.nodes.some((node) => node.nodeId === 'c')).toBe(true);
    expect(addData.workflow.nodes.find((node) => node.nodeId === 'g')?.status).toBe(
      'waiting_gate',
    );
    expect(addData.node ?? addData.workflow.nodes.find((node) => node.nodeId === 'c')).toBeDefined();

    const pauseResult = await callTool('manage_workflow', { workflowId, action: 'pause' });
    const pauseData = pauseResult.structured as unknown as ManageResultPayload;
    expect(pauseData.ok).toBe(true);
    expect(pauseData.action).toBe('pause');
    expect(pauseData.workflow.status).toBe('paused');

    const resumeResult = await callTool('manage_workflow', { workflowId, action: 'resume' });
    const resumeData = resumeResult.structured as unknown as ManageResultPayload;
    expect(resumeData.ok).toBe(true);
    expect(resumeData.action).toBe('resume');
    expect(resumeData.workflow.status).toBe('running');

    const approveResult = await callTool('manage_workflow', {
      workflowId,
      action: 'approve_gate',
      nodeId: 'g',
      decision: 'approve',
      note: 'Looks good',
    });
    const approveData = approveResult.structured as unknown as ManageResultPayload;
    expect(approveData.ok).toBe(true);
    expect(approveData.action).toBe('approve_gate');
    const gateNode = approveData.workflow.nodes.find((node) => node.nodeId === 'g');
    expect(gateNode?.status).toBe('completed');
    expect(gateNode?.gateDecision?.action).toBe('approve');
    expect(gateNode?.gateDecision?.note).toBe('Looks good');
    expect(approveData.workflow.status).not.toBe('waiting_gate');

    const doneResult = await callTool('wait_workflow', {
      workflowId,
      mode: 'all_done',
      waitMs: 10000,
    });
    const done = doneResult.structured as unknown as CompactWorkflow;
    expect(done.status).toBe('completed');
    expect(done.nodes.every((node) => node.status === 'completed')).toBe(true);
    expect(done.nodes.find((node) => node.nodeId === 'c')?.outputText).toContain('WRITE_C');

    const dryRunResult = await callTool('merge_workflow', { workflowId, dryRun: true });
    const dryRun = dryRunResult.structured as unknown as MergeResultPayload;
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.ok).toBe(true);
    expect(dryRun.merged).toBe(false);
    expect(dryRun.conflictMatrix?.hasConflict).toBe(false);
    expect([...dryRun.nodeIds].sort()).toEqual(['a', 'b', 'c']);
    expect(existsSync(path.join(repoDir, 'c.txt'))).toBe(false);
    expect(dryRunResult.text).toContain('dry-run');

    const mergedResult = await callTool('merge_workflow', {
      workflowId,
      dryRun: false,
      strategy: 'apply',
    });
    const merged = mergedResult.structured as unknown as MergeResultPayload;
    expect(merged.ok).toBe(true);
    expect(merged.merged).toBe(true);
    expect([...merged.nodeIds].sort()).toEqual(['a', 'b', 'c']);
    expect(merged.changedFiles.map((file) => file.path).sort()).toEqual([
      'a.txt',
      'b.txt',
      'c.txt',
    ]);
    expect(await readFile(path.join(repoDir, 'a.txt'), 'utf8')).toBe('from A\n');
    expect(await readFile(path.join(repoDir, 'b.txt'), 'utf8')).toBe('from B\n');
    expect(await readFile(path.join(repoDir, 'c.txt'), 'utf8')).toBe('from C\n');
    expect(mergedResult.text).toContain('Merged workflow');

    const mergedStatus = await callTool('manage_workflow', { workflowId, action: 'status' });
    const mergedStatusData = mergedStatus.structured as unknown as ManageResultPayload;
    expect(mergedStatusData.workflow.mergeState).toBe('merged');

    const holdDispatch = await callTool('dispatch_workflow', {
      pattern: 'dag',
      cwd: repoDir,
      nodes: [{ nodeId: 'hold', kind: 'gate', gatePrompt: 'Wait for commander' }],
    });
    const holdWorkflowId = (holdDispatch.structured as unknown as CompactWorkflow).workflowId;
    await callTool('wait_workflow', { workflowId: holdWorkflowId, mode: 'all_done', waitMs: 10000 });
    const cancelResult = await callTool('manage_workflow', {
      workflowId: holdWorkflowId,
      action: 'cancel',
    });
    const cancelData = cancelResult.structured as unknown as ManageResultPayload;
    expect(cancelData.ok).toBe(true);
    expect(cancelData.action).toBe('cancel');
    expect(cancelData.workflow.status).toBe('cancelled');
    expect(cancelData.workflow.nodes[0]?.status).toBe('cancelled');

    const pruneResult = await callTool('manage_workflow', {
      action: 'prune_worktrees',
      dryRun: true,
    });
    const pruneData = pruneResult.structured as unknown as ManageResultPayload;
    expect(pruneData.ok).toBe(true);
    expect(pruneData.action).toBe('prune_worktrees');
    expect(pruneData.orphans).toBeDefined();
  });

  it('keeps single-task wait_task behavior and supports batch taskIds with waitMode', async () => {
    const singleDispatch = await callTool('dispatch_task', {
      prompt: 'SINGLE_DONE',
      cwd: repoDir,
      waitMs: 0,
      priority: 5,
      timeoutMs: 5000,
    });
    const singleTask = singleDispatch.structured as unknown as { taskId: string };
    expect(manager.getTask(singleTask.taskId)?.priority).toBe(5);
    expect(manager.getTask(singleTask.taskId)?.timeoutMs).toBe(5000);

    const singleWait = await callTool('wait_task', {
      taskId: singleTask.taskId,
      waitMs: 5000,
    });
    const single = singleWait.structured as unknown as WaitTaskPayload;
    expect(single.taskId).toBe(singleTask.taskId);
    expect(single.status).toBe('completed');
    expect(single.outputText).toContain('SINGLE_DONE');
    expect(singleWait.text).toContain(`[${singleTask.taskId}]`);

    const first = await callTool('dispatch_task', {
      prompt: 'SLEEP_80_BATCH',
      cwd: repoDir,
      waitMs: 0,
    });
    const second = await callTool('dispatch_task', {
      prompt: 'QUICK_BATCH',
      cwd: repoDir,
      waitMs: 0,
    });
    const firstId = (first.structured as unknown as { taskId: string }).taskId;
    const secondId = (second.structured as unknown as { taskId: string }).taskId;

    const batchWait = await callTool('wait_task', {
      taskIds: [firstId, secondId],
      waitMode: 'all',
      waitMs: 5000,
    });
    const batch = batchWait.structured as unknown as WaitTaskPayload;
    expect(batch.waitMode).toBe('all');
    expect(batch.tasks).toHaveLength(2);
    expect(batch.tasks?.every((task) => task.status === 'completed')).toBe(true);
    expect(batchWait.text).toContain('waitMode=all');

    const slow = await callTool('dispatch_task', {
      prompt: 'SLEEP_250_ANY',
      cwd: repoDir,
      waitMs: 0,
    });
    const fast = await callTool('dispatch_task', {
      prompt: 'FAST_ANY',
      cwd: repoDir,
      waitMs: 0,
    });
    const slowId = (slow.structured as unknown as { taskId: string }).taskId;
    const fastId = (fast.structured as unknown as { taskId: string }).taskId;
    const anyWait = await callTool('wait_task', {
      taskIds: [slowId, fastId],
      waitMode: 'any',
      waitMs: 3000,
    });
    const anyData = anyWait.structured as unknown as WaitTaskPayload;
    expect(anyData.waitMode).toBe('any');
    expect(anyData.tasks?.[1]?.status).toBe('completed');
    expect(anyData.tasks?.[0]?.status).toBe('running');
    expect(anyWait.text).toContain('waitMode=any');

    const slowDone = await callTool('wait_task', { taskId: slowId, waitMs: 5000 });
    expect((slowDone.structured as unknown as WaitTaskPayload).status).toBe('completed');

    const missingResult = (await client.callTool({
      name: 'wait_task',
      arguments: {},
    })) as unknown as ToolResponse;
    expect(missingResult.isError).toBe(true);
    expect(responseText(missingResult)).toContain('Either taskId or taskIds must be provided.');
  });

  it('keeps single resolve_approval behavior and supports batch approvalIds and workflowId', async () => {
    const singleDispatch = await callTool('dispatch_task', {
      prompt: 'APPROVAL_SINGLE',
      cwd: repoDir,
      waitMs: 5000,
    });
    const singleTask = singleDispatch.structured as unknown as ApprovalTaskPayload;
    expect(singleTask.status).toBe('waiting_approval');
    const approvalId = singleTask.pendingApprovals[0]!.approvalId;

    const singleResolve = await callTool('resolve_approval', {
      approvalId,
      decision: 'allow',
    });
    const singleResolved = singleResolve.structured as unknown as {
      ok: boolean;
      alreadyResolved: boolean;
      approvalId: string;
      taskId: string;
      decision: string;
      task?: { taskId: string };
    };
    expect(singleResolved.ok).toBe(true);
    expect(singleResolved.alreadyResolved).toBe(false);
    expect(singleResolved.approvalId).toBe(approvalId);
    expect(singleResolved.taskId).toBe(singleTask.taskId);
    expect(singleResolved.decision).toBe('allow');
    expect(singleResolved.task?.taskId).toBe(singleTask.taskId);
    expect(singleResolve.text).toContain(`Approval ${approvalId} resolved as "allow"`);

    const singleDone = await callTool('wait_task', {
      taskId: singleTask.taskId,
      waitMs: 5000,
    });
    expect((singleDone.structured as unknown as WaitTaskPayload).status).toBe('completed');

    const first = await callTool('dispatch_task', {
      prompt: 'APPROVAL_IDS_A',
      cwd: repoDir,
      waitMs: 5000,
    });
    const second = await callTool('dispatch_task', {
      prompt: 'APPROVAL_IDS_B',
      cwd: repoDir,
      waitMs: 5000,
    });
    const firstTask = first.structured as unknown as ApprovalTaskPayload;
    const secondTask = second.structured as unknown as ApprovalTaskPayload;
    expect(firstTask.status).toBe('waiting_approval');
    expect(secondTask.status).toBe('waiting_approval');
    const firstApprovalId = firstTask.pendingApprovals[0]!.approvalId;
    const secondApprovalId = secondTask.pendingApprovals[0]!.approvalId;

    const idsResolve = await callTool('resolve_approval', {
      approvalIds: [firstApprovalId, secondApprovalId, firstApprovalId],
      decision: 'allow',
    });
    const idsResolved = idsResolve.structured as unknown as {
      resolutions: Array<{ approvalId: string; taskId: string; decision: string }>;
      count: number;
    };
    expect(idsResolved.count).toBe(2);
    expect(idsResolved.resolutions).toHaveLength(2);
    expect(new Set(idsResolved.resolutions.map((res) => res.approvalId))).toEqual(
      new Set([firstApprovalId, secondApprovalId]),
    );
    expect(idsResolve.text).toContain('Resolved 2 approval(s) as "allow"');

    const idsDone = await callTool('wait_task', {
      taskIds: [firstTask.taskId, secondTask.taskId],
      waitMode: 'all',
      waitMs: 5000,
    });
    const idsDoneData = idsDone.structured as unknown as WaitTaskPayload;
    expect(idsDoneData.tasks?.every((task) => task.status === 'completed')).toBe(true);

    const wfDispatch = await callTool('dispatch_workflow', {
      pattern: 'dag',
      cwd: repoDir,
      nodes: [
        { nodeId: 'w1', promptTemplate: 'SLEEP_150_APPROVAL_WF_A', workspaceMode: 'none' },
        { nodeId: 'w2', promptTemplate: 'SLEEP_150_APPROVAL_WF_B', workspaceMode: 'none' },
      ],
    });
    const wfId = (wfDispatch.structured as unknown as CompactWorkflow).workflowId;
    const wfWait = await callTool('wait_workflow', {
      workflowId: wfId,
      mode: 'all_done',
      waitMs: 10000,
    });
    expect((wfWait.structured as unknown as CompactWorkflow).status).toBe('waiting_approval');

    await waitUntil(async () => {
      const status = await callTool('manage_workflow', { workflowId: wfId, action: 'status' });
      const data = status.structured as unknown as ManageResultPayload;
      return (data.pendingApprovals?.length ?? 0) === 2;
    });

    const wfResolve = await callTool('resolve_approval', {
      workflowId: wfId,
      decision: 'allow',
    });
    const wfResolved = wfResolve.structured as unknown as {
      resolutions: Array<{ approvalId: string; taskId: string; decision: string }>;
      count: number;
    };
    expect(wfResolved.count).toBe(2);
    expect(wfResolved.resolutions).toHaveLength(2);
    expect(wfResolved.resolutions.every((res) => res.decision === 'allow')).toBe(true);
    expect(wfResolve.text).toContain('Resolved 2 approval(s) as "allow"');

    const wfDone = await callTool('wait_workflow', {
      workflowId: wfId,
      mode: 'all_done',
      waitMs: 10000,
    });
    const wfDoneData = wfDone.structured as unknown as CompactWorkflow;
    expect(wfDoneData.status).toBe('completed');
    expect(wfDoneData.nodes.every((node) => node.status === 'completed')).toBe(true);

    const appFirst = await callTool('dispatch_task', {
      prompt: 'APPROVAL_APP_BATCH_A',
      cwd: repoDir,
      waitMs: 5000,
    });
    const appSecond = await callTool('dispatch_task', {
      prompt: 'APPROVAL_APP_BATCH_B',
      cwd: repoDir,
      waitMs: 5000,
    });
    const appFirstTask = appFirst.structured as unknown as ApprovalTaskPayload;
    const appSecondTask = appSecond.structured as unknown as ApprovalTaskPayload;
    const appResolve = await callTool('app_resolve_approvals_batch', {
      approvalIds: [
        appFirstTask.pendingApprovals[0]!.approvalId,
        appSecondTask.pendingApprovals[0]!.approvalId,
      ],
      decision: 'allow',
      usageRange: 'today',
    });
    const appResolved = appResolve.structured as unknown as {
      resolutions: Array<{ approvalId: string; decision: string }>;
      state: DashboardState;
    };
    expect(appResolved.resolutions).toHaveLength(2);
    expect(appResolved.state.settings.defaultAgentId).toBe('dsh');
    const appDone = await callTool('wait_task', {
      taskIds: [appFirstTask.taskId, appSecondTask.taskId],
      waitMode: 'all',
      waitMs: 5000,
    });
    expect(
      (appDone.structured as unknown as WaitTaskPayload).tasks?.every(
        (task) => task.status === 'completed',
      ),
    ).toBe(true);

    const missingResult = (await client.callTool({
      name: 'resolve_approval',
      arguments: { decision: 'allow' },
    })) as unknown as ToolResponse;
    expect(missingResult.isError).toBe(true);
    expect(responseText(missingResult)).toContain(
      'Either approvalId, approvalIds, or workflowId must be provided.',
    );
  });

  it('serves app-only workflow wrappers backed by engine records and dashboard state', async () => {
    const dispatched = await callTool('dispatch_workflow', {
      pattern: 'dag',
      cwd: repoDir,
      nodes: [{ nodeId: 'solo', promptTemplate: 'WRITE_SOLO', workspaceMode: 'isolated' }],
    });
    const workflowId = (dispatched.structured as unknown as CompactWorkflow).workflowId;
    const waited = await callTool('wait_workflow', {
      workflowId,
      mode: 'all_done',
      waitMs: 10000,
    });
    expect((waited.structured as unknown as CompactWorkflow).status).toBe('completed');

    const listResult = await callTool('app_get_workflows');
    const listData = listResult.structured as unknown as {
      workflows: Array<{ workflowId: string; status: string }>;
    };
    expect(listData.workflows.some((workflow) => workflow.workflowId === workflowId)).toBe(true);

    const singleResult = await callTool('app_get_workflows', { workflowId });
    const singleData = singleResult.structured as unknown as {
      workflow: { workflowId: string; status: string };
    };
    expect(singleData.workflow.workflowId).toBe(workflowId);
    expect(singleData.workflow.status).toBe('completed');

    const manageResult = await callTool('app_manage_workflow', {
      workflowId,
      action: 'status',
      usageRange: '7d',
    });
    const manageData = manageResult.structured as unknown as {
      result: ManageResultPayload;
      state: DashboardWithWorkflows;
    };
    expect(manageData.result.ok).toBe(true);
    expect(manageData.result.action).toBe('status');
    expect(manageData.state.usageSummary?.range).toBe('7d');
    expect(manageData.state.workflows?.some((workflow) => workflow.workflowId === workflowId)).toBe(
      true,
    );

    const mergeResult = await callTool('app_merge_workflow', {
      workflowId,
      dryRun: false,
      usageRange: '7d',
    });
    const mergeData = mergeResult.structured as unknown as {
      mergeResult: MergeResultPayload;
      state: DashboardWithWorkflows;
    };
    expect(mergeData.mergeResult.ok).toBe(true);
    expect(mergeData.mergeResult.merged).toBe(true);
    expect(mergeData.mergeResult.changedFiles.map((file) => file.path)).toContain('solo.txt');
    expect(mergeData.state.usageSummary?.range).toBe('7d');
    expect(
      mergeData.state.workflows?.find((workflow) => workflow.workflowId === workflowId)?.mergeState,
    ).toBe('merged');
    expect(await readFile(path.join(repoDir, 'solo.txt'), 'utf8')).toBe('from solo\n');
  });

  it('persists scheduling concurrency and fallback settings via app_update_scheduling and clears timeout with null', async () => {
    const updateResult = await callTool('app_update_scheduling', {
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1, 'qoder-desktop': 3 },
      rpmBackoffEnabled: false,
      rpmBackoffMaxWaitMs: 12345,
      defaultTaskTimeoutMs: 60000,
      fallbackChains: {
        dsh: [{ agentId: 'qoder-desktop', model: 'sonnet', reasoningEffort: 'high' }],
      },
      usageRange: '7d',
    });
    const updatedState = updateResult.structured as unknown as DashboardWithWorkflows;
    expect(updatedState.usageSummary?.range).toBe('7d');
    expect(updatedState.scheduling?.maxConcurrentTasks).toBe(2);
    expect(updatedState.scheduling?.perAgentMaxConcurrency).toEqual({
      dsh: 1,
      'qoder-desktop': 3,
    });
    expect(updatedState.scheduling?.rpmBackoffEnabled).toBe(false);
    expect(updatedState.settings.scheduling?.defaultTaskTimeoutMs).toBe(60000);
    expect(updatedState.settings.scheduling?.fallbackChains).toEqual({
      dsh: [{ agentId: 'qoder-desktop', model: 'sonnet', reasoningEffort: 'high' }],
    });

    const persisted = store.getSchedulingSettings();
    expect(persisted).toMatchObject({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1, 'qoder-desktop': 3 },
      rpmBackoffEnabled: false,
      rpmBackoffMaxWaitMs: 12345,
      defaultTaskTimeoutMs: 60000,
      fallbackChains: {
        dsh: [{ agentId: 'qoder-desktop', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });

    const stateResult = await callTool('app_get_state', { usageRange: '30d' });
    const state = stateResult.structured as unknown as DashboardWithWorkflows;
    expect(state.usageSummary?.range).toBe('30d');
    expect(state.scheduling?.maxConcurrentTasks).toBe(2);
    expect(state.scheduling?.perAgentMaxConcurrency).toEqual({ dsh: 1, 'qoder-desktop': 3 });
    expect(state.settings.scheduling?.defaultTaskTimeoutMs).toBe(60000);
    expect(state.settings.scheduling?.fallbackChains).toEqual({
      dsh: [{ agentId: 'qoder-desktop', model: 'sonnet', reasoningEffort: 'high' }],
    });

    const reloaded = new ConfigStore(store.dataDir);
    await reloaded.load();
    const reloadedScheduling: SchedulingSettings = reloaded.getSchedulingSettings();
    expect(reloadedScheduling).toMatchObject({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1, 'qoder-desktop': 3 },
      rpmBackoffEnabled: false,
      rpmBackoffMaxWaitMs: 12345,
      defaultTaskTimeoutMs: 60000,
      fallbackChains: {
        dsh: [{ agentId: 'qoder-desktop', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });

    const clearResult = await callTool('app_update_scheduling', {
      defaultTaskTimeoutMs: null,
      usageRange: 'today',
    });
    const clearedState = clearResult.structured as unknown as DashboardWithWorkflows;
    expect(clearedState.usageSummary?.range).toBe('today');
    expect(clearedState.settings.scheduling?.defaultTaskTimeoutMs).toBeUndefined();
    expect(clearedState.scheduling?.maxConcurrentTasks).toBe(2);
    expect(clearedState.scheduling?.perAgentMaxConcurrency).toEqual({
      dsh: 1,
      'qoder-desktop': 3,
    });
    expect(clearedState.settings.scheduling?.fallbackChains).toEqual({
      dsh: [{ agentId: 'qoder-desktop', model: 'sonnet', reasoningEffort: 'high' }],
    });
    expect(store.getSchedulingSettings().defaultTaskTimeoutMs).toBeUndefined();
    expect(store.getSchedulingSettings().maxConcurrentTasks).toBe(2);
  });
});
