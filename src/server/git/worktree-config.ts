import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type {
  DirtyWorkspacePolicy,
  WorktreeDefaultsConfig,
  WorktreeDispatchOptions,
} from '../../shared/types.js';
import {
  DEFAULT_GIT_TIMEOUT_MS,
  isPathInsideRoot,
  normalizePathForCompare,
  normalizeRelativeEntry,
  resolveRealOrNearest,
} from './worktree-git.js';

export const DEFAULT_AUTO_PRUNE_HOURS = 24;
export const DEFAULT_SETUP_COMMAND_TIMEOUT_MS = 60_000;
export const REPO_CONFIG_FILENAME = '.agent-commander.json';

const RepoWorktreeSectionSchema = z.object({
  dirtyPolicy: z.enum(['ask', 'snapshot-dirty', 'head', 'fail']).optional(),
  copyFiles: z.array(z.string().min(1)).optional(),
  symlinkDirs: z.array(z.string().min(1)).optional(),
  setupCommands: z.array(z.string().min(1)).optional(),
  gitTimeoutMs: z.number().int().min(1000).max(300000).optional(),
  setupCommandTimeoutMs: z.number().int().min(1000).max(600000).optional(),
});

const RepoConfigFileSchema = RepoWorktreeSectionSchema.extend({
  worktree: RepoWorktreeSectionSchema.optional(),
});

export interface RepoWorktreeConfig {
  dirtyPolicy?: DirtyWorkspacePolicy;
  copyFiles: string[];
  symlinkDirs: string[];
  setupCommands: string[];
  gitTimeoutMs?: number;
  setupCommandTimeoutMs?: number;
}

export interface ResolvedWorktreeConfig {
  dirtyPolicy: DirtyWorkspacePolicy;
  explicitDirtyPolicy: boolean;
  baseRef?: string;
  branchName?: string;
  copyFiles: string[];
  symlinkDirs: string[];
  setupCommands: string[];
  skippedSetupCommands: string[];
  gitTimeoutMs: number;
  setupCommandTimeoutMs: number;
  autoPruneHours: number;
}

function dedupeList(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function sanitizeRelativeList(entries: string[] | undefined, label: string): string[] {
  if (!entries || entries.length === 0) return [];
  const out: string[] = [];
  for (const entry of entries) {
    out.push(normalizeRelativeEntry(entry, label));
  }
  return dedupeList(out);
}

export async function loadRepoWorktreeConfig(repoRoot: string): Promise<RepoWorktreeConfig> {
  const configPath = path.join(repoRoot, REPO_CONFIG_FILENAME);
  if (!existsSync(configPath) || !isPathInsideRoot(configPath, repoRoot)) {
    return {
      copyFiles: [],
      symlinkDirs: [],
      setupCommands: [],
    };
  }

  try {
    const raw = await readFile(configPath, 'utf8');
    const parsedJson = JSON.parse(raw) as unknown;
    const parsed = RepoConfigFileSchema.parse(parsedJson);
    const section = parsed.worktree ?? parsed;

    return {
      ...(section.dirtyPolicy ? { dirtyPolicy: section.dirtyPolicy } : {}),
      copyFiles: sanitizeRelativeList(section.copyFiles, 'copyFiles'),
      symlinkDirs: sanitizeRelativeList(section.symlinkDirs, 'symlinkDirs'),
      setupCommands: dedupeList(
        (section.setupCommands ?? []).map((cmd) => cmd.trim()).filter(Boolean),
      ),
      ...(section.gitTimeoutMs !== undefined ? { gitTimeoutMs: section.gitTimeoutMs } : {}),
      ...(section.setupCommandTimeoutMs !== undefined
        ? { setupCommandTimeoutMs: section.setupCommandTimeoutMs }
        : {}),
    };
  } catch (error) {
    throw new Error(
      `Failed to parse ${REPO_CONFIG_FILENAME} in ${repoRoot}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function isRepoTrustedForSetupCommands(
  repoRoot: string,
  trustedSetupRepos?: string[],
): boolean {
  if (!trustedSetupRepos || trustedSetupRepos.length === 0) return false;
  const targetNorm = normalizePathForCompare(resolveRealOrNearest(repoRoot));
  return trustedSetupRepos.some((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return false;
    const entryNorm = normalizePathForCompare(resolveRealOrNearest(trimmed));
    return entryNorm === targetNorm;
  });
}

export async function resolveWorktreeConfig(
  repoRoot: string,
  globalDefaults?: WorktreeDefaultsConfig,
  dispatchOptions?: WorktreeDispatchOptions,
): Promise<ResolvedWorktreeConfig> {
  const repoConfig = await loadRepoWorktreeConfig(repoRoot);

  const baseRef = dispatchOptions?.baseRef?.trim() || undefined;
  const isNonHeadBaseRef = Boolean(baseRef && baseRef !== 'HEAD');

  const explicitDirtyPolicy = dispatchOptions?.dirtyPolicy !== undefined;
  let dirtyPolicy: DirtyWorkspacePolicy =
    dispatchOptions?.dirtyPolicy ??
    repoConfig.dirtyPolicy ??
    globalDefaults?.dirtyPolicy ??
    'ask';

  if (isNonHeadBaseRef) {
    dirtyPolicy = 'head';
  }

  const copyFiles = dedupeList([
    ...sanitizeRelativeList(globalDefaults?.copyFiles, 'copyFiles'),
    ...repoConfig.copyFiles,
    ...sanitizeRelativeList(dispatchOptions?.copyFiles, 'copyFiles'),
  ]);

  const symlinkDirs = dedupeList([
    ...sanitizeRelativeList(globalDefaults?.symlinkDirs, 'symlinkDirs'),
    ...repoConfig.symlinkDirs,
    ...sanitizeRelativeList(dispatchOptions?.symlinkDirs, 'symlinkDirs'),
  ]);

  const repoTrusted =
    Boolean(dispatchOptions?.allowRepoSetupCommands) ||
    isRepoTrustedForSetupCommands(repoRoot, globalDefaults?.trustedSetupRepos);

  const globalCommands = (globalDefaults?.setupCommands ?? [])
    .map((cmd) => cmd.trim())
    .filter(Boolean);
  const callCommands = (dispatchOptions?.setupCommands ?? [])
    .map((cmd) => cmd.trim())
    .filter(Boolean);

  const approvedRepoCommands = repoTrusted ? repoConfig.setupCommands : [];
  const skippedSetupCommands = repoTrusted ? [] : [...repoConfig.setupCommands];

  const setupCommands = dedupeList([
    ...globalCommands,
    ...approvedRepoCommands,
    ...callCommands,
  ]);

  return {
    dirtyPolicy,
    explicitDirtyPolicy,
    ...(baseRef ? { baseRef } : {}),
    ...(dispatchOptions?.branchName?.trim()
      ? { branchName: dispatchOptions.branchName.trim() }
      : {}),
    copyFiles,
    symlinkDirs,
    setupCommands,
    skippedSetupCommands,
    gitTimeoutMs:
      repoConfig.gitTimeoutMs ?? globalDefaults?.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    setupCommandTimeoutMs:
      repoConfig.setupCommandTimeoutMs ??
      globalDefaults?.setupCommandTimeoutMs ??
      DEFAULT_SETUP_COMMAND_TIMEOUT_MS,
    autoPruneHours: globalDefaults?.autoPruneHours ?? DEFAULT_AUTO_PRUNE_HOURS,
  };
}
