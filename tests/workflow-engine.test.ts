import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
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
import type {
  AgentConfig,
  AgentQuotaConfig,
  PermissionTier,
  SchedulingSettings,
  UsageInfo,
  WorkflowRecord,
} from '../src/shared/types.js';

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
  const dir = await makeTempDir('ac-wf-engine-repo-');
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

function usage(
  totalTokens: number,
  cost?: { amount: number; currency: string },
): UsageInfo {
  const inputTokens = Math.floor(totalTokens / 2);
  return {
    used: totalTokens,
    size: 100_000,
    totalTokens,
    inputTokens,
    outputTokens: totalTokens - inputTokens,
    ...(cost ? { cost } : {}),
  };
}

interface RecordedRequest {
  agentId: string;
  prompt: string;
  cwd: string;
  sessionId: string;
  requestedSessionId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: string;
}

interface AdapterBehaviorContext {
  request: AdapterTurnRequest;
  sessionId: string;
  config: AgentConfig;
  callbacks: AdapterTurnCallbacks;
  state: SharedTestState;
}

type AdapterBehavior = (
  ctx: AdapterBehaviorContext,
) => AdapterTurnResult | Promise<AdapterTurnResult>;

interface SharedTestState {
  behavior: AdapterBehavior;
  requests: RecordedRequest[];
  hangResolvers: Map<string, (result: AdapterTurnResult) => void>;
  cancelCalls: string[];
}

class MockAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private readonly state: SharedTestState;
  private counter = 0;

  constructor(config: AgentConfig, state: SharedTestState) {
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
    this.counter += 1;
    const sessionId =
      request.sessionId ?? `ses_${this.config.id}_${this.counter}_${this.state.requests.length + 1}`;
    callbacks.onSessionCreated?.(sessionId);
    this.state.requests.push({
      agentId: this.config.id,
      prompt: request.prompt,
      cwd: request.cwd,
      sessionId,
      ...(request.sessionId !== undefined ? { requestedSessionId: request.sessionId } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.reasoningEffort !== undefined
        ? { reasoningEffort: request.reasoningEffort }
        : {}),
      ...(request.permission !== undefined ? { permission: request.permission } : {}),
    });
    return await this.state.behavior({
      request,
      sessionId,
      config: this.config,
      callbacks,
      state: this.state,
    });
  }

  async cancel(sessionId: string): Promise<void> {
    this.state.cancelCalls.push(sessionId);
    const resolver = this.state.hangResolvers.get(sessionId);
    if (resolver) {
      this.state.hangResolvers.delete(sessionId);
      resolver({ sessionId, stopReason: 'cancelled', outputText: 'cancelled' });
    }
  }

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {}
}

interface HarnessOptions {
  behavior: AdapterBehavior;
  agents?: Array<{ id: string; name?: string }>;
  autoWorktree?: boolean;
  defaultPermission?: PermissionTier;
  defaultAgentId?: string;
  scheduling?: Partial<SchedulingSettings>;
  quotas?: AgentQuotaConfig[];
}

