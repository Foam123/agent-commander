import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { WorktreeInfo } from '../../shared/types.js';
import { killChildProcessTree } from '../process/kill-tree.js';
import {
  assertPathInsideRoot,
  getGitPath,
  isPathInsideRoot,
  normalizeRelativeEntry,
  resolveRealOrNearest,
  runGit,
  runGitBuffer,
  runGitWithStdin,
  toPosixRelPath,
} from './worktree-git.js';
import { DEFAULT_SETUP_COMMAND_TIMEOUT_MS } from './worktree-config.js';

export interface HydrateAssetsResult {
  hydratedCopies: string[];
  hydratedLinks: string[];
}

function makeExcludeMarkers(worktreeId: string): { start: string; end: string } {
  const safeId = worktreeId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return {
    start: `# >>> agent-commander hydrated assets (${safeId}) >>>`,
    end: `# <<< agent-commander hydrated assets (${safeId}) <<<`,
  };
}

export async function snapshotDirtyWorkspace(
  repoRoot: string,
  worktreePath: string,
  baseSha: string,
  timeoutMs?: number,
): Promise<string> {
  // 1. Apply tracked staged + unstaged modifications/additions/deletions from HEAD to working tree
  const trackedPatch = await runGitBuffer(['diff', '--binary', 'HEAD'], repoRoot, { timeoutMs });
  if (trackedPatch.length > 0) {
    const applyRes = await runGitWithStdin(
      ['apply', '--binary', '--whitespace=nowarn', '-'],
      worktreePath,
      trackedPatch,
      { timeoutMs },
    );
    if (applyRes.code !== 0) {
      throw new Error(
        `Failed to snapshot tracked dirty changes into worktree: ${applyRes.stderr.trim() || `exit ${applyRes.code}`}`,
      );
    }
  }

  // 2. Copy non-ignored untracked files safely within repoRoot
  const untrackedBuf = await runGitBuffer(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    repoRoot,
    { timeoutMs },
  );
  const untrackedRelPaths = untrackedBuf
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

  for (const relPath of untrackedRelPaths) {
    const cleanRel = normalizeRelativeEntry(relPath, 'Untracked file');
    const srcPath = path.join(repoRoot, cleanRel);
    const dstPath = path.join(worktreePath, cleanRel);

    if (!existsSync(srcPath)) continue;
    const srcLstat = await lstat(srcPath);
    if (srcLstat.isSymbolicLink()) {
      // Skip symlinks that escape repoRoot
      if (!isPathInsideRoot(srcPath, repoRoot)) continue;
    } else if (!isPathInsideRoot(srcPath, repoRoot)) {
      continue;
    }

    assertPathInsideRoot(dstPath, worktreePath, 'Worktree snapshot destination');
    await mkdir(path.dirname(dstPath), { recursive: true });
    if (srcLstat.isDirectory()) {
      await cp(srcPath, dstPath, { recursive: true, force: true });
    } else {
      await copyFile(srcPath, dstPath);
    }
  }

  // 3. Commit snapshot as internal baselineSha if anything changed
  const { stdout: statusAfter } = await runGit(['status', '--porcelain'], worktreePath, {
    timeoutMs,
  });
  if (!statusAfter.trim()) {
    return baseSha;
  }

  await runGit(['add', '-A'], worktreePath, { timeoutMs });
  await runGit(
    [
      '-c',
      'user.name=Agent Commander',
      '-c',
      'user.email=agent-commander@local',
      'commit',
      '--no-verify',
      '-m',
      'agent-commander: dirty workspace snapshot baseline',
    ],
    worktreePath,
    { timeoutMs },
  );
  const { stdout: baselineOut } = await runGit(['rev-parse', 'HEAD'], worktreePath, { timeoutMs });
  return baselineOut.trim() || baseSha;
}

export async function writeWorktreeExcludeBlock(
  worktreePath: string,
  worktreeId: string,
  relPaths: string[],
  timeoutMs?: number,
): Promise<void> {
  if (relPaths.length === 0) return;

  const excludeFilePath = await getGitPath(worktreePath, 'info/exclude', timeoutMs);
  await mkdir(path.dirname(excludeFilePath), { recursive: true });

  let existing = '';
  if (existsSync(excludeFilePath)) {
    existing = await readFile(excludeFilePath, 'utf8');
  }

  const { start, end } = makeExcludeMarkers(worktreeId);
  const cleaned = stripExcludeBlock(existing, start, end);

  const patterns = relPaths.map((entry) => `/${toPosixRelPath(entry)}`);
  const block = [start, ...patterns, end].join('\n');
  const separator = cleaned.length > 0 && !cleaned.endsWith('\n') ? '\n' : '';
  const nextContent = `${cleaned}${separator}${block}\n`;
  await writeFile(excludeFilePath, nextContent, 'utf8');
}

export async function removeWorktreeExcludeBlock(
  worktreePath: string,
  worktreeId: string,
  timeoutMs?: number,
): Promise<void> {
  if (!existsSync(worktreePath)) return;
  try {
    const excludeFilePath = await getGitPath(worktreePath, 'info/exclude', timeoutMs);
    if (!existsSync(excludeFilePath)) return;
    const existing = await readFile(excludeFilePath, 'utf8');
    const { start, end } = makeExcludeMarkers(worktreeId);
    if (!existing.includes(start)) return;
    const cleaned = stripExcludeBlock(existing, start, end);
    await writeFile(excludeFilePath, cleaned, 'utf8');
  } catch {
    // Best-effort cleanup
  }
}

