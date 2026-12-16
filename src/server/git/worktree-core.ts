import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  ChangedFileEntry,
  DiffSummary,
  DirtyWorkspacePolicy,
  WorktreeInfo,
} from '../../shared/types.js';
import {
  COMMANDER_BRANCH_PREFIX,
  isPathInsideRoot,
  isTemporaryCommanderBranch,
  normalizePathForCompare,
  parsePorcelainStatus,
  resolveRealOrNearest,
  runGit,
  toPosixRelPath,
  unquoteGitPath,
  validateBranchName,
} from './worktree-git.js';
import {
  cleanupWorktreeHydration,
  hydrateWorktreeAssets,
  runSetupCommands,
  snapshotDirtyWorkspace,
} from './worktree-hydrate.js';

export interface GitContext {
  isGitRepo: boolean;
  repoRoot?: string;
  subdirRel?: string;
  baseSha?: string;
  baseBranch?: string;
  baseDirty?: boolean;
  dirtyFiles?: ChangedFileEntry[];
  reason?: string;
}

export interface CreateWorktreeOptions {
  baseRef?: string;
  branchName?: string;
  dirtyPolicy?: DirtyWorkspacePolicy;
  copyFiles?: string[];
  symlinkDirs?: string[];
  setupCommands?: string[];
  skippedSetupCommands?: string[];
  gitTimeoutMs?: number;
  setupCommandTimeoutMs?: number;
}

export interface RemoveWorktreeOptions {
  keepBranch?: boolean;
  deleteBranch?: boolean;
  timeoutMs?: number;
}

export async function detectGitContext(
  cwd: string,
  options?: { timeoutMs?: number },
): Promise<GitContext> {
  if (!existsSync(cwd)) {
    return { isGitRepo: false, reason: `Directory does not exist: ${cwd}` };
  }

  const timeoutMs = options?.timeoutMs;
  try {
    const { stdout: topLevelRaw } = await runGit(['rev-parse', '--show-toplevel'], cwd, {
      timeoutMs,
    });
    const repoRoot = path.resolve(topLevelRaw.trim());

    let baseSha = '';
    try {
      const { stdout: headRaw } = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, {
        timeoutMs,
      });
      baseSha = headRaw.trim();
    } catch {
      return {
        isGitRepo: false,
        repoRoot,
        reason: 'Git 仓库尚无任何提交 (unborn HEAD)，回退到主工作区执行。',
      };
    }

    const { stdout: branchRaw } = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, {
      timeoutMs,
    });
    const { stdout: statusRaw } = await runGit(
      ['status', '--porcelain=v1', '-uall'],
      repoRoot,
      { timeoutMs },
    );

    const dirtyFiles = parsePorcelainStatus(statusRaw);
    const realRoot = resolveRealOrNearest(repoRoot);
    const realCwd = resolveRealOrNearest(cwd);
    const rawRel = path.relative(realRoot, realCwd);
    const subdirRel =
      rawRel && rawRel !== '.' && !rawRel.startsWith('..') && !path.isAbsolute(rawRel)
        ? toPosixRelPath(rawRel)
        : '';

    return {
      isGitRepo: true,
      repoRoot,
      subdirRel,
      baseSha,
      baseBranch: branchRaw.trim() || 'HEAD',
      baseDirty: dirtyFiles.length > 0,
      dirtyFiles,
    };
  } catch {
    return {
      isGitRepo: false,
      reason: '当前目录不是 Git 仓库，回退到原工作区执行。',
    };
  }
}

