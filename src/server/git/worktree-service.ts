import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ChangedFileEntry,
  CommanderSettings,
  DiffSummary,
  DirtyWorkspaceDecision,
  IsolationMode,
  ManagedWorktreeSummary,
  ManageWorktreeInput,
  ManageWorktreeResult,
  MergeTaskOptions,
  PermissionTier,
  TaskRecord,
  WorktreeDispatchOptions,
  WorktreeInfo,
  WorktreePairwiseConflict,
  WorktreePreflightEntry,
  WorktreePreflightReport,
  WorktreePruneItem,
  WorktreePruneResult,
  WorktreeSyncMode,
  WorktreeSyncResult,
} from '../../shared/types.js';
import { DEFAULT_AUTO_PRUNE_HOURS, resolveWorktreeConfig } from './worktree-config.js';
import {
  createWorktree,
  detectGitContext,
  inspectWorktreeDiff,
  removeWorktree,
} from './worktree-core.js';
import {
  COMMANDER_BRANCH_PREFIX,
  getGitPath,
  isPathInsideRoot,
  isTemporaryCommanderBranch,
  isWorktreeMidOperation,
  listConflictedFiles,
  normalizePathForCompare,
  parseConflictFilesFromOutput,
  resolveRealOrNearest,
  runGit,
  runGitBuffer,
  runGitWithStdin,
  toPosixRelPath,
} from './worktree-git.js';
import {
  mergeWorktree,
  type MergeWorktreeOptions,
  type MergeWorktreeResult,
} from './worktree-merge.js';

export interface WorktreeServiceHost {
  readonly worktreeBaseDir: string;
  getSettings(): CommanderSettings;
  listTaskRecords(): TaskRecord[];
  getTaskRecord(taskId: string): TaskRecord | undefined;
  updateWorktreeAcrossTasks(
    worktreePath: string,
    updater: (record: TaskRecord) => void,
  ): void;
  saveTasks(): Promise<void>;
}

export type DispatchWorktreePreparation =
  | {
      kind: 'none';
      effectiveCwd: string;
      fallbackReason?: string;
    }
  | {
      kind: 'dirty_decision';
      decision: DirtyWorkspaceDecision;
    }
  | {
      kind: 'ready';
      worktree: WorktreeInfo;
      worktreeState: 'active' | 'conflict';
      effectiveCwd: string;
    };

interface GitRegisteredWorktree {
  worktreePath: string;
  head?: string;
  branch?: string;
  bare?: boolean;
}

function isTaskActive(task: TaskRecord): boolean {
  return task.status === 'running' || task.status === 'waiting_approval';
}

function resolveReuseEffectiveCwd(
  requestedCwd: string,
  worktree: WorktreeInfo,
): string {
  const realRepoRoot = resolveRealOrNearest(worktree.repoRoot);
  const realRequested = resolveRealOrNearest(requestedCwd);
  const rel = path.relative(realRepoRoot, realRequested);
  if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const candidate = path.join(worktree.worktreePath, toPosixRelPath(rel));
    if (existsSync(candidate) && isPathInsideRoot(candidate, worktree.worktreePath)) {
      return candidate;
    }
  }
  if (worktree.subdirRel) {
    const candidate = path.join(worktree.worktreePath, worktree.subdirRel);
    if (existsSync(candidate) && isPathInsideRoot(candidate, worktree.worktreePath)) {
      return candidate;
    }
  }
  return worktree.worktreePath;
}

async function listGitWorktreesForRepo(
  repoRoot: string,
  timeoutMs?: number,
): Promise<GitRegisteredWorktree[]> {
  if (!existsSync(repoRoot)) return [];
  try {
    const { stdout } = await runGit(['worktree', 'list', '--porcelain'], repoRoot, { timeoutMs });
    const entries: GitRegisteredWorktree[] = [];
    let current: GitRegisteredWorktree | undefined;

    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        if (current) {
          entries.push(current);
          current = undefined;
        }
        continue;
      }
      if (line.startsWith('worktree ')) {
        if (current) entries.push(current);
        current = { worktreePath: path.resolve(line.slice('worktree '.length).trim()) };
      } else if (current && line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length).trim();
      } else if (current && line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (current && line === 'bare') {
        current.bare = true;
      }
    }
    if (current) entries.push(current);
    return entries;
  } catch {
    return [];
  }
}

async function inferRepoRootFromWorktree(
  worktreePath: string,
  timeoutMs?: number,
): Promise<{ repoRoot: string; branch?: string } | undefined> {
  try {
    const { stdout: commonDirRaw } = await runGit(
      ['rev-parse', '--git-common-dir'],
      worktreePath,
      { timeoutMs },
    );
    const commonDir = path.isAbsolute(commonDirRaw.trim())
      ? path.resolve(commonDirRaw.trim())
      : path.resolve(worktreePath, commonDirRaw.trim());
    const repoRoot =
      path.basename(commonDir).toLowerCase() === '.git' ? path.dirname(commonDir) : commonDir;
    let branch: string | undefined;
    try {
      const { stdout: branchOut } = await runGit(
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        worktreePath,
        { timeoutMs },
      );
      const trimmed = branchOut.trim();
      if (trimmed && trimmed !== 'HEAD') branch = trimmed;
    } catch {
      // detached HEAD
    }
    return { repoRoot, branch };
  } catch {
    return undefined;
  }
}

export class WorktreeService {
  constructor(private readonly host: WorktreeServiceHost) {}

  private getGitTimeoutMs(): number | undefined {
    return this.host.getSettings().worktreeDefaults?.gitTimeoutMs;
  }

  private getAutoPruneHours(): number {
    return this.host.getSettings().worktreeDefaults?.autoPruneHours ?? DEFAULT_AUTO_PRUNE_HOURS;
  }

  assertWorktreeWriteLock(worktreePath: string, permission: PermissionTier): void {
    if (permission === 'read-only') return;
    const targetNorm = normalizePathForCompare(worktreePath);
    const activeWriter = this.host
      .listTaskRecords()
      .find(
        (task) =>
          task.worktree &&
          normalizePathForCompare(task.worktree.worktreePath) === targetNorm &&
          isTaskActive(task) &&
          task.permission !== 'read-only',
      );
    if (activeWriter) {
      throw new Error(
        `Worktree "${worktreePath}" is currently locked by active write task ${activeWriter.taskId} (agent=${activeWriter.agentId}, status=${activeWriter.status}). Wait for it to finish, or dispatch a read-only task.`,
      );
    }
  }

