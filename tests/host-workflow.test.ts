import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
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
import { TaskManager } from '../src/server/tasks/manager.js';
import { WorkflowEngine } from '../src/server/workflows/engine.js';
import type { AgentConfig, HostHandoff } from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const managers: TaskManager[] = [];
const engines: WorkflowEngine[] = [];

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
  const dir = await makeTempDir('ac-host-wf-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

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

interface RecordedRequest {
  agentId: string;
  prompt: string;
  cwd: string;
  permission?: string;
}

interface SharedState {
  requests: RecordedRequest[];
}

class MockAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;

  constructor(
    config: AgentConfig,
    private readonly state: SharedState,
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
    const sessionId = request.sessionId ?? `ses_${this.config.id}_${this.counter}`;
    callbacks.onSessionCreated?.(sessionId);
    this.state.requests.push({
      agentId: this.config.id,
      prompt: request.prompt,
      cwd: request.cwd,
      ...(request.permission ? { permission: request.permission } : {}),
    });
    const prompt = request.prompt;
    if (prompt.includes('Review the Maker') && /VERDICT/i.test(prompt)) {
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: 'Solid work.\nVERDICT: APPROVE',
      };
    }
    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `dsh_done:${prompt}`,
    };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

async function createHarness() {
  const dataDir = await makeTempDir('ac-host-wf-data-');
  const repoDir = await initRepo();
  const store = new ConfigStore(dataDir);
  await store.load();
  await store.updateSettings({
    autoWorktree: false,
    defaultPermission: 'workspace-write',
    defaultAgentId: 'dsh',
    scheduling: {
      maxConcurrentTasks: 8,
      rpmBackoffEnabled: false,
      perAgentMaxConcurrency: { dsh: 8, 'antigravity-subagent': 8 },
    },
  });
  const state: SharedState = { requests: [] };
  const bridge = new HostBridge();
  const registry = new AdapterRegistry(
    store,
    (cfg) => (cfg.protocol === 'host' ? new HostAdapter(cfg, bridge) : new MockAdapter(cfg, state)),
    { hostBridge: bridge },
  );
  const manager = new TaskManager(store, registry, undefined, { hostBridge: bridge });
  await manager.load();
  managers.push(manager);
  const engine = new WorkflowEngine(store, manager);
  await engine.load();
  engines.push(engine);
  return { dataDir, repoDir, store, manager, engine, bridge, state };
}

async function waitForNodePendingHost(
  engine: WorkflowEngine,
  manager: TaskManager,
  workflowId: string,
  nodeId: string,
): Promise<{ taskId: string; handoff: HostHandoff }> {
  let found: { taskId: string; handoff: HostHandoff } | undefined;
  await waitUntil(() => {
    const workflow = engine.getWorkflow(workflowId);
    const node = workflow?.nodes.find((candidate) => candidate.nodeId === nodeId);
    const task = node?.taskId ? manager.getTask(node.taskId) : undefined;
    if (task && task.status === 'running' && task.hostHandoff?.state === 'pending') {
      found = { taskId: task.taskId, handoff: task.hostHandoff };
      return true;
    }
    return false;
  });
  return found!;
}

