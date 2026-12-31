import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorktreeInfo } from '../src/shared/types.js';
import { createWorktree, removeWorktree } from '../src/server/git/worktree.js';
import {
  atomicStagingMerge,
  buildConflictMatrix,
  createInheritedWorktree,
  createIntegratedWorktree,
  pruneOrphanWorktrees,
  resetWorktreeClean,
  runVerifyCommand,
  scanOrphanWorktrees,
  snapshotWorktree,
} from '../src/server/workflows/workspace.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const README_LINES = Array.from({ length: 12 }, (_, index) => `line${index + 1}`);

function readmeText(overrides: Record<number, string> = {}): string {
  return `${README_LINES.map((line, index) => overrides[index + 1] ?? line).join('\n')}\n`;
}

function normalizeForTest(target: string): string {
  let resolved = path.resolve(target);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // Missing paths cannot be canonicalized; compare their absolute form.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

async function gitAllowFailure(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync('git', args, { cwd, windowsHide: true });
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error) {
    const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : '',
    };
  }
}

async function initRepoWithCommit(): Promise<{
  root: string;
  repoDir: string;
  worktreeBase: string;
}> {
  const root = await makeTempDir('ac-wf-workspace-');
  const repoDir = path.join(root, 'repo');
  const worktreeBase = path.join(root, 'worktrees');
  await mkdir(repoDir, { recursive: true });
  await git(['init'], repoDir);
  await git(['config', 'user.name', 'Tester'], repoDir);
  await git(['config', 'user.email', 'tester@example.com'], repoDir);
  await git(['config', 'core.autocrlf', 'false'], repoDir);
  await writeFile(path.join(repoDir, 'README.md'), readmeText(), 'utf8');
  await git(['add', '.'], repoDir);
  await git(['commit', '-m', 'init'], repoDir);
  return { root, repoDir, worktreeBase };
}

async function statusShort(cwd: string): Promise<string> {
  return await git(['status', '--porcelain'], cwd);
}

async function listWorktreeDirs(worktreeBase: string): Promise<string[]> {
  if (!existsSync(worktreeBase)) return [];
  const result: string[] = [];
  const hashEntries = await readdir(worktreeBase, { withFileTypes: true });
  for (const hashEntry of hashEntries) {
    if (!hashEntry.isDirectory()) continue;
    const idEntries = await readdir(path.join(worktreeBase, hashEntry.name), {
      withFileTypes: true,
    });
    for (const idEntry of idEntries) {
      if (idEntry.isDirectory()) result.push(idEntry.name);
    }
  }
  return result.sort();
}