  async prepareForDispatch(params: {
    taskId: string;
    absCwd: string;
    isolation: IsolationMode;
    permission: PermissionTier;
    sessionId?: string;
    worktreeOptions?: WorktreeDispatchOptions;
  }): Promise<DispatchWorktreePreparation> {
    const { taskId, absCwd, isolation, permission, sessionId, worktreeOptions } = params;
    const settings = this.host.getSettings();

    // 1. Explicit cross-task / cross-agent reuse via reuseFromTaskId
    if (worktreeOptions?.reuseFromTaskId) {
      const sourceTask = this.host.getTaskRecord(worktreeOptions.reuseFromTaskId);
      if (!sourceTask) {
        throw new Error(`Unknown reuseFromTaskId: ${worktreeOptions.reuseFromTaskId}`);
      }
      if (!sourceTask.worktree) {
        throw new Error(
          `Task ${worktreeOptions.reuseFromTaskId} does not have an associated Git worktree.`,
        );
      }
      if (sourceTask.worktreeState === 'merged' || sourceTask.worktreeState === 'discarded') {
        throw new Error(
          `Cannot reuse worktree from task ${worktreeOptions.reuseFromTaskId}: worktreeState is "${sourceTask.worktreeState}".`,
        );
      }
      if (!existsSync(sourceTask.worktree.worktreePath)) {
        throw new Error(
          `Worktree directory for task ${worktreeOptions.reuseFromTaskId} no longer exists: ${sourceTask.worktree.worktreePath}`,
        );
      }

      this.assertWorktreeWriteLock(sourceTask.worktree.worktreePath, permission);

      const reusedWorktree = structuredClone(sourceTask.worktree);
      const effectiveCwd = resolveReuseEffectiveCwd(absCwd, reusedWorktree);
      reusedWorktree.effectiveCwd = effectiveCwd;

      return {
        kind: 'ready',
        worktree: reusedWorktree,
        worktreeState: sourceTask.worktreeState === 'conflict' ? 'conflict' : 'active',
        effectiveCwd,
      };
    }

    // 2. Follow-up sessionId reuse
    if (sessionId) {
      const prev = this.host
        .listTaskRecords()
        .filter((r) => r.sessionId === sessionId)
        .sort((a, b) => b.createdAt - a.createdAt)[0];

      if (
        prev?.worktree &&
        (prev.worktreeState === 'active' || prev.worktreeState === 'conflict') &&
        existsSync(prev.worktree.worktreePath)
      ) {
        this.assertWorktreeWriteLock(prev.worktree.worktreePath, permission);
        const reusedWorktree = structuredClone(prev.worktree);
        const effectiveCwd = resolveReuseEffectiveCwd(absCwd, reusedWorktree);
        reusedWorktree.effectiveCwd = effectiveCwd;
        return {
          kind: 'ready',
          worktree: reusedWorktree,
          worktreeState: prev.worktreeState,
          effectiveCwd,
        };
      }
      return { kind: 'none', effectiveCwd: absCwd };
    }

    // 3. New isolated worktree creation
    const shouldUseWorktree =
      isolation === 'worktree' || (isolation === 'auto' && permission !== 'read-only');

    if (!shouldUseWorktree) {
      return { kind: 'none', effectiveCwd: absCwd };
    }

    const gitCtx = await detectGitContext(absCwd, { timeoutMs: this.getGitTimeoutMs() });
    if (!gitCtx.isGitRepo || !gitCtx.repoRoot || !gitCtx.baseSha) {
      return {
        kind: 'none',
        effectiveCwd: absCwd,
        fallbackReason: gitCtx.reason ?? 'Fallback to direct workspace.',
      };
    }

    const resolved = await resolveWorktreeConfig(
      gitCtx.repoRoot,
      settings.worktreeDefaults,
      worktreeOptions,
    );

    if (gitCtx.baseDirty) {
      const dirtyFiles = gitCtx.dirtyFiles ?? [];
      if (resolved.dirtyPolicy === 'fail') {
        const preview = dirtyFiles
          .slice(0, 10)
          .map((f) => `${f.status}:${f.path}`)
          .join(', ');
        throw new Error(
          `Main workspace (${gitCtx.repoRoot}) has ${dirtyFiles.length} uncommitted change(s) and dirtyPolicy="fail" (${preview}). Commit/stash changes or retry with worktreeOptions.dirtyPolicy="snapshot-dirty" or "head".`,
        );
      }
      if (resolved.dirtyPolicy === 'ask') {
        const decision: DirtyWorkspaceDecision = {
          requiresDirtyDecision: true,
          repoRoot: gitCtx.repoRoot,
          baseBranch: gitCtx.baseBranch ?? 'HEAD',
          baseSha: gitCtx.baseSha,
          dirtyFiles,
          message: `Main workspace (${gitCtx.repoRoot}) has ${dirtyFiles.length} uncommitted change(s). Choose whether to carry them into the worktree ("snapshot-dirty") or branch cleanly from HEAD ("head"), then re-dispatch with worktreeOptions.dirtyPolicy.`,
          suggestedOptions: [
            {
              dirtyPolicy: 'snapshot-dirty',
              description:
                'Snapshot current staged, unstaged, and untracked changes as the worktree baseline; diff and merge will still only include the worker delta.',
            },
            {
              dirtyPolicy: 'head',
              description: 'Create a clean worktree directly from HEAD without uncommitted edits.',
            },
          ],
        };
        return { kind: 'dirty_decision', decision };
      }
    }

    const worktree = await createWorktree(absCwd, taskId, this.host.worktreeBaseDir, {
      baseRef: resolved.baseRef,
      branchName: resolved.branchName,
      dirtyPolicy: resolved.dirtyPolicy,
      copyFiles: resolved.copyFiles,
      symlinkDirs: resolved.symlinkDirs,
      setupCommands: resolved.setupCommands,
      skippedSetupCommands: resolved.skippedSetupCommands,
      gitTimeoutMs: resolved.gitTimeoutMs,
      setupCommandTimeoutMs: resolved.setupCommandTimeoutMs,
    });

    return {
      kind: 'ready',
      worktree,
      worktreeState: 'active',
      effectiveCwd: worktree.effectiveCwd ?? worktree.worktreePath,
    };
  }

  async inspectTaskDiff(
    task: TaskRecord,
    options?: { file?: string; maxChars?: number },
  ): Promise<DiffSummary> {
    const targetDir =
      task.worktree && existsSync(task.worktree.worktreePath)
        ? task.worktree.worktreePath
        : task.effectiveCwd;

    return await inspectWorktreeDiff(targetDir, {
      baseSha: task.worktree?.baseSha,
      baselineSha: task.worktree?.baselineSha,
      file: options?.file,
      maxChars: options?.maxChars ?? 60000,
      timeoutMs: this.getGitTimeoutMs(),
    });
  }

