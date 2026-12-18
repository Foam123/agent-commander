import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import {
  ConfigStore,
  type SettingsUpdatePatch,
} from '../src/server/config/store.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import type {
  AgentConfig,
  AgentQuotaConfig,
  SchedulingSettings,
  TaskRecord,
  WorkflowRecord,
  WorktreeInfo,
} from '../src/shared/types.js';

const tempDirs: string[] = [];
const managers: TaskManager[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) {
    managers.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface SharedAdapterState {
  started: string[];
  finished: string[];
  active: number;
  maxActive: number;
  gates: Map<string, Deferred<void>>;
  cancelCalls: string[];
  hangResolvers: Map<string, (result: AdapterTurnResult) => void>;
}

function createSharedState(): SharedAdapterState {
  return {
    started: [],
    finished: [],
    active: 0,
    maxActive: 0,
    gates: new Map(),
    cancelCalls: [],
    hangResolvers: new Map(),
  };
}

function addGate(state: SharedAdapterState, prompt: string): () => void {
  const gate = createDeferred<void>();
  state.gates.set(prompt, gate);
  return () => gate.resolve();
}

const DEFAULT_TEST_USAGE = {
  used: 10,
  size: 1000,
  totalTokens: 10,
  inputTokens: 5,
  outputTokens: 5,
};

class TestAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private readonly state: SharedAdapterState;
  private counter = 0;

  constructor(config: AgentConfig, state: SharedAdapterState) {
    this.config = config;
    this.state = state;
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
    const prompt = request.prompt;
    this.state.started.push(prompt);
    this.state.active += 1;
    this.state.maxActive = Math.max(this.state.maxActive, this.state.active);
    const sessionId = request.sessionId ?? `ses_sched_${this.config.id}_${++this.counter}`;
    callbacks.onSessionCreated?.(sessionId);

    try {
      const gate = this.state.gates.get(prompt);
      if (gate) {
        await gate.promise;
      }

      const sleepMatch = /SLEEP_(\d+)/.exec(prompt);
      if (sleepMatch) {
        await sleep(Number(sleepMatch[1]));
      }

      if (prompt.includes('HANG')) {
        return await new Promise<AdapterTurnResult>((resolve) => {
          this.state.hangResolvers.set(sessionId, resolve);
        });
      }

      if (prompt.includes('APPROVAL') || prompt.includes('DANGEROUS')) {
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

      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: `done:${prompt}`,
        usage: { ...DEFAULT_TEST_USAGE },
      };
    } finally {
      this.state.active -= 1;
      this.state.finished.push(prompt);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    this.state.cancelCalls.push(sessionId);
    const resolver = this.state.hangResolvers.get(sessionId);
    if (resolver) {
      this.state.hangResolvers.delete(sessionId);
      resolver({ sessionId, stopReason: 'cancelled', outputText: 'cancelled by timeout' });
    }
  }

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {}
}

async function createManager(options?: {
  autoWorktree?: boolean;
  defaultPermission?: SettingsUpdatePatch['defaultPermission'];
  scheduling?: Partial<SchedulingSettings>;
}) {
  const dataDir = await makeTempDir('ac-sched-data-');
  const workspace = await makeTempDir('ac-sched-ws-');
  const store = new ConfigStore(dataDir);
  await store.load();
  await store.updateSettings({
    autoWorktree: options?.autoWorktree ?? false,
    defaultPermission: options?.defaultPermission ?? 'full-access',
    ...(options?.scheduling ? { scheduling: options.scheduling } : {}),
  });
  const state = createSharedState();
  const registry = new AdapterRegistry(store, (cfg) => new TestAdapter(cfg, state));
  const manager = new TaskManager(store, registry);
  await manager.load();
  managers.push(manager);
  return { dataDir, workspace, store, registry, state, manager };
}

describe('TaskManager scheduling, batching, and lifecycle extensions', () => {
  it('enforces the global concurrency limit and surfaces queuePosition/queueReason', async () => {
    const { workspace, state, manager } = await createManager({
      scheduling: {
        maxConcurrentTasks: 2,
        perAgentMaxConcurrency: { dsh: 10 },
        rpmBackoffEnabled: false,
      },
    });
    const releaseG1 = addGate(state, 'G1');
    const releaseG2 = addGate(state, 'G2');
    const releaseG3 = addGate(state, 'G3');
    const releaseG4 = addGate(state, 'G4');

    const t1 = await manager.dispatchTask({ prompt: 'G1', cwd: workspace, waitMs: 0 });
    const t2 = await manager.dispatchTask({ prompt: 'G2', cwd: workspace, waitMs: 0 });
    const t3 = await manager.dispatchTask({ prompt: 'G3', cwd: workspace, waitMs: 0 });
    const t4 = await manager.dispatchTask({ prompt: 'G4', cwd: workspace, waitMs: 0 });

    expect(t1.status).toBe('running');
    expect(t2.status).toBe('running');
    expect(t3.status).toBe('queued');
    expect(t3.queuePosition).toBe(1);
    expect(t3.queueReason).toBe('global_limit');
    expect(t4.status).toBe('queued');
    expect(t4.queuePosition).toBe(2);
    expect(t4.queueReason).toBe('global_limit');

    expect(state.started).toEqual(['G1', 'G2']);
    const snapshot = manager.getSchedulingSnapshot();
    expect(snapshot.runningGlobal).toBe(2);
    expect(snapshot.queuedCount).toBe(2);
    expect(snapshot.queuedTasks.map((item) => item.taskId)).toEqual([t3.taskId, t4.taskId]);
    expect(manager.listTasks().filter((task) => task.status === 'running')).toHaveLength(2);

    releaseG1();
    releaseG2();
    releaseG3();
    releaseG4();
    const finished = await manager.waitTasks(
      [t1.taskId, t2.taskId, t3.taskId, t4.taskId],
      { waitMode: 'all', waitMs: 5000 },
    );
    expect(finished.every((task) => task.status === 'completed')).toBe(true);
    expect(state.maxActive).toBe(2);
    expect(manager.getSchedulingSnapshot().queuedCount).toBe(0);
    expect(
      finished.every(
        (task) => task.queuePosition === undefined && task.queueReason === undefined,
      ),
    ).toBe(true);
  });

  it('enforces per-agent limits without head-of-line blocking other agents', async () => {
    const { workspace, state, manager } = await createManager({
      scheduling: {
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 1, 'qoder-desktop': 4 },
        rpmBackoffEnabled: false,
      },
    });
    const releaseA1 = addGate(state, 'A1');
    const releaseA2 = addGate(state, 'A2');
    const releaseB1 = addGate(state, 'B1');

    const a1 = await manager.dispatchTask({
      prompt: 'A1',
      cwd: workspace,
      agentId: 'dsh',
      waitMs: 0,
    });
    const a2 = await manager.dispatchTask({
      prompt: 'A2',
      cwd: workspace,
      agentId: 'dsh',
      priority: 100,
      waitMs: 0,
    });
    const b1 = await manager.dispatchTask({
      prompt: 'B1',
      cwd: workspace,
      agentId: 'qoder-desktop',
      waitMs: 0,
    });

    expect(a1.status).toBe('running');
    expect(a2.status).toBe('queued');
    expect(a2.queueReason).toBe('agent_limit');
    expect(a2.queuePosition).toBe(1);
    expect(b1.status).toBe('running');
    expect(state.started).toEqual(['A1', 'B1']);

    const snapshot = manager.getSchedulingSnapshot();
    expect(snapshot.runningByAgent).toEqual({ dsh: 1, 'qoder-desktop': 1 });
    expect(snapshot.queuedByAgent).toEqual({ dsh: 1 });

    releaseA1();
    releaseA2();
    releaseB1();
    const finished = await manager.waitTasks([a1.taskId, a2.taskId, b1.taskId], {
      waitMode: 'all',
      waitMs: 5000,
    });
    expect(finished.every((task) => task.status === 'completed')).toBe(true);
  });

  it('runs queued tasks in priority order', async () => {
    const { workspace, state, manager } = await createManager({
      scheduling: {
        maxConcurrentTasks: 1,
        perAgentMaxConcurrency: { dsh: 10 },
        rpmBackoffEnabled: false,
      },
    });
    const releaseBlocker = addGate(state, 'BLOCKER');

    const blocker = await manager.dispatchTask({
      prompt: 'BLOCKER',
      cwd: workspace,
      waitMs: 0,
    });
    const low = await manager.dispatchTask({
      prompt: 'LOW_PRIORITY',
      cwd: workspace,
      priority: 1,
      waitMs: 0,
    });
    const high = await manager.dispatchTask({
      prompt: 'HIGH_PRIORITY',
      cwd: workspace,
      priority: 10,
      waitMs: 0,
    });

    expect(blocker.status).toBe('running');
    expect(high.status).toBe('queued');
    expect(high.queuePosition).toBe(1);
    expect(manager.getTask(low.taskId)?.queuePosition).toBe(2);
    expect(manager.getSchedulingSnapshot().queuedTasks.map((item) => item.taskId)).toEqual([
      high.taskId,
      low.taskId,
    ]);

    releaseBlocker();
    const finished = await manager.waitTasks(
      [blocker.taskId, low.taskId, high.taskId],
      { waitMode: 'all', waitMs: 5000 },
    );
    expect(finished.every((task) => task.status === 'completed')).toBe(true);
    expect(state.started).toEqual(['BLOCKER', 'HIGH_PRIORITY', 'LOW_PRIORITY']);
  });

  it('cancels a queued task before it starts', async () => {
    const { workspace, state, manager } = await createManager({
      scheduling: {
        maxConcurrentTasks: 1,
        perAgentMaxConcurrency: { dsh: 10 },
        rpmBackoffEnabled: false,
      },
    });
    const releaseRunning = addGate(state, 'RUNNING_TASK');

    const running = await manager.dispatchTask({
      prompt: 'RUNNING_TASK',
      cwd: workspace,
      waitMs: 0,
    });
    const queued = await manager.dispatchTask({
      prompt: 'QUEUED_TASK',
      cwd: workspace,
      waitMs: 0,
    });
    expect(queued.status).toBe('queued');
    expect(queued.queuePosition).toBe(1);
    expect(manager.getSchedulingSnapshot().queuedCount).toBe(1);

    const cancelled = await manager.cancelTask(queued.taskId);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.stopReason).toBe('cancelled');
    expect(cancelled.queuePosition).toBeUndefined();
    expect(cancelled.queueReason).toBeUndefined();
    expect('queuePosition' in cancelled).toBe(false);
    expect('queueReason' in cancelled).toBe(false);
    expect(cancelled.completedAt).toBeDefined();
    expect(manager.getSchedulingSnapshot().queuedCount).toBe(0);
    expect(state.started).toEqual(['RUNNING_TASK']);

    releaseRunning();
    const finished = await manager.waitTask(running.taskId, 5000);
    expect(finished.status).toBe('completed');
    await sleep(20);
    expect(state.started).toEqual(['RUNNING_TASK']);
  });

  it('queues rpm-only blocks with rpm_backoff but still throws on hard daily token limits', async () => {
    const { workspace, store, manager } = await createManager({
      scheduling: {
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 4 },
        rpmBackoffEnabled: true,
        rpmBackoffMaxWaitMs: 65_000,
      },
    });
    const softQuota: AgentQuotaConfig = {
      agentId: 'dsh',
      rpmLimit: 1,
      dailyTokenLimit: 100_000,
      enforcement: 'block',
    };
    await store.saveAgentQuota(softQuota);

    const first = await manager.dispatchTask({
      prompt: 'RPM_FIRST',
      cwd: workspace,
      waitMs: 5000,
    });
    expect(first.status).toBe('completed');
    const firstQuota = manager.getAgentQuotaStatus('dsh');
    expect(firstQuota.blocked).toBe(true);
    expect(firstQuota.rpmPct).toBeGreaterThanOrEqual(100);

    const second = await manager.dispatchTask({
      prompt: 'RPM_SECOND',
      cwd: workspace,
      waitMs: 80,
    });
    expect(second.status).toBe('queued');
    expect(second.queueReason).toBe('rpm_backoff');
    expect(second.queuePosition).toBe(1);
    expect(second.error).toBeUndefined();
    expect(manager.getSchedulingSnapshot().queuedTasks[0]).toMatchObject({
      taskId: second.taskId,
      reason: 'rpm_backoff',
    });

    const cancelled = await manager.cancelTask(second.taskId);
    expect(cancelled.status).toBe('cancelled');
    expect(manager.getSchedulingSnapshot().queuedCount).toBe(0);

    await manager.resetUsageLedger();
    await store.saveAgentQuota({
      agentId: 'dsh',
      dailyTokenLimit: 10,
      rpmLimit: 1,
      enforcement: 'block',
    });
    const hardFirst = await manager.dispatchTask({
      prompt: 'HARD_FIRST',
      cwd: workspace,
      waitMs: 5000,
    });
    expect(hardFirst.status).toBe('completed');
    const hardQuota = manager.getAgentQuotaStatus('dsh');
    expect(hardQuota.blocked).toBe(true);
    expect(hardQuota.dailyTokenPct).toBeGreaterThanOrEqual(100);

    await expect(
      manager.dispatchTask({ prompt: 'HARD_BLOCKED', cwd: workspace, waitMs: 5000 }),
    ).rejects.toThrow(
      /Quota exceeded for agent "dsh" \(enforcement=block\): .*Daily token limit exceeded/,
    );
  });

  it('fails a task with a timeout error when it exceeds timeoutMs', async () => {
    const { workspace, state, manager } = await createManager();

    const task = await manager.dispatchTask({
      prompt: 'HANG_FOREVER',
      cwd: workspace,
      waitMs: 3000,
      timeoutMs: 80,
    });
    expect(task.status).toBe('failed');
    expect(task.error).toBe('Task timed out after 80ms');
    expect(task.completedAt).toBeDefined();
    expect(state.cancelCalls).toHaveLength(1);

    await sleep(30);
    const settled = manager.getTask(task.taskId);
    expect(settled?.status).toBe('failed');
    expect(settled?.error).toBe('Task timed out after 80ms');
  });

  it('waitTasks with waitMode any returns when the first task reaches a stop point', async () => {
    const { workspace, manager } = await createManager({
      scheduling: {
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 4 },
        rpmBackoffEnabled: false,
      },
    });

    const slow = await manager.dispatchTask({ prompt: 'SLEEP_250', cwd: workspace, waitMs: 0 });
    const fast = await manager.dispatchTask({ prompt: 'SLEEP_30', cwd: workspace, waitMs: 0 });

    const results = await manager.waitTasks([slow.taskId, fast.taskId], {
      waitMode: 'any',
      waitMs: 2000,
    });
    expect(results.map((task) => task.taskId)).toEqual([slow.taskId, fast.taskId]);
    expect(results[1]?.status).toBe('completed');
    expect(results[0]?.status).toBe('running');

    const slowDone = await manager.waitTask(slow.taskId, 3000);
    expect(slowDone.status).toBe('completed');
  });

  it('waitTasks with waitMode all waits for terminal states and returns early on waiting_approval', async () => {
    const { workspace, manager } = await createManager({
      defaultPermission: 'workspace-write',
      scheduling: {
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 4 },
        rpmBackoffEnabled: false,
      },
    });

    const t1 = await manager.dispatchTask({ prompt: 'SLEEP_40', cwd: workspace, waitMs: 0 });
    const t2 = await manager.dispatchTask({ prompt: 'SLEEP_100', cwd: workspace, waitMs: 0 });
    const completed = await manager.waitTasks([t1.taskId, t2.taskId], {
      waitMode: 'all',
      waitMs: 3000,
    });
    expect(completed.every((task) => task.status === 'completed')).toBe(true);

    await expect(manager.waitTasks(['missing-task'], { waitMode: 'any', waitMs: 100 })).rejects.toThrow(
      'Unknown taskId: missing-task',
    );

    const slow = await manager.dispatchTask({ prompt: 'SLEEP_500', cwd: workspace, waitMs: 0 });
    const approval = await manager.dispatchTask({
      prompt: 'SLEEP_60_APPROVAL',
      cwd: workspace,
      waitMs: 0,
    });

    const pausedResults = await manager.waitTasks([slow.taskId, approval.taskId], {
      waitMode: 'all',
      waitMs: 3000,
    });
    expect(pausedResults[1]?.status).toBe('waiting_approval');
    expect(pausedResults[0]?.status).toBe('running');
    expect(pausedResults[1]?.pendingApprovals).toHaveLength(1);

    const approvalId = pausedResults[1]!.pendingApprovals[0]!.approvalId;
    await manager.resolveApproval(approvalId, 'allow');
    const approvalDone = await manager.waitTask(approval.taskId, 3000);
    expect(approvalDone.status).toBe('completed');
    const slowDone = await manager.waitTask(slow.taskId, 3000);
    expect(slowDone.status).toBe('completed');
  });

  it('resolves approvals in batches by approvalIds and workflowId, and records deniedByApproval', async () => {
    const { workspace, manager } = await createManager({
      defaultPermission: 'workspace-write',
      scheduling: {
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 4 },
        rpmBackoffEnabled: false,
      },
    });

    const idsTask = await manager.dispatchTask({
      prompt: 'APPROVAL_IDS',
      cwd: workspace,
      workflowId: 'wf-ids',
      waitMs: 3000,
    });
    expect(idsTask.status).toBe('waiting_approval');
    const approvalId = idsTask.pendingApprovals[0]!.approvalId;

    const idResults = await manager.resolveApprovalsBatch({
      approvalIds: [approvalId, approvalId],
      decision: 'allow',
    });
    expect(idResults).toHaveLength(1);
    expect(idResults[0]).toMatchObject({
      ok: true,
      alreadyResolved: false,
      approvalId,
      taskId: idsTask.taskId,
      decision: 'allow',
    });
    const idsDone = await manager.waitTask(idsTask.taskId, 3000);
    expect(idsDone.status).toBe('completed');
    expect(idsDone.deniedByApproval).toBeUndefined();

    const b1 = await manager.dispatchTask({
      prompt: 'APPROVAL_B1',
      cwd: workspace,
      workflowId: 'wf-batch',
      waitMs: 3000,
    });
    const b2 = await manager.dispatchTask({
      prompt: 'APPROVAL_B2',
      cwd: workspace,
      workflowId: 'wf-batch',
      waitMs: 3000,
    });
    const other = await manager.dispatchTask({
      prompt: 'APPROVAL_OTHER',
      cwd: workspace,
      workflowId: 'wf-other',
      waitMs: 3000,
    });
    expect(b1.status).toBe('waiting_approval');
    expect(b2.status).toBe('waiting_approval');
    expect(other.status).toBe('waiting_approval');

    const denyResults = await manager.resolveApprovalsBatch({
      workflowId: 'wf-batch',
      decision: 'deny',
    });
    expect(denyResults).toHaveLength(2);
    expect(denyResults.every((result) => result.ok && result.decision === 'deny')).toBe(true);
    expect(denyResults.map((result) => result.taskId).sort()).toEqual(
      [b1.taskId, b2.taskId].sort(),
    );
    expect(manager.getTask(b1.taskId)?.deniedByApproval).toBe(true);
    expect(manager.getTask(b2.taskId)?.deniedByApproval).toBe(true);

    const otherPending = manager.getTask(other.taskId);
    expect(otherPending?.status).toBe('waiting_approval');
    expect(otherPending?.pendingApprovals).toHaveLength(1);

    const deniedFinished = await manager.waitTasks([b1.taskId, b2.taskId], {
      waitMode: 'all',
      waitMs: 3000,
    });
    expect(
      deniedFinished.every(
        (task) => task.status === 'completed' && task.deniedByApproval === true,
      ),
    ).toBe(true);

    await manager.resolveApproval(otherPending!.pendingApprovals[0]!.approvalId, 'allow');
    const otherDone = await manager.waitTask(other.taskId, 3000);
    expect(otherDone.status).toBe('completed');
  });

  it('reuses precreated worktrees and exposes metadata, task events, active paths, and dashboard scheduling/workflows', async () => {
    const { workspace, manager } = await createManager({ autoWorktree: true });
    const worktreeDir = await makeTempDir('ac-sched-wt-');
    const precreated: WorktreeInfo = {
      repoRoot: workspace,
      worktreePath: worktreeDir,
      branch: 'agent-commander/precreated',
      baseSha: 'deadbeef',
      baseBranch: 'main',
      baseDirty: false,
    };

    const events: TaskRecord[] = [];
    const unsubscribe = manager.onTaskEvent((task) => events.push(task));
    const task = await manager.dispatchTask({
      prompt: 'META_PRECREATED',
      cwd: workspace,
      precreatedWorktree: precreated,
      workflowId: 'wf-meta',
      nodeId: 'node-1',
      priority: 7,
      timeoutMs: 1234,
      attempt: 2,
      maxAttempts: 3,
      fallbackHistory: [{ agentId: 'other', model: 'm', error: 'boom', timestamp: 100 }],
      waitMs: 5000,
    });
    unsubscribe();

    expect(task.status).toBe('completed');
    expect(task.worktree).toEqual(precreated);
    expect(task.worktreeState).toBe('active');
    expect(task.effectiveCwd).toBe(worktreeDir);
    expect(task.workflowId).toBe('wf-meta');
    expect(task.nodeId).toBe('node-1');
    expect(task.priority).toBe(7);
    expect(task.timeoutMs).toBe(1234);
    expect(task.attempt).toBe(2);
    expect(task.maxAttempts).toBe(3);
    expect(task.fallbackHistory).toEqual([
      { agentId: 'other', model: 'm', error: 'boom', timestamp: 100 },
    ]);
    expect(task.queuePosition).toBeUndefined();
    expect(task.queueReason).toBeUndefined();

    const normalizedWorktree =
      process.platform === 'win32'
        ? path.resolve(worktreeDir).toLowerCase()
        : path.resolve(worktreeDir);
    expect(manager.listActiveWorktreePaths().has(normalizedWorktree)).toBe(true);

    expect(events.some((event) => event.status === 'running')).toBe(true);
    expect(events.some((event) => event.status === 'completed')).toBe(true);
    const completedEvent = events.find((event) => event.status === 'completed');
    expect(completedEvent).toBeDefined();
    completedEvent!.outputText = 'tampered';
    expect(manager.getTask(task.taskId)?.outputText).not.toBe('tampered');

    const countBefore = events.length;
    const afterUnsub = await manager.dispatchTask({
      prompt: 'AFTER_UNSUB',
      cwd: workspace,
      waitMs: 5000,
    });
    expect(afterUnsub.status).toBe('completed');
    expect(events.length).toBe(countBefore);

    const workflow: WorkflowRecord = {
      workflowId: 'wf-dashboard',
      name: 'Dashboard Workflow',
      pattern: 'dag',
      cwd: workspace,
      status: 'running',
      onNodeError: 'fail_fast',
      nodes: [],
      createdAt: 1,
      updatedAt: 2,
    };
    manager.attachWorkflowProvider(() => [workflow]);

    const schedulingSnapshot = manager.getSchedulingSnapshot();
    expect(schedulingSnapshot.maxConcurrentTasks).toBeGreaterThan(0);
    const dashboard = await manager.getDashboardState();
    expect(dashboard.scheduling).toEqual(schedulingSnapshot);
    expect(dashboard.workflows).toEqual([workflow]);
  });
});
