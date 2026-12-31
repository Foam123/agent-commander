import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFileEntry } from '../../shared/types.js';
import { killChildProcessTree } from '../process/kill-tree.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_GIT_TIMEOUT_MS = 15_000;
export const DEFAULT_GIT_MAX_BUFFER = 20 * 1024 * 1024;
export const DEFAULT_GIT_BINARY_MAX_BUFFER = 40 * 1024 * 1024;
export const COMMANDER_BRANCH_PREFIX = 'agent-commander/';

export interface GitRunOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

export async function runGit(
  args: string[],
  cwd: string,
  options?: GitRunOptions,
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', args, {
    cwd,
    shell: false,
    windowsHide: true,
    timeout: options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: options?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
    encoding: 'utf8',
    ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export async function runGitBuffer(
  args: string[],
  cwd: string,
  options?: GitRunOptions,
): Promise<Buffer> {
  const result = await execFileAsync('git', args, {
    cwd,
    shell: false,
    windowsHide: true,
    timeout: options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: options?.maxBuffer ?? DEFAULT_GIT_BINARY_MAX_BUFFER,
    encoding: 'buffer',
    ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
  });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}

export async function runGitWithStdin(
  args: string[],
  cwd: string,
  stdinData: Buffer,
  options?: GitRunOptions,
): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBuffer = options?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER;

  return await new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timedOut = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            void killChildProcessTree(child);
          }, timeoutMs)
        : undefined;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (outLen < maxBuffer) {
        const remaining = maxBuffer - outLen;
        outChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        outLen += chunk.length;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (errLen < maxBuffer) {
        const remaining = maxBuffer - errLen;
        errChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        errLen += chunk.length;
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stderrText = Buffer.concat(errChunks).toString('utf8');
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: timedOut
          ? `${stderrText}${stderrText ? '\n' : ''}git ${args[0] ?? ''} timed out after ${timeoutMs}ms`
          : stderrText,
        ...(timedOut ? { timedOut: true } : {}),
      });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when git exits early (e.g. --check failure)
    });
    child.stdin.end(stdinData);
  });
}

export function normalizePathForCompare(targetPath: string): string {
  const resolved = resolveRealOrNearest(targetPath);
  const trimmed =
    resolved.length > path.parse(resolved).root.length
      ? resolved.replace(/[\\/]+$/, '')
      : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function resolveRealOrNearest(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = resolved;

  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }

  let realBase: string;
  try {
    realBase = realpathSync.native(cursor);
  } catch {
    realBase = cursor;
  }
  return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
}

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  if (!candidatePath || !rootPath) return false;
  if (candidatePath.includes('\0') || rootPath.includes('\0')) return false;

  const realRoot = resolveRealOrNearest(rootPath);
  const realCandidate = resolveRealOrNearest(candidatePath);

  const normRoot = normalizePathForCompare(realRoot);
  const normCandidate = normalizePathForCompare(realCandidate);

  if (normCandidate === normRoot) return true;
  const rel = path.relative(normRoot, normCandidate);
  if (!rel || rel === '.') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

export function assertPathInsideRoot(
  candidatePath: string,
  rootPath: string,
  label = 'Path',
): string {
  if (!isPathInsideRoot(candidatePath, rootPath)) {
    throw new Error(`${label} escapes allowed root (${rootPath}): ${candidatePath}`);
  }
  return path.resolve(candidatePath);
}

export function toPosixRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

export function normalizeRelativeEntry(rawEntry: string, label = 'Relative path'): string {
  const trimmed = rawEntry.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`${label} must be a non-empty relative path.`);
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    throw new Error(`${label} must be relative to the repository root: ${rawEntry}`);
  }
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/')).replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`${label} cannot traverse outside the repository root: ${rawEntry}`);
  }
  return normalized.replace(/\/+$/, '');
}

export function isTemporaryCommanderBranch(branch: string | undefined): boolean {
  return Boolean(branch && branch.startsWith(COMMANDER_BRANCH_PREFIX));
}