  async mergeTask(
    task: TaskRecord,
    strategyOrOptions?: MergeTaskOptions | MergeWorktreeOptions['strategy'],
  ): Promise<MergeWorktreeResult> {
    if (!task.worktree) {
      throw new Error(
        `Task ${task.taskId} did not run in a Git worktree; changes are already in ${task.effectiveCwd}.`,
      );
    }

    if (task.worktreeState === 'merged') {
      return {
        ok: true,
        merged: true,
        changedFiles: task.diffSummary?.changedFiles ?? [],
        mergedFiles: task.worktree.mergedFiles,
        note: 'Task worktree was already merged.',
      };
    }

    if (task.status === 'running' || task.status === 'waiting_approval') {
      throw new Error(`Cannot merge task ${task.taskId} while status is "${task.status}".`);
    }

    // Also block merging if another writer task is actively modifying this worktree
    this.assertWorktreeWriteLock(task.worktree.worktreePath, 'workspace-write');

    const normalizedOpts: MergeWorktreeOptions =
      typeof strategyOrOptions === 'string'
        ? { strategy: strategyOrOptions }
        : { ...(strategyOrOptions ?? {}) };

    const res = await mergeWorktree(task.worktree, {
      ...normalizedOpts,
      timeoutMs: this.getGitTimeoutMs(),
    });

    const wtPath = task.worktree.worktreePath;
    if (res.ok && res.merged) {
      const nextState: NonNullable<TaskRecord['worktreeState']> = res.worktreeKept
        ? 'active'
        : 'merged';
      this.host.updateWorktreeAcrossTasks(wtPath, (rec) => {
        rec.worktreeState = nextState;
        if (rec.worktree && res.mergedFiles) {
          rec.worktree.mergedFiles = [...res.mergedFiles];
        }
      });
    } else if (res.conflict) {
      this.host.updateWorktreeAcrossTasks(wtPath, (rec) => {
        rec.worktreeState = 'conflict';
      });
    }

    return res;
  }

  async discardTask(task: TaskRecord): Promise<void> {
    if (!task.worktree) return;
    await removeWorktree(task.worktree, { timeoutMs: this.getGitTimeoutMs() });
    this.host.updateWorktreeAcrossTasks(task.worktree.worktreePath, (rec) => {
      rec.worktreeState = 'discarded';
    });
  }

  async manageWorktree(input: ManageWorktreeInput): Promise<ManageWorktreeResult> {
    switch (input.action) {
      case 'list': {
        const worktrees = await this.listWorktrees({
          repoRoot: input.repoRoot,
          cwd: input.cwd,
        });
        const orphanCount = worktrees.filter((w) => w.isOrphan).length;
        const dirtyCount = worktrees.filter((w) => w.hasUnmergedChanges).length;
        const summary = `Worktrees: ${worktrees.length} total (${orphanCount} orphan, ${dirtyCount} with unmerged changes).`;
        return { action: 'list', worktrees, summary };
      }
      case 'preflight': {
        const report = await this.preflightWorktrees({
          taskIds: input.taskIds,
          repoRoot: input.repoRoot,
          cwd: input.cwd,
        });
        return { action: 'preflight', report };
      }
      case 'sync': {
        if (!input.taskId) {
          throw new Error('manage_worktree(action="sync") requires "taskId".');
        }
        const result = await this.syncWorktree({
          taskId: input.taskId,
          mode: input.mode,
          targetRef: input.targetRef,
          leaveConflicts: input.leaveConflicts,
          abortSync: input.abortSync,
        });
        return { action: 'sync', result };
      }
      case 'prune': {
        const result = await this.pruneWorktrees({
          dryRun: input.dryRun,
          maxAgeHours: input.maxAgeHours,
          includeDirty: Boolean(input.force || input.includeDirty),
          repoRoot: input.repoRoot,
          cwd: input.cwd,
        });
        return { action: 'prune', result };
      }
    }
  }

  async runStartupAutoPrune(): Promise<WorktreePruneResult | undefined> {
    try {
      const maxAgeHours = this.getAutoPruneHours();
      return await this.pruneWorktrees({
        dryRun: false,
        maxAgeHours,
        includeDirty: false,
      });
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Startup worktree auto-prune skipped: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return undefined;
    }
  }

  private async resolveRepoFilter(options?: {
    repoRoot?: string;
    cwd?: string;
  }): Promise<string | undefined> {
    const timeoutMs = this.getGitTimeoutMs();
    if (options?.repoRoot) {
      const ctx = await detectGitContext(options.repoRoot, { timeoutMs });
      return ctx.repoRoot ?? path.resolve(options.repoRoot);
    }
    if (options?.cwd) {
      const ctx = await detectGitContext(options.cwd, { timeoutMs });
      return ctx.repoRoot;
    }
    return undefined;
  }