function stripExcludeBlock(content: string, startMarker: string, endMarker: string): string {
  const startIdx = content.indexOf(startMarker);
  if (startIdx < 0) return content;
  const endIdx = content.indexOf(endMarker, startIdx);
  if (endIdx < 0) return content;
  const before = content.slice(0, startIdx);
  let after = content.slice(endIdx + endMarker.length);
  if (after.startsWith('\r\n')) after = after.slice(2);
  else if (after.startsWith('\n')) after = after.slice(1);
  return `${before}${after}`;
}

export async function hydrateWorktreeAssets(
  repoRoot: string,
  worktreePath: string,
  worktreeId: string,
  options: {
    copyFiles?: string[];
    symlinkDirs?: string[];
    timeoutMs?: number;
  },
): Promise<HydrateAssetsResult> {
  const hydratedCopies: string[] = [];
  const hydratedLinks: string[] = [];

  for (const rawEntry of options.copyFiles ?? []) {
    const cleanRel = normalizeRelativeEntry(rawEntry, 'copyFiles entry');
    const srcPath = path.join(repoRoot, cleanRel);
    const dstPath = path.join(worktreePath, cleanRel);

    assertPathInsideRoot(srcPath, repoRoot, 'copyFiles source');
    assertPathInsideRoot(dstPath, worktreePath, 'copyFiles destination');

    if (!existsSync(srcPath)) continue;

    const srcStat = await stat(srcPath);
    await mkdir(path.dirname(dstPath), { recursive: true });
    if (srcStat.isDirectory()) {
      await cp(srcPath, dstPath, { recursive: true, force: true });
    } else {
      await copyFile(srcPath, dstPath);
    }
    hydratedCopies.push(cleanRel);
  }

  for (const rawEntry of options.symlinkDirs ?? []) {
    const cleanRel = normalizeRelativeEntry(rawEntry, 'symlinkDirs entry');
    const srcPath = path.join(repoRoot, cleanRel);
    const dstPath = path.join(worktreePath, cleanRel);

    assertPathInsideRoot(srcPath, repoRoot, 'symlinkDirs source');
    assertPathInsideRoot(dstPath, worktreePath, 'symlinkDirs destination');

    if (!existsSync(srcPath)) continue;
    const srcStat = await stat(srcPath);
    if (!srcStat.isDirectory()) continue;

    // Do not overwrite an already existing directory or file in the worktree
    if (existsSync(dstPath)) continue;

    await mkdir(path.dirname(dstPath), { recursive: true });
    const realSrc = resolveRealOrNearest(srcPath);
    assertPathInsideRoot(realSrc, repoRoot, 'symlinkDirs real source');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(realSrc, dstPath, linkType);
    hydratedLinks.push(cleanRel);
  }

  const allHydrated = [...hydratedCopies, ...hydratedLinks];
  if (allHydrated.length > 0) {
    await writeWorktreeExcludeBlock(worktreePath, worktreeId, allHydrated, options.timeoutMs);
  }

  return { hydratedCopies, hydratedLinks };
}

export async function unlinkHydratedLinks(
  worktreePath: string,
  hydratedLinks?: string[],
): Promise<void> {
  if (!hydratedLinks || hydratedLinks.length === 0) return;
  if (!existsSync(worktreePath)) return;

  for (const rawEntry of hydratedLinks) {
    let cleanRel: string;
    try {
      cleanRel = normalizeRelativeEntry(rawEntry, 'hydratedLinks entry');
    } catch {
      continue;
    }
    const targetPath = path.join(worktreePath, cleanRel);
    const parentDir = path.dirname(targetPath);
    if (!isPathInsideRoot(parentDir, worktreePath)) {
      continue;
    }

    try {
      const entryLstat = await lstat(targetPath);
      if (!entryLstat.isSymbolicLink()) {
        continue;
      }
      try {
        await unlink(targetPath);
      } catch {
        // Fallback for Windows directory junctions if unlink returns EPERM/EISDIR
        await rmdir(targetPath);
      }
    } catch {
      // Already removed or does not exist
    }
  }
}

export async function cleanupWorktreeHydration(
  info: Pick<WorktreeInfo, 'worktreePath' | 'hydratedLinks'>,
  timeoutMs?: number,
): Promise<void> {
  await unlinkHydratedLinks(info.worktreePath, info.hydratedLinks);
  const worktreeId = path.basename(info.worktreePath);
  await removeWorktreeExcludeBlock(info.worktreePath, worktreeId, timeoutMs);
}

export async function runSetupCommands(
  commands: string[],
  cwd: string,
  timeoutMs = DEFAULT_SETUP_COMMAND_TIMEOUT_MS,
): Promise<string[]> {
  const executed: string[] = [];
  for (const command of commands) {
    await runSingleSetupCommand(command, cwd, timeoutMs);
    executed.push(command);
  }
  return executed;
}

async function runSingleSetupCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<void> {
  const isWin = process.platform === 'win32';
  const executable = isWin ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const args = isWin ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command];
  const maxBuffer = 2 * 1024 * 1024;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      shell: false,
      windowsHide: true,
      ...(isWin ? { windowsVerbatimArguments: true } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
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

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (outLen < maxBuffer) {
        outChunks.push(chunk.subarray(0, maxBuffer - outLen));
        outLen += chunk.length;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (errLen < maxBuffer) {
        errChunks.push(chunk.subarray(0, maxBuffer - errLen));
        errLen += chunk.length;
      }
    });

    child.on('error', (err) => {
      finish(new Error(`Setup command "${command}" failed to start: ${err.message}`));
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish(new Error(`Setup command "${command}" timed out after ${timeoutMs}ms.`));
        return;
      }
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        const stdout = Buffer.concat(outChunks).toString('utf8').trim();
        const detail = stderr || stdout || `exit code ${code ?? 1}`;
        finish(new Error(`Setup command "${command}" failed: ${detail.slice(0, 1000)}`));
        return;
      }
      finish();
    });
  });
}
