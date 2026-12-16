import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ChangedFileEntry,
  WorktreeInfo,
  WorktreeMergeStrategy,
} from '../../shared/types.js';
import { inspectWorktreeDiff, removeWorktree } from './worktree-core.js';
import {
  isWorktreeMidOperation,
  listConflictedFiles,
  normalizeRelativeEntry,
  parseConflictFilesFromOutput,
  runGit,
  runGitBuffer,
  runGitWithStdin,
  toPosixRelPath,
  unquoteGitPath,
} from './worktree-git.js';

export interface MergeWorktreeOptions {
  strategy?: WorktreeMergeStrategy;
  files?: string[];
  commitMessage?: string;
  keepBranch?: boolean;
  keepWorktree?: boolean;
  timeoutMs?: number;
}

export interface MergeWorktreeResult {
  ok: boolean;
  merged: boolean;
  strategy?: WorktreeMergeStrategy;
  conflict?: boolean;
  conflictFiles?: string[];
  changedFiles: ChangedFileEntry[];
  mergedFiles?: string[];
  remainingFiles?: string[];
  commitSha?: string;
  worktreePath?: string;
  branch?: string;
  branchKept?: boolean;
  worktreeKept?: boolean;
  note?: string;
  error?: string;
}

function normalizeMergeOptions(
  strategyOrOptions?: WorktreeMergeStrategy | MergeWorktreeOptions,
): MergeWorktreeOptions {
  if (!strategyOrOptions) return { strategy: 'apply' };
  if (typeof strategyOrOptions === 'string') {
    return { strategy: strategyOrOptions };
  }
  return {
    ...strategyOrOptions,
    strategy: strategyOrOptions.strategy ?? 'apply',
  };
}

function normalizeSelectedFiles(files?: string[]): string[] | undefined {
  if (!files || files.length === 0) return undefined;
  const deduped = new Set<string>();
  for (const file of files) {
    deduped.add(normalizeRelativeEntry(file, 'Merge file path'));
  }
  return [...deduped];
}

async function listDiffFilePaths(
  worktreePath: string,
  diffBase: string,
  selectedFiles?: string[],
  timeoutMs?: number,
): Promise<string[]> {
  const fileArgs = selectedFiles && selectedFiles.length > 0 ? ['--', ...selectedFiles] : [];
  const { stdout } = await runGit(
    ['diff', '--name-only', '--no-renames', diffBase, 'HEAD', ...fileArgs],
    worktreePath,
    { timeoutMs },
  );
  return stdout
    .split(/\r?\n/)
    .map((line) => unquoteGitPath(line))
    .filter(Boolean);
}

/**
 * Replays only commits in `baselineSha..HEAD` onto `baseSha` using a temporary
 * Git index file so `merge --no-ff` merges purely the worker's delta without
 * dragging the `snapshot-dirty` baseline commit into repository history.
 */