  async listWorktrees(options?: {
    repoRoot?: string;
    cwd?: string;
  }): Promise<ManagedWorktreeSummary[]> {
    const timeoutMs = this.getGitTimeoutMs();
    const autoPruneMs = this.getAutoPruneHours() * 3600_000;
    const now = Date.now();
    const filterRepo = await this.resolveRepoFilter(options);
    const filterRepoNorm = filterRepo ? normalizePathForCompare(filterRepo) : undefined;

    interface GroupedManaged {
      worktree: WorktreeInfo;
      taskIds: string[];
      state: NonNullable<TaskRecord['worktreeState']>;
      activeWriterTaskId?: string;
      activeReaderTaskIds: string[];
      createdAt: number;
    }

    const byPath = new Map<string, GroupedManaged>();
    const knownRepos = new Set<string>();
    if (filterRepo) knownRepos.add(filterRepo);

    const tasks = this.host.listTaskRecords().sort((a, b) => a.createdAt - b.createdAt);
    for (const task of tasks) {
      if (!task.worktree) continue;
      knownRepos.add(task.worktree.repoRoot);
      const normPath = normalizePathForCompare(task.worktree.worktreePath);
      const existing = byPath.get(normPath);
      const taskState = task.worktreeState ?? 'active';

      if (!existing) {
        byPath.set(normPath, {
          worktree: task.worktree,
          taskIds: [task.taskId],
          state: taskState,
          ...(isTaskActive(task) && task.permission !== 'read-only'
            ? { activeWriterTaskId: task.taskId }
            : {}),
          activeReaderTaskIds:
            isTaskActive(task) && task.permission === 'read-only' ? [task.taskId] : [],
          createdAt: task.worktree.createdAt ?? task.createdAt,
        });
      } else {
        existing.worktree = task.worktree;
        existing.taskIds.push(task.taskId);
        existing.state = taskState;
        if (isTaskActive(task)) {
          if (task.permission === 'read-only') {
            existing.activeReaderTaskIds.push(task.taskId);
          } else {
            existing.activeWriterTaskId = task.taskId;
          }
        }
      }
    }

    // Discover git-registered worktrees under worktreeBaseDir across known repos
    const orphanMap = new Map<
      string,
      { worktreePath: string; repoRoot: string; branch?: string }
    >();

    for (const repoRoot of knownRepos) {
      const registered = await listGitWorktreesForRepo(repoRoot, timeoutMs);
      for (const entry of registered) {
        if (entry.bare) continue;
        if (normalizePathForCompare(entry.worktreePath) === normalizePathForCompare(repoRoot)) {
          continue;
        }
        if (!isPathInsideRoot(entry.worktreePath, this.host.worktreeBaseDir)) continue;
        const relFromBase = path.relative(
          resolveRealOrNearest(this.host.worktreeBaseDir),
          resolveRealOrNearest(entry.worktreePath),
        );
        const rebasedWorktreePath =
          relFromBase &&
          !relFromBase.startsWith('..') &&
          !path.isAbsolute(relFromBase)
            ? path.resolve(this.host.worktreeBaseDir, relFromBase)
            : entry.worktreePath;
        const normPath = normalizePathForCompare(entry.worktreePath);
        if (!byPath.has(normPath)) {
          orphanMap.set(normPath, {
            worktreePath: rebasedWorktreePath,
            repoRoot,
            branch: entry.branch,
          });
        }
      }
    }

    // Discover disk directories under worktreeBaseDir/<repoHash>/<taskDir>
    if (existsSync(this.host.worktreeBaseDir)) {
      try {
        const repoHashDirs = await readdir(this.host.worktreeBaseDir, { withFileTypes: true });
        for (const hashEntry of repoHashDirs) {
          if (!hashEntry.isDirectory()) continue;
          const hashPath = path.join(this.host.worktreeBaseDir, hashEntry.name);
          const taskDirs = await readdir(hashPath, { withFileTypes: true }).catch(() => []);
          for (const taskEntry of taskDirs) {
            if (!taskEntry.isDirectory()) continue;
            const candidatePath = path.join(hashPath, taskEntry.name);
            const normPath = normalizePathForCompare(candidatePath);
            if (byPath.has(normPath) || orphanMap.has(normPath)) continue;

            const inferred = await inferRepoRootFromWorktree(candidatePath, timeoutMs);
            orphanMap.set(normPath, {
              worktreePath: candidatePath,
              repoRoot: inferred?.repoRoot ?? '',
              branch: inferred?.branch,
            });
          }
        }
      } catch {
        // Ignore directory read errors
      }
    }

    const results: ManagedWorktreeSummary[] = [];

    // Summarize managed worktrees
    for (const group of byPath.values()) {
      const wt = group.worktree;
      if (filterRepoNorm && normalizePathForCompare(wt.repoRoot) !== filterRepoNorm) {
        continue;
      }

      const existsOnDisk = existsSync(wt.worktreePath);
      let changedFileCount = 0;
      let hasUnmergedChanges = false;
      let midOperation: 'rebase' | 'merge' | undefined;

      if (existsOnDisk) {
        try {
          const diffBase = wt.baselineSha ?? wt.baseSha;
          const diff = await inspectWorktreeDiff(wt.worktreePath, {
            baselineSha: diffBase,
            maxChars: 1000,
            timeoutMs,
          });
          changedFileCount = diff.changedFiles.length;
          const mergedSet = new Set((wt.mergedFiles ?? []).map((p) => toPosixRelPath(p)));
          const unmergedFiles = diff.changedFiles.filter(
            (f) => !mergedSet.has(toPosixRelPath(f.path)),
          );
          hasUnmergedChanges =
            group.state !== 'merged' &&
            group.state !== 'discarded' &&
            unmergedFiles.length > 0;
        } catch {
          hasUnmergedChanges = false;
        }
        midOperation = await isWorktreeMidOperation(wt.worktreePath, timeoutMs);
        if (midOperation) hasUnmergedChanges = true;
      }

      let ageMs = Math.max(0, now - group.createdAt);
      if (existsOnDisk && group.createdAt <= 0) {
        const st = await stat(wt.worktreePath).catch(() => undefined);
        if (st) ageMs = Math.max(0, now - st.mtimeMs);
      }

      results.push({
        worktreePath: wt.worktreePath,
        repoRoot: wt.repoRoot,
        branch: wt.branch,
        baseSha: wt.baseSha,
        baselineSha: wt.baselineSha,
        baseBranch: wt.baseBranch,
        ...(wt.subdirRel ? { subdirRel: wt.subdirRel } : {}),
        ...(wt.effectiveCwd ? { effectiveCwd: wt.effectiveCwd } : {}),
        taskIds: [...group.taskIds],
        state: group.state,
        isOrphan: false,
        existsOnDisk,
        hasUnmergedChanges,
        changedFileCount,
        ...(group.activeWriterTaskId ? { activeWriterTaskId: group.activeWriterTaskId } : {}),
        activeReaderTaskIds: [...group.activeReaderTaskIds],
        ageMs,
        isStale: autoPruneMs > 0 ? ageMs >= autoPruneMs : true,
        ...(midOperation ? { midOperation } : {}),
        ...(wt.mergedFiles ? { mergedFiles: [...wt.mergedFiles] } : {}),
      });
    }

    // Summarize orphan worktrees
    for (const orphan of orphanMap.values()) {
      if (
        filterRepoNorm &&
        orphan.repoRoot &&
        normalizePathForCompare(orphan.repoRoot) !== filterRepoNorm
      ) {
        continue;
      }

      const existsOnDisk = existsSync(orphan.worktreePath);
      let changedFileCount = 0;
      let hasUnmergedChanges = false;
      let midOperation: 'rebase' | 'merge' | undefined;
      let ageMs = 0;

      if (existsOnDisk) {
        const st = await stat(orphan.worktreePath).catch(() => undefined);
        if (st) {
          ageMs = Math.max(0, now - st.mtimeMs);
        }
        if (orphan.repoRoot) {
          try {
            const { stdout: porcelain } = await runGit(
              ['status', '--porcelain=v1', '-uall'],
              orphan.worktreePath,
              { timeoutMs },
            );
            const uncommittedCount = porcelain
              .split(/\r?\n/)
              .filter((line) => line.trim().length > 0).length;
            let aheadCount = 0;
            try {
              const { stdout: mainHead } = await runGit(['rev-parse', 'HEAD'], orphan.repoRoot, {
                timeoutMs,
              });
              const { stdout: countOut } = await runGit(
                ['rev-list', '--count', `${mainHead.trim()}..HEAD`],
                orphan.worktreePath,
                { timeoutMs },
              );
              aheadCount = Number.parseInt(countOut.trim(), 10) || 0;
            } catch {
              // ignore
            }
            changedFileCount = uncommittedCount + (aheadCount > 0 ? aheadCount : 0);
            hasUnmergedChanges = uncommittedCount > 0 || aheadCount > 0;
          } catch {
            hasUnmergedChanges = false;
          }
          midOperation = await isWorktreeMidOperation(orphan.worktreePath, timeoutMs);
          if (midOperation) hasUnmergedChanges = true;
        }
      }

      results.push({
        worktreePath: orphan.worktreePath,
        repoRoot: orphan.repoRoot,
        ...(orphan.branch ? { branch: orphan.branch } : {}),
        taskIds: [],
        state: 'orphan',
        isOrphan: true,
        existsOnDisk,
        hasUnmergedChanges,
        changedFileCount,
        activeReaderTaskIds: [],
        ageMs,
        isStale: autoPruneMs > 0 ? ageMs >= autoPruneMs : true,
        ...(midOperation ? { midOperation } : {}),
      });
    }

    const orderWeight = (s: ManagedWorktreeSummary['state']): number => {
      if (s === 'conflict') return 0;
      if (s === 'active') return 1;
      if (s === 'orphan') return 2;
      if (s === 'merged') return 3;
      return 4;
    };

    return results.sort((a, b) => {
      const diff = orderWeight(a.state) - orderWeight(b.state);
      return diff !== 0 ? diff : a.ageMs - b.ageMs;
    });
  }

