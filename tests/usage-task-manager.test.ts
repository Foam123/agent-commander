import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import { computeTaskMetrics, TaskManager, type TaskMetricsRuntimeState } from '../src/server/tasks/manager.js';
import { UsageLedger } from '../src/server/usage/ledger.js';
import type { AgentConfig, TaskRecord, UsageLedgerEntry } from '../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-usage-tm-test-'));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

class TelemetryAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;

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
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    callbacks.onSessionCreated?.('ses_telemetry');

    if (request.prompt.includes('APPROVAL_BEFORE')) {
      const ac = new AbortController();
      await callbacks.onPermissionRequest(
        {
          sessionId: 'ses_telemetry',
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
      callbacks.onText?.('after approval ');
      await sleep(70);
      callbacks.onText?.('done');
      return {
        sessionId: 'ses_telemetry',
        stopReason: 'end_turn',
        outputText: 'after approval done',
        usage: {
          used: 20,
          size: 1000,
          totalTokens: 20,
          inputTokens: 12,
          outputTokens: 8,
        },
        apiDurationMs: 55,
      };
    }

    if (request.prompt.includes('APPROVAL_DURING')) {
      callbacks.onText?.('first');
      await sleep(20);
      const ac = new AbortController();
      await callbacks.onPermissionRequest(
        {
          sessionId: 'ses_telemetry',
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
      callbacks.onText?.(' second');
      await sleep(60);
      callbacks.onText?.(' third');
      return {
        sessionId: 'ses_telemetry',
        stopReason: 'end_turn',
        outputText: 'first second third',
        usage: {
          used: 30,
          size: 1000,
          totalTokens: 30,
          inputTokens: 18,
          outputTokens: 12,
        },
        apiDurationMs: 44,
      };
    }

    if (request.prompt.includes('STREAM')) {
      callbacks.onThought?.('think');
      await sleep(20);
      callbacks.onText?.('hello world');
      await sleep(120);
      callbacks.onText?.('!');
      return {
        sessionId: 'ses_telemetry',
        stopReason: 'end_turn',
        outputText: 'hello world!',
        usage: {
          used: 120,
          size: 1000,
          totalTokens: 120,
          inputTokens: 70,
          outputTokens: 50,
        },
        apiDurationMs: 123,
      };
    }

    return {
      sessionId: 'ses_telemetry',
      stopReason: 'end_turn',
      outputText: 'plain',
      usage: {
        used: 100,
        size: 1000,
        totalTokens: 100,
        inputTokens: 60,
        outputTokens: 40,
      },
    };
  }

  async cancel(): Promise<void> {}

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {}
}

function createManager(
  configStore: ConfigStore,
  adapter: ExternalAgentAdapter,
  ledger: UsageLedger,
): TaskManager {
  const registry = {
    getAdapter: () => adapter,
    listRuntimeInfo: async () => [
      {
        id: adapter.config.id,
        name: adapter.config.name,
        protocol: adapter.config.protocol,
        enabled: true,
        builtin: true,
        command: adapter.config.command,
        args: [],
        installed: true,
        connected: true,
        models: [],
        reasoningOptions: [],
      },
    ],
  } as unknown as AdapterRegistry;
  return new TaskManager(configStore, registry, ledger);
}

describe('computeTaskMetrics', () => {
  it('computes exact duration, TTFT, stream duration, and speed values', () => {
    const runtime: TaskMetricsRuntimeState = {
      record: {
        taskId: 't',
        agentId: 'dsh',
        agentName: 'DSH',
        permission: 'workspace-write',
        prompt: 'p',
        requestedCwd: process.cwd(),
        effectiveCwd: process.cwd(),
        isolation: 'none',
        status: 'completed',
        outputText: 'x'.repeat(500),
        toolActivities: [],
        pendingApprovals: [],
        usage: { used: 100, size: 1000, totalTokens: 100, outputTokens: 50 },
        createdAt: 1000,
        updatedAt: 3000,
      },
      startedAt: 1000,
      firstTokenAt: 1300,
      lastStreamAt: 2300,
      approvalWaitMs: 200,
      approvalWaitBeforeFirstTokenMs: 100,
      approvalWaitDuringStreamMs: 50,
      outputChars: 500,
    };
    const metrics = computeTaskMetrics(runtime, 3000, 777);
    expect(metrics.startedAt).toBe(1000);
    expect(metrics.firstTokenAt).toBe(1300);
    expect(metrics.durationMs).toBe(2000);
    expect(metrics.approvalWaitMs).toBe(200);
    expect(metrics.activeDurationMs).toBe(1800);
    expect(metrics.ttftMs).toBe(200);
    expect(metrics.streamDurationMs).toBe(950);
    expect(metrics.outputChars).toBe(500);
    expect(metrics.outputTokensPerSec).toBe(52.63);
    expect(metrics.charsPerSec).toBe(526.32);
    expect(metrics.apiDurationMs).toBe(777);

    const shortStream = computeTaskMetrics(
      {
        ...runtime,
        firstTokenAt: 1050,
        lastStreamAt: 1100,
        approvalWaitBeforeFirstTokenMs: 0,
        approvalWaitDuringStreamMs: 0,
        approvalWaitMs: 0,
      },
      3000,
    );
    // Short streams fall back to activeDurationMs as the speed denominator.
    expect(shortStream.streamDurationMs).toBe(50);
    expect(shortStream.outputTokensPerSec).toBe(25);
  });
});

describe('TaskManager usage telemetry and quota enforcement', () => {
  it('finalizes metrics, attaches estimated cost, records the ledger, and enriches dashboard state', async () => {
    const dataDir = await makeTempDir();
    const workspace = await makeTempDir();
    const configStore = new ConfigStore(dataDir);
    await configStore.load();
    await configStore.updateSettings({ autoWorktree: false });
    await configStore.saveAgentQuota({
      agentId: 'dsh',
      dailyTokenLimit: 100000,
      enforcement: 'warn',
      pricing: {
        currency: 'USD',
        inputPerMillion: 2,
        outputPerMillion: 4,
        cachedInputPerMillion: 0.5,
      },
    });
    const dshConfig = configStore.getSettings().agents.find((agent) => agent.id === 'dsh')!;
    const adapter = new TelemetryAdapter(dshConfig);
    const ledger = new UsageLedger(dataDir);
    const manager = createManager(configStore, adapter, ledger);
    await manager.load();

    const task = await manager.dispatchTask({
      prompt: 'STREAM please',
      cwd: workspace,
      waitMs: 5000,
    });
    expect(task.status).toBe('completed');
    expect(task.metrics).toBeDefined();
    expect(task.metrics?.outputChars).toBe(17);
    expect(task.metrics?.apiDurationMs).toBe(123);
    expect(task.metrics?.firstTokenAt).toBeDefined();
    expect(task.metrics?.ttftMs).toBeGreaterThanOrEqual(0);
    expect(task.metrics?.streamDurationMs).toBeGreaterThanOrEqual(100);
    expect(task.metrics?.outputTokensPerSec).toBeGreaterThan(0);
    expect(task.metrics?.charsPerSec).toBeGreaterThan(0);
    expect(task.metrics?.durationMs).toBeGreaterThanOrEqual(task.metrics?.activeDurationMs ?? 0);
    expect(task.usage?.cost).toMatchObject({ currency: 'USD', estimated: true });
    expect(task.usage?.cost?.amount).toBeCloseTo(0.00034, 10);

    const rawLedger = await readFile(path.join(dataDir, 'usage-ledger.jsonl'), 'utf8');
    const entries = rawLedger
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageLedgerEntry);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      taskId: task.taskId,
      agentId: 'dsh',
      status: 'completed',
      totalTokens: 120,
      inputTokens: 70,
      outputTokens: 50,
      costCurrency: 'USD',
      costEstimated: true,
    });
    expect(entries[0]?.costAmount).toBeCloseTo(0.00034, 10);

    const summary = manager.getUsageSummary('today');
    expect(summary.totals.totalTasks).toBe(1);
    expect(summary.totals.totalTokens).toBe(120);
    expect(summary.byAgent.find((agent) => agent.agentId === 'dsh')?.quotaStatus.todayTokens).toBe(
      120,
    );
    expect(manager.getAgentQuotaStatus('dsh').todayTokens).toBe(120);

    const dashboard = await manager.getDashboardState();
    expect(dashboard.agents[0]?.quotaStatus?.todayTokens).toBe(120);
    expect(dashboard.usageSummary?.range).toBe('today');
    expect(dashboard.usageSummary?.totals.totalTokens).toBe(120);
    const weekDashboard = await manager.getDashboardState({ usageRange: '7d' });
    expect(weekDashboard.usageSummary?.range).toBe('7d');

    const exported = JSON.parse(manager.exportUsageLedger('json', 'today')) as UsageLedgerEntry[];
    expect(exported).toHaveLength(1);
    expect(manager.exportUsageLedger('csv', 'all')).toContain('id,taskId,sessionId');

    const reset = await manager.resetUsageLedger();
    expect(reset).toEqual({ removed: 1, remaining: 0 });
    expect(manager.getUsageSummary('today').totals.totalTasks).toBe(0);
  });

  it('blocks dispatch when quota is exceeded unless ignoreQuota is set, and persists quota state', async () => {
    const dataDir = await makeTempDir();
    const workspace = await makeTempDir();
    const configStore = new ConfigStore(dataDir);
    await configStore.load();
    await configStore.updateSettings({ autoWorktree: false });
    await configStore.saveAgentQuota({
      agentId: 'dsh',
      dailyTokenLimit: 100,
      enforcement: 'block',
    });
    const dshConfig = configStore.getSettings().agents.find((agent) => agent.id === 'dsh')!;
    const adapter = new TelemetryAdapter(dshConfig);
    const ledger = new UsageLedger(dataDir);
    const manager = createManager(configStore, adapter, ledger);
    await manager.load();

    const first = await manager.dispatchTask({ prompt: 'first', cwd: workspace, waitMs: 5000 });
    expect(first.status).toBe('completed');
    expect(manager.getAgentQuotaStatus('dsh')).toMatchObject({
      level: 'exceeded',
      enforcement: 'block',
      blocked: true,
      todayTokens: 100,
    });
    const taskCountBefore = manager.listTasks().length;
    await expect(
      manager.dispatchTask({ prompt: 'blocked', cwd: workspace, waitMs: 5000 }),
    ).rejects.toThrow(
      /Quota exceeded for agent "dsh" \(enforcement=block\): Daily token limit exceeded.*ignoreQuota=true/,
    );
    expect(manager.listTasks()).toHaveLength(taskCountBefore);

    const bypassed = await manager.dispatchTask({
      prompt: 'override',
      cwd: workspace,
      waitMs: 5000,
      ignoreQuota: true,
    });
    expect(bypassed.status).toBe('completed');
    expect(manager.getAgentQuotaStatus('dsh').todayTokens).toBe(200);

    // Reload from disk: ledger and blocked quota status must survive a restart.
    const reloadedStore = new ConfigStore(dataDir);
    await reloadedStore.load();
    const reloadedLedger = new UsageLedger(dataDir);
    const reloadedAdapter = new TelemetryAdapter(
      reloadedStore.getSettings().agents.find((agent) => agent.id === 'dsh')!,
    );
    const reloadedManager = createManager(reloadedStore, reloadedAdapter, reloadedLedger);
    await reloadedManager.load();
    expect(reloadedManager.getAgentQuotaStatus('dsh').blocked).toBe(true);
    await expect(
      reloadedManager.dispatchTask({ prompt: 'blocked after restart', cwd: workspace, waitMs: 5000 }),
    ).rejects.toThrow('Quota exceeded for agent "dsh"');

    const reset = await reloadedManager.resetUsageLedger();
    expect(reset).toEqual({ removed: 2, remaining: 0 });
    expect(reloadedManager.getAgentQuotaStatus('dsh').blocked).toBe(false);
    const afterReset = await reloadedManager.dispatchTask({
      prompt: 'allowed after reset',
      cwd: workspace,
      waitMs: 5000,
    });
    expect(afterReset.status).toBe('completed');
  });

  it('tracks approval wait time before and during streaming without inflating TTFT or stream duration', async () => {
    const dataDir = await makeTempDir();
    const workspace = await makeTempDir();
    const configStore = new ConfigStore(dataDir);
    await configStore.load();
    await configStore.updateSettings({ autoWorktree: false });
    const dshConfig = configStore.getSettings().agents.find((agent) => agent.id === 'dsh')!;
    const adapter = new TelemetryAdapter(dshConfig);
    const ledger = new UsageLedger(dataDir);
    const manager = createManager(configStore, adapter, ledger);
    await manager.load();

    const paused = await manager.dispatchTask({
      prompt: 'APPROVAL_BEFORE task',
      cwd: workspace,
      waitMs: 3000,
    });
    expect(paused.status).toBe('waiting_approval');
    const approvalId = paused.pendingApprovals[0]!.approvalId;
    await sleep(120);
    const resolved = await manager.resolveApproval(approvalId, 'allow');
    expect(resolved.ok).toBe(true);
    const completed = await manager.waitTask(paused.taskId, 5000);
    expect(completed.status).toBe('completed');
    expect(completed.metrics).toBeDefined();
    expect(completed.metrics!.approvalWaitMs).toBeGreaterThanOrEqual(100);
    expect(completed.metrics!.firstTokenAt).toBeDefined();
    expect(completed.metrics!.ttftMs).toBeDefined();
    expect(completed.metrics!.ttftMs!).toBeLessThan(completed.metrics!.approvalWaitMs);
    expect(completed.metrics!.streamDurationMs).toBeDefined();
    expect(completed.metrics!.streamDurationMs!).toBeGreaterThanOrEqual(40);
    expect(completed.metrics!.outputChars).toBe('after approval '.length + 'done'.length);
    expect(completed.metrics!.apiDurationMs).toBe(55);
    expect(completed.metrics!.outputTokensPerSec).toBeGreaterThan(0);
    expect(completed.metrics!.charsPerSec).toBeGreaterThan(0);
    expect(completed.metrics!.activeDurationMs).toBeLessThan(completed.metrics!.durationMs);

    const pausedDuring = await manager.dispatchTask({
      prompt: 'APPROVAL_DURING task',
      cwd: workspace,
      waitMs: 3000,
    });
    expect(pausedDuring.status).toBe('waiting_approval');
    expect(pausedDuring.outputText).toContain('first');
    const duringApprovalId = pausedDuring.pendingApprovals[0]!.approvalId;
    await sleep(140);
    await manager.resolveApproval(duringApprovalId, 'allow');
    const duringCompleted = await manager.waitTask(pausedDuring.taskId, 5000);
    expect(duringCompleted.status).toBe('completed');
    const duringMetrics = duringCompleted.metrics!;
    expect(duringMetrics.approvalWaitMs).toBeGreaterThanOrEqual(120);
    expect(duringMetrics.ttftMs).toBeDefined();
    expect(duringMetrics.ttftMs!).toBeLessThan(duringMetrics.approvalWaitMs);
    expect(duringMetrics.streamDurationMs).toBeDefined();
    expect(duringMetrics.streamDurationMs!).toBeLessThan(duringMetrics.approvalWaitMs);
    expect(duringMetrics.outputChars).toBe('first'.length + ' second'.length + ' third'.length);
    expect(duringMetrics.apiDurationMs).toBe(44);

    const tasks = manager.listTasks();
    expect(tasks.filter((task: TaskRecord) => task.status === 'completed')).toHaveLength(2);
  });
});
