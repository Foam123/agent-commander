export {
  createWorktree,
  detectGitContext,
  inspectWorktreeDiff,
  removeWorktree,
  type CreateWorktreeOptions,
  type GitContext,
  type RemoveWorktreeOptions,
} from './worktree-core.js';
export {
  mergeWorktree,
  type MergeWorktreeOptions,
  type MergeWorktreeResult,
} from './worktree-merge.js';
export {
  DEFAULT_AUTO_PRUNE_HOURS,
  DEFAULT_SETUP_COMMAND_TIMEOUT_MS,
  REPO_CONFIG_FILENAME,
  isRepoTrustedForSetupCommands,
  loadRepoWorktreeConfig,
  resolveWorktreeConfig,
  type RepoWorktreeConfig,
  type ResolvedWorktreeConfig,
} from './worktree-config.js';
export {
  COMMANDER_BRANCH_PREFIX,
  DEFAULT_GIT_TIMEOUT_MS,
  assertPathInsideRoot,
  getGitPath,
  isPathInsideRoot,
  isTemporaryCommanderBranch,
  isWorktreeMidOperation,
  listConflictedFiles,
  normalizePathForCompare,
  normalizeRelativeEntry,
  parseConflictFilesFromOutput,
  parsePorcelainStatus,
  resolveRealOrNearest,
  runGit,
  runGitBuffer,
  runGitWithStdin,
  toPosixRelPath,
  validateBranchName,
} from './worktree-git.js';
export {
  cleanupWorktreeHydration,
  hydrateWorktreeAssets,
  removeWorktreeExcludeBlock,
  runSetupCommands,
  snapshotDirtyWorkspace,
  unlinkHydratedLinks,
  writeWorktreeExcludeBlock,
} from './worktree-hydrate.js';
