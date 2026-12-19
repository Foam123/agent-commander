import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { slimTaskForDashboard, TaskManager } from '../src/server/tasks/manager.js';
import type { AgentConfig } from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const managers: TaskManager[] = [];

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
  const dir = await makeTempDir('ac-host-task-repo-');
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
  timeoutMs = 5000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

class FakeCliAdapter implements ExternalAgentAdapter {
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
      models: [{ value: 'model-a', name: 'Model A' }],
      currentModel: 'model-a',
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    const sessionId = request.sessionId ?? 'ses_fake_cli';
    callbacks.onSessionCreated?.(sessionId);
    await writeFile(path.join(request.cwd, 'desktop.txt'), 'from cli\n', 'utf8');
    return { sessionId, stopReason: 'end_turn', outputText: 'fake cli done' };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

async function createHostHarness(options: { autoWorktree?: boolean } = {}) {
  const dataDir = await makeTempDir('ac-host-task-data-');
  const repoDir = await initRepo();
  const store = new ConfigStore(dataDir);
  await store.load();
  await store.updateSettings({
    autoWorktree: options.autoWorktree ?? false,
    defaultPermission: 'workspace-write',
    defaultAgentId: 'antigravity-subagent',
    scheduling: {
      maxConcurrentTasks: 8,
      rpmBackoffEnabled: false,
      perAgentMaxConcurrency: { 'antigravity-subagent': 8, dsh: 8, 'mock-cli': 4 },
    },
  });
  await store.saveAgent({
    id: 'mock-cli',
    name: 'Mock CLI',
    protocol: 'cli',
    command: 'mock',
    args: [],
    enabled: true,
  });
  const bridge = new HostBridge();
  const registry = new AdapterRegistry(
    store,
    (cfg) => (cfg.protocol === 'host' ? new HostAdapter(cfg, bridge) : new FakeCliAdapter(cfg)),
    { hostBridge: bridge },
  );
  const manager = new TaskManager(store, registry, undefined, { hostBridge: bridge });
  await manager.load();
  managers.push(manager);
  return { dataDir, repoDir, store, bridge, registry, manager };
}

afterEach(async () => {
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

describe('TaskManager host handoff flow', () => {
  it('pauses on a pending host handoff, completes with the host report, and records zero external usage', async () => {
    const { manager, repoDir } = await createHostHarness();

    const startedAt = Date.now();
    const task = await manager.dispatchTask({
      prompt: 'Implement host feature',
      cwd: repoDir,
      waitMs: 5000,
    });
    expect(Date.now() - startedAt).toBeLessThan(4500);
    expect(task.status).toBe('running');
    expect(task.prompt).toBe('Implement host feature');
    expect(task.hostHandoff?.state).toBe('pending');
    expect(task.hostHandoff?.agentId).toBe('antigravity-subagent');
    expect(task.hostHandoff?.taskId).toBe(task.taskId);
    expect(task.hostHandoff?.cwd).toBe(repoDir);
    expect(task.hostHandoff?.suggestedSubagent).toBe('self');
    expect(task.hostHandoff?.suggestedModel).toBe('inherit');
    expect(task.hostHandoff?.prompt).toContain('[Host Subagent Contract]');
    expect(task.hostHandoff?.prompt).toContain(repoDir);
    expect(task.hostHandoff?.prompt).toContain('Implement host feature');
    expect(task.hostHandoff?.handoffId).toMatch(/^hnd_/);

    const waited = await manager.waitTask(task.taskId, 5000);
    expect(waited.status).toBe('running');
    expect(waited.hostHandoff?.state).toBe('pending');
    expect(manager.listPendingHostHandoffs()).toHaveLength(1);
    expect(manager.listPendingHostHandoffs()[0]?.taskId).toBe(task.taskId);

    await expect(
      manager.completeHostTask({ taskId: task.taskId, outputText: '   ', waitMs: 5000 }),
    ).rejects.toThrow(/outputText is required/);
    expect(manager.getTask(task.taskId)?.hostHandoff?.state).toBe('pending');

    const completed = await manager.completeHostTask({
      taskId: task.taskId,
      outputText: 'Subagent final report',
      subagentConversationId: 'conv_host_42',
      waitMs: 5000,
    });
    expect(completed.status).toBe('completed');
    expect(completed.outputText).toBe('Subagent final report');
    expect(completed.hostHandoff).toMatchObject({
      state: 'completed',
      subagentConversationId: 'conv_host_42',
    });
    expect(completed.hostHandoff?.completedAt).toBeTypeOf('number');
    expect(manager.listPendingHostHandoffs()).toEqual([]);
    expect(completed.usage?.inputTokens ?? 0).toBe(0);
    expect(completed.usage?.outputTokens ?? 0).toBe(0);
    expect(completed.usage?.cost).toBeUndefined();

    const ledgerEntry = manager.usageLedger
      .getEntries()
      .find((entry) => entry.taskId === task.taskId);
    expect(ledgerEntry).toBeDefined();
    expect(ledgerEntry?.inputTokens).toBe(0);
    expect(ledgerEntry?.outputTokens).toBe(0);
    expect(ledgerEntry?.totalTokens).toBe(0);
    expect(ledgerEntry?.costAmount).toBeUndefined();

    await expect(
      manager.completeHostTask({ taskId: task.taskId, outputText: 'again', waitMs: 500 }),
    ).rejects.toThrow(/already completed/);
  });

  it('handles failed completion, cancellation, timeout, and validation errors', async () => {
    const { manager, repoDir } = await createHostHarness();

    const failedDispatch = await manager.dispatchTask({
      prompt: 'Host task that fails',
      cwd: repoDir,
      waitMs: 5000,
    });
    const failed = await manager.completeHostTask({
      taskId: failedDispatch.taskId,
      status: 'failed',
      error: 'subagent could not finish',
      waitMs: 5000,
    });
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe('subagent could not finish');
    expect(failed.hostHandoff?.state).toBe('failed');
    expect(failed.hostHandoff?.error).toBe('subagent could not finish');

    const defaultFailureDispatch = await manager.dispatchTask({
      prompt: 'Host task default failure',
      cwd: repoDir,
      waitMs: 5000,
    });
    const defaultFailed = await manager.completeHostTask({
      taskId: defaultFailureDispatch.taskId,
      status: 'failed',
      waitMs: 5000,
    });
    expect(defaultFailed.status).toBe('failed');
    expect(defaultFailed.error).toBe('Host subagent reported failure');
    expect(defaultFailed.hostHandoff?.state).toBe('failed');

    const cancelDispatch = await manager.dispatchTask({
      prompt: 'Host task to cancel',
      cwd: repoDir,
      waitMs: 5000,
    });
    expect(cancelDispatch.hostHandoff?.state).toBe('pending');
    const cancelled = await manager.cancelTask(cancelDispatch.taskId);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.stopReason).toBe('cancelled');
    expect(cancelled.hostHandoff?.state).toBe('cancelled');
    expect((await manager.waitTask(cancelDispatch.taskId, 5000)).status).toBe('cancelled');
    expect(manager.listPendingHostHandoffs()).toEqual([]);
    await expect(
      manager.completeHostTask({ taskId: cancelDispatch.taskId, outputText: 'late', waitMs: 500 }),
    ).rejects.toThrow(/already cancelled/);

    const timeoutDispatch = await manager.dispatchTask({
      prompt: 'Host task that times out',
      cwd: repoDir,
      waitMs: 0,
      timeoutMs: 150,
    });
    await waitUntil(() => {
      const current = manager.getTask(timeoutDispatch.taskId);
      return current?.status === 'failed' && current.hostHandoff?.state === 'cancelled';
    });
    const timedOut = manager.getTask(timeoutDispatch.taskId);
    expect(timedOut?.status).toBe('failed');
    expect(timedOut?.error).toContain('timed out');
    expect(timedOut?.hostHandoff?.state).toBe('cancelled');
    expect(timedOut?.hostHandoff?.error).toContain('timed out');
    expect(manager.listPendingHostHandoffs()).toEqual([]);

    await expect(
      manager.completeHostTask({ taskId: 'tsk_missing', outputText: 'x', waitMs: 0 }),
    ).rejects.toThrow(/Unknown taskId/);

    const cliTask = await manager.dispatchTask({
      prompt: 'Regular CLI task',
      cwd: repoDir,
      agentId: 'mock-cli',
      waitMs: 5000,
    });
    expect(cliTask.status).toBe('completed');
    await expect(
      manager.completeHostTask({ taskId: cliTask.taskId, outputText: 'x', waitMs: 0 }),
    ).rejects.toThrow(/does not belong to a host-protocol agent/);
  });

  it('pauses batch waits on pending host handoffs and computes worktree diff summaries on completion', async () => {
    const { manager, repoDir } = await createHostHarness({ autoWorktree: true });

    const first = await manager.dispatchTask({
      prompt: 'HOST_WORKTREE_TASK',
      cwd: repoDir,
      waitMs: 5000,
    });
    const second = await manager.dispatchTask({
      prompt: 'HOST_BATCH_TASK',
      cwd: repoDir,
      waitMs: 5000,
    });
    expect(first.status).toBe('running');
    expect(second.status).toBe('running');
    expect(first.worktree?.worktreePath).toBeTruthy();
    expect(first.hostHandoff?.cwd).toBe(first.worktree?.worktreePath);
    expect(first.hostHandoff?.prompt).toContain(first.worktree?.worktreePath ?? 'missing');
    expect(second.hostHandoff?.state).toBe('pending');

    const batchStartedAt = Date.now();
    const paused = await manager.waitTasks([first.taskId, second.taskId], {
      waitMode: 'all',
      waitMs: 5000,
    });
    expect(Date.now() - batchStartedAt).toBeLessThan(4500);
    expect(paused).toHaveLength(2);
    expect(paused.every((task) => task.hostHandoff?.state === 'pending')).toBe(true);

    await writeFile(
      path.join(first.hostHandoff!.cwd, 'host-change.txt'),
      'changed by host\n',
      'utf8',
    );
    const completedFirst = await manager.completeHostTask({
      taskId: first.taskId,
      outputText: 'wrote host-change.txt',
      waitMs: 5000,
    });
    expect(completedFirst.status).toBe('completed');
    expect(
      completedFirst.diffSummary?.changedFiles.some((file) =>
        file.path.includes('host-change.txt'),
      ),
    ).toBe(true);

    const completedSecond = await manager.completeHostTask({
      taskId: second.taskId,
      outputText: 'second host report',
      waitMs: 5000,
    });
    expect(completedSecond.status).toBe('completed');

    const finished = await manager.waitTasks([first.taskId, second.taskId], {
      waitMode: 'all',
      waitMs: 5000,
    });
    expect(finished.map((task) => task.status)).toEqual(['completed', 'completed']);
  });

  it('recovers pending host handoffs on load and caps dashboard handoff prompts', async () => {
    const { dataDir, manager, repoDir } = await createHostHarness();
    const longPrompt = `LONG_${'x'.repeat(5000)}`;
    const task = await manager.dispatchTask({
      prompt: longPrompt,
      cwd: repoDir,
      waitMs: 5000,
    });
    expect(task.hostHandoff?.state).toBe('pending');
    expect(task.hostHandoff?.prompt.length).toBeGreaterThan(2000);

    const slim = slimTaskForDashboard(task);
    expect(slim.hostHandoff?.prompt).toHaveLength(2000);
    expect(slim.hostHandoff?.prompt).toBe(task.hostHandoff?.prompt.slice(0, 2000));

    await sleep(500);
    const rawPersisted = await readFile(path.join(dataDir, 'tasks.json'), 'utf8');
    const persisted = JSON.parse(rawPersisted) as Array<{
      taskId?: string;
      hostHandoff?: { state?: string };
    }>;
    expect(
      persisted.some(
        (item) => item.taskId === task.taskId && item.hostHandoff?.state === 'pending',
      ),
    ).toBe(true);

    const store2 = new ConfigStore(dataDir);
    await store2.load();
    const registry2 = new AdapterRegistry(store2);
    const manager2 = new TaskManager(store2, registry2);
    await manager2.load();
    managers.push(manager2);

    const recovered = manager2.getTask(task.taskId);
    expect(recovered?.status).toBe('failed');
    expect(recovered?.error).toContain('restarted');
    expect(recovered?.hostHandoff?.state).toBe('cancelled');
    expect(recovered?.hostHandoff?.error).toContain('restarted');
    expect(manager2.listPendingHostHandoffs()).toEqual([]);

    await manager.cancelTask(task.taskId);
  });

  it('default registry factory creates a HostAdapter for host-protocol agents', async () => {
    const { store, registry } = await createHostHarness();
    expect(store.getSettings().agents.find((agent) => agent.id === 'antigravity-subagent')?.protocol).toBe(
      'host',
    );
    const defaultRegistry = new AdapterRegistry(store);
    expect(defaultRegistry.getAdapter('antigravity-subagent')).toBeInstanceOf(HostAdapter);
    expect(registry.getHostBridge()).toBeInstanceOf(HostBridge);
  });
});