async function createHarness(options: HarnessOptions) {
  const dataDir = await makeTempDir('ac-wf-engine-data-');
  const repoDir = await initRepo();
  const store = new ConfigStore(dataDir);
  await store.load();

  const perAgentMaxConcurrency: Record<string, number> = { dsh: 8 };
  for (const agent of options.agents ?? []) {
    await store.saveAgent({
      id: agent.id,
      name: agent.name ?? agent.id,
      protocol: 'acp',
      command: 'mock',
      args: [],
      enabled: true,
    });
    perAgentMaxConcurrency[agent.id] = 8;
  }

  await store.updateSettings({
    autoWorktree: options.autoWorktree ?? false,
    defaultPermission: options.defaultPermission ?? 'full-access',
    defaultAgentId: options.defaultAgentId ?? 'dsh',
    scheduling: {
      maxConcurrentTasks: options.scheduling?.maxConcurrentTasks ?? 8,
      rpmBackoffEnabled: options.scheduling?.rpmBackoffEnabled ?? false,
      ...(options.scheduling?.rpmBackoffMaxWaitMs !== undefined
        ? { rpmBackoffMaxWaitMs: options.scheduling.rpmBackoffMaxWaitMs }
        : {}),
      ...(options.scheduling?.defaultTaskTimeoutMs !== undefined
        ? { defaultTaskTimeoutMs: options.scheduling.defaultTaskTimeoutMs }
        : {}),
      ...(options.scheduling?.fallbackChains !== undefined
        ? { fallbackChains: options.scheduling.fallbackChains }
        : {}),
      perAgentMaxConcurrency: {
        ...perAgentMaxConcurrency,
        ...(options.scheduling?.perAgentMaxConcurrency ?? {}),
      },
    },
  });

  for (const quota of options.quotas ?? []) {
    await store.saveAgentQuota(quota);
  }

  const state: SharedTestState = {
    behavior: options.behavior,
    requests: [],
    hangResolvers: new Map(),
    cancelCalls: [],
  };
  const registry = new AdapterRegistry(store, (cfg) => new MockAdapter(cfg, state));
  const manager = new TaskManager(store, registry);
  await manager.load();
  managers.push(manager);
  const engine = new WorkflowEngine(store, manager);
  await engine.load();
  engines.push(engine);

  return { dataDir, repoDir, store, manager, engine, state };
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

describe('WorkflowEngine', () => {
  it('runs a 3-layer DAG with isolated fan-out, inherited chain, integrated fan-in, and dependency template injection', async () => {
    const prompts: Record<string, string> = {};
    const { repoDir, engine } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        const prompt = request.prompt;
        if (prompt.includes('LAYER_A')) {
          await writeFile(path.join(request.cwd, 'a.txt'), 'from A\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'A_OUTPUT_MARKER',
            usage: usage(10),
          };
        }
        if (prompt.includes('LAYER_B')) {
          await writeFile(path.join(request.cwd, 'b.txt'), 'from B\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'B_OUTPUT_MARKER',
            usage: usage(10),
          };
        }
        if (prompt.includes('LAYER_C')) {
          prompts['C'] = prompt;
          await writeFile(path.join(request.cwd, 'c.txt'), 'from C\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'C_OUTPUT_MARKER',
            usage: usage(10),
          };
        }
        if (prompt.includes('LAYER_D')) {
          prompts['D'] = prompt;
          await writeFile(path.join(request.cwd, 'd.txt'), 'from D\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'D_OUTPUT_MARKER',
            usage: usage(10),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      name: 'Three Layer DAG',
      cwd: repoDir,
      nodes: [
        { nodeId: 'A', promptTemplate: 'LAYER_A write a.txt' },
        { nodeId: 'B', promptTemplate: 'LAYER_B write b.txt' },
        {
          nodeId: 'C',
          dependsOn: ['A'],
          workspaceMode: 'inherit',
          promptTemplate: 'LAYER_C uses {{deps.A.output}} files={{deps.A.changedFiles}}',
        },
        {
          nodeId: 'D',
          dependsOn: ['C', 'B'],
          workspaceMode: 'integrate',
          promptTemplate:
            'LAYER_D C={{deps.C.output}} B={{deps.B.output}} filesC={{deps.C.changedFiles}}',
        },
      ],
    });

    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(done.status).toBe('completed');
    const byId = new Map(done.nodes.map((node) => [node.nodeId, node]));
    const nodeA = byId.get('A')!;
    const nodeB = byId.get('B')!;
    const nodeC = byId.get('C')!;
    const nodeD = byId.get('D')!;
    expect(nodeA.workspaceMode).toBe('isolated');
    expect(nodeA.worktree?.worktreePath).toBeTruthy();
    expect(nodeB.worktree?.worktreePath).not.toBe(nodeA.worktree?.worktreePath);
    expect(nodeC.worktree?.worktreePath).not.toBe(nodeA.worktree?.worktreePath);

    expect(existsSync(path.join(nodeC.worktree!.worktreePath, 'a.txt'))).toBe(true);
    expect(await readFile(path.join(nodeC.worktree!.worktreePath, 'c.txt'), 'utf8')).toBe(
      'from C\n',
    );
    for (const file of ['a.txt', 'b.txt', 'c.txt']) {
      expect(existsSync(path.join(nodeD.worktree!.worktreePath, file))).toBe(true);
    }

    expect(prompts['C']).toContain('A_OUTPUT_MARKER');
    expect(prompts['C']).toContain('a.txt');
    expect(prompts['D']).toContain('C_OUTPUT_MARKER');
    expect(prompts['D']).toContain('B_OUTPUT_MARKER');
    expect(prompts['D']).toContain('c.txt');

    // The integrate node is the final leaf worktree owner; default merge selects it only.
    const merge = await engine.mergeWorkflow({ workflowId: wf.workflowId });
    expect(merge.ok).toBe(true);
    expect(merge.merged).toBe(true);
    expect(merge.nodeIds).toEqual(['D']);
    for (const file of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) {
      expect(existsSync(path.join(repoDir, file))).toBe(true);
    }
  }, 30_000);

  it('supports dynamic add_nodes, explicit gates with approve_gate continuation, and status aggregation', async () => {
    const { repoDir, engine } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('STEP_ONE')) {
          await writeFile(path.join(request.cwd, 'one.txt'), '1\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'one done',
            usage: usage(12),
          };
        }
        if (request.prompt.includes('STEP_TWO')) {
          await writeFile(path.join(request.cwd, 'two.txt'), '2\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'two done',
            usage: usage(8),
          };
        }
        if (request.prompt.includes('STEP_THREE')) {
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'three done',
            usage: usage(5),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        { nodeId: 'step_one', promptTemplate: 'STEP_ONE' },
        {
          nodeId: 'review_gate',
          kind: 'gate',
          dependsOn: ['step_one'],
          gatePrompt: 'Approve step one?',
        },
      ],
    });

    let snap = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(snap.status).toBe('waiting_gate');
    const gate = snap.nodes.find((node) => node.nodeId === 'review_gate')!;
    expect(gate.status).toBe('waiting_gate');
    expect(gate.gatePrompt).toBe('Approve step one?');

    const statusRes = await engine.manageWorkflow({
      action: 'status',
      workflowId: wf.workflowId,
    });
    expect(statusRes.usageTotals?.totalTasks).toBe(1);
    expect(statusRes.usageTotals?.totalTokens).toBe(12);
    expect(statusRes.usageTotals?.totalCostByCurrency).toBeDefined();
    expect(statusRes.scheduling).toBeDefined();
    expect(statusRes.pendingApprovals).toEqual([]);

    const approved = await engine.manageWorkflow({
      action: 'approve_gate',
      workflowId: wf.workflowId,
      decision: 'approve',
      note: 'looks good',
    });
    expect(approved.workflow.status).toBe('completed');
    const approvedGate = approved.workflow.nodes.find((node) => node.nodeId === 'review_gate')!;
    expect(approvedGate.status).toBe('completed');
    expect(approvedGate.gateDecision?.action).toBe('approve');
    expect(approvedGate.gateDecision?.note).toBe('looks good');

    const added = await engine.manageWorkflow({
      action: 'add_nodes',
      workflowId: wf.workflowId,
      nodes: [
        { nodeId: 'step_two', dependsOn: ['step_one'], promptTemplate: 'STEP_TWO' },
        { nodeId: 'step_three', dependsOn: ['step_two'], promptTemplate: 'STEP_THREE' },
      ],
    });
    expect(added.workflow.status).toBe('running');
    expect(added.workflow.nodes.map((node) => node.nodeId)).toEqual([
      'step_one',
      'review_gate',
      'step_two',
      'step_three',
    ]);

    snap = await engine.waitWorkflow(wf.workflowId, { mode: 'all_done', waitMs: 10000 });
    expect(snap.status).toBe('completed');
    expect(snap.nodes.every((node) => node.status === 'completed')).toBe(true);

    const finalStatus = await engine.manageWorkflow({
      action: 'status',
      workflowId: wf.workflowId,
    });
    expect(finalStatus.usageTotals?.totalTasks).toBe(3);
    expect(finalStatus.usageTotals?.totalTokens).toBe(25);
  }, 30_000);

  it('recovers interrupted workflows across a server restart and resumes without rerunning completed branches', async () => {
    let bRuns = 0;
    let junkSeenOnFirstB = false;
    let junkSeenOnSecondB = false;
    const { dataDir, repoDir, store, manager, engine, state } = await createHarness({
      behavior: async ({ request, sessionId, state: sharedState }) => {
        const prompt = request.prompt;
        if (prompt.includes('RESTART_A')) {
          await writeFile(path.join(request.cwd, 'a.txt'), 'from A\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'A_DONE',
            usage: usage(10),
          };
        }
        if (prompt.includes('RESTART_B')) {
          bRuns += 1;
          const junkPath = path.join(request.cwd, 'partial-junk.txt');
          if (bRuns === 1) {
            junkSeenOnFirstB = existsSync(junkPath);
            await writeFile(junkPath, 'partial\n', 'utf8');
            return await new Promise<AdapterTurnResult>((resolve) => {
              sharedState.hangResolvers.set(sessionId, resolve);
            });
          }
          junkSeenOnSecondB = existsSync(junkPath);
          await writeFile(path.join(request.cwd, 'b.txt'), 'from B\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'B_DONE',
            usage: usage(10),
          };
        }
        if (prompt.includes('RESTART_C')) {
          await writeFile(path.join(request.cwd, 'c.txt'), 'from C\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'C_DONE',
            usage: usage(10),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });
    void store;

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        { nodeId: 'A', promptTemplate: 'RESTART_A' },
        { nodeId: 'B', dependsOn: ['A'], promptTemplate: 'RESTART_B' },
        { nodeId: 'C', dependsOn: ['B'], promptTemplate: 'RESTART_C' },
      ],
    });

    await waitUntil(() => {
      const record = engine.getWorkflow(wf.workflowId);
      const a = record?.nodes.find((node) => node.nodeId === 'A');
      const b = record?.nodes.find((node) => node.nodeId === 'B');
      if (!record || !a || !b || a.status !== 'completed') return false;
      if (!b.taskId || (b.status !== 'running' && b.status !== 'queued')) return false;
      return Boolean(
        b.worktree?.worktreePath &&
          existsSync(path.join(b.worktree.worktreePath, 'partial-junk.txt')),
      );
    }, 10000);
    // Barrier: wait for all queued workflow operations (including the save that
    // persisted the running workflow) before simulating the restart.
    await engine.advanceWorkflow(wf.workflowId);

    const beforeRestart = engine.getWorkflow(wf.workflowId)!;
    const aBefore = beforeRestart.nodes.find((node) => node.nodeId === 'A')!;
    const bBefore = beforeRestart.nodes.find((node) => node.nodeId === 'B')!;
    expect(aBefore.status).toBe('completed');
    expect(bBefore.status === 'running' || bBefore.status === 'queued').toBe(true);
    const aWorktreePath = aBefore.worktree!.worktreePath;
    const aCompletedAt = aBefore.completedAt;
    const aTaskId = aBefore.taskId;
    const bWorktreePath = bBefore.worktree!.worktreePath;

    // Simulate a server restart: drop the old engine/runtime and load fresh from disk.
    engine.dispose();
    manager.dispose();
    const store2 = new ConfigStore(dataDir);
    await store2.load();
    const registry2 = new AdapterRegistry(store2, (cfg) => new MockAdapter(cfg, state));
    const manager2 = new TaskManager(store2, registry2);
    await manager2.load();
    managers.push(manager2);
    const engine2 = new WorkflowEngine(store2, manager2);
    await engine2.load();
    engines.push(engine2);

    const recovered = engine2.getWorkflow(wf.workflowId)!;
    expect(recovered.status).toBe('paused');
    const recA = recovered.nodes.find((node) => node.nodeId === 'A')!;
    const recB = recovered.nodes.find((node) => node.nodeId === 'B')!;
    const recC = recovered.nodes.find((node) => node.nodeId === 'C')!;
    expect(recA.status).toBe('completed');
    expect(recA.worktree?.worktreePath).toBe(aWorktreePath);
    expect(existsSync(aWorktreePath)).toBe(true);
    expect(recA.worktreeState).toBe('active');
    expect(recA.completedAt).toBe(aCompletedAt);
    expect(recB.status).toBe('failed');
    expect(recB.interruptedByRestart).toBe(true);
    expect(recB.error).toContain('restarted');
    expect(recC.status).toBe('pending');

    const resumed = await engine2.manageWorkflow({
      action: 'resume',
      workflowId: wf.workflowId,
    });
    expect(resumed.workflow.status).toBe('running');

    const final = await engine2.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(final.status).toBe('completed');
    const finalA = final.nodes.find((node) => node.nodeId === 'A')!;
    const finalB = final.nodes.find((node) => node.nodeId === 'B')!;
    const finalC = final.nodes.find((node) => node.nodeId === 'C')!;
    expect(finalA.taskId).toBe(aTaskId);
    expect(finalA.completedAt).toBe(aCompletedAt);
    expect(existsSync(aWorktreePath)).toBe(true);
    expect(finalB.status).toBe('completed');
    expect(finalC.status).toBe('completed');
    expect(state.requests.filter((r) => r.prompt.includes('RESTART_A'))).toHaveLength(1);
    expect(state.requests.filter((r) => r.prompt.includes('RESTART_B'))).toHaveLength(2);
    expect(state.requests.filter((r) => r.prompt.includes('RESTART_C'))).toHaveLength(1);
    expect(junkSeenOnFirstB).toBe(false);
    expect(junkSeenOnSecondB).toBe(false);
    expect(existsSync(path.join(bWorktreePath, 'partial-junk.txt'))).toBe(false);
    expect(existsSync(path.join(bWorktreePath, 'b.txt'))).toBe(true);
  }, 30_000);

  it('pauses a workflow when the token budget is exceeded and continues after resume', async () => {
    const { repoDir, engine, state } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('BUDGET_A')) {
          await writeFile(path.join(request.cwd, 'a.txt'), 'a\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'budget a done',
            usage: usage(50),
          };
        }
        if (request.prompt.includes('BUDGET_B')) {
          await writeFile(path.join(request.cwd, 'b.txt'), 'b\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'budget b done',
            usage: usage(20),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      budget: { maxTotalTokens: 25, onExceed: 'pause' },
      nodes: [
        { nodeId: 'a', promptTemplate: 'BUDGET_A' },
        { nodeId: 'b', dependsOn: ['a'], promptTemplate: 'BUDGET_B' },
      ],
    });

    const paused = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(paused.status).toBe('paused');
    expect(paused.budgetExceededReason).toContain('token');
    expect(paused.nodes.find((node) => node.nodeId === 'a')?.status).toBe('completed');
    expect(paused.nodes.find((node) => node.nodeId === 'b')?.status).toBe('pending');
    expect(state.requests.filter((r) => r.prompt.includes('BUDGET_B'))).toHaveLength(0);

    const resumed = await engine.manageWorkflow({
      action: 'resume',
      workflowId: wf.workflowId,
    });
    expect(resumed.workflow.status).toBe('running');
    expect(resumed.workflow.budgetExceededReason).toBeUndefined();

    const final = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(final.status).toBe('completed');
    expect(final.nodes.every((node) => node.status === 'completed')).toBe(true);
    expect(state.requests.filter((r) => r.prompt.includes('BUDGET_B'))).toHaveLength(1);
  }, 30_000);

  it('cleans dirty worktrees on retry/fallback and never retries approval_denied failures', async () => {
    const junkSeen: boolean[] = [];
    const { repoDir, engine, manager, state } = await createHarness({
      agents: [{ id: 'primary-agent' }, { id: 'backup-agent' }],
      defaultPermission: 'workspace-write',
      behavior: async ({ request, sessionId, config, callbacks }) => {
        if (request.prompt.includes('RETRY_TARGET')) {
          junkSeen.push(existsSync(path.join(request.cwd, 'junk.txt')));
          if (config.id === 'primary-agent') {
            await writeFile(path.join(request.cwd, 'junk.txt'), 'dirty junk\n', 'utf8');
            throw new Error('primary runtime boom');
          }
          await writeFile(path.join(request.cwd, 'fixed.txt'), 'fixed by backup\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'backup fixed',
            usage: usage(10),
          };
        }
        if (request.prompt.includes('APPROVAL_DENY_TARGET')) {
          callbacks.onToolCall?.({
            callId: 'deny-call',
            title: 'bash',
            status: 'in_progress',
            rawInput: { command: 'git push origin main' },
            startedAt: Date.now(),
          });
          const ac = new AbortController();
          const decision = await callbacks.onPermissionRequest(
            {
              sessionId,
              toolCallId: 'deny-call',
              toolName: 'bash',
              rawInput: { command: 'git push origin main' },
              options: [
                { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
                { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
              ],
            },
            ac.signal,
          );
          callbacks.onToolResult?.('deny-call', decision === 'allow' ? 'completed' : 'failed');
          if (decision !== 'allow') {
            return {
              sessionId,
              stopReason: 'end_turn',
              outputText: 'approval denied by user',
              usage: usage(5),
            };
          }
          return { sessionId, stopReason: 'end_turn', outputText: 'should not happen', usage: usage(5) };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const retryWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        {
          nodeId: 'build',
          agentId: 'primary-agent',
          maxRetries: 1,
          fallbackChain: [{ agentId: 'backup-agent' }],
          promptTemplate: 'RETRY_TARGET',
        },
      ],
    });
    const retriedDone = await engine.waitWorkflow(retryWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(retriedDone.status).toBe('completed');
    const buildNode = retriedDone.nodes[0]!;
    expect(buildNode.status).toBe('completed');
    expect(buildNode.agentId).toBe('backup-agent');
    expect(buildNode.attemptTaskIds).toHaveLength(3);
    expect(junkSeen).toEqual([false, false, false]);
    const backupTask = manager.getTask(buildNode.taskId!)!;
    expect(backupTask.agentId).toBe('backup-agent');
    expect(backupTask.attempt).toBe(3);
    expect(backupTask.fallbackHistory?.length).toBe(2);
    expect(backupTask.fallbackHistory?.every((entry) => entry.agentId === 'primary-agent')).toBe(
      true,
    );
    expect(
      state.requests
        .filter((request) => request.prompt.includes('RETRY_TARGET'))
        .map((request) => request.agentId),
    ).toEqual(['primary-agent', 'primary-agent', 'backup-agent']);
    expect(existsSync(path.join(buildNode.worktree!.worktreePath, 'junk.txt'))).toBe(false);
    expect(
      await readFile(path.join(buildNode.worktree!.worktreePath, 'fixed.txt'), 'utf8'),
    ).toBe('fixed by backup\n');

    const denyWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        {
          nodeId: 'danger',
          agentId: 'primary-agent',
          maxRetries: 3,
          fallbackChain: [{ agentId: 'backup-agent' }],
          promptTemplate: 'APPROVAL_DENY_TARGET',
        },
      ],
    });
    const waiting = await engine.waitWorkflow(denyWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(waiting.status).toBe('waiting_approval');
    const statusRes = await engine.manageWorkflow({
      action: 'status',
      workflowId: denyWf.workflowId,
    });
    expect(statusRes.pendingApprovals).toHaveLength(1);
    const approvalId = statusRes.pendingApprovals![0]!.approvalId;
    const resolution = await manager.resolveApproval(approvalId, 'deny');
    expect(resolution.decision).toBe('deny');

    const deniedDone = await engine.waitWorkflow(denyWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(deniedDone.status).toBe('partial_failed');
    const dangerNode = deniedDone.nodes.find((node) => node.nodeId === 'danger')!;
    expect(dangerNode.status).toBe('failed');
    expect(dangerNode.error).toMatch(/denied/i);
    expect(dangerNode.attemptTaskIds).toHaveLength(1);
    const deniedTask = manager.getTask(dangerNode.taskId!)!;
    expect(deniedTask.deniedByApproval).toBe(true);
    expect(
      state.requests.filter((request) => request.prompt.includes('APPROVAL_DENY_TARGET')),
    ).toEqual([
      expect.objectContaining({ agentId: 'primary-agent' }),
    ]);
  }, 30_000);

  it('fails over to a fallback agent before dispatch when the primary agent is hard-blocked by quota', async () => {
    const { repoDir, engine, manager, state } = await createHarness({
      agents: [{ id: 'quota-primary' }, { id: 'quota-backup' }],
      quotas: [{ agentId: 'quota-primary', dailyTokenLimit: 10, enforcement: 'block' }],
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('WARMUP_QUOTA')) {
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'warmup done',
            usage: usage(50),
          };
        }
        if (request.prompt.includes('QUOTA_WORK')) {
          await writeFile(path.join(request.cwd, 'quota-work.txt'), 'done\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'quota work done',
            usage: usage(5),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const warmup = await manager.dispatchTask({
      prompt: 'WARMUP_QUOTA',
      cwd: repoDir,
      agentId: 'quota-primary',
      waitMs: 10000,
    });
    expect(warmup.status).toBe('completed');
    expect(manager.getAgentQuotaStatus('quota-primary').blocked).toBe(true);

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        {
          nodeId: 'quota_node',
          agentId: 'quota-primary',
          fallbackChain: [{ agentId: 'quota-backup' }],
          promptTemplate: 'QUOTA_WORK',
        },
      ],
    });
    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(done.status).toBe('completed');
    const node = done.nodes[0]!;
    expect(node.status).toBe('completed');
    expect(node.agentId).toBe('quota-backup');
    expect(node.attemptTaskIds).toHaveLength(1);
    const task = manager.getTask(node.taskId!)!;
    expect(task.agentId).toBe('quota-backup');
    expect(task.status).toBe('completed');
    expect(task.fallbackHistory?.length).toBeGreaterThanOrEqual(1);
    expect(task.fallbackHistory?.[0]?.agentId).toBe('quota-primary');
    expect(task.fallbackHistory?.[0]?.error).toContain('Quota exceeded');
    expect(state.requests.filter((request) => request.prompt.includes('QUOTA_WORK'))).toEqual([
      expect.objectContaining({ agentId: 'quota-backup' }),
    ]);
  }, 30_000);

  it('onNodeError continue_independent skips dependents while independent branches still finish', async () => {
    const { repoDir, engine } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('ERR_A')) throw new Error('A exploded');
        if (request.prompt.includes('ERR_B')) {
          await sleep(80);
          await writeFile(path.join(request.cwd, 'b-ok.txt'), 'ok\n', 'utf8');
          return { sessionId, stopReason: 'end_turn', outputText: 'B ok', usage: usage(5) };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'C should not run', usage: usage(5) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      onNodeError: 'continue_independent',
      nodes: [
        { nodeId: 'A', promptTemplate: 'ERR_A' },
        { nodeId: 'B', promptTemplate: 'ERR_B' },
        { nodeId: 'C', dependsOn: ['A'], promptTemplate: 'ERR_C' },
        { nodeId: 'D', dependsOn: ['C'], promptTemplate: 'ERR_D' },
      ],
    });
    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(done.status).toBe('partial_failed');
    expect(done.nodes.find((node) => node.nodeId === 'A')?.status).toBe('failed');
    expect(done.nodes.find((node) => node.nodeId === 'B')?.status).toBe('completed');
    expect(done.nodes.find((node) => node.nodeId === 'C')?.status).toBe('skipped');
    expect(done.nodes.find((node) => node.nodeId === 'D')?.status).toBe('skipped');
  });

  it('onNodeError fail_fast cancels siblings and fails the workflow', async () => {
    const { repoDir, engine, manager, state } = await createHarness({
      behavior: async ({ request, sessionId, state: sharedState }) => {
        if (request.prompt.includes('FF_A')) throw new Error('fail fast boom');
        if (request.prompt.includes('FF_B')) {
          await writeFile(path.join(request.cwd, 'partial-b.txt'), 'partial\n', 'utf8');
          return await new Promise<AdapterTurnResult>((resolve) => {
            sharedState.hangResolvers.set(sessionId, resolve);
          });
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unused', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      onNodeError: 'fail_fast',
      nodes: [
        { nodeId: 'A', promptTemplate: 'FF_A' },
        { nodeId: 'B', promptTemplate: 'FF_B' },
        { nodeId: 'C', dependsOn: ['A'], promptTemplate: 'FF_C' },
      ],
    });
    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(done.status).toBe('failed');
    expect(done.nodes.find((node) => node.nodeId === 'A')?.status).toBe('failed');
    const bNode = done.nodes.find((node) => node.nodeId === 'B')!;
    expect(bNode.status).toBe('cancelled');
    expect(done.nodes.find((node) => node.nodeId === 'C')?.status).toBe('skipped');
    expect(manager.getTask(bNode.taskId!)?.status).toBe('cancelled');
    expect(state.cancelCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('onNodeError pause_for_commander pauses for retry_node recovery', async () => {
    let aAttempts = 0;
    const { repoDir, engine } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('PAUSE_A')) {
          aAttempts += 1;
          if (aAttempts === 1) throw new Error('transient failure');
          await writeFile(path.join(request.cwd, 'a-fixed.txt'), 'fixed\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'A recovered',
            usage: usage(5),
          };
        }
        if (request.prompt.includes('PAUSE_B')) {
          await writeFile(path.join(request.cwd, 'b-done.txt'), 'done\n', 'utf8');
          return { sessionId, stopReason: 'end_turn', outputText: 'B done', usage: usage(5) };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      onNodeError: 'pause_for_commander',
      nodes: [
        { nodeId: 'A', promptTemplate: 'PAUSE_A', maxRetries: 0 },
        { nodeId: 'B', dependsOn: ['A'], promptTemplate: 'PAUSE_B' },
      ],
    });
    const paused = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(paused.status).toBe('paused');
    expect(paused.nodes.find((node) => node.nodeId === 'A')?.status).toBe('failed');
    expect(paused.nodes.find((node) => node.nodeId === 'B')?.status).toBe('pending');

    const retried = await engine.manageWorkflow({
      action: 'retry_node',
      workflowId: wf.workflowId,
      nodeId: 'A',
    });
    expect(retried.workflow.status).toBe('running');
    const final = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(final.status).toBe('completed');
    expect(final.nodes.every((node) => node.status === 'completed')).toBe(true);
    expect(aAttempts).toBe(2);
  });

  it('supports merge dry-run prechecks and atomic staging merges with passing and failing verify commands', async () => {
    const { repoDir, engine } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('MERGE_A')) {
          await writeFile(path.join(request.cwd, 'a.txt'), 'a\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'A merged ready',
            usage: usage(5),
          };
        }
        if (request.prompt.includes('MERGE_B')) {
          await writeFile(path.join(request.cwd, 'b.txt'), 'b\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'B merged ready',
            usage: usage(5),
          };
        }
        if (request.prompt.includes('VERIFY_FAIL')) {
          await writeFile(path.join(request.cwd, 'bad.txt'), 'bad\n', 'utf8');
          return { sessionId, stopReason: 'end_turn', outputText: 'bad work', usage: usage(5) };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const cleanWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        { nodeId: 'A', promptTemplate: 'MERGE_A' },
        { nodeId: 'B', promptTemplate: 'MERGE_B' },
      ],
    });
    const cleanDone = await engine.waitWorkflow(cleanWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(cleanDone.status).toBe('completed');

    const dry = await engine.mergeWorkflow({ workflowId: cleanWf.workflowId, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.merged).toBe(false);
    expect(dry.nodeIds).toEqual(['A', 'B']);
    expect(dry.conflictMatrix?.hasConflict).toBe(false);
    expect(existsSync(path.join(repoDir, 'a.txt'))).toBe(false);
    expect(existsSync(path.join(repoDir, 'b.txt'))).toBe(false);
    const drySnapshot = engine.getWorkflow(cleanWf.workflowId)!;
    expect(drySnapshot.lastConflictMatrix?.checkedNodeIds).toEqual(['A', 'B']);
    expect(drySnapshot.mergeState).toBeUndefined();

    const merged = await engine.mergeWorkflow({
      workflowId: cleanWf.workflowId,
      verifyCommand: 'node -e "process.exit(0)"',
    });
    expect(merged.ok).toBe(true);
    expect(merged.merged).toBe(true);
    expect(merged.verifyPassed).toBe(true);
    expect(merged.verifyExitCode).toBe(0);
    expect(await readFile(path.join(repoDir, 'a.txt'), 'utf8')).toBe('a\n');
    expect(await readFile(path.join(repoDir, 'b.txt'), 'utf8')).toBe('b\n');
    const mergedSnapshot = engine.getWorkflow(cleanWf.workflowId)!;
    expect(mergedSnapshot.mergeState).toBe('merged');
    expect(mergedSnapshot.stagingWorktree).toBeUndefined();
    expect(mergedSnapshot.nodes.every((node) => node.worktreeState === 'merged')).toBe(true);
    expect(existsSync(cleanDone.nodes.find((node) => node.nodeId === 'A')!.worktree!.worktreePath)).toBe(
      false,
    );

    const failWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'bad', promptTemplate: 'VERIFY_FAIL' }],
    });
    await engine.waitWorkflow(failWf.workflowId, { mode: 'all_done', waitMs: 10000 });
    const failed = await engine.mergeWorkflow({
      workflowId: failWf.workflowId,
      verifyCommand: 'node -e "process.exit(3)"',
    });
    expect(failed.ok).toBe(false);
    expect(failed.merged).toBe(false);
    expect(failed.conflict).not.toBe(true);
    expect(failed.verifyPassed).toBe(false);
    expect(failed.verifyExitCode).toBe(3);
    expect(failed.stagingWorktree).toBeDefined();
    const failSnapshot = engine.getWorkflow(failWf.workflowId)!;
    expect(failSnapshot.mergeState).not.toBe('merged');
    expect(failSnapshot.stagingWorktree?.worktreePath).toBe(
      failed.stagingWorktree?.worktreePath,
    );
    expect(existsSync(failed.stagingWorktree!.worktreePath)).toBe(true);
    expect(existsSync(path.join(repoDir, 'bad.txt'))).toBe(false);
    const badNode = failSnapshot.nodes.find((node) => node.nodeId === 'bad')!;
    expect(badNode.status).toBe('completed');
    expect(badNode.worktreeState).toBe('active');
    expect(existsSync(badNode.worktree!.worktreePath)).toBe(true);
  }, 30_000);

  it('detects merge conflicts, preserves staging worktrees, and spawns priority conflict resolvers', async () => {
    const { repoDir, engine, state } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('CONFLICT_A')) {
          await writeFile(path.join(request.cwd, 'base.txt'), 'from A\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'conflict A output',
            usage: usage(5),
          };
        }
        if (request.prompt.includes('CONFLICT_B')) {
          await writeFile(path.join(request.cwd, 'base.txt'), 'from B\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'conflict B output',
            usage: usage(5),
          };
        }
        if (request.prompt.includes('INTEGRATE_A')) {
          await writeFile(path.join(request.cwd, 'base.txt'), 'from integrate A\n', 'utf8');
          return { sessionId, stopReason: 'end_turn', outputText: 'IA output', usage: usage(5) };
        }
        if (request.prompt.includes('INTEGRATE_B')) {
          await writeFile(path.join(request.cwd, 'base.txt'), 'from integrate B\n', 'utf8');
          return { sessionId, stopReason: 'end_turn', outputText: 'IB output', usage: usage(5) };
        }
        if (request.prompt.includes('You are the conflict resolver')) {
          await writeFile(path.join(request.cwd, 'resolved.txt'), 'resolved\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'conflict resolved',
            usage: usage(5),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        { nodeId: 'A', promptTemplate: 'CONFLICT_A' },
        { nodeId: 'B', promptTemplate: 'CONFLICT_B' },
      ],
    });
    await engine.waitWorkflow(wf.workflowId, { mode: 'all_done', waitMs: 10000 });

    const dry = await engine.mergeWorkflow({ workflowId: wf.workflowId, dryRun: true });
    expect(dry.ok).toBe(false);
    expect(dry.dryRun).toBe(true);
    expect(dry.conflict).toBe(true);
    expect(dry.conflictMatrix?.hasConflict).toBe(true);
    expect(dry.conflictMatrix?.conflictFiles).toContain('base.txt');
    expect(
      dry.conflictMatrix?.overlaps.some(
        (overlap) =>
          overlap.file === 'base.txt' &&
          overlap.nodeIds.includes('A') &&
          overlap.nodeIds.includes('B'),
      ),
    ).toBe(true);
    expect(await readFile(path.join(repoDir, 'base.txt'), 'utf8')).toBe('init\n');
    expect(engine.getWorkflow(wf.workflowId)?.mergeState).toBeUndefined();

    const mergeAttempt = await engine.mergeWorkflow({
      workflowId: wf.workflowId,
      dryRun: false,
    });
    expect(mergeAttempt.ok).toBe(false);
    expect(mergeAttempt.merged).toBe(false);
    expect(mergeAttempt.conflict).toBe(true);
    expect(mergeAttempt.stagingWorktree).toBeDefined();
    const conflictSnapshot = engine.getWorkflow(wf.workflowId)!;
    expect(conflictSnapshot.mergeState).toBe('conflict');
    expect(conflictSnapshot.stagingWorktree?.worktreePath).toBe(
      mergeAttempt.stagingWorktree?.worktreePath,
    );
    expect(existsSync(conflictSnapshot.stagingWorktree!.worktreePath)).toBe(true);

    const spawned = await engine.manageWorkflow({
      action: 'spawn_conflict_resolver',
      workflowId: wf.workflowId,
    });
    const resolver = spawned.node!;
    expect(resolver.nodeId.startsWith('resolve_conflict_')).toBe(true);
    expect(resolver.priority).toBe(10);
    expect(resolver.promptTemplate).toContain('base.txt');
    expect(resolver.promptTemplate).toContain('agent-commander/');
    expect(resolver.worktree?.worktreePath).toBe(conflictSnapshot.stagingWorktree?.worktreePath);
    expect(spawned.workflow.status).toBe('running');
    const resolverDone = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(resolverDone.status).toBe('completed');
    expect(resolverDone.nodes.find((node) => node.nodeId === resolver.nodeId)?.status).toBe(
      'completed',
    );
    const resolverRequest = state.requests.find((request) =>
      request.prompt.includes('You are the conflict resolver'),
    );
    expect(resolverRequest?.cwd).toBe(conflictSnapshot.stagingWorktree?.worktreePath);

    // Integration conflict during launchNode pauses the workflow at a gate.
    const intWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [
        { nodeId: 'IA', promptTemplate: 'INTEGRATE_A' },
        { nodeId: 'IB', promptTemplate: 'INTEGRATE_B' },
        {
          nodeId: 'ID',
          dependsOn: ['IA', 'IB'],
          workspaceMode: 'integrate',
          promptTemplate: 'INTEGRATE_D',
        },
      ],
    });
    const intDone = await engine.waitWorkflow(intWf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(intDone.status).toBe('waiting_gate');
    const gateNode = intDone.nodes.find((node) => node.nodeId === 'ID')!;
    expect(gateNode.status).toBe('waiting_gate');
    expect(gateNode.gateReason).toBe('integration_conflict');
    expect(gateNode.conflictFiles).toContain('base.txt');
    expect(gateNode.gatePrompt).toContain('Integration merge conflict on files:');
    expect(gateNode.gatePrompt).toContain('spawn_conflict_resolver');

    const spawned2 = await engine.manageWorkflow({
      action: 'spawn_conflict_resolver',
      workflowId: intWf.workflowId,
    });
    expect(spawned2.node?.priority).toBe(10);
    expect(spawned2.node?.promptTemplate).toContain('base.txt');
    expect(spawned2.workflow.status).toBe('running');
    await waitUntil(
      () =>
        engine
          .getWorkflow(intWf.workflowId)
          ?.nodes.find((node) => node.nodeId === spawned2.nodeId)?.status === 'completed',
      10000,
    );
    expect(
      state.requests.filter((request) =>
        request.prompt.includes('You are the conflict resolver'),
      ).length,
    ).toBeGreaterThanOrEqual(2);
  }, 45_000);

  it('runs maker_checker end-to-end with rejection, rework reuse, and approval', async () => {
    let checkerRounds = 0;
    const { repoDir, engine, state } = await createHarness({
      agents: [{ id: 'maker-agent' }, { id: 'checker-agent' }],
      behavior: async ({ request, sessionId, config }) => {
        if (config.id === 'maker-agent') {
          const isRework = request.prompt.includes(
            'You are the Maker for maker_checker round 2',
          );
          await writeFile(
            path.join(request.cwd, 'app.js'),
            isRework ? 'v2 fixed\n' : 'v1\n',
            'utf8',
          );
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: isRework ? 'secondary maker fixed' : 'initial maker output',
            usage: usage(5),
          };
        }
        if (config.id === 'checker-agent') {
          checkerRounds += 1;
          if (checkerRounds === 1) {
            return {
              sessionId,
              stopReason: 'end_turn',
              outputText:
                'Found an issue: add tests.\nVERDICT: REJECT\nPlease fix the missing test coverage.',
              usage: usage(5),
            };
          }
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'Looks solid now.\nVERDICT: APPROVE',
            usage: usage(5),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      pattern: 'maker_checker',
      cwd: repoDir,
      name: 'Maker Checker',
      prompt: 'Implement the widget feature',
      maker: { agentId: 'maker-agent', maxRetries: 0 },
      checker: { agentId: 'checker-agent' },
      maxRounds: 2,
      verifyCommand: 'node -e "process.exit(0)"',
    });
    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 25000,
    });
    expect(done.status).toBe('completed');
    expect(done.nodes.map((node) => node.nodeId)).toEqual([
      'maker_r1',
      'checker_r1',
      'maker_r2',
      'checker_r2',
    ]);
    expect(done.nodes.every((node) => node.status === 'completed')).toBe(true);
    const maker1 = done.nodes.find((node) => node.nodeId === 'maker_r1')!;
    const checker1 = done.nodes.find((node) => node.nodeId === 'checker_r1')!;
    const maker2 = done.nodes.find((node) => node.nodeId === 'maker_r2')!;
    const checker2 = done.nodes.find((node) => node.nodeId === 'checker_r2')!;
    expect(maker1.verifyExitCode).toBe(0);
    expect(maker2.verifyExitCode).toBe(0);
    expect(maker2.priority).toBe(10);
    expect(maker2.sessionId).toBe(maker1.sessionId);
    expect(maker2.workspaceMode).toBe('inherit');
    expect(maker2.dependsOn).toEqual(['checker_r1']);
    expect(checker2.dependsOn).toEqual(['maker_r2']);
    expect(done.patternMeta?.currentRound).toBe(2);

    const makerRequests = state.requests.filter(
      (request) => request.agentId === 'maker-agent',
    );
    expect(makerRequests).toHaveLength(2);
    expect(makerRequests[1]?.sessionId).toBe(makerRequests[0]?.sessionId);
    expect(makerRequests[1]?.cwd).toBe(makerRequests[0]?.cwd);
    expect(makerRequests[1]?.prompt).toContain('Please fix the missing test coverage');
    expect(checkerRounds).toBe(2);
  }, 45_000);

  it('runs maker_checker unparseable checker output to a waiting_gate node', async () => {
    const { repoDir, engine } = await createHarness({
      agents: [{ id: 'maker-agent' }, { id: 'checker-agent' }],
      behavior: async ({ request, sessionId, config }) => {
        if (config.id === 'maker-agent') {
          await writeFile(path.join(request.cwd, 'app.js'), 'v1\n', 'utf8');
          return { sessionId, stopReason: 'end_turn', outputText: 'maker output', usage: usage(5) };
        }
        if (config.id === 'checker-agent') {
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'I could not decide; there is no explicit verdict line here.',
            usage: usage(5),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      pattern: 'maker_checker',
      cwd: repoDir,
      prompt: 'Unparseable review task',
      maker: { agentId: 'maker-agent' },
      checker: { agentId: 'checker-agent' },
      maxRounds: 3,
    });
    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 25000,
    });
    expect(done.status).toBe('waiting_gate');
    const gate = done.nodes.find((node) => node.nodeId === 'gate_r1')!;
    expect(gate).toBeDefined();
    expect(gate.kind).toBe('gate');
    expect(gate.status).toBe('waiting_gate');
    expect(gate.gateReason).toBe('checker_verdict_unparseable');
    expect(gate.gatePrompt).toContain('VERDICT');
    expect(done.nodes.find((node) => node.nodeId === 'maker_r1')?.status).toBe('completed');
    expect(done.nodes.find((node) => node.nodeId === 'checker_r1')?.status).toBe('completed');
    expect(done.nodes.some((node) => node.nodeId === 'maker_r2')).toBe(false);
  }, 45_000);

  it('runs a parallel best_of_n arena and merges the selected winner while discarding the loser', async () => {
    const { repoDir, engine, manager, state } = await createHarness({
      agents: [{ id: 'agent-one' }, { id: 'agent-two' }],
      behavior: async ({ request, sessionId, config }) => {
        if (request.prompt.includes('BEST_FEATURE')) {
          if (config.id === 'agent-one') {
            await writeFile(path.join(request.cwd, 'winner.txt'), 'one\n', 'utf8');
            return {
              sessionId,
              stopReason: 'end_turn',
              outputText: 'candidate one output',
              usage: usage(5),
            };
          }
          await writeFile(path.join(request.cwd, 'loser.txt'), 'two\n', 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'candidate two output',
            usage: usage(5),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      pattern: 'best_of_n',
      cwd: repoDir,
      name: 'Arena',
      prompt: 'BEST_FEATURE build it',
      candidates: [
        { id: 'cand_one', title: 'Candidate One', agentId: 'agent-one' },
        { id: 'cand_two', title: 'Candidate Two', agentId: 'agent-two' },
      ],
      verifyCommand: 'node -e "process.exit(0)"',
    });
    const waiting = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 15000,
    });
    expect(waiting.status).toBe('waiting_gate');
    const candOne = waiting.nodes.find((node) => node.nodeId === 'cand_one')!;
    const candTwo = waiting.nodes.find((node) => node.nodeId === 'cand_two')!;
    const arena = waiting.nodes.find((node) => node.nodeId === 'arena_decision')!;
    expect(candOne.status).toBe('completed');
    expect(candTwo.status).toBe('completed');
    expect(arena.status).toBe('waiting_gate');
    expect(arena.kind).toBe('gate');
    expect(candOne.verifyExitCode).toBe(0);
    expect(candTwo.verifyExitCode).toBe(0);
    expect(candOne.worktree?.worktreePath).toBeTruthy();
    expect(candTwo.worktree?.worktreePath).toBeTruthy();
    expect(candOne.worktree?.worktreePath).not.toBe(candTwo.worktree?.worktreePath);
    const loserWorktreePath = candTwo.worktree!.worktreePath;
    const winnerWorktreePath = candOne.worktree!.worktreePath;
    const loserTaskId = candTwo.taskId!;

    const selection = await engine.manageWorkflow({
      action: 'select_winner',
      workflowId: wf.workflowId,
      winnerNodeId: 'cand_one',
      autoMerge: true,
      verifyCommand: 'node -e "process.exit(0)"',
    });
    expect(selection.workflow.patternMeta?.winnerNodeId).toBe('cand_one');
    expect(selection.mergeResult).toBeDefined();
    expect(selection.mergeResult?.merged).toBe(true);
    expect(selection.mergeResult?.nodeIds).toEqual(['cand_one']);

    const merged = engine.getWorkflow(wf.workflowId)!;
    expect(merged.status).toBe('completed');
    expect(merged.mergeState).toBe('merged');
    expect(merged.stagingWorktree).toBeUndefined();
    expect(merged.nodes.find((node) => node.nodeId === 'arena_decision')?.status).toBe(
      'completed',
    );
    expect(merged.nodes.find((node) => node.nodeId === 'cand_one')?.worktreeState).toBe(
      'merged',
    );
    expect(merged.nodes.find((node) => node.nodeId === 'cand_two')?.worktreeState).toBe(
      'discarded',
    );
    expect(existsSync(loserWorktreePath)).toBe(false);
    expect(existsSync(winnerWorktreePath)).toBe(false);
    expect(manager.getTask(loserTaskId)?.worktreeState).toBe('discarded');
    expect(await readFile(path.join(repoDir, 'winner.txt'), 'utf8')).toBe('one\n');
    expect(existsSync(path.join(repoDir, 'loser.txt'))).toBe(false);
    expect(state.requests.filter((request) => request.prompt.includes('BEST_FEATURE'))).toHaveLength(
      2,
    );
  }, 30_000);

  it('fans out map_reduce items with per-item templates and aggregates all map outputs in reduce', async () => {
    const mapPrompts: string[] = [];
    let reducePrompt = '';
    const { repoDir, engine } = await createHarness({
      behavior: async ({ request, sessionId }) => {
        if (request.prompt.includes('Summarize reduced results')) {
          reducePrompt = request.prompt;
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: 'FINAL_REDUCED_SUMMARY',
            usage: usage(10),
          };
        }
        const itemMatch = /MAP_ITEM:([a-z0-9_-]+)/i.exec(request.prompt);
        if (itemMatch) {
          mapPrompts.push(request.prompt);
          const name = itemMatch[1]!;
          await writeFile(path.join(request.cwd, `${name}.txt`), `${name}\n`, 'utf8');
          return {
            sessionId,
            stopReason: 'end_turn',
            outputText: `MAP_OUTPUT_${name}`,
            usage: usage(5),
          };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const wf = await engine.dispatchWorkflow({
      pattern: 'map_reduce',
      cwd: repoDir,
      items: [
        { name: 'alpha', value: 1 },
        { name: 'beta', value: 2 },
        { name: 'gamma', value: 3 },
      ],
      mapPromptTemplate: 'MAP_ITEM:{{item.name}} value={{item.value}}',
      reducePromptTemplate:
        'Summarize reduced results:\n- alpha={{deps.map_1.output}}\n- beta={{deps.map_2.output}}\n- gamma={{deps.map_3.output}}',
    });
    const done = await engine.waitWorkflow(wf.workflowId, {
      mode: 'all_done',
      waitMs: 20000,
    });
    expect(done.status).toBe('completed');
    expect(done.nodes.map((node) => node.nodeId)).toEqual([
      'map_1',
      'map_2',
      'map_3',
      'reduce',
    ]);
    const reduceNode = done.nodes.find((node) => node.nodeId === 'reduce')!;
    expect(reduceNode.status).toBe('completed');
    expect(reduceNode.dependsOn).toEqual(['map_1', 'map_2', 'map_3']);
    expect(reduceNode.outputText).toBe('FINAL_REDUCED_SUMMARY');
    expect(mapPrompts).toHaveLength(3);
    expect(mapPrompts.join('\n')).toContain('MAP_ITEM:alpha value=1');
    expect(mapPrompts.join('\n')).toContain('MAP_ITEM:beta value=2');
    expect(mapPrompts.join('\n')).toContain('MAP_ITEM:gamma value=3');
    expect(reducePrompt).toContain('MAP_OUTPUT_alpha');
    expect(reducePrompt).toContain('MAP_OUTPUT_beta');
    expect(reducePrompt).toContain('MAP_OUTPUT_gamma');
  }, 30_000);

  it('supports pause, cancel, and orphan worktree pruning while keeping active workflow worktrees', async () => {
    const { repoDir, engine, manager, state } = await createHarness({
      behavior: async ({ request, sessionId, state: sharedState }) => {
        if (request.prompt.includes('PAUSE_TASK')) {
          return await new Promise<AdapterTurnResult>((resolve) => {
            sharedState.hangResolvers.set(sessionId, resolve);
          });
        }
        if (request.prompt.includes('PRUNE_TASK')) {
          await writeFile(path.join(request.cwd, 'keeper.txt'), 'keep\n', 'utf8');
          return { sessionId, stopReason: 'end_turn', outputText: 'keeper done', usage: usage(5) };
        }
        return { sessionId, stopReason: 'end_turn', outputText: 'unexpected', usage: usage(1) };
      },
    });

    const pauseWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'slow', promptTemplate: 'PAUSE_TASK' }],
    });
    await waitUntil(() => {
      const record = engine.getWorkflow(pauseWf.workflowId);
      const node = record?.nodes[0];
      return Boolean(node?.taskId && (node.status === 'running' || node.status === 'queued'));
    });
    const paused = await engine.manageWorkflow({
      action: 'pause',
      workflowId: pauseWf.workflowId,
    });
    expect(paused.workflow.status).toBe('paused');
    const cancelled = await engine.manageWorkflow({
      action: 'cancel',
      workflowId: pauseWf.workflowId,
    });
    expect(cancelled.workflow.status).toBe('cancelled');
    const slowNode = cancelled.workflow.nodes[0]!;
    expect(slowNode.status).toBe('cancelled');
    expect(manager.getTask(slowNode.taskId!)?.status).toBe('cancelled');
    expect(state.cancelCalls.length).toBeGreaterThanOrEqual(1);

    const keeperWf = await engine.dispatchWorkflow({
      cwd: repoDir,
      nodes: [{ nodeId: 'keeper', promptTemplate: 'PRUNE_TASK' }],
    });
    const keeperDone = await engine.waitWorkflow(keeperWf.workflowId, {
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(keeperDone.status).toBe('completed');
    const keeperNode = keeperDone.nodes[0]!;
    const keeperWorktreePath = keeperNode.worktree!.worktreePath;
    expect(existsSync(keeperWorktreePath)).toBe(true);

    const orphanDir = path.join(manager.worktreeBaseDir, 'orphanhash', 'orphan-id');
    await mkdir(orphanDir, { recursive: true });

    const dryPrune = await engine.manageWorkflow({
      action: 'prune_worktrees',
      workflowId: keeperWf.workflowId,
      dryRun: true,
    });
    expect(dryPrune.orphans?.some((entry) => entry.id === 'orphan-id')).toBe(true);
    expect(
      dryPrune.orphans?.some((entry) => entry.worktreePath === keeperWorktreePath),
    ).toBe(false);

    const pruned = await engine.manageWorkflow({
      action: 'prune_worktrees',
      workflowId: keeperWf.workflowId,
      dryRun: false,
    });
    expect(pruned.pruned?.removedDirs).toContain(orphanDir);
    expect(existsSync(orphanDir)).toBe(false);
    expect(existsSync(keeperWorktreePath)).toBe(true);
  }, 30_000);
});