  /**
   * Creates a zero-write temporary snapshot commit + binary patch for a worktree
   * using a temporary GIT_INDEX_FILE without modifying the worktree's index or HEAD.
   */
  private async buildZeroWriteSnapshot(
    worktree: WorktreeInfo,
    timeoutMs?: number,
  ): Promise<{
    patch: Buffer;
    changedFiles: ChangedFileEntry[];
    snapshotCommitOnBase?: string;
    diffBase: string;
  }> {
    const diffBase = worktree.baselineSha ?? worktree.baseSha;
    const diff = await inspectWorktreeDiff(worktree.worktreePath, {
      baselineSha: diffBase,
      maxChars: 2000,
      timeoutMs,
    });

    const tmpIndexPath = path.join(os.tmpdir(), `ac-wt-preflight-idx-${randomUUID()}.idx`);
    const env = { GIT_INDEX_FILE: tmpIndexPath };
    let snapshotCommitOnBase: string | undefined;

    try {
      const realIndexPath = await getGitPath(worktree.worktreePath, 'index', timeoutMs);
      if (existsSync(realIndexPath)) {
        await copyFile(realIndexPath, tmpIndexPath);
      } else {
        await runGit(['read-tree', 'HEAD'], worktree.worktreePath, { timeoutMs, env });
      }

      await runGit(['add', '-A'], worktree.worktreePath, { timeoutMs, env });
      const patch = await runGitBuffer(
        ['diff', '--cached', '--binary', diffBase],
        worktree.worktreePath,
        { timeoutMs, env },
      );

      if (worktree.baselineSha && worktree.baselineSha !== worktree.baseSha) {
        // Replay pure delta onto baseSha in a second temp index so merge-tree compares clean bases
        const cleanIdx = path.join(os.tmpdir(), `ac-wt-preflight-clean-${randomUUID()}.idx`);
        const cleanEnv = { GIT_INDEX_FILE: cleanIdx };
        try {
          await runGit(['read-tree', worktree.baseSha], worktree.worktreePath, {
            timeoutMs,
            env: cleanEnv,
          });
          if (patch.length > 0) {
            const applyClean = await runGitWithStdin(
              ['apply', '--cached', '--3way', '-'],
              worktree.worktreePath,
              patch,
              { timeoutMs, env: cleanEnv },
            );
            if (applyClean.code === 0) {
              const { stdout: treeOut } = await runGit(['write-tree'], worktree.worktreePath, {
                timeoutMs,
                env: cleanEnv,
              });
              const { stdout: commitOut } = await runGit(
                [
                  '-c',
                  'user.name=Agent Commander',
                  '-c',
                  'user.email=agent-commander@local',
                  'commit-tree',
                  treeOut.trim(),
                  '-p',
                  worktree.baseSha,
                  '-m',
                  'agent-commander: preflight snapshot',
                ],
                worktree.worktreePath,
                { timeoutMs },
              );
              snapshotCommitOnBase = commitOut.trim();
            }
          } else {
            snapshotCommitOnBase = worktree.baseSha;
          }
        } finally {
          await rm(cleanIdx, { force: true }).catch(() => undefined);
        }
      } else {
        const { stdout: treeOut } = await runGit(['write-tree'], worktree.worktreePath, {
          timeoutMs,
          env,
        });
        const { stdout: commitOut } = await runGit(
          [
            '-c',
            'user.name=Agent Commander',
            '-c',
            'user.email=agent-commander@local',
            'commit-tree',
            treeOut.trim(),
            '-p',
            worktree.baseSha,
            '-m',
            'agent-commander: preflight snapshot',
          ],
          worktree.worktreePath,
          { timeoutMs },
        );
        snapshotCommitOnBase = commitOut.trim();
      }

      return {
        patch,
        changedFiles: diff.changedFiles,
        snapshotCommitOnBase,
        diffBase,
      };
    } finally {
      await rm(tmpIndexPath, { force: true }).catch(() => undefined);
    }
  }