async function listAgentBranches(repoDir: string): Promise<string[]> {
  const output = await git(
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent-commander'],
    repoDir,
  );
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

afterEach(async () => {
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

describe('snapshotWorktree', () => {
  it('commits dirty changes and reports ahead state without touching the main workspace', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'snap-1', worktreeBase);

    const clean = await snapshotWorktree(wt);
    expect(clean.hadChanges).toBe(false);
    expect(clean.sha).toBe(wt.baseSha);

    await writeFile(path.join(wt.worktreePath, 'snap.txt'), 'snapshot me\n', 'utf8');
    const dirty = await snapshotWorktree(wt, 'custom snapshot message');
    expect(dirty.hadChanges).toBe(true);
    expect(dirty.sha).not.toBe(wt.baseSha);
    expect(await git(['log', '-1', '--format=%s'], wt.worktreePath)).toBe(
      'custom snapshot message',
    );
    expect(await statusShort(wt.worktreePath)).toBe('');

    const again = await snapshotWorktree(wt);
    expect(again.sha).toBe(dirty.sha);
    expect(again.hadChanges).toBe(true);
    expect(existsSync(path.join(repoDir, 'snap.txt'))).toBe(false);
    expect(await statusShort(repoDir)).toBe('');
  });
});

describe('createInheritedWorktree', () => {
  it('snapshots uncommitted parent changes and creates a child worktree from that snapshot', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const parent = await createWorktree(repoDir, 'parent-1', worktreeBase);
    const fileA = 'parent-file-a.txt';
    const fileB = 'child-file-b.txt';

    await writeFile(path.join(parent.worktreePath, fileA), 'from parent\n', 'utf8');
    expect((await statusShort(parent.worktreePath)).length).toBeGreaterThan(0);

    const child = await createInheritedWorktree(parent, 'child-1', worktreeBase);
    expect(child.repoRoot).toBe(parent.repoRoot);
    expect(child.baseBranch).toBe(parent.baseBranch);
    expect(child.baseDirty).toBe(parent.baseDirty);
    expect(child.baseSha).not.toBe(parent.baseSha);
    expect(child.branch).toBe('agent-commander/child-1');
    expect(existsSync(child.worktreePath)).toBe(true);
    expect(path.basename(child.worktreePath)).toBe('child-1');
    expect(path.basename(path.dirname(child.worktreePath))).toHaveLength(12);

    // Parent snapshot is committed on parent's branch, child starts exactly from it.
    expect(await git(['rev-parse', 'HEAD'], parent.worktreePath)).toBe(child.baseSha);
    expect(await git(['rev-parse', 'HEAD'], child.worktreePath)).toBe(child.baseSha);
    expect(await git(['rev-parse', 'agent-commander/child-1'], repoDir)).toBe(child.baseSha);
    expect(await git(['log', '-1', '--format=%s'], parent.worktreePath)).toContain('parent');
    expect(await readFile(path.join(child.worktreePath, fileA), 'utf8')).toBe('from parent\n');

    // Main workspace remains untouched.
    expect(existsSync(path.join(repoDir, fileA))).toBe(false);
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());

    // Child can add work without affecting parent or main workspace.
    await writeFile(path.join(child.worktreePath, fileB), 'from child\n', 'utf8');
    expect(existsSync(path.join(parent.worktreePath, fileB))).toBe(false);
    expect(existsSync(path.join(repoDir, fileB))).toBe(false);
    expect(await readFile(path.join(parent.worktreePath, fileA), 'utf8')).toBe('from parent\n');
    expect(await statusShort(repoDir)).toBe('');
    expect(await git(['rev-parse', 'HEAD'], child.worktreePath)).toBe(child.baseSha);
    expect(await statusShort(child.worktreePath)).toContain(fileB);
  });
});