export async function validateBranchName(
  branchName: string,
  cwd: string,
  timeoutMs?: number,
): Promise<string> {
  const trimmed = branchName.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('\0')) {
    throw new Error(`Invalid git branch name: "${branchName}"`);
  }
  try {
    await runGit(['check-ref-format', '--branch', trimmed], cwd, { timeoutMs });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid git branch name "${branchName}": ${detail}`);
  }
  return trimmed;
}

export function mapPorcelainStatus(xy: string): ChangedFileEntry['status'] {
  if (xy === '??') return 'untracked';
  if (xy.includes('R') || xy.includes('C')) return 'renamed';
  if (xy.includes('A')) return 'added';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('M')) return 'modified';
  return 'unknown';
}

export function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1]!;
        if (/[0-7]/.test(next) && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        if (next === 'n') {
          bytes.push(0x0a);
        } else if (next === 't') {
          bytes.push(0x09);
        } else if (next === 'r') {
          bytes.push(0x0d);
        } else {
          bytes.push(next.charCodeAt(0));
        }
        i += 1;
      } else {
        const encoded = Buffer.from(ch, 'utf8');
        for (const b of encoded) bytes.push(b);
      }
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return trimmed;
}

export function parsePorcelainStatus(porcelain: string): ChangedFileEntry[] {
  const changedFiles: ChangedFileEntry[] = [];
  const seenPaths = new Set<string>();

  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    let filePath = line.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const arrowIdx = filePath.indexOf(' -> ');
      if (arrowIdx >= 0) {
        filePath = filePath.slice(arrowIdx + 4);
      }
    }
    const cleanPath = unquoteGitPath(filePath);
    if (cleanPath && !seenPaths.has(cleanPath)) {
      seenPaths.add(cleanPath);
      changedFiles.push({
        path: cleanPath,
        status: mapPorcelainStatus(xy),
      });
    }
  }

  return changedFiles;
}

export function parseConflictFilesFromOutput(output: string): string[] {
  const files = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // git merge / merge-tree / rebase: "CONFLICT (content): Merge conflict in path/to/file"
    const conflictIn = /Merge conflict in (.+)$/i.exec(line);
    if (conflictIn?.[1]) {
      files.add(unquoteGitPath(conflictIn[1].trim()));
      continue;
    }

    // git merge-tree / merge: "CONFLICT (modify/delete): path/to/file deleted in ..."
    const modDel = /^CONFLICT \([^)]+\):\s+(.+?)\s+(?:deleted in|modified in|renamed|added in)\b/i.exec(line);
    if (modDel?.[1]) {
      files.add(unquoteGitPath(modDel[1].trim()));
      continue;
    }

    // git apply --check / --3way: "error: patch failed: path/to/file:1"
    const patchFailed = /^error:\s+patch failed:\s+(.+?):\d+$/i.exec(line);
    if (patchFailed?.[1]) {
      files.add(unquoteGitPath(patchFailed[1].trim()));
      continue;
    }

    // git apply: "error: path/to/file: patch does not apply" / "already exists in working directory"
    const applyErr =
      /^error:\s+(.+?):\s+(?:patch does not apply|already exists in working directory|does not exist in index|does not match index)/i.exec(
        line,
      );
    if (applyErr?.[1]) {
      files.add(unquoteGitPath(applyErr[1].trim()));
      continue;
    }

    // git apply --3way: "U path/to/file"
    const unmergedLine = /^U\s+(.+)$/.exec(line);
    if (unmergedLine?.[1]) {
      files.add(unquoteGitPath(unmergedLine[1].trim()));
    }
  }

  return [...files].sort();
}

export async function listConflictedFiles(
  repoDir: string,
  timeoutMs?: number,
): Promise<string[]> {
  try {
    const { stdout } = await runGit(['diff', '--name-only', '--diff-filter=U'], repoDir, {
      timeoutMs,
    });
    return stdout
      .split(/\r?\n/)
      .map((line) => unquoteGitPath(line))
      .filter(Boolean)
      .sort();
  } catch {
    return [];
  }
}

export async function getGitPath(
  repoDir: string,
  gitSubPath: string,
  timeoutMs?: number,
): Promise<string> {
  const { stdout } = await runGit(['rev-parse', '--git-path', gitSubPath], repoDir, {
    timeoutMs,
  });
  const raw = stdout.trim();
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoDir, raw);
}

export async function isWorktreeMidOperation(
  worktreePath: string,
  timeoutMs?: number,
): Promise<'rebase' | 'merge' | undefined> {
  if (!existsSync(worktreePath)) return undefined;
  try {
    const [rebaseMerge, rebaseApply, mergeHead] = await Promise.all([
      getGitPath(worktreePath, 'rebase-merge', timeoutMs),
      getGitPath(worktreePath, 'rebase-apply', timeoutMs),
      getGitPath(worktreePath, 'MERGE_HEAD', timeoutMs),
    ]);
    if (existsSync(rebaseMerge) || existsSync(rebaseApply)) return 'rebase';
    if (existsSync(mergeHead)) return 'merge';
    return undefined;
  } catch {
    return undefined;
  }
}