  async preflightWorktrees(options: {
    taskIds?: string[];
    repoRoot?: string;
    cwd?: string;
  }): Promise<WorktreePreflightReport> {
    const timeoutMs = this.getGitTimeoutMs();
    const filterRepo = await this.resolveRepoFilter({
      repoRoot: options.repoRoot,
      cwd: options.cwd,
    });
    const filterRepoNorm = filterRepo ? normalizePathForCompare(filterRepo) : undefined;

    const selectedTasks: TaskRecord[] = [];
    const seenWorktreePaths = new Set<string>();

    if (options.taskIds && options.taskIds.length > 0) {
      for (const taskId of options.taskIds) {
        const task = this.host.getTaskRecord(taskId);
        if (!task) {
          throw new Error(`Unknown taskId for preflight: ${taskId}`);
        }
        if (!task.worktree || !existsSync(task.worktree.worktreePath)) {
          throw new Error(`Task ${taskId} does not have an existing active worktree.`);
        }
        const normPath = normalizePathForCompare(task.worktree.worktreePath);
        if (!seenWorktreePaths.has(normPath)) {
          seenWorktreePaths.add(normPath);
          selectedTasks.push(task);
        }
      }
    } else {
      const sorted = this.host
        .listTaskRecords()
        .filter(
          (t) =>
            t.worktree &&
            (t.worktreeState === 'active' || t.worktreeState === 'conflict') &&
            existsSync(t.worktree.worktreePath),
        )
        .sort((a, b) => b.createdAt - a.createdAt);

      for (const task of sorted) {
        const wt = task.worktree!;
        if (filterRepoNorm && normalizePathForCompare(wt.repoRoot) !== filterRepoNorm) {
          continue;
        }
        const normPath = normalizePathForCompare(wt.worktreePath);
        if (!seenWorktreePaths.has(normPath)) {
          seenWorktreePaths.add(normPath);
          selectedTasks.push(task);
        }
      }
    }

    if (selectedTasks.length === 0) {
      return {
        repoRoot: filterRepo ?? '',
        method: 'merge-tree',
        entries: [],
        pairwiseConflicts: [],
        recommendedMergeOrder: [],
        summary: 'No active worktrees found for preflight.',
      };
    }

    const uniqueRepos = new Set(
      selectedTasks.map((t) => normalizePathForCompare(t.worktree!.repoRoot)),
    );
    if (uniqueRepos.size > 1) {
      throw new Error(
        'Preflight targets span multiple Git repositories. Pass repoRoot/cwd or taskIds belonging to a single repository.',
      );
    }

    const repoRoot = selectedTasks[0]!.worktree!.repoRoot;
    const entries: WorktreePreflightEntry[] = [];
    const snapshotCommits = new Map<string, string | undefined>();
    const createdAtMap = new Map<string, number>();

    for (const task of selectedTasks) {
      const wt = task.worktree!;
      createdAtMap.set(task.taskId, wt.createdAt ?? task.createdAt);
      const midOperation = await isWorktreeMidOperation(wt.worktreePath, timeoutMs);

      if (midOperation) {
        const conflicted = await listConflictedFiles(wt.worktreePath, timeoutMs);
        entries.push({
          taskId: task.taskId,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          changedFiles: conflicted.map((p) => ({ path: p, status: 'modified' })),
          canApplyCleanly: false,
          conflictFiles: conflicted,
          midOperation,
          error: `Worktree has an unresolved ${midOperation} in progress.`,
        });
        continue;
      }

      const snapshot = await this.buildZeroWriteSnapshot(wt, timeoutMs);
      snapshotCommits.set(task.taskId, snapshot.snapshotCommitOnBase);

      if (snapshot.patch.length === 0) {
        entries.push({
          taskId: task.taskId,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          changedFiles: snapshot.changedFiles,
          canApplyCleanly: true,
          conflictFiles: [],
        });
        continue;
      }

      const checkRes = await runGitWithStdin(
        ['apply', '--check', '--3way', '-'],
        repoRoot,
        snapshot.patch,
        { timeoutMs },
      );

      if (checkRes.code === 0) {
        entries.push({
          taskId: task.taskId,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          changedFiles: snapshot.changedFiles,
          canApplyCleanly: true,
          conflictFiles: [],
        });
      } else {
        const parsedConflicts = parseConflictFilesFromOutput(
          `${checkRes.stderr}\n${checkRes.stdout}`,
        );
        entries.push({
          taskId: task.taskId,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          changedFiles: snapshot.changedFiles,
          canApplyCleanly: false,
          conflictFiles:
            parsedConflicts.length > 0
              ? parsedConflicts
              : snapshot.changedFiles.map((f) => f.path),
          error: checkRes.stderr.trim() || 'git apply --check --3way failed',
        });
      }
    }

    // Pairwise conflict detection via `git merge-tree --write-tree` (fallback: file overlap)
    let overallMethod: 'merge-tree' | 'file-overlap' = 'merge-tree';
    let mergeTreeSupported = true;
    const pairwiseConflicts: WorktreePairwiseConflict[] = [];

    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const entryA = entries[i]!;
        const entryB = entries[j]!;
        const filesA = new Set(entryA.changedFiles.map((f) => toPosixRelPath(f.path)));
        const filesB = new Set(entryB.changedFiles.map((f) => toPosixRelPath(f.path)));
        const overlappingFiles = [...filesA].filter((f) => filesB.has(f)).sort();

        const commitA = snapshotCommits.get(entryA.taskId);
        const commitB = snapshotCommits.get(entryB.taskId);

        if (mergeTreeSupported && commitA && commitB) {
          const mergeTreeRes = await runGitWithStdin(
            ['merge-tree', '--write-tree', commitA, commitB],
            repoRoot,
            Buffer.alloc(0),
            { timeoutMs },
          );
          const combinedOutput = `${mergeTreeRes.stdout}\n${mergeTreeRes.stderr}`;
          const unsupported =
            mergeTreeRes.code !== 0 &&
            mergeTreeRes.code !== 1 &&
            (/unknown option|usage:\s*git merge-tree|unrecognized/i.test(combinedOutput) ||
              mergeTreeRes.code === 129);

          if (unsupported) {
            mergeTreeSupported = false;
            overallMethod = 'file-overlap';
          } else {
            const hasConflict = mergeTreeRes.code !== 0;
            const parsed = hasConflict ? parseConflictFilesFromOutput(combinedOutput) : [];
            pairwiseConflicts.push({
              taskIdA: entryA.taskId,
              taskIdB: entryB.taskId,
              method: 'merge-tree',
              hasConflict,
              conflictFiles: hasConflict
                ? parsed.length > 0
                  ? parsed
                  : overlappingFiles
                : [],
              overlappingFiles,
            });
            continue;
          }
        } else if (!mergeTreeSupported) {
          overallMethod = 'file-overlap';
        }

        // Fallback: file-overlap matrix
        overallMethod = 'file-overlap';
        pairwiseConflicts.push({
          taskIdA: entryA.taskId,
          taskIdB: entryB.taskId,
          method: 'file-overlap',
          hasConflict: overlappingFiles.length > 0,
          conflictFiles: overlappingFiles,
          overlappingFiles,
        });
      }
    }

    // Recommend safest merge order: clean + zero conflicts + fewest overlaps + smallest blast radius first
    const conflictCount = new Map<string, number>();
    const overlapCount = new Map<string, number>();
    for (const pair of pairwiseConflicts) {
      if (pair.hasConflict) {
        conflictCount.set(pair.taskIdA, (conflictCount.get(pair.taskIdA) ?? 0) + 1);
        conflictCount.set(pair.taskIdB, (conflictCount.get(pair.taskIdB) ?? 0) + 1);
      }
      if (pair.overlappingFiles.length > 0) {
        overlapCount.set(
          pair.taskIdA,
          (overlapCount.get(pair.taskIdA) ?? 0) + pair.overlappingFiles.length,
        );
        overlapCount.set(
          pair.taskIdB,
          (overlapCount.get(pair.taskIdB) ?? 0) + pair.overlappingFiles.length,
        );
      }
    }

    const recommendedMergeOrder = [...entries]
      .sort((a, b) => {
        if (a.canApplyCleanly !== b.canApplyCleanly) return a.canApplyCleanly ? -1 : 1;
        if (Boolean(a.midOperation) !== Boolean(b.midOperation)) {
          return a.midOperation ? 1 : -1;
        }
        const cDiff = (conflictCount.get(a.taskId) ?? 0) - (conflictCount.get(b.taskId) ?? 0);
        if (cDiff !== 0) return cDiff;
        const oDiff = (overlapCount.get(a.taskId) ?? 0) - (overlapCount.get(b.taskId) ?? 0);
        if (oDiff !== 0) return oDiff;
        const sizeDiff = a.changedFiles.length - b.changedFiles.length;
        if (sizeDiff !== 0) return sizeDiff;
        return (createdAtMap.get(a.taskId) ?? 0) - (createdAtMap.get(b.taskId) ?? 0);
      })
      .map((e) => e.taskId);

    const cleanCount = entries.filter((e) => e.canApplyCleanly).length;
    const conflictingPairs = pairwiseConflicts.filter((p) => p.hasConflict).length;
    const summary = `Preflight (${overallMethod}): ${cleanCount}/${entries.length} worktree(s) apply cleanly onto main; ${conflictingPairs} conflicting pair(s). Recommended merge order: ${recommendedMergeOrder.join(' -> ')}.`;

    return {
      repoRoot,
      method: overallMethod,
      entries,
      pairwiseConflicts,
      recommendedMergeOrder,
      summary,
    };
  }

  async syncWorktree(options: {
    taskId: string;
    mode?: WorktreeSyncMode;
    targetRef?: string;
    leaveConflicts?: boolean;
    abortSync?: boolean;
  }): Promise<WorktreeSyncResult> {
    const timeoutMs = this.getGitTimeoutMs();
    const task = this.host.getTaskRecord(options.taskId);
    if (!task) {
      throw new Error(`Unknown taskId: ${options.taskId}`);
    }
    if (!task.worktree) {
      throw new Error(`Task ${options.taskId} does not have an associated Git worktree.`);
    }
    if (!existsSync(task.worktree.worktreePath)) {
      throw new Error(`Worktree directory does not exist: ${task.worktree.worktreePath}`);
    }

    this.assertWorktreeWriteLock(task.worktree.worktreePath, 'workspace-write');

    const wt = task.worktree;
    const mode: WorktreeSyncMode = options.mode ?? 'rebase';
    const leaveConflicts = Boolean(options.leaveConflicts);

    // Handle existing mid-operation state (from previous leaveConflicts=true)
    const midOp = await isWorktreeMidOperation(wt.worktreePath, timeoutMs);
    if (midOp) {
      if (options.abortSync) {
        if (midOp === 'rebase') {
          await runGit(['rebase', '--abort'], wt.worktreePath, { timeoutMs });
        } else {
          await runGit(['merge', '--abort'], wt.worktreePath, { timeoutMs });
        }
        const diffSummary = await inspectWorktreeDiff(wt.worktreePath, {
          baselineSha: wt.baselineSha ?? wt.baseSha,
          maxChars: 16000,
          timeoutMs,
        });
        this.host.updateWorktreeAcrossTasks(wt.worktreePath, (rec) => {
          rec.worktreeState = 'active';
          rec.diffSummary = diffSummary;
        });
        await this.host.saveTasks();
        return {
          ok: true,
          synced: false,
          aborted: true,
          taskId: task.taskId,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          mode,
          targetRef: options.targetRef ?? wt.baseBranch,
          conflictFiles: [],
          diffSummary,
          note: `Aborted unfinished ${midOp} in worktree and restored active state.`,
        };
      }

      const conflictFiles = await listConflictedFiles(wt.worktreePath, timeoutMs);
      return {
        ok: false,
        synced: false,
        taskId: task.taskId,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        mode,
        targetRef: options.targetRef ?? wt.baseBranch,
        conflict: true,
        leftConflicts: true,
        conflictFiles,
        error: `Worktree already has an unfinished ${midOp} in progress. Resolve conflicts and complete it, or call manage_worktree(action="sync", taskId="${task.taskId}", abortSync=true) to abort.`,
      };
    }

    // Resolve targetRef in main repo (default current branch / HEAD)
    let targetRef = options.targetRef?.trim();
    if (!targetRef) {
      const { stdout: currentBranch } = await runGit(
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        wt.repoRoot,
        { timeoutMs },
      );
      targetRef = currentBranch.trim() || 'HEAD';
    }

    let targetSha = '';
    try {
      const { stdout: resolvedSha } = await runGit(
        ['rev-parse', '--verify', `${targetRef}^{commit}`],
        wt.repoRoot,
        { timeoutMs },
      );
      targetSha = resolvedSha.trim();
    } catch (error) {
      throw new Error(
        `Invalid targetRef "${targetRef}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const previousBaseSha = wt.baseSha;
    const previousBaselineSha = wt.baselineSha ?? wt.baseSha;

    // Auto-commit any uncommitted worker changes so rebase/merge operates cleanly
    const { stdout: statusBefore } = await runGit(['status', '--porcelain'], wt.worktreePath, {
      timeoutMs,
    });
    if (statusBefore.trim().length > 0) {
      await runGit(['add', '-A'], wt.worktreePath, { timeoutMs });
      const { stdout: staged } = await runGit(
        ['diff', '--cached', '--name-only'],
        wt.worktreePath,
        { timeoutMs },
      );
      if (staged.trim().length > 0) {
        await runGit(
          [
            '-c',
            'user.name=Agent Commander',
            '-c',
            'user.email=agent-commander@local',
            'commit',
            '--no-verify',
            '-m',
            `agent-commander: pre-sync snapshot (${task.taskId})`,
          ],
          wt.worktreePath,
          { timeoutMs },
        );
      }
    }

    try {
      if (mode === 'rebase') {
        const rebaseArgs =
          previousBaselineSha !== previousBaseSha
            ? ['rebase', '--onto', targetSha, previousBaselineSha]
            : ['rebase', targetSha];
        await runGit(rebaseArgs, wt.worktreePath, { timeoutMs });
      } else {
        await runGit(
          [
            '-c',
            'user.name=Agent Commander',
            '-c',
            'user.email=agent-commander@local',
            'merge',
            '--no-edit',
            targetSha,
          ],
          wt.worktreePath,
          { timeoutMs },
        );
      }
    } catch (error) {
      const conflicted = await listConflictedFiles(wt.worktreePath, timeoutMs);
      const errMsg = error instanceof Error ? error.message : String(error);
      const parsed = parseConflictFilesFromOutput(errMsg);
      const conflictFiles = [...new Set([...conflicted, ...parsed])].sort();

      if (leaveConflicts) {
        this.host.updateWorktreeAcrossTasks(wt.worktreePath, (rec) => {
          rec.worktreeState = 'conflict';
        });
        await this.host.saveTasks();
        return {
          ok: false,
          synced: false,
          taskId: task.taskId,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          mode,
          targetRef,
          targetSha,
          previousBaseSha,
          conflict: true,
          leftConflicts: true,
          conflictFiles,
          note: `Conflicts left in worktree (${wt.worktreePath}) for resolution. Dispatch a worker with reuseFromTaskId="${task.taskId}"${
            task.sessionId ? ` or sessionId="${task.sessionId}"` : ''
          } to resolve conflicts, or call manage_worktree(action="sync", taskId="${task.taskId}", abortSync=true) to roll back.`,
          error: `Sync (${mode}) hit conflicts in ${conflictFiles.length} file(s): ${conflictFiles.join(', ')}`,
        };
      }

      // Default: atomic abort so worktree stays clean
      if (mode === 'rebase') {
        await runGit(['rebase', '--abort'], wt.worktreePath, { timeoutMs }).catch(() => undefined);
      } else {
        await runGit(['merge', '--abort'], wt.worktreePath, { timeoutMs }).catch(() => undefined);
      }
      return {
        ok: false,
        synced: false,
        taskId: task.taskId,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        mode,
        targetRef,
        targetSha,
        previousBaseSha,
        conflict: true,
        leftConflicts: false,
        conflictFiles,
        note: `Sync (${mode}) aborted cleanly; worktree left untouched at pre-sync state. Re-run with leaveConflicts=true if you want a worker to resolve conflicts in place.`,
        error: `Sync (${mode}) conflicted in ${conflictFiles.length} file(s): ${conflictFiles.join(', ')}`,
      };
    }

    // Sync succeeded: update baseSha/baselineSha, refresh diffSummary, restore active state
    const diffSummary = await inspectWorktreeDiff(wt.worktreePath, {
      baselineSha: targetSha,
      maxChars: 16000,
      timeoutMs,
    });

    this.host.updateWorktreeAcrossTasks(wt.worktreePath, (rec) => {
      if (rec.worktree) {
        rec.worktree.baseSha = targetSha;
        rec.worktree.baselineSha = targetSha;
        rec.worktree.baseBranch = targetRef;
      }
      rec.worktreeState = 'active';
      rec.diffSummary = diffSummary;
    });
    await this.host.saveTasks();

    return {
      ok: true,
      synced: true,
      taskId: task.taskId,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      mode,
      targetRef,
      targetSha,
      previousBaseSha,
      conflict: false,
      conflictFiles: [],
      diffSummary,
      note: `Synced worktree ${wt.branch} onto ${targetRef} (${targetSha.slice(0, 8)}) via ${mode}.`,
    };
  }

  async pruneWorktrees(options: {
    dryRun?: boolean;
    maxAgeHours?: number;
    includeDirty?: boolean;
    repoRoot?: string;
    cwd?: string;
  }): Promise<WorktreePruneResult> {
    const timeoutMs = this.getGitTimeoutMs();
    const dryRun = Boolean(options.dryRun);
    const maxAgeHours = options.maxAgeHours ?? this.getAutoPruneHours();
    const maxAgeMs = Math.max(0, maxAgeHours) * 3600_000;
    const includeDirty = Boolean(options.includeDirty);

    const listed = await this.listWorktrees({
      repoRoot: options.repoRoot,
      cwd: options.cwd,
    });

    const removed: WorktreePruneItem[] = [];
    const skipped: WorktreePruneItem[] = [];
    const affectedRepos = new Set<string>();
    const prunedBranches: string[] = [];

    for (const item of listed) {
      if (item.repoRoot) affectedRepos.add(item.repoRoot);

      const basePruneItem: WorktreePruneItem = {
        worktreePath: item.worktreePath,
        repoRoot: item.repoRoot,
        ...(item.branch ? { branch: item.branch } : {}),
        taskIds: [...item.taskIds],
        isOrphan: item.isOrphan,
        hasUnmergedChanges: item.hasUnmergedChanges,
        ageMs: item.ageMs,
      };

      // Skip already cleaned-up historical records whose directory is gone
      if (!item.existsOnDisk && (item.state === 'merged' || item.state === 'discarded')) {
        continue;
      }

      // Never prune worktrees currently in use by any active task
      if (item.activeWriterTaskId || item.activeReaderTaskIds.length > 0) {
        skipped.push({ ...basePruneItem, reason: 'in_use_by_active_task' });
        continue;
      }

      // Protect worktrees with unmerged changes unless force/includeDirty is set
      if (item.hasUnmergedChanges && !includeDirty) {
        skipped.push({ ...basePruneItem, reason: 'has_unmerged_changes' });
        continue;
      }

      // Check age threshold for existing active/orphan worktrees
      const isAlreadyClosedState =
        !item.existsOnDisk || item.state === 'merged' || item.state === 'discarded';
      if (!isAlreadyClosedState && maxAgeMs > 0 && item.ageMs < maxAgeMs) {
        skipped.push({ ...basePruneItem, reason: 'not_stale' });
        continue;
      }

      const reason = !item.existsOnDisk
        ? 'missing_on_disk'
        : item.isOrphan
          ? 'orphan'
          : item.hasUnmergedChanges
            ? 'forced_dirty'
            : 'stale_clean';

      if (!dryRun) {
        if (item.repoRoot && existsSync(item.repoRoot)) {
          const matchedTask = item.taskIds
            .map((id) => this.host.getTaskRecord(id))
            .find((t) => t?.worktree);
          const wtInfo: WorktreeInfo = matchedTask?.worktree ?? {
            repoRoot: item.repoRoot,
            worktreePath: item.worktreePath,
            branch: item.branch ?? '',
            baseSha: item.baseSha ?? '',
            baseBranch: item.baseBranch ?? 'HEAD',
            baseDirty: false,
            customBranch: item.branch ? !isTemporaryCommanderBranch(item.branch) : false,
          };
          await removeWorktree(wtInfo, { timeoutMs });
        } else if (
          item.existsOnDisk &&
          isPathInsideRoot(item.worktreePath, this.host.worktreeBaseDir)
        ) {
          await rm(item.worktreePath, { recursive: true, force: true }).catch(() => undefined);
        }

        if (!item.isOrphan) {
          this.host.updateWorktreeAcrossTasks(item.worktreePath, (rec) => {
            if (rec.worktreeState !== 'merged') {
              rec.worktreeState = 'discarded';
            }
          });
        }
      }

      removed.push({ ...basePruneItem, reason });
    }

    // Prune stale git worktree refs and orphaned agent-commander/* branches
    const activeBranches = new Set<string>();
    for (const task of this.host.listTaskRecords()) {
      if (
        task.worktree?.branch &&
        (task.worktreeState === 'active' || task.worktreeState === 'conflict') &&
        existsSync(task.worktree.worktreePath)
      ) {
        activeBranches.add(task.worktree.branch);
      }
    }

    const filterRepo = await this.resolveRepoFilter({
      repoRoot: options.repoRoot,
      cwd: options.cwd,
    });
    if (filterRepo) affectedRepos.add(filterRepo);

    for (const repoRoot of affectedRepos) {
      if (!existsSync(repoRoot)) continue;
      if (!dryRun) {
        await runGit(['worktree', 'prune'], repoRoot, { timeoutMs }).catch(() => undefined);
      }

      const registered = await listGitWorktreesForRepo(repoRoot, timeoutMs);
      const checkedOutBranches = new Set(
        registered.map((w) => w.branch).filter((b): b is string => Boolean(b)),
      );

      try {
        const { stdout: branchesRaw } = await runGit(
          ['for-each-ref', '--format=%(refname:short)', `refs/heads/${COMMANDER_BRANCH_PREFIX}`],
          repoRoot,
          { timeoutMs },
        );
        const candidates = branchesRaw
          .split(/\r?\n/)
          .map((b) => b.trim())
          .filter((b) => isTemporaryCommanderBranch(b));

        for (const branch of candidates) {
          if (checkedOutBranches.has(branch) || activeBranches.has(branch)) continue;
          if (!includeDirty) {
            // Only auto-prune dangling branch if it has no unmerged commits ahead of HEAD
            try {
              const { stdout: aheadOut } = await runGit(
                ['rev-list', '--count', `HEAD..${branch}`],
                repoRoot,
                { timeoutMs },
              );
              const ahead = Number.parseInt(aheadOut.trim(), 10) || 0;
              if (ahead > 0) continue;
            } catch {
              continue;
            }
          }
          if (!dryRun) {
            await runGit(['branch', '-D', branch], repoRoot, { timeoutMs }).catch(() => undefined);
          }
          prunedBranches.push(branch);
        }
      } catch {
        // Ignore branch listing errors
      }
    }

    if (!dryRun && removed.length > 0) {
      await this.host.saveTasks();
    }

    const note = dryRun
      ? `Dry run: would remove ${removed.length} worktree(s), prune ${prunedBranches.length} temporary branch(es), and skip ${skipped.length} worktree(s).`
      : `Pruned ${removed.length} worktree(s) and ${prunedBranches.length} temporary branch(es); skipped ${skipped.length} worktree(s).`;

    return {
      dryRun,
      maxAgeHours,
      includeDirty,
      removed,
      skipped,
      prunedBranches,
      note,
    };
  }
}