describe('createIntegratedWorktree', () => {
  it('merges disjoint parallel branches into a clean integration worktree without touching main', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt1 = await createWorktree(repoDir, 'par-1', worktreeBase);
    const wt2 = await createWorktree(repoDir, 'par-2', worktreeBase);
    await writeFile(path.join(wt1.worktreePath, 'one.txt'), 'one\n', 'utf8');
    await writeFile(path.join(wt2.worktreePath, 'two.txt'), 'two\n', 'utf8');

    const result = await createIntegratedWorktree(
      repoDir,
      [
        { nodeId: 'node-1', worktree: wt1 },
        { nodeId: 'node-2', worktree: wt2 },
      ],
      'integrated-1',
      worktreeBase,
    );

    expect(result.ok).toBe(true);
    expect(result.conflict).toBe(false);
    expect(result.conflictFiles).toEqual([]);
    expect(result.mergedNodeIds).toEqual(['node-1', 'node-2']);
    expect(result.worktree).toBeDefined();
    const integrated = result.worktree as WorktreeInfo;
    expect(integrated.branch).toBe('agent-commander/integrated-1');
    expect(integrated.baseSha).not.toBe(wt1.baseSha);
    expect(integrated.baseBranch).toBe(wt1.baseBranch);
    expect(integrated.baseDirty).toBe(wt1.baseDirty);
    expect(existsSync(integrated.worktreePath)).toBe(true);
    expect(await readFile(path.join(integrated.worktreePath, 'one.txt'), 'utf8')).toBe('one\n');
    expect(await readFile(path.join(integrated.worktreePath, 'two.txt'), 'utf8')).toBe('two\n');
    expect(await statusShort(integrated.worktreePath)).toBe('');

    expect(existsSync(path.join(repoDir, 'one.txt'))).toBe(false);
    expect(existsSync(path.join(repoDir, 'two.txt'))).toBe(false);
    expect(await statusShort(repoDir)).toBe('');

    await removeWorktree(integrated);
    expect(existsSync(integrated.worktreePath)).toBe(false);
  });

  it('returns conflict details, removes the integration worktree by default, and keeps main and sources intact', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt1 = await createWorktree(repoDir, 'conf-1', worktreeBase);
    const wt2 = await createWorktree(repoDir, 'conf-2', worktreeBase);
    await writeFile(
      path.join(wt1.worktreePath, 'README.md'),
      readmeText({ 1: 'branch one' }),
      'utf8',
    );
    await writeFile(
      path.join(wt2.worktreePath, 'README.md'),
      readmeText({ 1: 'branch two' }),
      'utf8',
    );

    const result = await createIntegratedWorktree(
      repoDir,
      [
        { nodeId: 'node-1', worktree: wt1 },
        { nodeId: 'node-2', worktree: wt2 },
      ],
      'integrated-conflict',
      worktreeBase,
    );

    expect(result.ok).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.conflictNodeId).toBe('node-2');
    expect(result.conflictFiles).toContain('README.md');
    expect(result.mergedNodeIds).toEqual(['node-1']);
    expect(result.error).toBeTruthy();
    expect(result.worktree).toBeUndefined();

    expect(await listWorktreeDirs(worktreeBase)).toEqual(['conf-1', 'conf-2']);
    expect(await listAgentBranches(repoDir)).toEqual([
      'agent-commander/conf-1',
      'agent-commander/conf-2',
    ]);

    expect(existsSync(wt1.worktreePath)).toBe(true);
    expect(existsSync(wt2.worktreePath)).toBe(true);
    expect(await readFile(path.join(wt1.worktreePath, 'README.md'), 'utf8')).toContain(
      'branch one',
    );
    expect(await readFile(path.join(wt2.worktreePath, 'README.md'), 'utf8')).toContain(
      'branch two',
    );

    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());
  });

  it('keeps a clean integration worktree for inspection when keepOnConflict is true', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt1 = await createWorktree(repoDir, 'keep-1', worktreeBase);
    const wt2 = await createWorktree(repoDir, 'keep-2', worktreeBase);
    await writeFile(
      path.join(wt1.worktreePath, 'README.md'),
      readmeText({ 1: 'branch one' }),
      'utf8',
    );
    await writeFile(
      path.join(wt2.worktreePath, 'README.md'),
      readmeText({ 1: 'branch two' }),
      'utf8',
    );

    const result = await createIntegratedWorktree(
      repoDir,
      [
        { nodeId: 'node-1', worktree: wt1 },
        { nodeId: 'node-2', worktree: wt2 },
      ],
      'integrated-keep',
      worktreeBase,
      { keepOnConflict: true },
    );

    expect(result.ok).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.conflictNodeId).toBe('node-2');
    expect(result.worktree).toBeDefined();
    expect(existsSync(result.worktree?.worktreePath ?? '')).toBe(true);
    expect(await statusShort(result.worktree?.worktreePath ?? repoDir)).toBe('');
    expect(await listAgentBranches(repoDir)).toContain('agent-commander/integrated-keep');
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());

    if (result.worktree) {
      await removeWorktree(result.worktree);
    }
  });
});

describe('resetWorktreeClean', () => {
  it('wipes modified and untracked files, aborts merges, and resets to baseSha', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'reset-1', worktreeBase);

    // Dirty tracked + untracked files are cleaned back to baseSha.
    await writeFile(
      path.join(wt.worktreePath, 'README.md'),
      readmeText({ 1: 'dirty worker line' }),
      'utf8',
    );
    await writeFile(path.join(wt.worktreePath, 'untracked.txt'), 'junk\n', 'utf8');
    await mkdir(path.join(wt.worktreePath, 'nested'), { recursive: true });
    await writeFile(path.join(wt.worktreePath, 'nested', 'deep.txt'), 'deep junk\n', 'utf8');
    expect((await statusShort(wt.worktreePath)).length).toBeGreaterThan(0);

    await resetWorktreeClean(wt);
    expect(await statusShort(wt.worktreePath)).toBe('');
    expect(await readFile(path.join(wt.worktreePath, 'README.md'), 'utf8')).toBe(readmeText());
    expect(existsSync(path.join(wt.worktreePath, 'untracked.txt'))).toBe(false);
    expect(existsSync(path.join(wt.worktreePath, 'nested'))).toBe(false);
    expect(await git(['rev-parse', 'HEAD'], wt.worktreePath)).toBe(wt.baseSha);

    // Put the worktree branch ahead, conflict with a main commit, then reset aborts merge.
    await writeFile(
      path.join(wt.worktreePath, 'README.md'),
      readmeText({ 1: 'worker conflicting line' }),
      'utf8',
    );
    const snapshot = await snapshotWorktree(wt, 'worker change');
    expect(snapshot.hadChanges).toBe(true);

    await writeFile(
      path.join(repoDir, 'README.md'),
      readmeText({ 1: 'main conflicting line' }),
      'utf8',
    );
    await git(['add', 'README.md'], repoDir);
    await git(['commit', '-m', 'main conflicting change'], repoDir);

    const mergeAttempt = await gitAllowFailure(['merge', wt.baseBranch], wt.worktreePath);
    expect(mergeAttempt.code).not.toBe(0);
    expect((await statusShort(wt.worktreePath)).length).toBeGreaterThan(0);
    const mergeHead = await gitAllowFailure(['rev-parse', '--verify', 'MERGE_HEAD'], wt.worktreePath);
    expect(mergeHead.code).toBe(0);
    await writeFile(path.join(wt.worktreePath, 'untracked-during-merge.txt'), 'junk\n', 'utf8');

    await resetWorktreeClean(wt, wt.baseSha);
    expect(await statusShort(wt.worktreePath)).toBe('');
    expect(await readFile(path.join(wt.worktreePath, 'README.md'), 'utf8')).toBe(readmeText());
    expect(existsSync(path.join(wt.worktreePath, 'untracked-during-merge.txt'))).toBe(false);
    expect(await git(['rev-parse', 'HEAD'], wt.worktreePath)).toBe(wt.baseSha);
    const mergeHeadAfter = await gitAllowFailure(
      ['rev-parse', '--verify', 'MERGE_HEAD'],
      wt.worktreePath,
    );
    expect(mergeHeadAfter.code).not.toBe(0);

    // Main workspace keeps its own commit untouched.
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toContain(
      'main conflicting line',
    );
  });
});