async function buildStrippedDeltaCommit(
  info: WorktreeInfo,
  baselineSha: string,
  timeoutMs?: number,
): Promise<{ ok: true; commitSha: string } | { ok: false; conflictFiles: string[]; error: string }> {
  const { stdout: revListRaw } = await runGit(
    ['rev-list', '--reverse', `${baselineSha}..HEAD`],
    info.worktreePath,
    { timeoutMs },
  );
  const commits = revListRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (commits.length === 0) {
    return { ok: true, commitSha: info.baseSha };
  }

  const tmpIndexPath = path.join(os.tmpdir(), `ac-wt-strip-idx-${randomUUID()}.idx`);
  const env = { GIT_INDEX_FILE: tmpIndexPath };

  try {
    await runGit(['read-tree', info.baseSha], info.worktreePath, { timeoutMs, env });
    let parentSha = info.baseSha;

    for (const commitSha of commits) {
      const { stdout: parentOut } = await runGit(
        ['rev-parse', `${commitSha}^`],
        info.worktreePath,
        { timeoutMs },
      );
      const commitParent = parentOut.trim();
      const patch = await runGitBuffer(
        ['diff', '--binary', commitParent, commitSha],
        info.worktreePath,
        { timeoutMs },
      );

      if (patch.length > 0) {
        const applyRes = await runGitWithStdin(
          ['apply', '--cached', '--3way', '-'],
          info.worktreePath,
          patch,
          { timeoutMs, env },
        );
        if (applyRes.code !== 0) {
          const conflictFiles = parseConflictFilesFromOutput(
            `${applyRes.stderr}\n${applyRes.stdout}`,
          );
          return {
            ok: false,
            conflictFiles,
            error: `Cannot strip dirty-snapshot baseline cleanly for merge_commit: ${
              applyRes.stderr.trim() || `git apply --cached exited with ${applyRes.code}`
            }`,
          };
        }
      }

      const { stdout: treeOut } = await runGit(['write-tree'], info.worktreePath, {
        timeoutMs,
        env,
      });
      const treeSha = treeOut.trim();
      const { stdout: msgRaw } = await runGit(
        ['log', '-1', '--format=%B', commitSha],
        info.worktreePath,
        { timeoutMs },
      );
      const commitMsg = msgRaw.trim() || `agent-commander: ${path.basename(info.worktreePath)}`;

      const { stdout: newCommitOut } = await runGit(
        [
          '-c',
          'user.name=Agent Commander',
          '-c',
          'user.email=agent-commander@local',
          'commit-tree',
          treeSha,
          '-p',
          parentSha,
          '-m',
          commitMsg,
        ],
        info.worktreePath,
        { timeoutMs },
      );
      parentSha = newCommitOut.trim();
    }

    return { ok: true, commitSha: parentSha };
  } finally {
    await rm(tmpIndexPath, { force: true }).catch(() => undefined);
  }
}

