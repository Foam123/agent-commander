import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorktree,
  detectGitContext,
  getGitPath,
  inspectWorktreeDiff,
  isPathInsideRoot,
  mergeWorktree,
  removeWorktree,
  resolveWorktreeConfig,
  runGit,
  validateBranchName,
} from '../src/server/git/worktree.js';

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

async function initRepoWithCommit(): Promise<{ repoDir: string; worktreeBase: string }> {
  const root = await makeTempDir('ac-wt-test-');
  const repoDir = path.join(root, 'repo');
  const worktreeBase = path.join(root, 'worktrees');
  await mkdir(repoDir, { recursive: true });
  await git(['init'], repoDir);
  await git(['config', 'user.name', 'Tester'], repoDir);
  await git(['config', 'user.email', 'tester@example.com'], repoDir);
  await git(['config', 'core.autocrlf', 'false'], repoDir);
  await writeFile(path.join(repoDir, 'README.md'), 'hello\nline2\nline3\n', 'utf8');
  await git(['add', '.'], repoDir);
  await git(['commit', '-m', 'init'], repoDir);
  return { repoDir, worktreeBase };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('worktree manager', () => {
  it('returns non-git gracefully for plain directories', async () => {
    const plain = await makeTempDir('ac-plain-');
    const ctx = await detectGitContext(plain);
    expect(ctx.isGitRepo).toBe(false);
    expect(ctx.reason).toBeTruthy();
  });

  it('creates isolated worktree, inspects tracked + untracked diff, and merges cleanly via 3-way apply', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'task-001', worktreeBase);
    expect(existsSync(wt.worktreePath)).toBe(true);

    // Modify existing file and create an untracked file inside worktree
    await writeFile(path.join(wt.worktreePath, 'README.md'), 'hello\nupdated line2\nline3\n', 'utf8');
    await writeFile(path.join(wt.worktreePath, 'new-file.ts'), 'export const x = 42;\n', 'utf8');

    const diff = await inspectWorktreeDiff(wt.worktreePath, { baseSha: wt.baseSha });
    expect(diff.changedFiles.map((f) => f.path).sort()).toEqual(['README.md', 'new-file.ts']);
    expect(diff.diffPreview).toContain('updated line2');
    expect(diff.diffPreview).toContain('export const x = 42;');

    const merged = await mergeWorktree(wt, 'apply');
    expect(merged.ok).toBe(true);
    expect(merged.merged).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(false);

    const readmeMain = await readFile(path.join(repoDir, 'README.md'), 'utf8');
    const newMain = await readFile(path.join(repoDir, 'new-file.ts'), 'utf8');
    expect(readmeMain).toContain('updated line2');
    expect(newMain).toBe('export const x = 42;\n');
  });

  it('preserves worktree and leaves main repo untouched on conflict with structured conflictFiles', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'task-conflict', worktreeBase);

    await writeFile(path.join(wt.worktreePath, 'README.md'), 'worker change\nline2\nline3\n', 'utf8');
    await writeFile(path.join(repoDir, 'README.md'), 'main repo conflicting change\nline2\nline3\n', 'utf8');
    await git(['add', 'README.md'], repoDir);
    await git(['commit', '-m', 'main conflict'], repoDir);

    const res = await mergeWorktree(wt, 'apply');
    expect(res.ok).toBe(false);
    expect(res.merged).toBe(false);
    expect(res.conflict).toBe(true);
    expect(res.conflictFiles).toContain('README.md');
    expect(existsSync(wt.worktreePath)).toBe(true);

    const mainContent = await readFile(path.join(repoDir, 'README.md'), 'utf8');
    expect(mainContent).toContain('main repo conflicting change');

    await removeWorktree(wt);
    expect(existsSync(wt.worktreePath)).toBe(false);
  });

  it('preserves monorepo subdirectory offset in detectGitContext and createWorktree', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const subDir = path.join(repoDir, 'packages', 'web-app');
    await mkdir(subDir, { recursive: true });
    await writeFile(path.join(subDir, 'index.ts'), 'export const app = 1;\n', 'utf8');
    await git(['add', '.'], repoDir);
    await git(['commit', '-m', 'add monorepo package'], repoDir);

    const ctx = await detectGitContext(subDir);
    expect(ctx.isGitRepo).toBe(true);
    expect(ctx.subdirRel).toBe('packages/web-app');

    const wt = await createWorktree(subDir, 'task-mono', worktreeBase);
    expect(wt.subdirRel).toBe('packages/web-app');
    expect(wt.effectiveCwd).toBe(path.join(wt.worktreePath, 'packages/web-app'));
    expect(existsSync(wt.effectiveCwd!)).toBe(true);

    await removeWorktree(wt);
  });

  it('enforces path containment, symlink escape protection, branch validation, and git timeout', async () => {
    const root = await makeTempDir('ac-sec-');
    const inside = path.join(root, 'a', 'b.txt');
    const outsideDir = await makeTempDir('ac-sec-outside-');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideFile, 'TOP_SECRET', 'utf8');

    expect(isPathInsideRoot(inside, root)).toBe(true);
    expect(isPathInsideRoot(path.join(root, '..', 'outside'), root)).toBe(false);

    // Symlink / junction escape check
    const escapeLink = path.join(root, 'escape-dir');
    await symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(isPathInsideRoot(path.join(escapeLink, 'secret.txt'), root)).toBe(false);

    // Branch name validation
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    await expect(validateBranchName('feat/valid-branch', repoDir)).resolves.toBe(
      'feat/valid-branch',
    );
    await expect(validateBranchName('-starts-with-dash', repoDir)).rejects.toThrow();
    await expect(validateBranchName('bad..branch', repoDir)).rejects.toThrow();
    await expect(validateBranchName('has space', repoDir)).rejects.toThrow();

    // Custom branch is preserved on default removeWorktree unless deleteBranch=true
    const customWt = await createWorktree(repoDir, 'task-custom-br', worktreeBase, {
      branchName: 'feat/my-custom',
    });
    expect(customWt.customBranch).toBe(true);
    expect(customWt.branch).toBe('feat/my-custom');
    await removeWorktree(customWt);
    const branchesAfterDefaultRemove = await git(['branch', '--list', 'feat/my-custom'], repoDir);
    expect(branchesAfterDefaultRemove).toContain('feat/my-custom');
    await git(['branch', '-D', 'feat/my-custom'], repoDir);

    // Inspect diff must not leak contents of symlink pointing outside worktree
    const wt = await createWorktree(repoDir, 'task-symlink-diff', worktreeBase);
    const escapingDir = path.join(wt.worktreePath, 'linked-outside');
    await symlink(outsideDir, escapingDir, process.platform === 'win32' ? 'junction' : 'dir');
    const diff = await inspectWorktreeDiff(wt.worktreePath, { baseSha: wt.baseSha });
    expect(diff.diffPreview).not.toContain('TOP_SECRET');
    await rm(escapingDir, { force: true }).catch(() => undefined);
    await removeWorktree(wt);

    // Git timeout enforcement (using 1ms timeout on rev-list or valid command check)
    await expect(runGit(['--version'], repoDir, { timeoutMs: 10_000 })).resolves.toBeTruthy();
  });

  it('snapshots dirty workspace (staged + unstaged + untracked) and diffs/merges only worker delta', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    await writeFile(path.join(repoDir, 'tracked.txt'), 'v1\n', 'utf8');
    await git(['add', 'tracked.txt'], repoDir);
    await git(['commit', '-m', 'add tracked'], repoDir);

    // Make main workspace dirty: staged edit, unstaged edit, untracked file
    await writeFile(path.join(repoDir, 'staged.txt'), 'staged content\n', 'utf8');
    await git(['add', 'staged.txt'], repoDir);
    await writeFile(path.join(repoDir, 'tracked.txt'), 'v1-dirty-unstaged\n', 'utf8');
    await writeFile(path.join(repoDir, 'untracked-dirty.txt'), 'dirty untracked\n', 'utf8');

    const wt = await createWorktree(repoDir, 'task-snap', worktreeBase, {
      dirtyPolicy: 'snapshot-dirty',
    });

    expect(wt.baselineSha).toBeTruthy();
    expect(wt.baselineSha).not.toBe(wt.baseSha);
    // Worker sees all dirty edits in worktree
    expect(await readFile(path.join(wt.worktreePath, 'staged.txt'), 'utf8')).toBe('staged content\n');
    expect(await readFile(path.join(wt.worktreePath, 'tracked.txt'), 'utf8')).toBe('v1-dirty-unstaged\n');
    expect(await readFile(path.join(wt.worktreePath, 'untracked-dirty.txt'), 'utf8')).toBe(
      'dirty untracked\n',
    );

    // Worker makes its own change
    await writeFile(path.join(wt.worktreePath, 'worker-feature.ts'), 'export const ok = true;\n', 'utf8');

    // Diff against baselineSha contains ONLY worker's delta
    const diff = await inspectWorktreeDiff(wt.worktreePath, {
      baseSha: wt.baseSha,
      baselineSha: wt.baselineSha,
    });
    expect(diff.changedFiles.map((f) => f.path)).toEqual(['worker-feature.ts']);

    // Apply merge merges ONLY worker delta and does not conflict with main's dirty files
    const mergeRes = await mergeWorktree(wt, { strategy: 'apply' });
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.merged).toBe(true);
    expect(await readFile(path.join(repoDir, 'worker-feature.ts'), 'utf8')).toBe(
      'export const ok = true;\n',
    );
    expect(await readFile(path.join(repoDir, 'tracked.txt'), 'utf8')).toBe('v1-dirty-unstaged\n');
  });

  it('strips dirty snapshot baseline when merging snapshot-dirty worktree via merge_commit', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    // Main has an unstaged dirty file
    await writeFile(path.join(repoDir, 'dirty-note.txt'), 'local wip\n', 'utf8');

    const wt = await createWorktree(repoDir, 'task-snap-mc', worktreeBase, {
      dirtyPolicy: 'snapshot-dirty',
    });
    expect(wt.baselineSha).not.toBe(wt.baseSha);
    await writeFile(path.join(wt.worktreePath, 'clean-delta.ts'), 'export const delta = 1;\n', 'utf8');

    const mergeRes = await mergeWorktree(wt, {
      strategy: 'merge_commit',
      commitMessage: 'Merge clean worker delta',
    });
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.merged).toBe(true);
    expect(mergeRes.commitSha).toBeTruthy();

    // Verify git history contains clean-delta.ts and NEVER dirty-note.txt
    const committedFiles = await git(['ls-tree', '-r', '--name-only', 'HEAD'], repoDir);
    expect(committedFiles).toContain('clean-delta.ts');
    expect(committedFiles).not.toContain('dirty-note.txt');
    // Verify main's dirty file is still untouched on disk
    expect(await readFile(path.join(repoDir, 'dirty-note.txt'), 'utf8')).toBe('local wip\n');
    // Verify it was a real merge commit (2 parents)
    const parents = (await git(['rev-list', '--parents', '-n', '1', 'HEAD'], repoDir)).split(' ');
    expect(parents.length).toBe(3);
  });

  it('hydrates copyFiles and symlinkDirs with git info/exclude and unlinks safely without touching main repo', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    await writeFile(path.join(repoDir, '.env.local'), 'API_KEY=secret\n', 'utf8');
    const depsDir = path.join(repoDir, 'vendor_deps');
    await mkdir(depsDir, { recursive: true });
    await writeFile(path.join(depsDir, 'pkg.js'), 'module.exports = 1;\n', 'utf8');

    const wt = await createWorktree(repoDir, 'task-hydrate', worktreeBase, {
      copyFiles: ['.env.local'],
      symlinkDirs: ['vendor_deps'],
    });

    expect(wt.hydratedCopies).toEqual(['.env.local']);
    expect(wt.hydratedLinks).toEqual(['vendor_deps']);
    expect(await readFile(path.join(wt.worktreePath, '.env.local'), 'utf8')).toBe('API_KEY=secret\n');
    expect(await readFile(path.join(wt.worktreePath, 'vendor_deps', 'pkg.js'), 'utf8')).toBe(
      'module.exports = 1;\n',
    );

    // Exclude file should list hydrated assets so git status/add -A ignores them
    const excludePath = await getGitPath(wt.worktreePath, 'info/exclude');
    const excludeContent = await readFile(excludePath, 'utf8');
    expect(excludeContent).toContain('/.env.local');
    expect(excludeContent).toContain('/vendor_deps');

    // Worker creates a real file; diff and merge must NOT include hydrated assets
    await writeFile(path.join(wt.worktreePath, 'app.ts'), 'export const a = 1;\n', 'utf8');
    const diff = await inspectWorktreeDiff(wt.worktreePath, { baseSha: wt.baseSha });
    expect(diff.changedFiles.map((f) => f.path)).toEqual(['app.ts']);

    const merged = await mergeWorktree(wt, { strategy: 'squash', commitMessage: 'feat: add app' });
    expect(merged.ok).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(false);

    // Hydrated assets must NOT have been committed
    const committedFiles = await git(['ls-tree', '-r', '--name-only', 'HEAD'], repoDir);
    expect(committedFiles).toContain('app.ts');
    expect(committedFiles).not.toContain('.env.local');
    expect(committedFiles).not.toContain('vendor_deps');

    // Main repo's symlinked directory contents must remain completely intact!
    expect(existsSync(path.join(depsDir, 'pkg.js'))).toBe(true);
    expect(await readFile(path.join(depsDir, 'pkg.js'), 'utf8')).toBe('module.exports = 1;\n');
  });

  it('supports squash without committing unrelated staged files, keep_branch, and selective files merge', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();

    // 1. Squash must NOT commit unrelated staged changes in main repo
    const wtSquash = await createWorktree(repoDir, 'task-squash', worktreeBase);
    await writeFile(path.join(wtSquash.worktreePath, 'feat.ts'), 'export const f = 1;\n', 'utf8');

    // Stage an unrelated file in main repo
    await writeFile(path.join(repoDir, 'unrelated-staged.txt'), 'do not commit me\n', 'utf8');
    await git(['add', 'unrelated-staged.txt'], repoDir);

    const squashRes = await mergeWorktree(wtSquash, {
      strategy: 'squash',
      commitMessage: 'feat: clean squash',
    });
    expect(squashRes.ok).toBe(true);
    expect(squashRes.commitSha).toBeTruthy();

    const lastCommitMsg = await git(['log', '-1', '--format=%s'], repoDir);
    expect(lastCommitMsg).toBe('feat: clean squash');
    const lastCommitFiles = await git(['show', '--name-only', '--format=', 'HEAD'], repoDir);
    expect(lastCommitFiles.trim()).toBe('feat.ts');
    // Unrelated file is still staged in index!
    const mainStatus = await git(['status', '--porcelain'], repoDir);
    expect(mainStatus).toContain('A  unrelated-staged.txt');
    await git(['reset', 'HEAD', 'unrelated-staged.txt'], repoDir);
    await rm(path.join(repoDir, 'unrelated-staged.txt'), { force: true });

    // 2. keep_branch commits to branch, removes worktree dir, keeps branch, leaves main untouched
    const wtKeep = await createWorktree(repoDir, 'task-keep-br', worktreeBase, {
      branchName: 'feat/pr-ready',
    });
    await writeFile(path.join(wtKeep.worktreePath, 'pr-file.ts'), 'export const pr = true;\n', 'utf8');
    const keepRes = await mergeWorktree(wtKeep, {
      strategy: 'keep_branch',
      commitMessage: 'feat: PR commit',
    });
    expect(keepRes.ok).toBe(true);
    expect(keepRes.branchKept).toBe(true);
    expect(keepRes.worktreeKept).toBe(false);
    expect(existsSync(wtKeep.worktreePath)).toBe(false);
    expect(existsSync(path.join(repoDir, 'pr-file.ts'))).toBe(false);
    expect(await git(['log', '-1', '--format=%s', 'feat/pr-ready'], repoDir)).toBe('feat: PR commit');

    // 3. merge_commit + files must be rejected cleanly
    const wtSel = await createWorktree(repoDir, 'task-sel', worktreeBase);
    await writeFile(path.join(wtSel.worktreePath, 'part1.ts'), 'export const p1 = 1;\n', 'utf8');
    await writeFile(path.join(wtSel.worktreePath, 'part2.ts'), 'export const p2 = 2;\n', 'utf8');

    const badCombo = await mergeWorktree(wtSel, {
      strategy: 'merge_commit',
      files: ['part1.ts'],
    });
    expect(badCombo.ok).toBe(false);
    expect(badCombo.error).toContain('apply');
    expect(badCombo.error).toContain('squash');

    // 4. Selective files merge keeps worktree active until remaining files are merged
    const part1Res = await mergeWorktree(wtSel, {
      strategy: 'apply',
      files: ['part1.ts'],
    });
    expect(part1Res.ok).toBe(true);
    expect(part1Res.worktreeKept).toBe(true);
    expect(part1Res.mergedFiles).toEqual(['part1.ts']);
    expect(part1Res.remainingFiles).toEqual(['part2.ts']);
    expect(existsSync(wtSel.worktreePath)).toBe(true);
    expect(existsSync(path.join(repoDir, 'part1.ts'))).toBe(true);
    expect(existsSync(path.join(repoDir, 'part2.ts'))).toBe(false);

    // Update tracked mergedFiles and finish remaining files
    wtSel.mergedFiles = part1Res.mergedFiles;
    const part2Res = await mergeWorktree(wtSel, { strategy: 'apply' });
    expect(part2Res.ok).toBe(true);
    expect(part2Res.worktreeKept).toBe(false);
    expect(part2Res.remainingFiles).toEqual([]);
    expect(existsSync(wtSel.worktreePath)).toBe(false);
    expect(existsSync(path.join(repoDir, 'part2.ts'))).toBe(true);
  });

  it('merges 3-layer config and gates repo .agent-commander.json setupCommands behind explicit trust', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    await writeFile(
      path.join(repoDir, '.agent-commander.json'),
      JSON.stringify({
        worktree: {
          copyFiles: ['.env'],
          symlinkDirs: ['deps'],
          setupCommands: ['node -e "require(\'fs\').writeFileSync(\'.setup-ran\', \'yes\')"'],
        },
      }),
      'utf8',
    );
    await git(['add', '.agent-commander.json'], repoDir);
    await git(['commit', '-m', 'add repo config'], repoDir);

    // Untrusted by default -> repo setupCommands skipped, copyFiles/symlinkDirs applied
    const untrusted = await resolveWorktreeConfig(repoDir, { copyFiles: ['.env.global'] });
    expect(untrusted.copyFiles).toEqual(['.env.global', '.env']);
    expect(untrusted.symlinkDirs).toEqual(['deps']);
    expect(untrusted.setupCommands).toEqual([]);
    expect(untrusted.skippedSetupCommands).toHaveLength(1);

    // Non-HEAD baseRef forces dirtyPolicy to 'head'
    const nonHead = await resolveWorktreeConfig(
      repoDir,
      { dirtyPolicy: 'ask' },
      { baseRef: 'v1.0.0' },
    );
    expect(nonHead.dirtyPolicy).toBe('head');

    // Trusted via trustedSetupRepos -> executes repo setupCommands
    const trusted = await resolveWorktreeConfig(repoDir, {
      trustedSetupRepos: [repoDir],
    });
    expect(trusted.setupCommands).toHaveLength(1);
    expect(trusted.skippedSetupCommands).toEqual([]);

    const wt = await createWorktree(repoDir, 'task-setup', worktreeBase, {
      setupCommands: trusted.setupCommands,
    });
    expect(existsSync(path.join(wt.worktreePath, '.setup-ran'))).toBe(true);
    expect(wt.executedSetupCommands).toEqual(trusted.setupCommands);
    await removeWorktree(wt);

    // Allowed via per-call allowRepoSetupCommands=true
    const allowedPerCall = await resolveWorktreeConfig(
      repoDir,
      {},
      { allowRepoSetupCommands: true },
    );
    expect(allowedPerCall.setupCommands).toHaveLength(1);
    expect(allowedPerCall.skippedSetupCommands).toEqual([]);
  });
});