describe('runVerifyCommand', () => {
  it('captures success, failure, timeout, and caps captured output at 32KB', async () => {
    const dir = await makeTempDir('ac-wf-verify-');

    const ok = await runVerifyCommand(dir, `node -e "console.log('verify-ok')"`, 10_000);
    expect(ok.ok).toBe(true);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain('verify-ok');
    expect(ok.output).toContain('verify-ok');
    expect(ok.timedOut).toBeUndefined();

    const failed = await runVerifyCommand(
      dir,
      `node -e "console.error('verify-err'); process.exit(3)"`,
      10_000,
    );
    expect(failed.ok).toBe(false);
    expect(failed.exitCode).toBe(3);
    expect(failed.stderr).toContain('verify-err');
    expect(failed.output).toContain('verify-err');

    const big = await runVerifyCommand(
      dir,
      `node -e "console.log('x'.repeat(50000))"`,
      10_000,
    );
    expect(big.ok).toBe(true);
    expect(big.output.length).toBeLessThanOrEqual(32 * 1024);
    expect(big.stdout.length).toBeLessThanOrEqual(32 * 1024);
    expect(big.output.startsWith('xxxx')).toBe(true);

    const timed = await runVerifyCommand(dir, `node -e "setTimeout(() => {}, 5000)"`, 250);
    expect(timed.ok).toBe(false);
    expect(timed.timedOut).toBe(true);
    expect(timed.exitCode).not.toBe(0);
  }, 20_000);
});

