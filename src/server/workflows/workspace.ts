import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFileEntry, WorktreeInfo } from '../../shared/types.js';
import {
  detectGitContext,
  inspectWorktreeDiff,
  removeWorktree,
} from '../git/worktree.js';

const execFileAsync = promisify(execFile);

const GIT_IDENTITY_ARGS = [
  '-c',
  'user.name=Agent Commander',
  '-c',
  'user.email=agent-commander@local',
];

const AGENT_BRANCH_PREFIX = 'agent-commander/';
const MAX_VERIFY_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;

export interface WorktreeSnapshot {
  sha: string;
  hadChanges: boolean;
}

export interface IntegrateWorktreeResult {
  ok: boolean;
  worktree?: WorktreeInfo;
  conflict?: boolean;
  conflictNodeId?: string;
  conflictFiles: string[];
  mergedNodeIds: string[];
  error?: string;
}

export interface VerifyCommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
  timedOut?: boolean;
}

export interface ConflictOverlapEntry {
  file: string;
  nodeIds: string[];
}

export interface ConflictMatrixResult {
  hasOverlap: boolean;
  hasConflict: boolean;
  overlaps: ConflictOverlapEntry[];
  conflictFiles: string[];
  checkedNodeIds: string[];
  trialMergedNodeIds: string[];
  error?: string;
}

export interface BuildConflictMatrixOptions {
  runTrialMerge?: boolean;
}

export interface AtomicStagingMergeOptions {
  repoRoot: string;
  workflowId: string;
  branches: Array<{ nodeId: string; worktree: WorktreeInfo }>;
  worktreeBaseDir: string;
  strategy?: 'apply' | 'merge_commit';
  dryRun?: boolean;
  verifyCommand?: string;
  verifyTimeoutMs?: number;
  keepStagingOnConflict?: boolean;
}

export interface AtomicStagingMergeResult {
  ok: boolean;
  dryRun: boolean;
  merged: boolean;
  conflict?: boolean;
  changedFiles: ChangedFileEntry[];
  conflictMatrix: ConflictMatrixResult;
  verifyPassed?: boolean;
  verifyExitCode?: number;
  verifyOutput?: string;
  stagingWorktree?: WorktreeInfo;
  note?: string;
  error?: string;
}

export interface OrphanWorktreeEntry {
  worktreePath: string;
  repoHash: string;
  id: string;
  branch?: string;
  repoRoot?: string;
}

export interface PruneOrphanWorktreesResult {
  removedDirs: string[];
  removedBranches: string[];
  errors: string[];
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface PatchCheckResult {
  ok: boolean;
  conflict: boolean;
  conflictFiles: string[];
  stdout: string;
  stderr: string;
}

function toText(value: string | Buffer | undefined | null): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 40 * 1024 * 1024,
    encoding: 'utf8',
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

async function runGitSafe(args: string[], cwd: string): Promise<GitResult> {
  try {
    const result = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      maxBuffer: 40 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error) {
    const err = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    const stdout = toText(err.stdout as string | Buffer | undefined);
    const stderr =
      toText(err.stderr as string | Buffer | undefined) ||
      (typeof err.message === 'string' ? err.message : String(error));
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout,
      stderr,
    };
  }
}

async function runGitBuffer(args: string[], cwd: string): Promise<Buffer> {
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 80 * 1024 * 1024,
    encoding: 'buffer',
  });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}

async function runGitWithStdin(
  args: string[],
  cwd: string,
  stdinData: Buffer,
): Promise<GitResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(Buffer.from(chunk)));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdinData);
  });
}

function computeRepoHash(repoRoot: string): string {
  const normalizedRoot = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot;
  return createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 12);
}

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const clean = value.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

async function readUnmergedFiles(worktreePath: string): Promise<string[]> {
  const result = await runGitSafe(['diff', '--name-only', '--diff-filter=U'], worktreePath);
  if (result.code !== 0) return [];
  const files: string[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    files.push(unquoteGitPath(line));
  }
  return dedupeStrings(files);
}

function parseApplyConflictFiles(output: string): string[] {
  const files: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const conflictMatch = /Applied patch to '(.+?)' with conflicts\./.exec(line);
    if (conflictMatch?.[1]) {
      files.push(conflictMatch[1]);
      continue;
    }
    const patchFailed = /^error: patch failed: (.+?):\d+/.exec(line);
    if (patchFailed?.[1]) {
      files.push(patchFailed[1]);
      continue;
    }
    const applyError =
      /^error: (.+?): (?:patch does not apply|does not match index|does not exist in index|already exists in working directory|cannot read the current contents)/.exec(
        line,
      );
    if (applyError?.[1]) {
      files.push(unquoteGitPath(applyError[1]));
    }
  }
  return dedupeStrings(files);
}

function applyOutputIndicatesConflict(output: string): boolean {
  return /Applied patch to '.+?' with conflicts\./.test(output);
}