export async function createWorktree(
  cwdOrRepoRoot: string,
  taskId: string,
  worktreeBaseDir: string,
  options?: CreateWorktreeOptions,
): Promise<WorktreeInfo> {
  const timeoutMs = options?.gitTimeoutMs;
  const ctx = await detectGitContext(cwdOrRepoRoot, { timeoutMs });
  if (!ctx.isGitRepo || !ctx.repoRoot || !ctx.baseSha) {
    throw new Error(ctx.reason ?? `Cannot create git worktree for ${cwdOrRepoRoot}`);
  }

  const repoRoot = ctx.repoRoot;
  const subdirRel = ctx.subdirRel ?? '';
  let resolvedBaseSha = ctx.baseSha;
  let resolvedBaseBranch = ctx.baseBranch ?? 'HEAD';

  if (options?.baseRef?.trim()) {
    const requestedRef = options.baseRef.trim();
    try {
      const { stdout } = await runGit(
        ['rev-parse', '--verify', `${requestedRef}^{commit}`],
        repoRoot,
        { timeoutMs },
      );
      resolvedBaseSha = stdout.trim();
      resolvedBaseBranch = requestedRef;
    } catch (error) {
      throw new Error(
        `Invalid or unresolvable baseRef "${requestedRef}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  let branch = `${COMMANDER_BRANCH_PREFIX}${taskId}`;
  let customBranch = false;
  if (options?.branchName?.trim()) {
    branch = await validateBranchName(options.branchName, repoRoot, timeoutMs);
    customBranch = true;
    // Check if branch already exists
    try {
      await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot, {
        timeoutMs,
      });
      throw new Error(`Branch "${branch}" already exists in ${repoRoot}.`);
    } catch (error) {
      if (error instanceof Error && error.message.includes('already exists')) {
        throw error;
      }
      // Ref does not exist — good to proceed
    }
  }

  const normalizedRoot = normalizePathForCompare(repoRoot);
  const repoHash = createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 12);
  const worktreePath = path.resolve(worktreeBaseDir, repoHash, taskId);

  await mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(['worktree', 'add', '-b', branch, worktreePath, resolvedBaseSha], repoRoot, {
    timeoutMs,
  });

  const info: WorktreeInfo = {
    repoRoot,
    worktreePath,
    branch,
    baseSha: resolvedBaseSha,
    baselineSha: resolvedBaseSha,
    baseBranch: resolvedBaseBranch,
    baseDirty: ctx.baseDirty ?? false,
    ...(subdirRel ? { subdirRel } : {}),
    effectiveCwd: worktreePath,
    customBranch,
    ...(options?.dirtyPolicy ? { dirtyPolicy: options.dirtyPolicy } : {}),
    createdAt: Date.now(),
  };

  try {
    // 1. Apply dirty snapshot as internal baselineSha if requested
    if (options?.dirtyPolicy === 'snapshot-dirty' && ctx.baseDirty) {
      info.baselineSha = await snapshotDirtyWorkspace(
        repoRoot,
        worktreePath,
        resolvedBaseSha,
        timeoutMs,
      );
    }

    // 2. Compute monorepo effectiveCwd inside the new worktree
    if (subdirRel) {
      const candidateSubdir = path.join(worktreePath, subdirRel);
      if (existsSync(candidateSubdir) && isPathInsideRoot(candidateSubdir, worktreePath)) {
        info.effectiveCwd = candidateSubdir;
      }
    }

    // 3. Hydrate copyFiles & symlinkDirs and write worktree exclude block
    if ((options?.copyFiles?.length ?? 0) > 0 || (options?.symlinkDirs?.length ?? 0) > 0) {
      const hydrated = await hydrateWorktreeAssets(repoRoot, worktreePath, taskId, {
        copyFiles: options?.copyFiles,
        symlinkDirs: options?.symlinkDirs,
        timeoutMs,
      });
      if (hydrated.hydratedCopies.length > 0) {
        info.hydratedCopies = hydrated.hydratedCopies;
      }
      if (hydrated.hydratedLinks.length > 0) {
        info.hydratedLinks = hydrated.hydratedLinks;
      }
    }

    // 4. Execute approved post-create setup commands
    if (options?.skippedSetupCommands && options.skippedSetupCommands.length > 0) {
      info.skippedSetupCommands = [...options.skippedSetupCommands];
    }
    if (options?.setupCommands && options.setupCommands.length > 0) {
      const executed = await runSetupCommands(
        options.setupCommands,
        info.effectiveCwd ?? worktreePath,
        options.setupCommandTimeoutMs,
      );
      if (executed.length > 0) {
        info.executedSetupCommands = executed;
      }
    }
  } catch (error) {
    // Roll back partially created worktree cleanly on hydration or setup failure
    await removeWorktree(info, { deleteBranch: true, timeoutMs }).catch(() => undefined);
    throw error;
  }

  return info;
}

export async function inspectWorktreeDiff(
  worktreePath: string,
  options?: { baseSha?: string; baselineSha?: string; file?: string; maxChars?: number; timeoutMs?: number },
): Promise<DiffSummary> {
  const maxChars = options?.maxChars ?? 60000;
  const baseRef = options?.baselineSha ?? options?.baseSha ?? 'HEAD';
  const fileArgs = options?.file ? ['--', options.file] : [];
  const timeoutMs = options?.timeoutMs;

  const { stdout: porcelain } = await runGit(
    ['status', '--porcelain=v1', '-uall', ...fileArgs],
    worktreePath,
    { timeoutMs },
  );

  const changedFiles = parsePorcelainStatus(porcelain);
  const seenPaths = new Set(changedFiles.map((f) => f.path));

  // Also capture commits made inside the worktree branch ahead of baselineSha/baseSha
  if (baseRef !== 'HEAD') {
    try {
      const { stdout: committedNames } = await runGit(
        ['diff', '--name-status', baseRef, 'HEAD', ...fileArgs],
        worktreePath,
        { timeoutMs },
      );
      for (const line of committedNames.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 2) continue;
        const code = parts[0]?.[0] ?? 'M';
        const filePath = unquoteGitPath(parts[parts.length - 1] ?? '');
        if (filePath && !seenPaths.has(filePath)) {
          seenPaths.add(filePath);
          changedFiles.push({
            path: filePath,
            status:
              code === 'A'
                ? 'added'
                : code === 'D'
                  ? 'deleted'
                  : code === 'R'
                    ? 'renamed'
                    : 'modified',
          });
        }
      }
    } catch {
      // Ignore if baseRef is unavailable
    }
  }

  const { stdout: statOut } = await runGit(['diff', '--stat', baseRef, ...fileArgs], worktreePath, {
    timeoutMs,
  });
  const { stdout: trackedDiff } = await runGit(['diff', baseRef, ...fileArgs], worktreePath, {
    timeoutMs,
  });

  const parts: string[] = [];
  if (trackedDiff.trim()) {
    parts.push(trackedDiff.trimEnd());
  }

  const untrackedFiles = changedFiles.filter((f) => f.status === 'untracked');
  for (const entry of untrackedFiles) {
    if (parts.join('\n').length >= maxChars) break;
    const absFile = path.join(worktreePath, entry.path);
    try {
      if (!isPathInsideRoot(absFile, worktreePath)) {
        parts.push(
          `--- /dev/null\n+++ b/${entry.path}\n(skipped: path escapes worktree root)`,
        );
        continue;
      }
      const entryStat = await lstat(absFile);
      if (entryStat.isSymbolicLink() && !isPathInsideRoot(absFile, worktreePath)) {
        parts.push(
          `--- /dev/null\n+++ b/${entry.path}\n(skipped: symlink points outside worktree root)`,
        );
        continue;
      }
      const buf = await readFile(absFile);
      const isBinary = buf.subarray(0, 4096).includes(0);
      if (isBinary) {
        parts.push(`--- /dev/null\n+++ b/${entry.path}\nBinary file (${buf.length} bytes)`);
      } else {
        const lines = buf.toString('utf8').split(/\r?\n/).slice(0, 300);
        const body = lines.map((l) => `+${l}`).join('\n');
        parts.push(`--- /dev/null\n+++ b/${entry.path}\n@@ -0,0 +1,${lines.length} @@\n${body}`);
      }
    } catch {
      parts.push(`--- /dev/null\n+++ b/${entry.path}\n(unable to read untracked file)`);
    }
  }

  let combined = parts.join('\n\n');
  let truncated = false;
  if (combined.length > maxChars) {
    combined = `${combined.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`;
    truncated = true;
  }

  const statLines = [
    statOut.trim(),
    untrackedFiles.length > 0 ? `${untrackedFiles.length} untracked file(s)` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    changedFiles,
    statText:
      statLines || (changedFiles.length === 0 ? 'No changes.' : `${changedFiles.length} file(s) changed`),
    diffPreview: combined,
    truncated,
  };
}

export async function removeWorktree(
  info: WorktreeInfo,
  options?: RemoveWorktreeOptions,
): Promise<void> {
  const timeoutMs = options?.timeoutMs;

  // 1. Safely unlink hydrated junctions/symlinks & remove exclude block BEFORE git/fs removal
  await cleanupWorktreeHydration(info, timeoutMs);

  // 2. Remove the git worktree directory
  if (existsSync(info.worktreePath)) {
    try {
      await runGit(['worktree', 'remove', '--force', info.worktreePath], info.repoRoot, {
        timeoutMs,
      });
    } catch {
      await rm(info.worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(['worktree', 'prune'], info.repoRoot, { timeoutMs }).catch(() => undefined);
    }
  } else {
    await runGit(['worktree', 'prune'], info.repoRoot, { timeoutMs }).catch(() => undefined);
  }

  // 3. Only delete temporary agent-commander/* branches automatically unless explicitly requested
  if (options?.keepBranch) {
    return;
  }
  const shouldDeleteBranch =
    options?.deleteBranch === true ||
    (!info.customBranch && isTemporaryCommanderBranch(info.branch));

  if (shouldDeleteBranch && info.branch) {
    await runGit(['branch', '-D', info.branch], info.repoRoot, { timeoutMs }).catch(
      () => undefined,
    );
  }
}