describe('buildConflictMatrix', () => {
  it('detects overlapping files and real branch conflicts without mutating the main repo', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wtA = await createWorktree(repoDir, 'matrix-a', worktreeBase);
    const wtB = await createWorktree(repoDir, 'matrix-b', worktreeBase);

    await writeFile(
      path.join(wtA.worktreePath, 'README.md'),
      readmeText({ 1: 'A-line1' }),
      'utf8',
    );
    await writeFile(path.join(wtA.worktreePath, 'a.txt'), 'only a\n', 'utf8');
    await writeFile(
      path.join(wtB.worktreePath, 'README.md'),
      readmeText({ 12: 'B-line12' }),
      'utf8',
    );
    await writeFile(path.join(wtB.worktreePath, 'b.txt'), 'only b\n', 'utf8');

    const branches = [
      { nodeId: 'node-a', worktree: wtA },
      { nodeId: 'node-b', worktree: wtB },
    ];

    const cleanMatrix = await buildConflictMatrix(repoDir, branches, worktreeBase, {
      runTrialMerge: true,
    });
    expect(cleanMatrix.error).toBeUndefined();
    expect(cleanMatrix.hasOverlap).toBe(true);
    expect(cleanMatrix.hasConflict).toBe(false);
    expect(cleanMatrix.conflictFiles).toEqual([]);
    expect(cleanMatrix.overlaps).toEqual([
      { file: 'README.md', nodeIds: ['node-a', 'node-b'] },
    ]);
    expect(cleanMatrix.checkedNodeIds).toEqual(['node-a', 'node-b']);
    expect(cleanMatrix.trialMergedNodeIds).toEqual(['node-a', 'node-b']);
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());
    expect(existsSync(path.join(repoDir, 'a.txt'))).toBe(false);
    expect(existsSync(path.join(repoDir, 'b.txt'))).toBe(false);
    expect(await listWorktreeDirs(worktreeBase)).toEqual(['matrix-a', 'matrix-b']);
    expect(await listAgentBranches(repoDir)).toEqual([
      'agent-commander/matrix-a',
      'agent-commander/matrix-b',
    ]);

    // Make node-b conflict with node-a on line 1.
    await writeFile(
      path.join(wtB.worktreePath, 'README.md'),
      readmeText({ 1: 'B-line1' }),
      'utf8',
    );

    const conflictMatrix = await buildConflictMatrix(repoDir, branches, worktreeBase, {
      runTrialMerge: true,
    });
    expect(conflictMatrix.error).toBeUndefined();
    expect(conflictMatrix.hasOverlap).toBe(true);
    expect(conflictMatrix.hasConflict).toBe(true);
    expect(conflictMatrix.conflictFiles).toContain('README.md');
    expect(conflictMatrix.overlaps).toEqual([
      { file: 'README.md', nodeIds: ['node-a', 'node-b'] },
    ]);
    expect(conflictMatrix.checkedNodeIds).toEqual(['node-a', 'node-b']);
    expect(conflictMatrix.trialMergedNodeIds).toEqual(['node-a']);
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());
    expect(await listWorktreeDirs(worktreeBase)).toEqual(['matrix-a', 'matrix-b']);
    expect(await listAgentBranches(repoDir)).toEqual([
      'agent-commander/matrix-a',
      'agent-commander/matrix-b',
    ]);
  });

  it('detects conflicts with the main workspace via trial apply check', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'matrix-main', worktreeBase);
    await writeFile(
      path.join(wt.worktreePath, 'README.md'),
      readmeText({ 1: 'worker conflicting line' }),
      'utf8',
    );
    await writeFile(
      path.join(repoDir, 'README.md'),
      readmeText({ 1: 'main conflicting line' }),
      'utf8',
    );
    await git(['add', 'README.md'], repoDir);
    await git(['commit', '-m', 'main conflicting change'], repoDir);

    const matrix = await buildConflictMatrix(
      repoDir,
      [{ nodeId: 'node-main', worktree: wt }],
      worktreeBase,
      { runTrialMerge: true },
    );
    expect(matrix.error).toBeUndefined();
    expect(matrix.hasOverlap).toBe(false);
    expect(matrix.hasConflict).toBe(true);
    expect(matrix.conflictFiles).toContain('README.md');
    expect(matrix.checkedNodeIds).toEqual(['node-main']);
    expect(matrix.trialMergedNodeIds).toEqual(['node-main']);
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(
      readmeText({ 1: 'main conflicting line' }),
    );
    expect(await listWorktreeDirs(worktreeBase)).toEqual(['matrix-main']);
    expect(await listAgentBranches(repoDir)).toEqual(['agent-commander/matrix-main']);
  });
});

