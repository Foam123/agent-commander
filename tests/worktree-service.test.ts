import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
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
import { createWorktree } from '../src/server/git/worktree.js';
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
  const dir = await makeTempDir('ac-wtsvc-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'shared.txt'), 'line1\nline2\nline3\n', 'utf8');
  await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

class ScriptedFakeAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;
  readonly receivedCwds: string[] = [];
  readonly receivedPrompts: string[] = [];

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
    const sessionId = request.sessionId ?? `ses_${this.config.id}_${this.counter}`;
    callbacks.onSessionCreated?.(sessionId);
    this.receivedCwds.push(request.cwd);
    this.receivedPrompts.push(request.prompt);

    if (request.prompt.includes('HOLD_LOCK')) {
      await new Promise((r) => setTimeout(r, 250));
      await writeFile(path.join(request.cwd, 'locked.txt'), 'done\n', 'utf8');
      return { sessionId, stopReason: 'end_turn', outputText: 'lock released' };
    }

    if (request.prompt.includes('READ_CHECK')) {
      await new Promise((r) => setTimeout(r, 50));
      return { sessionId, stopReason: 'end_turn', outputText: `read ok at ${request.cwd}` };
    }

    const writeMatch = /WRITE:([^=\s]+)=([^\n]+)/.exec(request.prompt);
    if (writeMatch?.[1] && writeMatch[2] !== undefined) {
      const targetFile = path.join(request.cwd, writeMatch[1]);
      await mkdir(path.dirname(targetFile), { recursive: true });
      await writeFile(targetFile, `${writeMatch[2].replace(/\\n/g, '\n')}\n`, 'utf8');
      return { sessionId, stopReason: 'end_turn', outputText: `wrote ${writeMatch[1]}` };
    }

    return { sessionId, stopReason: 'end_turn', outputText: 'noop' };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

async function setupHarness() {
  const dataDir = await makeTempDir('ac-wtsvc-data-');
  const repoDir = await initRepo();
  const store = new ConfigStore(dataDir);
  await store.load();
  const adapters = new Map<string, ScriptedFakeAdapter>();
  const registry = new AdapterRegistry(store, (cfg) => {
    const adapter = new ScriptedFakeAdapter(cfg);
    adapters.set(cfg.id, adapter);
    return adapter;
  });
  const manager = new TaskManager(store, registry);
  await manager.load();
  return { dataDir, repoDir, store, registry, manager, adapters };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('WorktreeService & TaskManager integration', () => {
  it('enforces all 4 dirtyPolicy modes (ask, snapshot-dirty, head, fail) and auto-head for non-HEAD baseRef', async () => {
    const { repoDir, manager, adapters } = await setupHarness();
    await git(['tag', 'v0.1.0'], repoDir);

    // Dirty the main workspace
    await writeFile(path.join(repoDir, 'dirty.txt'), 'uncommitted work\n', 'utf8');

    // 1. Default policy is 'ask': no worktree created, no worker started, returns dirtyFiles
    const askRes = await manager.dispatchTask({
      prompt: 'WRITE:worker.txt=hello',
      cwd: repoDir,
      waitMs: 5000,
    });
    expect(askRes.requiresDirtyDecision).toBe(true);
    expect(askRes.dirtyDecision?.dirtyFiles.map((f) => f.path)).toContain('dirty.txt');
    expect(askRes.worktree).toBeUndefined();
    expect(manager.listTasks()).toHaveLength(0);
    expect(adapters.get('dsh')?.receivedPrompts ?? []).toHaveLength(0);

    // 2. 'fail' throws clearly without starting a task
    await expect(
      manager.dispatchTask({
        prompt: 'WRITE:worker.txt=hello',
        cwd: repoDir,
        worktreeOptions: { dirtyPolicy: 'fail' },
        waitMs: 5000,
      }),
    ).rejects.toThrow(/dirtyPolicy="fail"/);
    expect(manager.listTasks()).toHaveLength(0);

    // 3. 'head' starts cleanly without dirty.txt
    const headTask = await manager.dispatchTask({
      prompt: 'WRITE:from-head.txt=clean',
      cwd: repoDir,
      worktreeOptions: { dirtyPolicy: 'head' },
      waitMs: 5000,
    });
    expect(headTask.status).toBe('completed');
    expect(existsSync(path.join(headTask.worktree!.worktreePath, 'dirty.txt'))).toBe(false);
    expect(existsSync(path.join(headTask.worktree!.worktreePath, 'from-head.txt'))).toBe(true);

    // 4. 'snapshot-dirty' carries dirty.txt as baselineSha, diffs & merges only worker delta
    const snapTask = await manager.dispatchTask({
      prompt: 'WRITE:from-snap.txt=delta',
      cwd: repoDir,
      worktreeOptions: { dirtyPolicy: 'snapshot-dirty' },
      waitMs: 5000,
    });
    expect(snapTask.status).toBe('completed');
    expect(snapTask.worktree?.baselineSha).not.toBe(snapTask.worktree?.baseSha);
    expect(existsSync(path.join(snapTask.worktree!.worktreePath, 'dirty.txt'))).toBe(true);
    expect(snapTask.diffSummary?.changedFiles.map((f) => f.path)).toEqual(['from-snap.txt']);

    const mergedSnap = await manager.mergeTask(snapTask.taskId);
    expect(mergedSnap.merged).toBe(true);
    expect(await readFile(path.join(repoDir, 'from-snap.txt'), 'utf8')).toBe('delta\n');

    // 5. Explicit non-HEAD baseRef bypasses 'ask' automatically (uses 'head')
    const tagTask = await manager.dispatchTask({
      prompt: 'WRITE:from-tag.txt=tag',
      cwd: repoDir,
      worktreeOptions: { baseRef: 'v0.1.0', branchName: 'feat/from-tag' },
      waitMs: 5000,
    });
    expect(tagTask.status).toBe('completed');
    expect(tagTask.worktree?.branch).toBe('feat/from-tag');
    expect(tagTask.worktree?.baseBranch).toBe('v0.1.0');
  });

  it('enforces write-exclusive + read-shared lock and supports cross-agent reuseFromTaskId with monorepo subdir', async () => {
    const { repoDir, manager, adapters } = await setupHarness();
    const pkgDir = path.join(repoDir, 'packages', 'api');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, 'handler.ts'), 'export const v = 1;\n', 'utf8');
    await git(['add', '.'], repoDir);
    await git(['commit', '-m', 'add packages/api'], repoDir);

    // Start a long-running writer task in packages/api
    const writer1 = await manager.dispatchTask({
      prompt: 'HOLD_LOCK',
      cwd: pkgDir,
      agentId: 'dsh',
      waitMs: 0,
    });
    expect(writer1.status).toBe('running');
    expect(writer1.worktree?.subdirRel).toBe('packages/api');
    expect(writer1.effectiveCwd).toBe(path.join(writer1.worktree!.worktreePath, 'packages/api'));

    // Second concurrent writer into the same worktree MUST fail with lock error naming writer1.taskId
    await expect(
      manager.dispatchTask({
        prompt: 'WRITE:conflict.ts=nope',
        cwd: pkgDir,
        agentId: 'kimi-acp',
        worktreeOptions: { reuseFromTaskId: writer1.taskId },
        waitMs: 5000,
      }),
    ).rejects.toThrow(new RegExp(writer1.taskId));

    // Multiple concurrent read-only tasks into the same worktree MUST succeed
    const [reader1, reader2] = await Promise.all([
      manager.dispatchTask({
        prompt: 'READ_CHECK 1',
        cwd: pkgDir,
        agentId: 'dsh',
        permission: 'read-only',
        worktreeOptions: { reuseFromTaskId: writer1.taskId },
        waitMs: 5000,
      }),
      manager.dispatchTask({
        prompt: 'READ_CHECK 2',
        cwd: pkgDir,
        agentId: 'kimi-acp',
        permission: 'read-only',
        worktreeOptions: { reuseFromTaskId: writer1.taskId },
        waitMs: 5000,
      }),
    ]);
    expect(reader1.status).toBe('completed');
    expect(reader2.status).toBe('completed');
    expect(reader1.effectiveCwd).toBe(writer1.effectiveCwd);
    expect(reader2.effectiveCwd).toBe(writer1.effectiveCwd);

    // Wait for writer1 to finish, then hand off to a different agent sequentially
    const writer1Done = await manager.waitTask(writer1.taskId, 5000);
    expect(writer1Done.status).toBe('completed');

    const writer2 = await manager.dispatchTask({
      prompt: 'WRITE:step2.ts=handoff',
      cwd: pkgDir,
      agentId: 'kimi-acp',
      worktreeOptions: { reuseFromTaskId: writer1.taskId },
      waitMs: 5000,
    });
    expect(writer2.status).toBe('completed');
    expect(writer2.worktree?.worktreePath).toBe(writer1.worktree?.worktreePath);
    expect(writer2.effectiveCwd).toBe(path.join(writer1.worktree!.worktreePath, 'packages/api'));
    expect(existsSync(path.join(writer2.effectiveCwd, 'step2.ts'))).toBe(true);
    expect(adapters.get('kimi-acp')?.receivedCwds).toContain(writer2.effectiveCwd);
  });

  it('supports manageWorktree list (managed + orphan) and zero-write preflight with conflict detection & merge ordering', async () => {
    const { repoDir, manager } = await setupHarness();

    // Create 3 parallel worktrees: tClean (isolated), tConfA & tConfB (both edit shared.txt line1)
    const tClean = await manager.dispatchTask({
      prompt: 'WRITE:clean.txt=isolated',
      cwd: repoDir,
      waitMs: 5000,
    });
    const tConfA = await manager.dispatchTask({
      prompt: 'WRITE:shared.txt=alpha\\nline2\\nline3',
      cwd: repoDir,
      waitMs: 5000,
    });
    const tConfB = await manager.dispatchTask({
      prompt: 'WRITE:shared.txt=beta\\nline2\\nline3',
      cwd: repoDir,
      waitMs: 5000,
    });

    // Also create an unmanaged orphan worktree directly under worktreeBaseDir
    const orphan = await createWorktree(repoDir, 'orphan_manual', manager.worktreeBaseDir);
    expect(existsSync(orphan.worktreePath)).toBe(true);

    const listRes = await manager.manageWorktree({ action: 'list', repoRoot: repoDir });
    expect(listRes.action).toBe('list');
    if (listRes.action !== 'list') throw new Error('unexpected');
    expect(listRes.worktrees.length).toBe(4);
    const orphanEntry = listRes.worktrees.find((w) => w.worktreePath === orphan.worktreePath);
    expect(orphanEntry?.isOrphan).toBe(true);
    expect(orphanEntry?.hasUnmergedChanges).toBe(false);

    // Preflight across the 3 managed tasks
    const preflightRes = await manager.manageWorktree({
      action: 'preflight',
      taskIds: [tConfA.taskId, tConfB.taskId, tClean.taskId],
    });
    expect(preflightRes.action).toBe('preflight');
    if (preflightRes.action !== 'preflight') throw new Error('unexpected');
    const report = preflightRes.report;

    expect(report.entries).toHaveLength(3);
    expect(report.entries.every((e) => e.canApplyCleanly)).toBe(true);

    // Pairwise conflict between tConfA and tConfB must be detected!
    const abPair = report.pairwiseConflicts.find(
      (p) =>
        (p.taskIdA === tConfA.taskId && p.taskIdB === tConfB.taskId) ||
        (p.taskIdA === tConfB.taskId && p.taskIdB === tConfA.taskId),
    );
    expect(abPair?.hasConflict).toBe(true);
    expect(abPair?.conflictFiles).toContain('shared.txt');

    // Recommended merge order MUST place clean, conflict-free tClean first!
    expect(report.recommendedMergeOrder[0]).toBe(tClean.taskId);

    // Verify zero-write guarantee: main workspace is still completely clean
    expect(await git(['status', '--porcelain'], repoDir)).toBe('');
  });

  it('supports manageWorktree sync (clean rebase, conflict default abort, leaveConflicts=true, and abortSync=true)', async () => {
    const { repoDir, manager } = await setupHarness();

    const task = await manager.dispatchTask({
      prompt: 'WRITE:shared.txt=worker-line1\\nline2\\nline3',
      cwd: repoDir,
      waitMs: 5000,
    });

    // 1. Non-conflicting main commit -> sync rebase succeeds and updates baseSha
    await writeFile(path.join(repoDir, 'main-only.txt'), 'main progress\n', 'utf8');
    await git(['add', 'main-only.txt'], repoDir);
    await git(['commit', '-m', 'main progress'], repoDir);
    const mainSha1 = await git(['rev-parse', 'HEAD'], repoDir);

    const syncOk = await manager.manageWorktree({
      action: 'sync',
      taskId: task.taskId,
      mode: 'rebase',
    });
    expect(syncOk.action).toBe('sync');
    if (syncOk.action !== 'sync') throw new Error('unexpected');
    expect(syncOk.result.ok).toBe(true);
    expect(syncOk.result.synced).toBe(true);
    expect(syncOk.result.targetSha).toBe(mainSha1);
    expect(existsSync(path.join(task.worktree!.worktreePath, 'main-only.txt'))).toBe(true);
    expect(manager.getTask(task.taskId)?.worktree?.baseSha).toBe(mainSha1);

    // 2. Conflicting main commit on shared.txt -> default leaveConflicts=false aborts cleanly
    await writeFile(path.join(repoDir, 'shared.txt'), 'main-conflict-line1\nline2\nline3\n', 'utf8');
    await git(['add', 'shared.txt'], repoDir);
    await git(['commit', '-m', 'main conflict on shared'], repoDir);

    const syncAbortDefault = await manager.manageWorktree({
      action: 'sync',
      taskId: task.taskId,
      mode: 'rebase',
    });
    expect(syncAbortDefault.action).toBe('sync');
    if (syncAbortDefault.action !== 'sync') throw new Error('unexpected');
    expect(syncAbortDefault.result.ok).toBe(false);
    expect(syncAbortDefault.result.conflict).toBe(true);
    expect(syncAbortDefault.result.leftConflicts).toBe(false);
    expect(syncAbortDefault.result.conflictFiles).toContain('shared.txt');
    // Worktree should remain clean after default abort
    expect(await git(['status', '--porcelain'], task.worktree!.worktreePath)).toBe('');

    // 3. Conflicting sync with leaveConflicts=true preserves conflict markers & allows reuse/abortSync
    const syncLeave = await manager.manageWorktree({
      action: 'sync',
      taskId: task.taskId,
      mode: 'rebase',
      leaveConflicts: true,
    });
    if (syncLeave.action !== 'sync') throw new Error('unexpected');
    expect(syncLeave.result.ok).toBe(false);
    expect(syncLeave.result.conflict).toBe(true);
    expect(syncLeave.result.leftConflicts).toBe(true);
    expect(syncLeave.result.conflictFiles).toContain('shared.txt');
    expect(manager.getTask(task.taskId)?.worktreeState).toBe('conflict');

    // Merge while mid-rebase should be safely blocked with conflict diagnostic
    const blockedMerge = await manager.mergeTask(task.taskId);
    expect(blockedMerge.ok).toBe(false);
    expect(blockedMerge.conflict).toBe(true);

    // abortSync=true rolls back cleanly and restores active state
    const aborted = await manager.manageWorktree({
      action: 'sync',
      taskId: task.taskId,
      abortSync: true,
    });
    if (aborted.action !== 'sync') throw new Error('unexpected');
    expect(aborted.result.ok).toBe(true);
    expect(aborted.result.aborted).toBe(true);
    expect(manager.getTask(task.taskId)?.worktreeState).toBe('active');
  });

  it('prunes clean/orphan worktrees safely (dryRun, dirty protection, force) and runs safe startup auto-prune', async () => {
    const { dataDir, repoDir, store, registry, manager } = await setupHarness();

    // 1. Clean managed worktree (no edits)
    const cleanTask = await manager.dispatchTask({
      prompt: 'NOOP clean task',
      cwd: repoDir,
      waitMs: 5000,
    });
    // 2. Dirty managed worktree (unmerged file)
    const dirtyTask = await manager.dispatchTask({
      prompt: 'WRITE:valuable.ts=keep me',
      cwd: repoDir,
      waitMs: 5000,
    });
    // 3. Orphan clean worktree on disk
    const orphanClean = await createWorktree(repoDir, 'orphan_clean', manager.worktreeBaseDir);
    // 4. Orphan dirty worktree on disk
    const orphanDirty = await createWorktree(repoDir, 'orphan_dirty', manager.worktreeBaseDir);
    await writeFile(path.join(orphanDirty.worktreePath, 'wip.txt'), 'do not lose\n', 'utf8');

    // Age orphan worktrees beyond 24h so startup auto-prune considers them stale
    const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
    await utimes(orphanClean.worktreePath, twoDaysAgo, twoDaysAgo);
    await utimes(orphanDirty.worktreePath, twoDaysAgo, twoDaysAgo);

    // Dry run with maxAgeHours=0 previews removal of cleanTask + orphanClean, skips dirty ones
    const dryRes = await manager.manageWorktree({
      action: 'prune',
      dryRun: true,
      maxAgeHours: 0,
      repoRoot: repoDir,
    });
    if (dryRes.action !== 'prune') throw new Error('unexpected');
    expect(dryRes.result.dryRun).toBe(true);
    expect(dryRes.result.removed.map((r) => r.worktreePath)).toContain(cleanTask.worktree!.worktreePath);
    expect(dryRes.result.removed.map((r) => r.worktreePath)).toContain(orphanClean.worktreePath);
    expect(dryRes.result.skipped.map((s) => s.worktreePath)).toContain(dirtyTask.worktree!.worktreePath);
    expect(dryRes.result.skipped.map((s) => s.worktreePath)).toContain(orphanDirty.worktreePath);
    // Nothing deleted on dryRun
    expect(existsSync(orphanClean.worktreePath)).toBe(true);

    // Simulate restart -> TaskManager.load() runs startup safe auto-prune (default 24h TTL)
    const restarted = new TaskManager(store, registry);
    await restarted.load();
    // Stale clean orphan was auto-pruned; stale dirty orphan & dirty managed task were PROTECTED!
    expect(existsSync(orphanClean.worktreePath)).toBe(false);
    expect(existsSync(orphanDirty.worktreePath)).toBe(true);
    expect(existsSync(dirtyTask.worktree!.worktreePath)).toBe(true);

    // Explicit force=true prune with maxAgeHours=0 cleans up inactive dirty worktrees too
    const forced = await restarted.manageWorktree({
      action: 'prune',
      maxAgeHours: 0,
      force: true,
      repoRoot: repoDir,
    });
    if (forced.action !== 'prune') throw new Error('unexpected');
    expect(existsSync(orphanDirty.worktreePath)).toBe(false);
    expect(existsSync(dirtyTask.worktree!.worktreePath)).toBe(false);
    expect(dataDir).toBeTruthy();
  });
});