async function checkPatchAgainstRepo(
  repoRoot: string,
  patch: Buffer,
): Promise<PatchCheckResult> {
  const result = await runGitWithStdin(['apply', '--check', '--3way', '-'], repoRoot, patch);
  const output = `${result.stdout}\n${result.stderr}`;
  const conflictFiles = parseApplyConflictFiles(output);
  const conflict =
    applyOutputIndicatesConflict(output) ||
    (result.code !== 0 && conflictFiles.length > 0);
  return {
    ok: result.code === 0 && !conflict,
    conflict,
    conflictFiles,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

async function cleanupWorktree(info: WorktreeInfo): Promise<void> {
  await removeWorktree(info);
  if (existsSync(info.worktreePath)) {
    await rm(info.worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await runGitSafe(['worktree', 'prune'], info.repoRoot);
  }
  await runGitSafe(['branch', '-D', info.branch], info.repoRoot);
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  const result = await runGitSafe(
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    repoRoot,
  );
  return result.code === 0;
}

async function discoverRepoRootFromGitFile(
  worktreePath: string,
): Promise<string | undefined> {
  try {
    const content = await readFile(path.join(worktreePath, '.git'), 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
    const rawGitDir = match?.[1]?.trim();
    if (!rawGitDir) return undefined;
    const gitDir = path.resolve(worktreePath, rawGitDir);
    const parts = path.normalize(gitDir).split(path.sep);
    const worktreesIdx = parts.lastIndexOf('worktrees');
    if (worktreesIdx < 1 || worktreesIdx !== parts.length - 2) {
      return undefined;
    }
    const commonDir = parts.slice(0, worktreesIdx).join(path.sep) || path.sep;
    const candidate =
      path.basename(commonDir).toLowerCase() === '.git'
        ? path.dirname(commonDir)
        : commonDir;
    return existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

async function buildOrphanEntry(
  worktreePath: string,
  repoHash: string,
  id: string,
  repoRoots?: string[],
): Promise<OrphanWorktreeEntry> {
  const branchName = `${AGENT_BRANCH_PREFIX}${id}`;
  let repoRoot = await discoverRepoRootFromGitFile(worktreePath);
  let branch: string | undefined;

  if (repoRoot) {
    if (await branchExists(repoRoot, branchName)) {
      branch = branchName;
    }
  } else {
    for (const candidateRoot of repoRoots ?? []) {
      if (!candidateRoot) continue;
      if (await branchExists(candidateRoot, branchName)) {
        repoRoot = candidateRoot;
        branch = branchName;
        break;
      }
    }
    if (!repoRoot) {
      for (const candidateRoot of repoRoots ?? []) {
        if (candidateRoot && existsSync(candidateRoot)) {
          repoRoot = candidateRoot;
          break;
        }
      }
    }
  }

  return {
    worktreePath,
    repoHash,
    id,
    ...(branch ? { branch } : {}),
    ...(repoRoot ? { repoRoot } : {}),
  };
}

export async function snapshotWorktree(
  info: WorktreeInfo,
  message?: string,
): Promise<WorktreeSnapshot> {
  if (!existsSync(info.worktreePath)) {
    throw new Error(`Worktree directory does not exist: ${info.worktreePath}`);
  }

  const { stdout: statusOut } = await runGit(['status', '--porcelain'], info.worktreePath);
  const dirty = statusOut.trim().length > 0;
  let committed = false;

  if (dirty) {
    await runGit(['add', '-A'], info.worktreePath);
    const commitMessage =
      message && message.trim().length > 0
        ? message
        : `agent-commander: snapshot ${path.basename(info.worktreePath)}`;
    await runGit(
      [...GIT_IDENTITY_ARGS, 'commit', '--no-verify', '-m', commitMessage],
      info.worktreePath,
    );
    committed = true;
  }

  const { stdout: headOut } = await runGit(['rev-parse', 'HEAD'], info.worktreePath);
  const sha = headOut.trim();
  const ahead = info.baseSha.length > 0 && sha !== info.baseSha;
  return { sha, hadChanges: committed || ahead };
}

export async function createInheritedWorktree(
  parentWorktree: WorktreeInfo,
  newId: string,
  worktreeBaseDir: string,
): Promise<WorktreeInfo> {
  const snapshot = await snapshotWorktree(
    parentWorktree,
    `agent-commander: snapshot parent before ${newId}`,
  );

  const ctx = await detectGitContext(parentWorktree.repoRoot);
  if (!ctx.isGitRepo || !ctx.repoRoot) {
    throw new Error(
      ctx.reason ??
        `Cannot create inherited worktree for ${parentWorktree.repoRoot}: not a git repository`,
    );
  }

  const worktreePath = path.join(worktreeBaseDir, computeRepoHash(ctx.repoRoot), newId);
  const branch = `${AGENT_BRANCH_PREFIX}${newId}`;
  await mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(['worktree', 'add', '-b', branch, worktreePath, snapshot.sha], ctx.repoRoot);

  return {
    repoRoot: parentWorktree.repoRoot,
    worktreePath,
    branch,
    baseSha: snapshot.sha,
    baseBranch: parentWorktree.baseBranch,
    baseDirty: parentWorktree.baseDirty,
  };
}

export async function createIntegratedWorktree(
  repoRoot: string,
  upstreamWorktrees: Array<{ nodeId: string; worktree: WorktreeInfo }>,
  integrationId: string,
  worktreeBaseDir: string,
  options?: { keepOnConflict?: boolean },
): Promise<IntegrateWorktreeResult> {
  const keepOnConflict = options?.keepOnConflict === true;
  const mergedNodeIds: string[] = [];
  let integrationWorktree: WorktreeInfo | undefined;

  try {
    for (const upstream of upstreamWorktrees) {
      await snapshotWorktree(
        upstream.worktree,
        `agent-commander: snapshot ${upstream.nodeId} before integrate ${integrationId}`,
      );
    }

    const ctx = await detectGitContext(repoRoot);
    if (!ctx.isGitRepo || !ctx.repoRoot || !ctx.baseSha) {
      return {
        ok: false,
        conflict: false,
        conflictFiles: [],
        mergedNodeIds,
        error: ctx.reason ?? `Cannot create integrated worktree for ${repoRoot}`,
      };
    }

    const repoRootResolved = ctx.repoRoot;
    const worktreePath = path.join(
      worktreeBaseDir,
      computeRepoHash(repoRootResolved),
      integrationId,
    );
    const branch = `${AGENT_BRANCH_PREFIX}${integrationId}`;
    await mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(['worktree', 'add', '-b', branch, worktreePath, ctx.baseSha], repoRootResolved);

    integrationWorktree = {
      repoRoot: repoRootResolved,
      worktreePath,
      branch,
      baseSha: ctx.baseSha,
      baseBranch: ctx.baseBranch ?? 'HEAD',
      baseDirty: ctx.baseDirty ?? false,
    };

    for (const upstream of upstreamWorktrees) {
      const mergeResult = await runGitSafe(
        [...GIT_IDENTITY_ARGS, 'merge', '--no-ff', '--no-edit', upstream.worktree.branch],
        worktreePath,
      );
      if (mergeResult.code === 0) {
        const { stdout: headOut } = await runGit(['rev-parse', 'HEAD'], worktreePath);
        integrationWorktree.baseSha = headOut.trim();
        mergedNodeIds.push(upstream.nodeId);
        continue;
      }

      const conflictFiles = await readUnmergedFiles(worktreePath);
      const mergeOutput = `${mergeResult.stdout}\n${mergeResult.stderr}`;
      const conflict =
        conflictFiles.length > 0 ||
        /CONFLICT|Automatic merge failed/i.test(mergeOutput);
      await runGitSafe(['merge', '--abort'], worktreePath);

      const detail = mergeResult.stderr.trim() || mergeResult.stdout.trim();
      const errorText = conflict
        ? `Merge conflict integrating node ${upstream.nodeId} (${upstream.worktree.branch})${
            conflictFiles.length > 0 ? `: ${conflictFiles.join(', ')}` : ''
          }${detail ? `\n${detail}` : ''}`
        : `Failed to merge node ${upstream.nodeId} (${upstream.worktree.branch}): ${
            detail || 'unknown git merge error'
          }`;

      if (keepOnConflict) {
        return {
          ok: false,
          worktree: integrationWorktree,
          conflict,
          conflictNodeId: upstream.nodeId,
          conflictFiles,
          mergedNodeIds,
          error: errorText,
        };
      }

      await cleanupWorktree(integrationWorktree).catch(() => undefined);
      integrationWorktree = undefined;
      return {
        ok: false,
        conflict,
        conflictNodeId: upstream.nodeId,
        conflictFiles,
        mergedNodeIds,
        error: errorText,
      };
    }

    return {
      ok: true,
      worktree: integrationWorktree,
      conflict: false,
      conflictFiles: [],
      mergedNodeIds,
    };
  } catch (error) {
    if (integrationWorktree && !keepOnConflict) {
      await cleanupWorktree(integrationWorktree).catch(() => undefined);
      integrationWorktree = undefined;
    }
    return {
      ok: false,
      ...(integrationWorktree ? { worktree: integrationWorktree } : {}),
      conflict: false,
      conflictFiles: [],
      mergedNodeIds,
      error: errorMessage(error),
    };
  }
}

export async function resetWorktreeClean(info: WorktreeInfo, targetSha?: string): Promise<void> {
  await runGitSafe(['merge', '--abort'], info.worktreePath);
  const target = targetSha && targetSha.trim().length > 0 ? targetSha : info.baseSha;
  await runGit(['reset', '--hard', target], info.worktreePath);
  await runGit(['clean', '-fd'], info.worktreePath);
}

export async function runVerifyCommand(
  cwd: string,
  command: string,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
): Promise<VerifyCommandResult> {
  return await new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let capturedBytes = 0;
    let timedOut = false;
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let failsafeHandle: NodeJS.Timeout | undefined;

    const appendChunk = (target: Buffer[], chunk: Buffer): void => {
      if (capturedBytes >= MAX_VERIFY_OUTPUT_BYTES) return;
      const remaining = MAX_VERIFY_OUTPUT_BYTES - capturedBytes;
      if (chunk.length <= remaining) {
        target.push(Buffer.from(chunk));
        capturedBytes += chunk.length;
      } else {
        target.push(Buffer.from(chunk.subarray(0, remaining)));
        capturedBytes = MAX_VERIFY_OUTPUT_BYTES;
      }
    };

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (failsafeHandle) clearTimeout(failsafeHandle);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const resolvedExitCode = timedOut ? 124 : exitCode;
      resolve({
        ok: !timedOut && resolvedExitCode === 0,
        exitCode: resolvedExitCode,
        stdout,
        stderr,
        output: `${stdout}${stderr}`,
        ...(timedOut ? { timedOut: true } : {}),
      });
    };

    const terminateChildTree = (child: ReturnType<typeof spawn>): void => {
      if (process.platform === 'win32' && child.pid) {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {
            try {
              child.kill();
            } catch {
              // Ignore kill failures; the failsafe timer resolves the promise.
            }
          });
          killer.on('close', (code) => {
            if (code !== 0) {
              try {
                child.kill();
              } catch {
                // Ignore kill failures; the failsafe timer resolves the promise.
              }
            }
          });
        } catch {
          try {
            child.kill();
          } catch {
            // Ignore kill failures; the failsafe timer resolves the promise.
          }
        }
      } else {
        try {
          if (child.pid) {
            process.kill(-child.pid, 'SIGKILL');
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore kill failures; the failsafe timer resolves the promise.
          }
        }
      }
    };

    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      appendChunk(stdoutChunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      appendChunk(stderrChunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on('error', (error) => {
      appendChunk(stderrChunks, Buffer.from(String(error)));
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });

    timeoutHandle = setTimeout(() => {
      timedOut = true;
      terminateChildTree(child);
      failsafeHandle = setTimeout(() => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // Ignore stream teardown failures.
        }
        finish(124);
      }, 3000);
    }, Math.max(1, timeoutMs));
  });
}

export async function buildConflictMatrix(
  repoRoot: string,
  branches: Array<{ nodeId: string; worktree: WorktreeInfo }>,
  worktreeBaseDir: string,
  options?: BuildConflictMatrixOptions,
): Promise<ConflictMatrixResult> {
  const runTrialMerge = options?.runTrialMerge !== false;
  const checkedNodeIds: string[] = [];
  const trialMergedNodeIds: string[] = [];
  const fileToNodes = new Map<string, string[]>();
  const errors: string[] = [];

  for (const branch of branches) {
    checkedNodeIds.push(branch.nodeId);
    try {
      const diff = await inspectWorktreeDiff(branch.worktree.worktreePath, {
        baseSha: branch.worktree.baseSha,
        maxChars: 2000,
      });
      for (const changed of diff.changedFiles) {
        const existing = fileToNodes.get(changed.path);
        if (existing) {
          if (!existing.includes(branch.nodeId)) existing.push(branch.nodeId);
        } else {
          fileToNodes.set(changed.path, [branch.nodeId]);
        }
      }
    } catch (error) {
      errors.push(`Failed to inspect worktree for node ${branch.nodeId}: ${errorMessage(error)}`);
    }
  }

  const overlaps: ConflictOverlapEntry[] = [];
  for (const [file, nodeIds] of [...fileToNodes.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (nodeIds.length >= 2) {
      overlaps.push({ file, nodeIds: [...nodeIds] });
    }
  }

  const conflictFileSet = new Set<string>();
  let hasConflict = false;
  const addConflictFiles = (files: string[]): void => {
    for (const file of dedupeStrings(files)) {
      conflictFileSet.add(file);
    }
  };

  if (runTrialMerge && branches.length >= 1 && errors.length === 0) {
    let trialWorktree: WorktreeInfo | undefined;
    try {
      for (const branch of branches) {
        await snapshotWorktree(
          branch.worktree,
          `agent-commander: snapshot ${branch.nodeId} before conflict matrix`,
        );
      }

      const ctx = await detectGitContext(repoRoot);
      if (!ctx.isGitRepo || !ctx.repoRoot || !ctx.baseSha) {
        errors.push(ctx.reason ?? `Cannot run trial merge in ${repoRoot}`);
      } else {
        const repoRootResolved = ctx.repoRoot;
        // Trial merge starts from the upstream base so branch-vs-branch conflicts
        // are isolated from main-workspace drift; the patch check below detects
        // conflicts against the current main workspace.
        const trialBaseSha =
          branches.find((branch) => branch.worktree.baseSha.trim().length > 0)?.worktree
            .baseSha ?? ctx.baseSha;
        const trialId = `trial-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const trialPath = path.join(
          worktreeBaseDir,
          computeRepoHash(repoRootResolved),
          trialId,
        );
        const trialBranch = `${AGENT_BRANCH_PREFIX}${trialId}`;
        await mkdir(path.dirname(trialPath), { recursive: true });
        const addResult = await runGitSafe(
          ['worktree', 'add', '-b', trialBranch, trialPath, trialBaseSha],
          repoRootResolved,
        );
        if (addResult.code !== 0) {
          errors.push(
            `Failed to create trial worktree: ${(addResult.stderr || addResult.stdout).trim()}`,
          );
        } else {
          trialWorktree = {
            repoRoot: repoRootResolved,
            worktreePath: trialPath,
            branch: trialBranch,
            baseSha: trialBaseSha,
            baseBranch: ctx.baseBranch ?? 'HEAD',
            baseDirty: ctx.baseDirty ?? false,
          };

          let mergeFailed = false;
          for (const branch of branches) {
            const mergeResult = await runGitSafe(
              [...GIT_IDENTITY_ARGS, 'merge', '--no-ff', '--no-edit', branch.worktree.branch],
              trialPath,
            );
            if (mergeResult.code === 0) {
              trialMergedNodeIds.push(branch.nodeId);
              continue;
            }
            const conflictFiles = await readUnmergedFiles(trialPath);
            const mergeOutput = `${mergeResult.stdout}\n${mergeResult.stderr}`;
            const isConflict =
              conflictFiles.length > 0 ||
              /CONFLICT|Automatic merge failed/i.test(mergeOutput);
            if (isConflict) {
              hasConflict = true;
              addConflictFiles(conflictFiles);
            } else {
              errors.push(
                `Trial merge failed for node ${branch.nodeId} (${branch.worktree.branch}): ${
                  (mergeResult.stderr || mergeResult.stdout).trim()
                }`,
              );
            }
            await runGitSafe(['merge', '--abort'], trialPath);
            mergeFailed = true;
            break;
          }

          if (!mergeFailed && !hasConflict && errors.length === 0) {
            const patch = await runGitBuffer(
              ['diff', '--binary', trialWorktree.baseSha, 'HEAD'],
              trialPath,
            );
            if (patch.length > 0) {
              const check = await checkPatchAgainstRepo(repoRootResolved, patch);
              if (!check.ok) {
                if (check.conflict) {
                  hasConflict = true;
                  addConflictFiles(check.conflictFiles);
                } else {
                  errors.push(
                    `Patch check against main workspace failed: ${(
                      check.stderr || check.stdout
                    ).trim()}`,
                  );
                }
              }
            }
          }
        }
      }
    } catch (error) {
      errors.push(errorMessage(error));
    } finally {
      if (trialWorktree) {
        await cleanupWorktree(trialWorktree).catch(() => undefined);
      }
    }
  }

  return {
    hasOverlap: overlaps.length > 0,
    hasConflict,
    overlaps,
    conflictFiles: [...conflictFileSet],
    checkedNodeIds,
    trialMergedNodeIds,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}

export async function atomicStagingMerge(
  options: AtomicStagingMergeOptions,
): Promise<AtomicStagingMergeResult> {
  const dryRun = options.dryRun === true;
  const strategy = options.strategy ?? 'apply';
  const keepStagingOnConflict = options.keepStagingOnConflict === true;

  const conflictMatrix = await buildConflictMatrix(
    options.repoRoot,
    options.branches,
    options.worktreeBaseDir,
    { runTrialMerge: true },
  );

  if (dryRun) {
    const failed = conflictMatrix.hasConflict || Boolean(conflictMatrix.error);
    return {
      ok: !failed,
      dryRun: true,
      merged: false,
      conflict: conflictMatrix.hasConflict,
      changedFiles: [],
      conflictMatrix,
      ...(failed
        ? {
            error:
              conflictMatrix.error ??
              `Dry run detected conflicts: ${
                conflictMatrix.conflictFiles.join(', ') || 'unknown files'
              }`,
          }
        : { note: 'Dry run completed; main workspace was not modified.' }),
    };
  }

  if (conflictMatrix.error) {
    return {
      ok: false,
      dryRun: false,
      merged: false,
      conflict: conflictMatrix.hasConflict,
      changedFiles: [],
      conflictMatrix,
      error: conflictMatrix.error,
    };
  }

  const markConflict = (files: string[]): void => {
    conflictMatrix.hasConflict = true;
    const existing = new Set(conflictMatrix.conflictFiles);
    for (const file of dedupeStrings(files)) {
      if (!existing.has(file)) {
        existing.add(file);
        conflictMatrix.conflictFiles.push(file);
      }
    }
  };

  try {
    for (const branch of options.branches) {
      await snapshotWorktree(
        branch.worktree,
        `agent-commander: snapshot ${branch.nodeId} before staging merge ${options.workflowId}`,
      );
    }
  } catch (error) {
    return {
      ok: false,
      dryRun: false,
      merged: false,
      conflictMatrix,
      changedFiles: [],
      error: `Failed to snapshot upstream worktree: ${errorMessage(error)}`,
    };
  }

  let ctx;
  try {
    ctx = await detectGitContext(options.repoRoot);
  } catch (error) {
    return {
      ok: false,
      dryRun: false,
      merged: false,
      conflictMatrix,
      changedFiles: [],
      error: `Failed to detect git context for ${options.repoRoot}: ${errorMessage(error)}`,
    };
  }
  if (!ctx.isGitRepo || !ctx.repoRoot || !ctx.baseSha) {
    return {
      ok: false,
      dryRun: false,
      merged: false,
      conflictMatrix,
      changedFiles: [],
      error: ctx.reason ?? `Cannot stage merge for ${options.repoRoot}`,
    };
  }

  const repoRoot = ctx.repoRoot;
  const stagingBaseSha = ctx.baseSha;
  const conflictsWithMainWorkspace =
    conflictMatrix.hasConflict &&
    conflictMatrix.trialMergedNodeIds.length === options.branches.length;
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  const stagingId = `wf-stage-${options.workflowId}-${randomSuffix}`;
  const stagingPath = path.join(options.worktreeBaseDir, computeRepoHash(repoRoot), stagingId);
  const stagingBranch = `${AGENT_BRANCH_PREFIX}${stagingId}`;
  await mkdir(path.dirname(stagingPath), { recursive: true });
  const addResult = await runGitSafe(
    ['worktree', 'add', '-b', stagingBranch, stagingPath, stagingBaseSha],
    repoRoot,
  );
  if (addResult.code !== 0) {
    return {
      ok: false,
      dryRun: false,
      merged: false,
      conflictMatrix,
      changedFiles: [],
      error: `Failed to create staging worktree: ${(
        addResult.stderr || addResult.stdout
      ).trim()}`,
    };
  }

  const staging: WorktreeInfo = {
    repoRoot,
    worktreePath: stagingPath,
    branch: stagingBranch,
    baseSha: stagingBaseSha,
    baseBranch: ctx.baseBranch ?? 'HEAD',
    baseDirty: ctx.baseDirty ?? false,
  };

  for (const branch of options.branches) {
    const mergeResult = await runGitSafe(
      [...GIT_IDENTITY_ARGS, 'merge', '--no-ff', '--no-edit', branch.worktree.branch],
      stagingPath,
    );
    if (mergeResult.code === 0) continue;

    const conflictFiles = await readUnmergedFiles(stagingPath);
    const mergeOutput = `${mergeResult.stdout}\n${mergeResult.stderr}`;
    const isConflict =
      conflictFiles.length > 0 || /CONFLICT|Automatic merge failed/i.test(mergeOutput);
    if (isConflict) markConflict(conflictFiles);
    await runGitSafe(['merge', '--abort'], stagingPath);

    const detail = mergeResult.stderr.trim() || mergeResult.stdout.trim();
    const errorText = isConflict
      ? `Merge conflict while staging node ${branch.nodeId} (${branch.worktree.branch})${
          conflictFiles.length > 0 ? `: ${conflictFiles.join(', ')}` : ''
        }${detail ? `\n${detail}` : ''}`
      : `Failed to merge node ${branch.nodeId} (${branch.worktree.branch}) into staging worktree: ${
          detail || 'unknown git merge error'
        }`;

    if (keepStagingOnConflict || (isConflict && conflictsWithMainWorkspace)) {
      return {
        ok: false,
        dryRun: false,
        merged: false,
        conflict: isConflict,
        changedFiles: [],
        conflictMatrix,
        stagingWorktree: staging,
        error: errorText,
      };
    }

    await cleanupWorktree(staging).catch(() => undefined);
    return {
      ok: false,
      dryRun: false,
      merged: false,
      conflict: isConflict,
      changedFiles: [],
      conflictMatrix,
      error: errorText,
    };
  }

  let changedFiles: ChangedFileEntry[] = [];
  try {
    const stagedDiff = await inspectWorktreeDiff(stagingPath, {
      baseSha: stagingBaseSha,
      maxChars: 2000,
    });
    changedFiles = stagedDiff.changedFiles;
  } catch {
    // Diff metadata is best-effort; landing still proceeds based on the git patch.
  }

  let verifyPassed: boolean | undefined;
  let verifyExitCode: number | undefined;
  let verifyOutput: string | undefined;
  if (options.verifyCommand && options.verifyCommand.trim().length > 0) {
    const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    const verify = await runVerifyCommand(stagingPath, options.verifyCommand, verifyTimeoutMs);
    verifyPassed = verify.ok;
    verifyExitCode = verify.exitCode;
    verifyOutput = verify.output;
    if (!verify.ok) {
      return {
        ok: false,
        dryRun: false,
        merged: false,
        conflict: false,
        changedFiles,
        conflictMatrix,
        verifyPassed: false,
        verifyExitCode: verify.exitCode,
        verifyOutput: verify.output,
        stagingWorktree: staging,
        error: verify.timedOut
          ? `Verification command timed out after ${verifyTimeoutMs}ms; main workspace left untouched and staging worktree preserved at ${stagingPath}.`
          : `Verification command failed with exit code ${verify.exitCode}; main workspace left untouched and staging worktree preserved at ${stagingPath}.`,
      };
    }
  }

  const verifyFields =
    verifyPassed !== undefined
      ? { verifyPassed, verifyExitCode: verifyExitCode ?? 0, verifyOutput: verifyOutput ?? '' }
      : {};

  if (strategy === 'merge_commit') {
    const mergeResult = await runGitSafe(
      [
        ...GIT_IDENTITY_ARGS,
        'merge',
        '--no-ff',
        staging.branch,
        '-m',
        `Merge workflow ${options.workflowId}`,
      ],
      repoRoot,
    );
    if (mergeResult.code !== 0) {
      const conflictFiles = await readUnmergedFiles(repoRoot);
      const mergeOutput = `${mergeResult.stdout}\n${mergeResult.stderr}`;
      const isConflict =
        conflictFiles.length > 0 || /CONFLICT|Automatic merge failed/i.test(mergeOutput);
      if (isConflict) markConflict(conflictFiles);
      await runGitSafe(['merge', '--abort'], repoRoot);
      const detail = mergeResult.stderr.trim() || mergeResult.stdout.trim();
      return {
        ok: false,
        dryRun: false,
        merged: false,
        conflict: isConflict,
        changedFiles,
        conflictMatrix,
        ...verifyFields,
        stagingWorktree: staging,
        error: `Failed to merge staging branch ${staging.branch} into ${repoRoot}; main workspace restored and staging worktree preserved.${detail ? `\n${detail}` : ''}`,
      };
    }
  } else {
    const patch = await runGitBuffer(
      ['diff', '--binary', stagingBaseSha, 'HEAD'],
      stagingPath,
    );
    if (patch.length > 0) {
      const check = await checkPatchAgainstRepo(repoRoot, patch);
      if (!check.ok) {
        if (check.conflict) markConflict(check.conflictFiles);
        const detail = (check.stderr || check.stdout).trim();
        return {
          ok: false,
          dryRun: false,
          merged: false,
          conflict: check.conflict,
          changedFiles,
          conflictMatrix,
          ...verifyFields,
          stagingWorktree: staging,
          error: `Patch check against main workspace failed; main workspace left untouched and staging worktree preserved at ${stagingPath}.${detail ? `\n${detail}` : ''}`,
        };
      }

      const applyResult = await runGitWithStdin(['apply', '--3way', '-'], repoRoot, patch);
      if (applyResult.code !== 0) {
        const unmergedFiles = await readUnmergedFiles(repoRoot);
        const applyOutput = `${applyResult.stdout}\n${applyResult.stderr}`;
        const parsedFiles = parseApplyConflictFiles(applyOutput);
        const conflictFiles = dedupeStrings([...unmergedFiles, ...parsedFiles]);
        const isConflict =
          conflictFiles.length > 0 || applyOutputIndicatesConflict(applyOutput);
        if (isConflict) markConflict(conflictFiles);
        return {
          ok: false,
          dryRun: false,
          merged: false,
          conflict: isConflict,
          changedFiles,
          conflictMatrix,
          ...verifyFields,
          stagingWorktree: staging,
          error: `git apply --3way failed; staging worktree preserved at ${stagingPath}.\n${(
            applyResult.stderr || applyResult.stdout
          ).trim()}`,
        };
      }
    }
  }

  await cleanupWorktree(staging).catch(() => undefined);
  for (const branch of options.branches) {
    await cleanupWorktree(branch.worktree).catch(() => undefined);
  }

  return {
    ok: true,
    dryRun: false,
    merged: true,
    conflict: false,
    changedFiles,
    conflictMatrix,
    ...verifyFields,
    note:
      strategy === 'merge_commit'
        ? `Merged staging branch ${staging.branch} into ${repoRoot} via merge commit; staging and source worktrees cleaned up.`
        : `Applied staged changes into ${repoRoot}; staging and source worktrees cleaned up.`,
  };
}

export async function scanOrphanWorktrees(
  worktreeBaseDir: string,
  activeWorktreePaths: Set<string>,
  repoRoots?: string[],
): Promise<OrphanWorktreeEntry[]> {
  if (!existsSync(worktreeBaseDir)) return [];

  const activeNormalized = new Set<string>();
  for (const activePath of activeWorktreePaths) {
    activeNormalized.add(normalizePathForCompare(activePath));
  }

  let hashEntries;
  try {
    hashEntries = await readdir(worktreeBaseDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: OrphanWorktreeEntry[] = [];
  const sortedHashEntries = [...hashEntries].sort((a, b) => a.name.localeCompare(b.name));
  for (const hashEntry of sortedHashEntries) {
    if (!hashEntry.isDirectory()) continue;
    const repoHashDir = path.join(worktreeBaseDir, hashEntry.name);
    let idEntries;
    try {
      idEntries = await readdir(repoHashDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const sortedIdEntries = [...idEntries].sort((a, b) => a.name.localeCompare(b.name));
    for (const idEntry of sortedIdEntries) {
      if (!idEntry.isDirectory()) continue;
      const worktreePath = path.join(repoHashDir, idEntry.name);
      if (activeNormalized.has(normalizePathForCompare(worktreePath))) continue;
      results.push(
        await buildOrphanEntry(worktreePath, hashEntry.name, idEntry.name, repoRoots),
      );
    }
  }

  return results;
}

export async function pruneOrphanWorktrees(
  worktreeBaseDir: string,
  activeWorktreePaths: Set<string>,
  repoRoots?: string[],
): Promise<PruneOrphanWorktreesResult> {
  const removedDirs: string[] = [];
  const removedBranches: string[] = [];
  const errors: string[] = [];

  const entries = await scanOrphanWorktrees(worktreeBaseDir, activeWorktreePaths, repoRoots);
  const knownRoots = new Set<string>();
  const addRoot = (root: string | undefined): void => {
    if (root && root.trim().length > 0) knownRoots.add(root);
  };
  for (const root of repoRoots ?? []) addRoot(root);

  for (const entry of entries) {
    addRoot(entry.repoRoot);
    if (entry.repoRoot) {
      const gitRemove = await runGitSafe(
        ['worktree', 'remove', '--force', entry.worktreePath],
        entry.repoRoot,
      );
      if (gitRemove.code === 0 && !existsSync(entry.worktreePath)) {
        removedDirs.push(entry.worktreePath);
        continue;
      }
      try {
        await rm(entry.worktreePath, { recursive: true, force: true });
        const pruneResult = await runGitSafe(['worktree', 'prune'], entry.repoRoot);
        if (existsSync(entry.worktreePath)) {
          errors.push(`Failed to remove orphan worktree directory: ${entry.worktreePath}`);
        } else {
          removedDirs.push(entry.worktreePath);
          if (pruneResult.code !== 0) {
            errors.push(
              `git worktree prune failed in ${entry.repoRoot}: ${(
                pruneResult.stderr || pruneResult.stdout
              ).trim()}`,
            );
          }
        }
      } catch (error) {
        errors.push(
          `Failed to remove orphan worktree directory ${entry.worktreePath}: ${errorMessage(error)}`,
        );
      }
    } else {
      try {
        await rm(entry.worktreePath, { recursive: true, force: true });
        if (existsSync(entry.worktreePath)) {
          errors.push(`Failed to remove orphan worktree directory: ${entry.worktreePath}`);
        } else {
          removedDirs.push(entry.worktreePath);
          for (const root of repoRoots ?? []) {
            await runGitSafe(['worktree', 'prune'], root);
          }
        }
      } catch (error) {
        errors.push(
          `Failed to remove orphan worktree directory ${entry.worktreePath}: ${errorMessage(error)}`,
        );
      }
    }
  }

  const activeNormalized = new Set<string>();
  for (const activePath of activeWorktreePaths) {
    activeNormalized.add(normalizePathForCompare(activePath));
  }

  for (const root of knownRoots) {
    if (!existsSync(root)) continue;
    await runGitSafe(['worktree', 'prune'], root);

    const listResult = await runGitSafe(['worktree', 'list', '--porcelain'], root);
    if (listResult.code !== 0) {
      errors.push(
        `Failed to list worktrees in ${root}: ${(
          listResult.stderr || listResult.stdout
        ).trim()}`,
      );
      continue;
    }

    const activeBranches = new Set<string>();
    const checkedOutBranches = new Set<string>();
    let currentPath: string | undefined;
    let currentBranch: string | undefined;

    const flushWorktree = (): void => {
      if (!currentPath) return;
      if (currentBranch) {
        checkedOutBranches.add(currentBranch);
        if (activeNormalized.has(normalizePathForCompare(currentPath))) {
          activeBranches.add(currentBranch);
        }
      }
      currentPath = undefined;
      currentBranch = undefined;
    };

    for (const rawLine of listResult.stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (line.trim().length === 0) {
        flushWorktree();
        continue;
      }
      if (line.startsWith('worktree ')) {
        if (currentPath) flushWorktree();
        currentPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        currentBranch = ref.startsWith('refs/heads/')
          ? ref.slice('refs/heads/'.length)
          : ref;
      }
    }
    flushWorktree();

    const branchResult = await runGitSafe(
      ['for-each-ref', '--format=%(refname:short)', `refs/heads/${AGENT_BRANCH_PREFIX}`],
      root,
    );
    if (branchResult.code !== 0) {
      errors.push(
        `Failed to list orphan branches in ${root}: ${(
          branchResult.stderr || branchResult.stdout
        ).trim()}`,
      );
      continue;
    }

    for (const rawBranch of branchResult.stdout.split(/\r?\n/)) {
      const branch = rawBranch.trim();
      if (!branch || !branch.startsWith(AGENT_BRANCH_PREFIX)) continue;
      if (activeBranches.has(branch) || checkedOutBranches.has(branch)) continue;
      const deleteResult = await runGitSafe(['branch', '-D', branch], root);
      if (deleteResult.code === 0) {
        removedBranches.push(branch);
      } else {
        errors.push(
          `Failed to delete orphan branch ${branch} in ${root}: ${(
            deleteResult.stderr || deleteResult.stdout
          ).trim()}`,
        );
      }
    }
  }

  return { removedDirs, removedBranches, errors };
}