describe('atomicStagingMerge', () => {
  it('atomically lands a clean multi-branch merge via apply and removes staging and source worktrees', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt1 = await createWorktree(repoDir, 'atom-1', worktreeBase);
    const wt2 = await createWorktree(repoDir, 'atom-2', worktreeBase);
    await writeFile(path.join(wt1.worktreePath, 'one.txt'), 'one\n', 'utf8');
    await writeFile(
      path.join(wt1.worktreePath, 'README.md'),
      readmeText({ 2: 'line2 changed by one' }),
      'utf8',
    );
    await writeFile(path.join(wt2.worktreePath, 'two.txt'), 'two\n', 'utf8');
    await writeFile(
      path.join(wt2.worktreePath, 'README.md'),
      readmeText({ 12: 'line12 changed by two' }),
      'utf8',
    );

    const result = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-clean',
      branches: [
        { nodeId: 'node-1', worktree: wt1 },
        { nodeId: 'node-2', worktree: wt2 },
      ],
      worktreeBaseDir: worktreeBase,
      strategy: 'apply',
    });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.merged).toBe(true);
    expect(result.conflict).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.changedFiles.map((entry) => entry.path).sort()).toEqual([
      'README.md',
      'one.txt',
      'two.txt',
    ]);
    expect(result.conflictMatrix.hasOverlap).toBe(true);
    expect(result.conflictMatrix.hasConflict).toBe(false);
    expect(result.conflictMatrix.overlaps).toEqual([
      { file: 'README.md', nodeIds: ['node-1', 'node-2'] },
    ]);
    expect(result.stagingWorktree).toBeUndefined();

    const mainReadme = await readFile(path.join(repoDir, 'README.md'), 'utf8');
    expect(mainReadme).toContain('line2 changed by one');
    expect(mainReadme).toContain('line12 changed by two');
    expect(await readFile(path.join(repoDir, 'one.txt'), 'utf8')).toBe('one\n');
    expect(await readFile(path.join(repoDir, 'two.txt'), 'utf8')).toBe('two\n');
    expect(existsSync(wt1.worktreePath)).toBe(false);
    expect(existsSync(wt2.worktreePath)).toBe(false);
    expect(await listWorktreeDirs(worktreeBase)).toEqual([]);
    expect(await listAgentBranches(repoDir)).toEqual([]);
  });

  it('supports the merge_commit strategy and cleans up worktrees', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'mc-1', worktreeBase);
    await writeFile(path.join(wt.worktreePath, 'merged.txt'), 'via merge commit\n', 'utf8');

    const result = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-merge',
      branches: [{ nodeId: 'node-1', worktree: wt }],
      worktreeBaseDir: worktreeBase,
      strategy: 'merge_commit',
    });

    expect(result.ok).toBe(true);
    expect(result.merged).toBe(true);
    expect(result.verifyPassed).toBeUndefined();
    expect(await readFile(path.join(repoDir, 'merged.txt'), 'utf8')).toBe('via merge commit\n');
    expect(await git(['log', '-1', '--format=%s'], repoDir)).toBe('Merge workflow wf-merge');
    expect(await statusShort(repoDir)).toBe('');
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(await listWorktreeDirs(worktreeBase)).toEqual([]);
    expect(await listAgentBranches(repoDir)).toEqual([]);
  });

  it('dryRun reports conflicts without creating staging worktrees or touching the main repo', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt1 = await createWorktree(repoDir, 'dry-1', worktreeBase);
    const wt2 = await createWorktree(repoDir, 'dry-2', worktreeBase);
    await writeFile(
      path.join(wt1.worktreePath, 'README.md'),
      readmeText({ 1: 'branch one' }),
      'utf8',
    );
    await writeFile(
      path.join(wt2.worktreePath, 'README.md'),
      readmeText({ 1: 'branch two' }),
      'utf8',
    );
    const branches = [
      { nodeId: 'node-1', worktree: wt1 },
      { nodeId: 'node-2', worktree: wt2 },
    ];

    const conflictResult = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-dry-conflict',
      branches,
      worktreeBaseDir: worktreeBase,
      dryRun: true,
    });
    expect(conflictResult.ok).toBe(false);
    expect(conflictResult.dryRun).toBe(true);
    expect(conflictResult.merged).toBe(false);
    expect(conflictResult.conflict).toBe(true);
    expect(conflictResult.stagingWorktree).toBeUndefined();
    expect(conflictResult.changedFiles).toEqual([]);
    expect(conflictResult.conflictMatrix.hasOverlap).toBe(true);
    expect(conflictResult.conflictMatrix.hasConflict).toBe(true);
    expect(conflictResult.conflictMatrix.conflictFiles).toContain('README.md');
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());
    expect(await listWorktreeDirs(worktreeBase)).toEqual(['dry-1', 'dry-2']);
    expect(await listAgentBranches(repoDir)).toEqual([
      'agent-commander/dry-1',
      'agent-commander/dry-2',
    ]);

    const cleanResult = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-dry-clean',
      branches: [{ nodeId: 'node-1', worktree: wt1 }],
      worktreeBaseDir: worktreeBase,
      dryRun: true,
    });
    expect(cleanResult.ok).toBe(true);
    expect(cleanResult.dryRun).toBe(true);
    expect(cleanResult.merged).toBe(false);
    expect(cleanResult.conflict).toBe(false);
    expect(cleanResult.stagingWorktree).toBeUndefined();
    expect(cleanResult.conflictMatrix.hasConflict).toBe(false);
    expect(await statusShort(repoDir)).toBe('');
    expect(await listWorktreeDirs(worktreeBase)).toEqual(['dry-1', 'dry-2']);
  });

  it('aborts landing when verifyCommand fails and preserves staging worktree with main repo untouched', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'verify-1', worktreeBase);
    await writeFile(path.join(wt.worktreePath, 'bad.txt'), 'should not land\n', 'utf8');

    const result = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-verify-fail',
      branches: [{ nodeId: 'node-1', worktree: wt }],
      worktreeBaseDir: worktreeBase,
      verifyCommand: `node -e "process.exit(3)"`,
      verifyTimeoutMs: 15_000,
    });

    expect(result.ok).toBe(false);
    expect(result.merged).toBe(false);
    expect(result.verifyPassed).toBe(false);
    expect(result.verifyExitCode).toBe(3);
    expect(result.stagingWorktree).toBeDefined();
    const staging = result.stagingWorktree as WorktreeInfo;
    expect(existsSync(staging.worktreePath)).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(existsSync(path.join(repoDir, 'bad.txt'))).toBe(false);
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());
    expect(await readFile(path.join(staging.worktreePath, 'bad.txt'), 'utf8')).toBe(
      'should not land\n',
    );
    expect(await listWorktreeDirs(worktreeBase)).toEqual([
      'verify-1',
      path.basename(staging.worktreePath),
    ].sort());
    expect(await listAgentBranches(repoDir)).toEqual([
      'agent-commander/verify-1',
      staging.branch,
    ].sort());
  });

  it('leaves main repo clean and preserves sources on staging conflict', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt1 = await createWorktree(repoDir, 'c-1', worktreeBase);
    const wt2 = await createWorktree(repoDir, 'c-2', worktreeBase);
    await writeFile(
      path.join(wt1.worktreePath, 'README.md'),
      readmeText({ 1: 'branch one' }),
      'utf8',
    );
    await writeFile(
      path.join(wt2.worktreePath, 'README.md'),
      readmeText({ 1: 'branch two' }),
      'utf8',
    );
    const branches = [
      { nodeId: 'node-1', worktree: wt1 },
      { nodeId: 'node-2', worktree: wt2 },
    ];

    const result = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-conflict',
      branches,
      worktreeBaseDir: worktreeBase,
    });

    expect(result.ok).toBe(false);
    expect(result.merged).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.stagingWorktree).toBeUndefined();
    expect(result.conflictMatrix.hasOverlap).toBe(true);
    expect(result.conflictMatrix.hasConflict).toBe(true);
    expect(result.conflictMatrix.overlaps).toEqual([
      { file: 'README.md', nodeIds: ['node-1', 'node-2'] },
    ]);
    expect(result.conflictMatrix.conflictFiles).toContain('README.md');
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(readmeText());
    expect(existsSync(wt1.worktreePath)).toBe(true);
    expect(existsSync(wt2.worktreePath)).toBe(true);
    expect(await readFile(path.join(wt1.worktreePath, 'README.md'), 'utf8')).toContain(
      'branch one',
    );
    expect(await readFile(path.join(wt2.worktreePath, 'README.md'), 'utf8')).toContain(
      'branch two',
    );
    expect(await listAgentBranches(repoDir)).toEqual([
      'agent-commander/c-1',
      'agent-commander/c-2',
    ]);
    expect(await listWorktreeDirs(worktreeBase)).toEqual(['c-1', 'c-2']);

    const kept = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-conflict-keep',
      branches,
      worktreeBaseDir: worktreeBase,
      keepStagingOnConflict: true,
    });
    expect(kept.ok).toBe(false);
    expect(kept.conflict).toBe(true);
    expect(kept.stagingWorktree).toBeDefined();
    const staging = kept.stagingWorktree as WorktreeInfo;
    expect(existsSync(staging.worktreePath)).toBe(true);
    expect(await statusShort(staging.worktreePath)).toBe('');
    expect(await statusShort(repoDir)).toBe('');
    expect(await listAgentBranches(repoDir)).toEqual([
      'agent-commander/c-1',
      'agent-commander/c-2',
      staging.branch,
    ].sort());

    await removeWorktree(staging);
  });

  it('preserves staging worktree and main workspace when main conflicts at landing', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'main-land', worktreeBase);
    await writeFile(
      path.join(wt.worktreePath, 'README.md'),
      readmeText({ 1: 'worker conflicting line' }),
      'utf8',
    );
    const mainReadme = readmeText({ 1: 'main conflicting line' });
    await writeFile(path.join(repoDir, 'README.md'), mainReadme, 'utf8');
    await git(['add', 'README.md'], repoDir);
    await git(['commit', '-m', 'main conflicting change'], repoDir);

    const result = await atomicStagingMerge({
      repoRoot: repoDir,
      workflowId: 'wf-main-conflict',
      branches: [{ nodeId: 'node-main', worktree: wt }],
      worktreeBaseDir: worktreeBase,
    });

    expect(result.ok).toBe(false);
    expect(result.merged).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.error).toBeTruthy();
    expect(result.stagingWorktree).toBeDefined();
    expect(existsSync(result.stagingWorktree?.worktreePath ?? '')).toBe(true);
    expect(result.conflictMatrix.hasConflict).toBe(true);
    expect(result.conflictMatrix.conflictFiles).toContain('README.md');
    expect(await statusShort(repoDir)).toBe('');
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(mainReadme);
    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(await readFile(path.join(wt.worktreePath, 'README.md'), 'utf8')).toContain(
      'worker conflicting line',
    );
    expect(await readFile(path.join(wt.worktreePath, 'README.md'), 'utf8')).not.toContain(
      '<<<<<<<',
    );
  });
});