afterEach(async () => {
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

describe('WorkflowEngine host subagent nodes', () => {
  it('pauses a DAG on a host node, reports pending handoffs, and resumes after completion', async () => {
    const { engine, manager, repoDir, state } = await createHarness();

    const dispatched = await engine.dispatchWorkflow({
      name: 'Host DAG',
      cwd: repoDir,
      waitMs: 0,
      nodes: [
        {
          nodeId: 'host_a',
          agentId: 'antigravity-subagent',
          permission: 'read-only',
          workspaceMode: 'none',
          promptTemplate: 'HOST_TASK_A',
        },
        {
          nodeId: 'ext_b',
          agentId: 'dsh',
          dependsOn: ['host_a'],
          workspaceMode: 'none',
          promptTemplate: 'EXT_B {{deps.host_a.output}}',
        },
      ],
    });

    const pending = await waitForNodePendingHost(
      engine,
      manager,
      dispatched.workflowId,
      'host_a',
    );
    expect(pending.handoff.suggestedSubagent).toBe('research');
    expect(pending.handoff.prompt).toContain('HOST_TASK_A');
    expect(pending.handoff.prompt).toContain('[Host Subagent Contract]');
    expect(state.requests).toHaveLength(0);

    const waitStartedAt = Date.now();
    const early = await engine.waitWorkflow(dispatched.workflowId, {
      mode: 'all_done',
      waitMs: 5000,
    });
    expect(Date.now() - waitStartedAt).toBeLessThan(2000);
    expect(early.status).toBe('running');
    expect(early.nodes.find((node) => node.nodeId === 'host_a')?.status).toBe('running');
    expect(early.nodes.find((node) => node.nodeId === 'ext_b')?.status).toBe('pending');

    const status = await engine.manageWorkflow({
      workflowId: dispatched.workflowId,
      action: 'status',
    });
    expect(status.pendingHostHandoffs).toHaveLength(1);
    expect(status.pendingHostHandoffs?.[0]?.taskId).toBe(pending.taskId);
    expect(status.pendingHostHandoffs?.[0]?.handoffId).toBe(pending.handoff.handoffId);

    const completedTask = await manager.completeHostTask({
      taskId: pending.taskId,
      outputText: 'HOST_A_REPORT',
      waitMs: 5000,
    });
    expect(completedTask.status).toBe('completed');
    expect(completedTask.outputText).toBe('HOST_A_REPORT');

    const final = await engine.waitWorkflow(dispatched.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(final.status).toBe('completed');
    expect(final.nodes.find((node) => node.nodeId === 'host_a')?.outputText).toBe(
      'HOST_A_REPORT',
    );
    expect(final.nodes.find((node) => node.nodeId === 'ext_b')?.status).toBe('completed');
    expect(
      state.requests.some(
        (request) =>
          request.agentId === 'dsh' && request.prompt.includes('EXT_B HOST_A_REPORT'),
      ),
    ).toBe(true);

    const finalStatus = await engine.manageWorkflow({
      workflowId: dispatched.workflowId,
      action: 'status',
    });
    expect(finalStatus.pendingHostHandoffs).toEqual([]);
  });

  it('retries a failed host node and falls back to an external agent', async () => {
    const { engine, manager, repoDir, state } = await createHarness();

    const dispatched = await engine.dispatchWorkflow({
      name: 'Host Retry Fallback',
      cwd: repoDir,
      waitMs: 0,
      nodes: [
        {
          nodeId: 'host_try',
          agentId: 'antigravity-subagent',
          workspaceMode: 'none',
          promptTemplate: 'TRY_HOST_TASK',
          maxRetries: 1,
          fallbackChain: [{ agentId: 'dsh' }],
        },
      ],
    });

    const firstPending = await waitForNodePendingHost(
      engine,
      manager,
      dispatched.workflowId,
      'host_try',
    );
    const firstFailed = await manager.completeHostTask({
      taskId: firstPending.taskId,
      status: 'failed',
      error: 'first host failure',
      waitMs: 5000,
    });
    expect(firstFailed.status).toBe('failed');

    let retryPending: { taskId: string; handoff: HostHandoff } | undefined;
    await waitUntil(() => {
      const workflow = engine.getWorkflow(dispatched.workflowId);
      const node = workflow?.nodes.find((candidate) => candidate.nodeId === 'host_try');
      if (!node?.taskId || node.taskId === firstPending.taskId) return false;
      const task = manager.getTask(node.taskId);
      if (task && task.status === 'running' && task.hostHandoff?.state === 'pending') {
        retryPending = { taskId: task.taskId, handoff: task.hostHandoff };
        return true;
      }
      return false;
    });

    const secondFailed = await manager.completeHostTask({
      taskId: retryPending!.taskId,
      status: 'failed',
      error: 'second host failure',
      waitMs: 5000,
    });
    expect(secondFailed.status).toBe('failed');

    const final = await engine.waitWorkflow(dispatched.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(final.status).toBe('completed');
    const node = final.nodes.find((candidate) => candidate.nodeId === 'host_try');
    expect(node?.status).toBe('completed');
    expect(node?.attemptTaskIds.length).toBeGreaterThanOrEqual(3);
    const finalTask = node?.taskId ? manager.getTask(node.taskId) : undefined;
    expect(finalTask?.agentId).toBe('dsh');
    expect(finalTask?.status).toBe('completed');
    expect(
      state.requests.some(
        (request) =>
          request.agentId === 'dsh' && request.prompt.includes('TRY_HOST_TASK'),
      ),
    ).toBe(true);
    expect(manager.listPendingHostHandoffs()).toEqual([]);
  });

  it('cancels sibling pending host handoffs in fail_fast mode', async () => {
    const { engine, manager, repoDir } = await createHarness();

    const dispatched = await engine.dispatchWorkflow({
      name: 'Host Fail Fast',
      cwd: repoDir,
      onNodeError: 'fail_fast',
      waitMs: 0,
      nodes: [
        {
          nodeId: 'h1',
          agentId: 'antigravity-subagent',
          workspaceMode: 'none',
          promptTemplate: 'FF_HOST_1',
        },
        {
          nodeId: 'h2',
          agentId: 'antigravity-subagent',
          workspaceMode: 'none',
          promptTemplate: 'FF_HOST_2',
        },
      ],
    });

    const pending1 = await waitForNodePendingHost(engine, manager, dispatched.workflowId, 'h1');
    const pending2 = await waitForNodePendingHost(engine, manager, dispatched.workflowId, 'h2');

    const failed = await manager.completeHostTask({
      taskId: pending1.taskId,
      status: 'failed',
      error: 'host node failed',
      waitMs: 5000,
    });
    expect(failed.status).toBe('failed');

    await waitUntil(() => {
      const workflow = engine.getWorkflow(dispatched.workflowId);
      const task2 = manager.getTask(pending2.taskId);
      return (
        workflow?.status === 'failed' &&
        task2?.status === 'cancelled' &&
        task2.hostHandoff?.state === 'cancelled'
      );
    });
    const final = engine.getWorkflow(dispatched.workflowId);
    expect(final?.status).toBe('failed');
    const task2 = manager.getTask(pending2.taskId);
    expect(task2?.status).toBe('cancelled');
    expect(task2?.hostHandoff?.state).toBe('cancelled');
    expect(manager.listPendingHostHandoffs()).toEqual([]);
    const status = await engine.manageWorkflow({
      workflowId: dispatched.workflowId,
      action: 'status',
    });
    expect(status.pendingHostHandoffs).toEqual([]);
  });

  it('cancels pending host handoffs when the workflow is cancelled', async () => {
    const { engine, manager, repoDir } = await createHarness();
    const dispatched = await engine.dispatchWorkflow({
      name: 'Host Cancel Workflow',
      cwd: repoDir,
      waitMs: 0,
      nodes: [
        {
          nodeId: 'host_cancel',
          agentId: 'antigravity-subagent',
          workspaceMode: 'none',
          promptTemplate: 'CANCEL_HOST_TASK',
        },
      ],
    });
    const pending = await waitForNodePendingHost(
      engine,
      manager,
      dispatched.workflowId,
      'host_cancel',
    );
    const cancelled = await engine.manageWorkflow({
      workflowId: dispatched.workflowId,
      action: 'cancel',
    });
    expect(cancelled.ok).toBe(true);
    expect(cancelled.workflow.status).toBe('cancelled');
    const task = manager.getTask(pending.taskId);
    expect(task?.status).toBe('cancelled');
    expect(task?.hostHandoff?.state).toBe('cancelled');
    expect(manager.listPendingHostHandoffs()).toEqual([]);
  });

  it('supports host subagent roles in maker_checker, best_of_n, and map_reduce patterns', async () => {
    const { engine, manager, repoDir, state } = await createHarness();

    const makerChecker = await engine.dispatchWorkflow({
      pattern: 'maker_checker',
      name: 'Host Maker Checker',
      cwd: repoDir,
      prompt: 'MAKE_FEATURE',
      maxRounds: 1,
      maker: { agentId: 'antigravity-subagent' },
      checker: { agentId: 'dsh' },
    });
    const makerPending = await waitForNodePendingHost(
      engine,
      manager,
      makerChecker.workflowId,
      'maker_r1',
    );
    const makerDone = await manager.completeHostTask({
      taskId: makerPending.taskId,
      outputText: 'MADE_FEATURE_RESULT',
      waitMs: 5000,
    });
    expect(makerDone.status).toBe('completed');
    const makerFinal = await engine.waitWorkflow(makerChecker.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(makerFinal.status).toBe('completed');
    expect(makerFinal.nodes.find((node) => node.nodeId === 'checker_r1')?.status).toBe(
      'completed',
    );
    expect(
      state.requests.some(
        (request) =>
          request.agentId === 'dsh' &&
          request.prompt.includes('MADE_FEATURE_RESULT') &&
          /VERDICT/i.test(request.prompt),
      ),
    ).toBe(true);

    const bestOfN = await engine.dispatchWorkflow({
      pattern: 'best_of_n',
      name: 'Host Best of N',
      cwd: repoDir,
      prompt: 'BON_TASK',
      candidates: [
        { id: 'host_cand', agentId: 'antigravity-subagent' },
        { id: 'dsh_cand', agentId: 'dsh' },
      ],
      judge: { agentId: 'dsh' },
    });
    const hostCandPending = await waitForNodePendingHost(
      engine,
      manager,
      bestOfN.workflowId,
      'host_cand',
    );
    const hostCandDone = await manager.completeHostTask({
      taskId: hostCandPending.taskId,
      outputText: 'HOST_CAND_RESULT',
      waitMs: 5000,
    });
    expect(hostCandDone.status).toBe('completed');
    const bonFinal = await engine.waitWorkflow(bestOfN.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(bonFinal.status).toBe('waiting_gate');
    expect(bonFinal.nodes.find((node) => node.nodeId === 'host_cand')?.status).toBe('completed');
    expect(bonFinal.nodes.find((node) => node.nodeId === 'dsh_cand')?.status).toBe('completed');
    expect(bonFinal.nodes.find((node) => node.nodeId === 'judge')?.status).toBe('completed');
    expect(bonFinal.nodes.find((node) => node.nodeId === 'arena_decision')?.status).toBe(
      'waiting_gate',
    );
    expect(
      state.requests.some(
        (request) =>
          request.agentId === 'dsh' &&
          request.prompt.includes('You are the Judge') &&
          request.prompt.includes('HOST_CAND_RESULT'),
      ),
    ).toBe(true);

    const mapReduce = await engine.dispatchWorkflow({
      pattern: 'map_reduce',
      name: 'Host Map Reduce',
      cwd: repoDir,
      items: [
        { id: 'one', value: 'ALPHA' },
        { id: 'two', value: 'BETA' },
      ],
      mapPromptTemplate: 'MAP_ITEM {{item.value}}',
      mapAgent: {
        agentId: 'antigravity-subagent',
        workspaceMode: 'none',
        permission: 'read-only',
      },
      reducePromptTemplate: 'REDUCE_ITEMS',
      reduceAgent: { agentId: 'dsh', workspaceMode: 'none' },
    });
    const mapOnePending = await waitForNodePendingHost(
      engine,
      manager,
      mapReduce.workflowId,
      'map_one',
    );
    const mapTwoPending = await waitForNodePendingHost(
      engine,
      manager,
      mapReduce.workflowId,
      'map_two',
    );
    expect(mapOnePending.handoff.prompt).toContain('MAP_ITEM ALPHA');
    expect(mapTwoPending.handoff.prompt).toContain('MAP_ITEM BETA');
    expect(
      (
        await manager.completeHostTask({
          taskId: mapOnePending.taskId,
          outputText: 'MAP_ONE_RESULT',
          waitMs: 5000,
        })
      ).status,
    ).toBe('completed');
    expect(
      (
        await manager.completeHostTask({
          taskId: mapTwoPending.taskId,
          outputText: 'MAP_TWO_RESULT',
          waitMs: 5000,
        })
      ).status,
    ).toBe('completed');
    const mrFinal = await engine.waitWorkflow(mapReduce.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(mrFinal.status).toBe('completed');
    expect(mrFinal.nodes.find((node) => node.nodeId === 'reduce')?.status).toBe('completed');
    expect(
      state.requests.some(
        (request) =>
          request.agentId === 'dsh' &&
          request.prompt.includes('REDUCE_ITEMS') &&
          request.prompt.includes('MAP_ONE_RESULT') &&
          request.prompt.includes('MAP_TWO_RESULT'),
      ),
    ).toBe(true);
  });
});
