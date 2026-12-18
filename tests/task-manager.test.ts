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
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

class FakeAdapter implements ExternalAgentAdapter {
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
  async dispose(): Promise<void> {}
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
});