describe('scanOrphanWorktrees and pruneOrphanWorktrees', () => {
  it('scans orphan directories and prunes them with their branches while preserving active worktrees', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const active = await createWorktree(repoDir, 'active-1', worktreeBase);
    const orphanA = await createWorktree(repoDir, 'orphan-1', worktreeBase);
    const orphanB = await createWorktree(repoDir, 'orphan-2', worktreeBase);

    await writeFile(path.join(active.worktreePath, 'active.txt'), 'keep me\n', 'utf8');
    await writeFile(path.join(orphanA.worktreePath, 'dirty.txt'), 'dirty orphan\n', 'utf8');
    await writeFile(
      path.join(orphanB.worktreePath, 'README.md'),
      readmeText({ 1: 'dirty orphan readme' }),
      'utf8',
    );
    await git(['branch', 'agent-commander/ghost'], repoDir);

    const activePaths = new Set<string>([`${active.worktreePath}${path.sep}`]);

    const scanned = await scanOrphanWorktrees(worktreeBase, activePaths);
    expect(scanned.map((entry) => entry.id)).toEqual(['orphan-1', 'orphan-2']);
    for (const entry of scanned) {
      expect(entry.repoHash).toBe(path.basename(path.dirname(entry.worktreePath)));
      expect(entry.branch).toBe(`agent-commander/${entry.id}`);
      expect(entry.repoRoot).toBeDefined();
      expect(normalizeForTest(entry.repoRoot ?? '')).toBe(normalizeForTest(repoDir));
    }
    expect(scanned.map((entry) => entry.worktreePath).sort()).toEqual(
      [orphanA.worktreePath, orphanB.worktreePath].sort(),
    );
    expect(scanned.some((entry) => entry.worktreePath === active.worktreePath)).toBe(false);

    const scannedWithRoots = await scanOrphanWorktrees(worktreeBase, activePaths, [repoDir]);
    expect(scannedWithRoots.map((entry) => entry.id)).toEqual(['orphan-1', 'orphan-2']);
    expect(scannedWithRoots.map((entry) => entry.branch)).toEqual([
      'agent-commander/orphan-1',
      'agent-commander/orphan-2',
    ]);

    const pruned = await pruneOrphanWorktrees(worktreeBase, activePaths, [repoDir]);
    expect(pruned.errors).toEqual([]);
    expect(pruned.removedDirs.map((dir) => path.basename(dir)).sort()).toEqual([
      'orphan-1',
      'orphan-2',
    ]);
    expect(pruned.removedBranches.slice().sort()).toEqual([
      'agent-commander/ghost',
      'agent-commander/orphan-1',
      'agent-commander/orphan-2',
    ]);

    expect(existsSync(orphanA.worktreePath)).toBe(false);
    expect(existsSync(orphanB.worktreePath)).toBe(false);
    expect(existsSync(active.worktreePath)).toBe(true);
    expect(await readFile(path.join(active.worktreePath, 'active.txt'), 'utf8')).toBe('keep me\n');
    expect(await listAgentBranches(repoDir)).toEqual(['agent-commander/active-1']);
    expect(await listWorktreeDirs(worktreeBase)).toEqual(['active-1']);
    const worktreeList = await git(['worktree', 'list', '--porcelain'], repoDir);
    expect(worktreeList).toContain('active-1');
    expect(worktreeList).not.toContain('orphan-1');
    expect(worktreeList).not.toContain('orphan-2');
  });
});