export async function mergeWorktree(
  info: WorktreeInfo,
  strategyOrOptions?: WorktreeMergeStrategy | MergeWorktreeOptions,
): Promise<MergeWorktreeResult> {
  const options = normalizeMergeOptions(strategyOrOptions);
  const strategy: WorktreeMergeStrategy = options.strategy ?? 'apply';
  const timeoutMs = options.timeoutMs;
  const selectedFiles = normalizeSelectedFiles(options.files);

  if (!existsSync(info.worktreePath)) {
    return {
      ok: false,
      merged: false,
      strategy,
      changedFiles: [],
      error: `Worktree directory does not exist: ${info.worktreePath}`,
    };
  }

  // Reject selective file merge with merge_commit
  if (strategy === 'merge_commit' && selectedFiles && selectedFiles.length > 0) {
    return {
      ok: false,
      merged: false,
      strategy,
      changedFiles: [],
      worktreePath: info.worktreePath,
      branch: info.branch,
      error:
        'Selective file merge ("files") is not supported with strategy "merge_commit". Use strategy "apply" or "squash" instead.',
    };
  }

  // Guard against unresolved in-progress rebase/merge left in worktree
  const midOp = await isWorktreeMidOperation(info.worktreePath, timeoutMs);
  if (midOp) {
    const conflictFiles = await listConflictedFiles(info.worktreePath, timeoutMs);
    return {
      ok: false,
      merged: false,
      strategy,
      conflict: true,
      conflictFiles,
      changedFiles: [],
      worktreePath: info.worktreePath,
      branch: info.branch,
      error: `Worktree has an unfinished ${midOp} in progress. Resolve conflicts and finish it, or run manage_worktree(action="sync", abortSync=true) first.`,
    };
  }

  const diffBase = info.baselineSha ?? info.baseSha;
  const preDiff = await inspectWorktreeDiff(info.worktreePath, {
    baselineSha: diffBase,
    maxChars: 8000,
    timeoutMs,
  });
  const { stdout: statusBefore } = await runGit(['status', '--porcelain'], info.worktreePath, {
    timeoutMs,
  });
  const { stdout: worktreeHeadBefore } = await runGit(['rev-parse', 'HEAD'], info.worktreePath, {
    timeoutMs,
  });

  const hasUncommitted = statusBefore.trim().length > 0;
  const hasAheadCommits = worktreeHeadBefore.trim() !== diffBase;

  if (!hasUncommitted && !hasAheadCommits) {
    const keepWorktree = Boolean(options.keepWorktree);
    const keepBranch = Boolean(options.keepBranch || strategy === 'keep_branch');
    if (!keepWorktree) {
      await removeWorktree(info, { keepBranch, timeoutMs });
    }
    return {
      ok: true,
      merged: true,
      strategy,
      changedFiles: [],
      branch: info.branch,
      branchKept: keepBranch,
      worktreeKept: keepWorktree,
      note: 'No changes to merge; worktree cleaned up.',
    };
  }

  if (hasUncommitted) {
    await runGit(['add', '-A'], info.worktreePath, { timeoutMs });
    const { stdout: stagedStatus } = await runGit(
      ['diff', '--cached', '--name-only'],
      info.worktreePath,
      { timeoutMs },
    );
    if (stagedStatus.trim().length > 0) {
      const worktreeCommitMsg =
        strategy === 'keep_branch' && options.commitMessage?.trim()
          ? options.commitMessage.trim()
          : `agent-commander: ${path.basename(info.worktreePath)}`;
      await runGit(
        [
          '-c',
          'user.name=Agent Commander',
          '-c',
          'user.email=agent-commander@local',
          'commit',
          '--no-verify',
          '-m',
          worktreeCommitMsg,
        ],
        info.worktreePath,
        { timeoutMs },
      );
    }
  }

  const allWorkerPaths = await listDiffFilePaths(info.worktreePath, diffBase, undefined, timeoutMs);
  const previouslyMerged = new Set((info.mergedFiles ?? []).map((p) => toPosixRelPath(p)));

  // Strategy: keep_branch
  if (strategy === 'keep_branch') {
    const { stdout: headShaRaw } = await runGit(['rev-parse', 'HEAD'], info.worktreePath, {
      timeoutMs,
    });
    const commitSha = headShaRaw.trim();
    const keepWorktree = Boolean(options.keepWorktree);
    if (!keepWorktree) {
      await removeWorktree(info, { keepBranch: true, timeoutMs });
    }
    return {
      ok: true,
      merged: true,
      strategy,
      changedFiles: preDiff.changedFiles,
      commitSha,
      branch: info.branch,
      branchKept: true,
      worktreeKept: keepWorktree,
      ...(keepWorktree ? { worktreePath: info.worktreePath } : {}),
      note: keepWorktree
        ? `Committed changes to branch ${info.branch} and kept both branch and worktree.`
        : `Committed changes to branch ${info.branch}, preserved branch, and cleaned up worktree directory without modifying main workspace.`,
    };
  }

  // Strategy: merge_commit
  if (strategy === 'merge_commit') {
    let mergeTargetRef = info.branch;
    const hasDirtySnapshotBaseline = Boolean(info.baselineSha && info.baselineSha !== info.baseSha);

    if (hasDirtySnapshotBaseline && info.baselineSha) {
      const stripped = await buildStrippedDeltaCommit(info, info.baselineSha, timeoutMs);
      if (!stripped.ok) {
        return {
          ok: false,
          merged: false,
          strategy,
          conflict: true,
          conflictFiles: stripped.conflictFiles,
          changedFiles: preDiff.changedFiles,
          worktreePath: info.worktreePath,
          branch: info.branch,
          worktreeKept: true,
          error: stripped.error,
        };
      }
      mergeTargetRef = stripped.commitSha;
    }

    const mergeMsg = options.commitMessage?.trim() || `Merge ${info.branch}`;
    try {
      await runGit(
        [
          '-c',
          'user.name=Agent Commander',
          '-c',
          'user.email=agent-commander@local',
          'merge',
          '--no-ff',
          mergeTargetRef,
          '-m',
          mergeMsg,
        ],
        info.repoRoot,
        { timeoutMs },
      );
      const { stdout: mergeCommitOut } = await runGit(['rev-parse', 'HEAD'], info.repoRoot, {
        timeoutMs,
      });
      const keepWorktree = Boolean(options.keepWorktree);
      const keepBranch = Boolean(options.keepBranch);
      if (!keepWorktree) {
        await removeWorktree(info, { keepBranch, timeoutMs });
      }
      return {
        ok: true,
        merged: true,
        strategy,
        changedFiles: preDiff.changedFiles,
        mergedFiles: allWorkerPaths,
        remainingFiles: [],
        commitSha: mergeCommitOut.trim(),
        branch: info.branch,
        branchKept: keepBranch,
        worktreeKept: keepWorktree,
        ...(keepWorktree ? { worktreePath: info.worktreePath } : {}),
        note: `Merged ${info.branch} into ${info.repoRoot} via merge_commit${
          hasDirtySnapshotBaseline ? ' (dirty snapshot baseline stripped)' : ''
        }${keepWorktree ? ' (worktree kept)' : ' and removed worktree'}.`,
      };
    } catch (error) {
      const conflicted = await listConflictedFiles(info.repoRoot, timeoutMs);
      const errMsg = error instanceof Error ? error.message : String(error);
      const parsedFromMsg = parseConflictFilesFromOutput(errMsg);
      const conflictFiles = [...new Set([...conflicted, ...parsedFromMsg])].sort();
      await runGit(['merge', '--abort'], info.repoRoot, { timeoutMs }).catch(() => undefined);
      return {
        ok: false,
        merged: false,
        strategy,
        conflict: true,
        conflictFiles,
        changedFiles: preDiff.changedFiles,
        worktreePath: info.worktreePath,
        branch: info.branch,
        worktreeKept: true,
        error: `Merge conflict encountered; worktree preserved at ${info.worktreePath}: ${errMsg}`,
      };
    }
  }

  // Strategies: 'apply' and 'squash' (both support selective `files`)
  const effectiveSelectedFiles =
    selectedFiles ??
    (previouslyMerged.size > 0
      ? allWorkerPaths.filter((p) => !previouslyMerged.has(toPosixRelPath(p)))
      : undefined);

  if (effectiveSelectedFiles && effectiveSelectedFiles.length === 0) {
    const keepWorktree = Boolean(options.keepWorktree);
    const keepBranch = Boolean(options.keepBranch);
    if (!keepWorktree) {
      await removeWorktree(info, { keepBranch, timeoutMs });
    }
    return {
      ok: true,
      merged: true,
      strategy,
      changedFiles: [],
      mergedFiles: [...previouslyMerged],
      remainingFiles: [],
      branch: info.branch,
      branchKept: keepBranch,
      worktreeKept: keepWorktree,
      note: 'All worktree changes were already merged.',
    };
  }

  const diffFileArgs =
    effectiveSelectedFiles && effectiveSelectedFiles.length > 0
      ? ['--', ...effectiveSelectedFiles]
      : [];

  const patchBuffer = await runGitBuffer(
    ['diff', '--binary', diffBase, 'HEAD', ...diffFileArgs],
    info.worktreePath,
    { timeoutMs },
  );

  const targetPaths = await listDiffFilePaths(
    info.worktreePath,
    diffBase,
    effectiveSelectedFiles,
    timeoutMs,
  );
  const selectedChangedEntries =
    effectiveSelectedFiles && effectiveSelectedFiles.length > 0
      ? preDiff.changedFiles.filter((f) =>
          targetPaths.includes(toPosixRelPath(f.path)) ||
          effectiveSelectedFiles.includes(toPosixRelPath(f.path)),
        )
      : preDiff.changedFiles;

  if (patchBuffer.length === 0 || targetPaths.length === 0) {
    const remainingFiles = allWorkerPaths.filter((p) => !previouslyMerged.has(toPosixRelPath(p)));
    const shouldKeep = Boolean(options.keepWorktree) || remainingFiles.length > 0;
    const keepBranch = Boolean(options.keepBranch);
    if (!shouldKeep) {
      await removeWorktree(info, { keepBranch, timeoutMs });
    }
    return {
      ok: true,
      merged: true,
      strategy,
      changedFiles: [],
      mergedFiles: [...previouslyMerged],
      remainingFiles,
      branch: info.branch,
      branchKept: keepBranch,
      worktreeKept: shouldKeep,
      ...(shouldKeep ? { worktreePath: info.worktreePath } : {}),
      note: selectedFiles
        ? `No changes found for requested files (${selectedFiles.join(', ')}).`
        : 'Empty diff; worktree cleaned up.',
    };
  }

  // Atomic pre-check against main working tree
  const checkResult = await runGitWithStdin(
    ['apply', '--check', '--3way', '-'],
    info.repoRoot,
    patchBuffer,
    { timeoutMs },
  );
  if (checkResult.code !== 0) {
    const conflictFiles = parseConflictFilesFromOutput(
      `${checkResult.stderr}\n${checkResult.stdout}`,
    );
    return {
      ok: false,
      merged: false,
      strategy,
      conflict: true,
      conflictFiles: conflictFiles.length > 0 ? conflictFiles : targetPaths,
      changedFiles: selectedChangedEntries,
      worktreePath: info.worktreePath,
      branch: info.branch,
      worktreeKept: true,
      error: `Patch conflict check failed; main workspace left untouched and worktree preserved at ${info.worktreePath}.\n${checkResult.stderr.trim()}`,
    };
  }

  const applyResult = await runGitWithStdin(
    ['apply', '--3way', '-'],
    info.repoRoot,
    patchBuffer,
    { timeoutMs },
  );
  if (applyResult.code !== 0) {
    const conflicted = await listConflictedFiles(info.repoRoot, timeoutMs);
    const parsed = parseConflictFilesFromOutput(`${applyResult.stderr}\n${applyResult.stdout}`);
    const conflictFiles = [...new Set([...conflicted, ...parsed])].sort();
    return {
      ok: false,
      merged: false,
      strategy,
      conflict: true,
      conflictFiles: conflictFiles.length > 0 ? conflictFiles : targetPaths,
      changedFiles: selectedChangedEntries,
      worktreePath: info.worktreePath,
      branch: info.branch,
      worktreeKept: true,
      error: `git apply --3way failed; worktree preserved at ${info.worktreePath}.\n${applyResult.stderr.trim()}`,
    };
  }

  let commitSha: string | undefined;
  if (strategy === 'squash') {
    const squashMsg = options.commitMessage?.trim() || `squash: ${info.branch}`;
    await runGit(['add', '-A', '--', ...targetPaths], info.repoRoot, { timeoutMs });
    await runGit(
      [
        '-c',
        'user.name=Agent Commander',
        '-c',
        'user.email=agent-commander@local',
        'commit',
        '--no-verify',
        '--only',
        '-m',
        squashMsg,
        '--',
        ...targetPaths,
      ],
      info.repoRoot,
      { timeoutMs },
    );
    const { stdout: headOut } = await runGit(['rev-parse', 'HEAD'], info.repoRoot, { timeoutMs });
    commitSha = headOut.trim();
  }

  for (const p of targetPaths) {
    previouslyMerged.add(toPosixRelPath(p));
  }
  const mergedFiles = [...previouslyMerged].sort();
  const remainingFiles = allWorkerPaths
    .map((p) => toPosixRelPath(p))
    .filter((p) => !previouslyMerged.has(p));

  const worktreeKept = Boolean(options.keepWorktree) || remainingFiles.length > 0;
  const keepBranch = Boolean(options.keepBranch);

  if (!worktreeKept) {
    await removeWorktree(info, { keepBranch, timeoutMs });
  }

  return {
    ok: true,
    merged: true,
    strategy,
    changedFiles: selectedChangedEntries,
    mergedFiles,
    remainingFiles,
    ...(commitSha ? { commitSha } : {}),
    branch: info.branch,
    branchKept: keepBranch,
    worktreeKept,
    ...(worktreeKept ? { worktreePath: info.worktreePath } : {}),
    note:
      strategy === 'squash'
        ? `Squashed ${targetPaths.length} file(s) from ${info.branch} into commit ${commitSha?.slice(0, 8) ?? ''}${
            worktreeKept
              ? remainingFiles.length > 0
                ? ` (${remainingFiles.length} unmerged file(s) remaining; worktree kept active)`
                : ' (worktree kept)'
              : ' and cleaned up worktree'
          }.`
        : `Applied ${targetPaths.length} file(s) from ${info.branch} into ${info.repoRoot}${
            worktreeKept
              ? remainingFiles.length > 0
                ? ` (${remainingFiles.length} unmerged file(s) remaining; worktree kept active)`
                : ' (worktree kept)'
              : ' and cleaned up worktree'
          }.`,
  };
}
