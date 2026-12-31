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
import { clampWaitMs, TaskManager } from '../src/server/tasks/manager.js';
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
  const dir = await makeTempDir('ac-tm-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

class FakeAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;
  readonly turnRequests: AdapterTurnRequest[] = [];
  readonly probePreferredModels: Array<string | undefined> = [];
  private cachedProbe: AdapterProbeResult | undefined;
  private lastPreferredModel: string | undefined;
  disposed = false;

  constructor(config: AgentConfig) {
    this.config = config;
  }

  isConnected(): boolean {
    return true;
  }

  hasFreshProbeCache(preferredModel?: string): boolean {
    return Boolean(this.cachedProbe && preferredModel === this.lastPreferredModel);
  }

  getCachedProbe(): AdapterProbeResult | undefined {
    return this.cachedProbe;
  }

  async probe(_cwd?: string, _force?: boolean, preferredModel?: string): Promise<AdapterProbeResult> {
    this.probePreferredModels.push(preferredModel);
    this.lastPreferredModel = preferredModel;
    this.cachedProbe = {
      installed: true,
      connected: true,
      models: [
        { value: 'model-a', name: 'Model A' },
        { value: 'model-b', name: 'Model B' },
      ],
      currentModel: preferredModel ?? 'model-a',
      reasoningOptions:
        preferredModel === 'model-b'
          ? [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ]
          : [],
      probedAt: Date.now(),
    };
    return this.cachedProbe;
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.turnRequests.push(request);
    this.counter += 1;
    const sessionId = request.sessionId ?? `ses_${this.counter}`;
    callbacks.onSessionCreated?.(sessionId);

    if (request.prompt.includes('SLOW')) {
      await new Promise((r) => setTimeout(r, 180));
      await writeFile(path.join(request.cwd, 'slow.txt'), 'slow ok\n', 'utf8');
      return { sessionId, stopReason: 'end_turn', outputText: 'slow done' };
    }

    if (request.prompt.includes('DANGEROUS')) {
      const ac = new AbortController();
      callbacks.onToolCall?.({
        callId: 'call_danger',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'git push origin main' },
        startedAt: Date.now(),
      });
      const decision = await callbacks.onPermissionRequest(
        {
          sessionId,
          toolCallId: 'call_danger',
          toolName: 'bash',
          rawInput: { command: 'git push origin main' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
          ],
        },
        ac.signal,
      );
      callbacks.onToolResult?.('call_danger', decision === 'allow' ? 'completed' : 'failed');
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: decision === 'allow' ? 'pushed' : 'blocked',
      };
    }

    if (request.prompt.includes('FILE_B')) {
      await writeFile(path.join(request.cwd, 'b.txt'), 'from B\n', 'utf8');
      return { sessionId, stopReason: 'end_turn', outputText: 'wrote b' };
    }

    if (request.prompt.includes('REWORK')) {
      await writeFile(path.join(request.cwd, 'a.txt'), 'reworked A\n', 'utf8');
      return { sessionId, stopReason: 'end_turn', outputText: 'reworked a' };
    }

    await writeFile(path.join(request.cwd, 'a.txt'), 'from A\n', 'utf8');
    return { sessionId, stopReason: 'end_turn', outputText: 'wrote a' };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('TaskManager', () => {
  it('clamps waitMs cleanly without dropping fast/zero/max bounds', () => {
    expect(clampWaitMs(undefined, 120000)).toBe(120000);
    expect(clampWaitMs(0, 120000)).toBe(0);
    expect(clampWaitMs(10, 120000)).toBe(50);
    expect(clampWaitMs(300000, 120000)).toBe(150000);
  });

  it('supports background wait continuation, parallel worktree isolation, rework, and merge', async () => {
    const dataDir = await makeTempDir('ac-tm-data-');
    const repoDir = await initRepo();
    const store = new ConfigStore(dataDir);
    await store.load();
    const registry = new AdapterRegistry(store, (cfg) => new FakeAdapter(cfg));
    const manager = new TaskManager(store, registry);
    await manager.load();

    // 1. Timeout yields running task without aborting, then waitTask collects completion
    const slowInitial = await manager.dispatchTask({
      prompt: 'SLOW task',
      cwd: repoDir,
      waitMs: 50,
    });
    expect(slowInitial.status).toBe('running');

    const slowFinal = await manager.waitTask(slowInitial.taskId, 5000);
    expect(slowFinal.status).toBe('completed');
    expect(slowFinal.outputText).toBe('slow done');
    expect(slowFinal.worktree?.worktreePath).toBeTruthy();

    // 2. Parallel fan-out + sequential merge of both worktrees
    const [t1, t2] = await Promise.all([
      manager.dispatchTask({ prompt: 'FILE_A', cwd: repoDir, waitMs: 0 }),
      manager.dispatchTask({ prompt: 'FILE_B', cwd: repoDir, waitMs: 0 }),
    ]);
    const [r1, r2] = await Promise.all([
      manager.waitTask(t1.taskId, 5000),
      manager.waitTask(t2.taskId, 5000),
    ]);
    expect(r1.status).toBe('completed');
    expect(r2.status).toBe('completed');
    expect(r1.worktree?.worktreePath).not.toBe(r2.worktree?.worktreePath);

    // Rework on r1 using same sessionId must reuse r1's worktree!
    const rework = await manager.dispatchTask({
      prompt: 'REWORK a.txt',
      cwd: repoDir,
      sessionId: r1.sessionId,
      waitMs: 5000,
    });
    expect(rework.effectiveCwd).toBe(r1.worktree?.worktreePath);
    expect(rework.status).toBe('completed');

    const mergeSlow = await manager.mergeTask(slowFinal.taskId);
    const merge1 = await manager.mergeTask(rework.taskId);
    const merge2 = await manager.mergeTask(r2.taskId);
    expect(mergeSlow.merged).toBe(true);
    expect(merge1.merged).toBe(true);
    expect(merge2.merged).toBe(true);

    expect(await readFile(path.join(repoDir, 'slow.txt'), 'utf8')).toBe('slow ok\n');
    expect(await readFile(path.join(repoDir, 'a.txt'), 'utf8')).toBe('reworked A\n');
    expect(await readFile(path.join(repoDir, 'b.txt'), 'utf8')).toBe('from B\n');
  });

  it('pauses on high-risk permission, resolves idempotently across dual channels, and supports discard', async () => {
    const dataDir = await makeTempDir('ac-tm-data2-');
    const repoDir = await initRepo();
    const store = new ConfigStore(dataDir);
    await store.load();
    await store.updateSettings({ defaultPermission: 'full-access' });

    const registry = new AdapterRegistry(store, (cfg) => new FakeAdapter(cfg));
    const manager = new TaskManager(store, registry);
    await manager.load();

    const paused = await manager.dispatchTask({
      prompt: 'DANGEROUS',
      cwd: repoDir,
      permission: 'workspace-write',
      waitMs: 5000,
    });
    expect(paused.status).toBe('waiting_approval');
    expect(paused.pendingApprovals).toHaveLength(1);
    const approvalId = paused.pendingApprovals[0]!.approvalId;

    const firstResolve = await manager.resolveApproval(approvalId, 'allow');
    expect(firstResolve.alreadyResolved).toBe(false);

    // Duplicate click / model call must be idempotent
    const secondResolve = await manager.resolveApproval(approvalId, 'deny');
    expect(secondResolve.alreadyResolved).toBe(true);
    expect(secondResolve.decision).toBe('allow');

    const finished = await manager.waitTask(paused.taskId, 5000);
    expect(finished.status).toBe('completed');
    expect(finished.outputText).toBe('pushed');

    const discarded = await manager.discardTask(finished.taskId);
    expect(discarded.worktreeState).toBe('discarded');
    expect(existsSync(discarded.worktree!.worktreePath)).toBe(false);

    // Verify ConfigStore persistence across fresh instance
    const reloaded = new ConfigStore(dataDir);
    const loadedSettings = await reloaded.load();
    expect(loadedSettings.defaultPermission).toBe('full-access');
  });

  it('keeps warm adapter instances when only defaultModel changes while re-probing with new preferredModel', async () => {
    const dataDir = await makeTempDir('ac-tm-warm-');
    const store = new ConfigStore(dataDir);
    await store.load();
    const createdByAgent = new Map<string, FakeAdapter[]>();
    const registry = new AdapterRegistry(store, (cfg) => {
      const adapter = new FakeAdapter(cfg);
      const list = createdByAgent.get(cfg.id) ?? [];
      list.push(adapter);
      createdByAgent.set(cfg.id, list);
      return adapter;
    });

    const firstList = await registry.listRuntimeInfo({ agentIds: ['dsh'] });
    const dshFirst = firstList.find((a) => a.id === 'dsh')!;
    expect(dshFirst.currentModel).toBe('model-a');
    expect(dshFirst.reasoningOptions).toEqual([]);
    expect(createdByAgent.get('dsh')).toHaveLength(1);
    const warmInstance = createdByAgent.get('dsh')![0]!;
    expect(warmInstance.probePreferredModels).toEqual([undefined]);

    // Update only defaultModel/defaultReasoningEffort on dsh and syncFromConfig
    const dshCfg = store.getAgent('dsh')!;
    await store.saveAgent({
      ...dshCfg,
      defaultModel: 'model-b',
      defaultReasoningEffort: 'high',
    });
    await registry.syncFromConfig();

    expect(warmInstance.disposed).toBe(false);
    expect(registry.getAdapter('dsh')).toBe(warmInstance);

    // Listing runtime info must reuse the warm adapter instance but re-probe with preferredModel='model-b'
    const secondList = await registry.listRuntimeInfo();
    const dshSecond = secondList.find((a) => a.id === 'dsh')!;
    expect(createdByAgent.get('dsh')).toHaveLength(1);
    expect(warmInstance.disposed).toBe(false);
    expect(warmInstance.probePreferredModels).toEqual([undefined, 'model-b']);
    expect(dshSecond.defaultModel).toBe('model-b');
    expect(dshSecond.defaultReasoningEffort).toBe('high');
    expect(dshSecond.currentModel).toBe('model-b');
    expect(dshSecond.reasoningOptions.map((r) => r.value)).toEqual(['low', 'high']);

    await registry.dispose();
  });

  it('resolves each target agent defaultModel/defaultReasoningEffort without leaking another agent defaults', async () => {
    const dataDir = await makeTempDir('ac-tm-routing-');
    const repoDir = await initRepo();
    const store = new ConfigStore(dataDir);
    await store.load();
    await store.updateSettings({
      autoWorktree: false,
      defaultAgentId: 'dsh',
      defaultModel: 'dsh-default-model',
      defaultReasoningEffort: 'high',
    });

    const qoderCfg = store.getAgent('qoder-cli')!;
    await store.saveAgent({
      ...qoderCfg,
      enabled: true,
      defaultModel: 'qoder-custom-model',
      defaultReasoningEffort: 'medium',
    });

    const claudeCfg = store.getAgent('claude-acp')!;
    await store.saveAgent({
      ...claudeCfg,
      enabled: true,
    });

    const adapters = new Map<string, FakeAdapter>();
    const registry = new AdapterRegistry(store, (cfg) => {
      const adapter = new FakeAdapter(cfg);
      adapters.set(cfg.id, adapter);
      return adapter;
    });
    const manager = new TaskManager(store, registry);
    await manager.load();

    // 1. Default agent (dsh) uses its own default model and reasoning
    const dshTask = await manager.dispatchTask({
      prompt: 'RUN_DSH',
      cwd: repoDir,
      waitMs: 5000,
    });
    expect(dshTask.status).toBe('completed');
    expect(adapters.get('dsh')?.turnRequests[0]?.model).toBe('dsh-default-model');
    expect(adapters.get('dsh')?.turnRequests[0]?.reasoningEffort).toBe('high');

    // 2. Explicitly targeted qoder-cli uses qoder-cli's own defaults
    const qoderTask = await manager.dispatchTask({
      prompt: 'RUN_QODER',
      cwd: repoDir,
      agentId: 'qoder-cli',
      waitMs: 5000,
    });
    expect(qoderTask.status).toBe('completed');
    expect(adapters.get('qoder-cli')?.turnRequests[0]?.model).toBe('qoder-custom-model');
    expect(adapters.get('qoder-cli')?.turnRequests[0]?.reasoningEffort).toBe('medium');

    // 3. Explicitly targeted claude-acp (no defaultModel configured) must NOT inherit dsh's defaultModel
    const claudeTask = await manager.dispatchTask({
      prompt: 'RUN_CLAUDE',
      cwd: repoDir,
      agentId: 'claude-acp',
      waitMs: 5000,
    });
    expect(claudeTask.status).toBe('completed');
    expect(adapters.get('claude-acp')?.turnRequests[0]?.model).toBeUndefined();
    expect(adapters.get('claude-acp')?.turnRequests[0]?.reasoningEffort).toBeUndefined();

    // 4. Explicit per-task override wins over agent default
    const overrideTask = await manager.dispatchTask({
      prompt: 'RUN_OVERRIDE',
      cwd: repoDir,
      agentId: 'qoder-cli',
      model: 'explicit-model',
      reasoningEffort: 'low',
      waitMs: 5000,
    });
    expect(overrideTask.status).toBe('completed');
    expect(adapters.get('qoder-cli')?.turnRequests[1]?.model).toBe('explicit-model');
    expect(adapters.get('qoder-cli')?.turnRequests[1]?.reasoningEffort).toBe('low');

    manager.dispose();
    await registry.dispose();
  });
});
