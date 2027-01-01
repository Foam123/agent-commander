export type PermissionTier = 'read-only' | 'workspace-write' | 'full-access';

export type CliPermissionTier = 'read-only' | 'workspace-write' | 'workspace-exec' | 'full-access';

export type CliNdjsonDialect = 'dsh' | 'claude' | 'codex' | 'gemini' | 'opencode' | 'generic';

export type IsolationMode = 'auto' | 'worktree' | 'none';

export type ToolProfile = 'compact' | 'full';

export type AgentProtocol = 'acp' | 'cli' | 'host';

export type PresetVerificationTier = 'verified' | 'acp-standard' | 'experimental';

export type AgentCapability = 'computer-use' | 'vision' | 'browser';

export type TaskMode = 'default' | 'computer-use';

export type ExclusiveResource = 'desktop';

export interface ModelGovernancePolicy {
  hiddenModels?: string[];
  blockedModels?: string[];
  pinnedModels?: string[];
  modelTiers?: Record<string, string>;
  modelNotes?: Record<string, string>;
}

export interface ModelGovernanceConfig extends ModelGovernancePolicy {
  agents?: Record<string, ModelGovernancePolicy>;
}

export interface TaskArtifact {
  artifactId: string;
  kind: 'image';
  mimeType: string;
  filePath: string;
  fileName: string;
  bytes: number;
  source: 'tool_result' | 'assistant_message';
  toolCallId?: string;
  toolName?: string;
  createdAt: number;
}

export type HostHandoffState = 'pending' | 'completed' | 'failed' | 'cancelled';

export interface HostHandoff {
  handoffId: string;
  taskId: string;
  agentId: string;
  sessionId: string;
  state: HostHandoffState;
  prompt: string;
  cwd: string;
  suggestedSubagent: string;
  suggestedModel?: string;
  reasoningEffort?: string;
  permission: PermissionTier;
  createdAt: number;
  completedAt?: number;
  subagentConversationId?: string;
  error?: string;
}

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface CliAdapterOptions {
  promptVia: 'arg' | 'stdin';
  argsTemplate: string[];
  resumeArgsTemplate?: string[];
  outputFormat: 'text' | 'ndjson';
  ndjsonDialect?: CliNdjsonDialect;
  sessionIdField?: string;
  permissionArgs?: Partial<Record<CliPermissionTier, string[]>>;
}

export interface AgentConfig {
  id: string;
  name: string;
  description?: string;
  protocol: AgentProtocol;
  command: string;
  fallbackCommands?: string[];
  args: string[];
  env?: Record<string, string>;
  enabled: boolean;
  builtin?: boolean;
  cliOptions?: CliAdapterOptions;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  verificationTier?: PresetVerificationTier;
  capabilities?: AgentCapability[];
  modelGovernance?: ModelGovernancePolicy;
}

export interface ModelOption {
  value: string;
  name: string;
  provider?: string;
  description?: string;
  tier?: string;
  note?: string;
  pinned?: boolean;
  hidden?: boolean;
  blocked?: boolean;
}

export interface ReasoningOption {
  value: string;
  name: string;
  description?: string;
}

export interface CostInfo {
  amount: number;
  currency: string;
  estimated?: boolean;
}

export interface AgentRuntimeInfo {
  id: string;
  name: string;
  description?: string;
  protocol: AgentProtocol;
  enabled: boolean;
  builtin: boolean;
  command: string;
  fallbackCommands?: string[];
  args: string[];
  installed: boolean;
  resolvedExecutable?: string;
  connected: boolean;
  models: ModelOption[];
  currentModel?: string;
  reasoningOptions: ReasoningOption[];
  currentReasoningEffort?: string;
  lastProbeAt?: number;
  probeError?: string;
  probing?: boolean;
  quotaStatus?: AgentQuotaStatus;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  verificationTier?: PresetVerificationTier;
  capabilities?: AgentCapability[];
  hiddenModelCount?: number;
  blockedModelCount?: number;
}

export interface CommanderSettings {
  commanderEnabled: boolean;
  defaultPermission: PermissionTier;
  enforceSettingsPermission?: boolean;
  interceptNativeSwarm?: boolean;
  defaultAgentId: string;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  autoWorktree: boolean;
  defaultWaitMs: number;
  toolProfile?: ToolProfile;
  agents: AgentConfig[];
  quotas?: Record<string, AgentQuotaConfig>;
  scheduling?: SchedulingSettings;
  worktreeDefaults?: WorktreeDefaultsConfig;
  modelGovernance?: ModelGovernanceConfig;
}

export interface ToolActivity {
  callId: string;
  title: string;
  kind?: string;
  status: 'in_progress' | 'completed' | 'failed' | 'waiting_approval';
  rawInput?: unknown;
  outputPreview?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface PendingApproval {
  approvalId: string;
  taskId: string;
  agentId: string;
  toolName: string;
  summary: string;
  rawInput?: unknown;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high';
  createdAt: number;
}

export interface WorktreeInfo {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
  baseBranch: string;
  baseDirty: boolean;
  baselineSha?: string;
  subdirRel?: string;
  effectiveCwd?: string;
  customBranch?: boolean;
  dirtyPolicy?: DirtyWorkspacePolicy;
  hydratedCopies?: string[];
  hydratedLinks?: string[];
  executedSetupCommands?: string[];
  skippedSetupCommands?: string[];
  mergedFiles?: string[];
  createdAt?: number;
}

export interface ChangedFileEntry {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'unknown';
}

export interface DiffSummary {
  changedFiles: ChangedFileEntry[];
  statText: string;
  diffPreview: string;
  truncated: boolean;
}

export interface UsageInfo {
  used: number;
  size: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  cost?: CostInfo;
}

export interface TaskMetrics {
  startedAt: number;
  firstTokenAt?: number;
  ttftMs?: number;
  durationMs: number;
  approvalWaitMs: number;
  activeDurationMs: number;
  streamDurationMs?: number;
  outputChars: number;
  outputTokensPerSec?: number;
  charsPerSec?: number;
  apiDurationMs?: number;
  lastActivityAt?: number;
}

export type QuotaEnforcementMode = 'warn' | 'block';

export type QuotaAlertLevel = 'ok' | 'warning' | 'exceeded';

export type UsageTimeRange = 'today' | '7d' | '30d' | 'all';

export interface PricingConfig {
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number;
}

export interface AgentQuotaConfig {
  agentId: string;
  dailyTokenLimit?: number;
  monthlyTokenLimit?: number;
  dailyCostLimit?: number;
  monthlyCostLimit?: number;
  rpmLimit?: number;
  tpmLimit?: number;
  warnThresholdPct?: number;
  enforcement: QuotaEnforcementMode;
  pricing?: PricingConfig;
}

export interface AgentQuotaStatus {
  agentId: string;
  level: QuotaAlertLevel;
  enforcement: QuotaEnforcementMode;
  blocked: boolean;
  reasons: string[];
  rpm: number;
  tpm: number;
  todayTokens: number;
  todayCost: number;
  monthTokens: number;
  monthCost: number;
  currency: string;
  dailyTokenPct?: number;
  monthlyTokenPct?: number;
  dailyCostPct?: number;
  monthlyCostPct?: number;
  rpmPct?: number;
  tpmPct?: number;
}

export interface UsageLedgerEntry {
  id: string;
  taskId?: string;
  sessionId?: string;
  agentId: string;
  agentName: string;
  model?: string;
  status: 'completed' | 'failed' | 'cancelled';
  timestamp: number;
  startedAt: number;
  durationMs: number;
  activeDurationMs: number;
  approvalWaitMs: number;
  ttftMs?: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  contextUsed?: number;
  contextSize?: number;
  outputChars: number;
  outputTokensPerSec?: number;
  charsPerSec?: number;
  costAmount?: number;
  costCurrency?: string;
  costEstimated?: boolean;
}

export interface UsageTotalsSummary {
  totalTasks: number;
  succeededTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalCostByCurrency: Record<string, number>;
  avgTtftMs?: number;
  avgOutputTokensPerSec?: number;
  avgCharsPerSec?: number;
  currentRpm: number;
  currentTpm: number;
}

export interface AgentUsageSummary {
  agentId: string;
  agentName: string;
  totalTasks: number;
  succeededTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  activeTasks: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalCostByCurrency: Record<string, number>;
  avgTtftMs?: number;
  avgOutputTokensPerSec?: number;
  avgCharsPerSec?: number;
  quotaStatus: AgentQuotaStatus;
}

export interface ModelUsageSummary {
  agentId: string;
  agentName: string;
  model: string;
  totalTasks: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalCostByCurrency: Record<string, number>;
  avgTtftMs?: number;
  avgOutputTokensPerSec?: number;
  avgCharsPerSec?: number;
}

export interface DailyUsagePoint {
  date: string;
  tasks: number;
  totalTokens: number;
  costByCurrency: Record<string, number>;
}

export interface UsageDashboardSummary {
  range: UsageTimeRange;
  generatedAt: number;
  ledgerCount: number;
  totals: UsageTotalsSummary;
  byAgent: AgentUsageSummary[];
  byModel: ModelUsageSummary[];
  dailySeries: DailyUsagePoint[];
}

export interface TaskRecord {
  taskId: string;
  sessionId?: string;
  agentId: string;
  agentName: string;
  model?: string;
  reasoningEffort?: string;
  permission: PermissionTier;
  additionalDirectories?: string[];
  mode?: TaskMode;
  exclusiveResources?: ExclusiveResource[];
  prompt: string;
  promptLength?: number;
  requestedCwd: string;
  effectiveCwd: string;
  isolation: IsolationMode;
  isolationFallbackReason?: string;
  worktree?: WorktreeInfo;
  worktreeState?: 'active' | 'merged' | 'discarded' | 'conflict';
  requiresDirtyDecision?: boolean;
  dirtyDecision?: DirtyWorkspaceDecision;
  status: TaskStatus;
  stopReason?: string;
  outputText: string;
  outputTextLength?: number;
  outputTextTruncated?: boolean;
  thoughtSummary?: string;
  error?: string;
  toolActivities: ToolActivity[];
  toolActivityCount?: number;
  artifacts?: TaskArtifact[];
  artifactCount?: number;
  pendingApprovals: PendingApproval[];
  diffSummary?: DiffSummary;
  usage?: UsageInfo;
  metrics?: TaskMetrics;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  workflowId?: string;
  nodeId?: string;
  priority?: number;
  queuePosition?: number;
  queueReason?: 'global_limit' | 'agent_limit' | 'rpm_backoff' | 'resource_busy';
  attempt?: number;
  maxAttempts?: number;
  fallbackHistory?: Array<{ agentId: string; model?: string; error: string; timestamp?: number }>;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  interruptedByRestart?: boolean;
  deniedByApproval?: boolean;
  hostHandoff?: HostHandoff;
  detailLoaded?: boolean;
}

export interface TaskIndexDiffSummary {
  changedFiles: ChangedFileEntry[];
  statText: string;
  truncated: boolean;
}

export interface TaskIndexEntry {
  taskId: string;
  sessionId?: string;
  agentId: string;
  agentName: string;
  model?: string;
  reasoningEffort?: string;
  permission: PermissionTier;
  additionalDirectories?: string[];
  mode?: TaskMode;
  exclusiveResources?: ExclusiveResource[];
  promptPreview: string;
  promptLength: number;
  requestedCwd: string;
  effectiveCwd: string;
  isolation: IsolationMode;
  isolationFallbackReason?: string;
  worktree?: WorktreeInfo;
  worktreeState?: TaskRecord['worktreeState'];
  requiresDirtyDecision?: boolean;
  dirtyDecision?: DirtyWorkspaceDecision;
  status: TaskStatus;
  stopReason?: string;
  outputTextLength: number;
  error?: string;
  toolActivityCount: number;
  artifactCount?: number;
  diffSummary?: TaskIndexDiffSummary;
  usage?: UsageInfo;
  metrics?: TaskMetrics;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  workflowId?: string;
  nodeId?: string;
  priority?: number;
  queuePosition?: number;
  queueReason?: TaskRecord['queueReason'];
  attempt?: number;
  maxAttempts?: number;
  fallbackHistory?: TaskRecord['fallbackHistory'];
  timeoutMs?: number;
  idleTimeoutMs?: number;
  interruptedByRestart?: boolean;
  deniedByApproval?: boolean;
  hostHandoff?: HostHandoff;
  hasDetail: boolean;
}

export interface TaskIndexFile {
  schemaVersion: 1;
  updatedAt: number;
  activeLimit: number;
  tasks: TaskIndexEntry[];
}

export interface TaskDetailFile {
  schemaVersion: 1;
  task: TaskRecord;
}

export interface TaskArchiveEntry extends TaskIndexEntry {
  archivedAt: number;
}

export interface DashboardState {
  settings: CommanderSettings;
  agents: AgentRuntimeInfo[];
  tasks: TaskRecord[];
  pendingApprovals: PendingApproval[];
  usageSummary?: UsageDashboardSummary;
  worktrees?: ManagedWorktreeSummary[];
  serverTime: number;
  serverVersion?: string;
  stateVersion?: string;
  probingAgents?: boolean;
  scheduling?: SchedulingSnapshot;
  workflows?: WorkflowRecord[];
}

export interface DashboardStateUnchanged {
  unchanged: true;
  stateVersion: string;
  serverTime: number;
  probingAgents?: boolean;
}

export interface FallbackTarget {
  agentId: string;
  model?: string;
  reasoningEffort?: string;
}

export interface SchedulingSettings {
  maxConcurrentTasks: number;
  perAgentMaxConcurrency: Record<string, number>;
  rpmBackoffEnabled: boolean;
  rpmBackoffMaxWaitMs: number;
  defaultTaskTimeoutMs?: number;
  maxTaskTimeoutMs?: number;
  defaultIdleTimeoutMs?: number;
  perAgentIdleTimeoutMs?: Record<string, number>;
  fallbackChains?: Record<string, FallbackTarget[]>;
}

export interface QueuedTaskSnapshot {
  taskId: string;
  agentId: string;
  priority: number;
  position: number;
  reason: 'global_limit' | 'agent_limit' | 'rpm_backoff' | 'resource_busy';
  enqueuedAt: number;
  nextRetryAt?: number;
  waitingForResources?: string[];
}

export interface SchedulingSnapshot {
  maxConcurrentTasks: number;
  runningGlobal: number;
  queuedCount: number;
  runningByAgent: Record<string, number>;
  queuedByAgent: Record<string, number>;
  perAgentMaxConcurrency: Record<string, number>;
  rpmBackoffEnabled: boolean;
  activeResources?: Record<string, string>;
  queuedTasks: QueuedTaskSnapshot[];
}

export type WorkflowStatus =
  | 'running'
  | 'waiting_approval'
  | 'waiting_gate'
  | 'paused'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'cancelled';

export type WorkflowNodeStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_gate'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'cancelled';

export type NodeWorkspaceMode = 'isolated' | 'inherit' | 'integrate' | 'none';

export type WorkflowPattern = 'dag' | 'maker_checker' | 'best_of_n' | 'map_reduce';

export type WorkflowOnNodeError = 'continue_independent' | 'fail_fast' | 'pause_for_commander';

export interface WorkflowBudget {
  maxTotalTokens?: number;
  maxTotalCost?: number;
  currency?: string;
  maxDurationMs?: number;
  onExceed?: 'pause' | 'warn';
}

export interface WorkflowGateDecision {
  action: 'approve' | 'reject';
  note?: string;
  decidedAt: number;
}

export interface WorkflowNode {
  nodeId: string;
  title?: string;
  kind: 'task' | 'gate';
  dependsOn: string[];
  workspaceMode: NodeWorkspaceMode;
  promptTemplate?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: PermissionTier;
  priority?: number;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
  status: WorkflowNodeStatus;
  taskId?: string;
  attemptTaskIds: string[];
  sessionId?: string;
  worktree?: WorktreeInfo;
  worktreeState?: TaskRecord['worktreeState'];
  baseSha?: string;
  gatePrompt?: string;
  gateReason?: string;
  gateDecision?: WorkflowGateDecision;
  conflictFiles?: string[];
  outputText?: string;
  diffSummary?: DiffSummary;
  verifyExitCode?: number;
  verifyOutput?: string;
  error?: string;
  interruptedByRestart?: boolean;
  startedAt?: number;
  completedAt?: number;
}

export interface ConflictFileOverlap {
  file: string;
  nodeIds: string[];
}

export interface WorkflowConflictMatrix {
  hasOverlap: boolean;
  hasConflict: boolean;
  overlaps: ConflictFileOverlap[];
  conflictFiles: string[];
  checkedNodeIds: string[];
  trialMergedNodeIds?: string[];
  error?: string;
}

export interface WorkflowMergeResult {
  ok: boolean;
  dryRun: boolean;
  merged: boolean;
  conflict?: boolean;
  workflowId: string;
  nodeIds: string[];
  changedFiles: ChangedFileEntry[];
  conflictMatrix?: WorkflowConflictMatrix;
  verifyPassed?: boolean;
  verifyExitCode?: number;
  verifyOutput?: string;
  stagingWorktree?: WorktreeInfo;
  note?: string;
  error?: string;
}

export interface WorkflowRecord {
  workflowId: string;
  name: string;
  pattern: WorkflowPattern;
  cwd: string;
  status: WorkflowStatus;
  onNodeError: WorkflowOnNodeError;
  budget?: WorkflowBudget;
  budgetExceededReason?: string;
  nodes: WorkflowNode[];
  patternMeta?: Record<string, unknown>;
  mergeState?: 'pending' | 'merged' | 'conflict' | 'discarded';
  stagingWorktree?: WorktreeInfo;
  lastConflictMatrix?: WorkflowConflictMatrix;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

// === Worktree Enhancement Types ===

export type DirtyWorkspacePolicy = 'ask' | 'snapshot-dirty' | 'head' | 'fail';

export type WorktreeMergeStrategy = 'apply' | 'merge_commit' | 'squash' | 'keep_branch';

export type WorktreeSyncMode = 'rebase' | 'merge';

export interface WorktreeDefaultsConfig {
  dirtyPolicy?: DirtyWorkspacePolicy;
  copyFiles?: string[];
  symlinkDirs?: string[];
  setupCommands?: string[];
  trustedSetupRepos?: string[];
  autoPruneHours?: number;
  gitTimeoutMs?: number;
  setupCommandTimeoutMs?: number;
}

export interface WorktreeDispatchOptions {
  baseRef?: string;
  branchName?: string;
  dirtyPolicy?: DirtyWorkspacePolicy;
  reuseFromTaskId?: string;
  copyFiles?: string[];
  symlinkDirs?: string[];
  setupCommands?: string[];
  allowRepoSetupCommands?: boolean;
}

export interface DirtyWorkspaceDecision {
  requiresDirtyDecision: true;
  repoRoot: string;
  baseBranch: string;
  baseSha: string;
  dirtyFiles: ChangedFileEntry[];
  message: string;
  suggestedOptions: Array<{
    dirtyPolicy: 'snapshot-dirty' | 'head';
    description: string;
  }>;
}

export interface MergeTaskOptions {
  strategy?: WorktreeMergeStrategy;
  files?: string[];
  commitMessage?: string;
  keepBranch?: boolean;
  keepWorktree?: boolean;
}

export interface ManagedWorktreeSummary {
  worktreePath: string;
  repoRoot: string;
  branch?: string;
  baseSha?: string;
  baselineSha?: string;
  baseBranch?: string;
  subdirRel?: string;
  effectiveCwd?: string;
  taskIds: string[];
  state: 'active' | 'merged' | 'discarded' | 'conflict' | 'orphan';
  isOrphan: boolean;
  existsOnDisk: boolean;
  hasUnmergedChanges: boolean;
  changedFileCount: number;
  activeWriterTaskId?: string;
  activeReaderTaskIds: string[];
  ageMs: number;
  isStale: boolean;
  midOperation?: 'rebase' | 'merge';
  mergedFiles?: string[];
}

export interface WorktreePreflightEntry {
  taskId: string;
  worktreePath: string;
  branch: string;
  changedFiles: ChangedFileEntry[];
  canApplyCleanly: boolean;
  conflictFiles: string[];
  midOperation?: 'rebase' | 'merge';
  error?: string;
}

export interface WorktreePairwiseConflict {
  taskIdA: string;
  taskIdB: string;
  method: 'merge-tree' | 'file-overlap';
  hasConflict: boolean;
  conflictFiles: string[];
  overlappingFiles: string[];
}

export interface WorktreePreflightReport {
  repoRoot: string;
  method: 'merge-tree' | 'file-overlap';
  entries: WorktreePreflightEntry[];
  pairwiseConflicts: WorktreePairwiseConflict[];
  recommendedMergeOrder: string[];
  summary: string;
}

export interface WorktreeSyncResult {
  ok: boolean;
  synced: boolean;
  taskId: string;
  worktreePath: string;
  branch: string;
  mode: WorktreeSyncMode;
  targetRef: string;
  targetSha?: string;
  previousBaseSha?: string;
  conflict?: boolean;
  leftConflicts?: boolean;
  aborted?: boolean;
  conflictFiles: string[];
  diffSummary?: DiffSummary;
  note?: string;
  error?: string;
}

export interface WorktreePruneItem {
  worktreePath: string;
  repoRoot: string;
  branch?: string;
  taskIds: string[];
  isOrphan: boolean;
  hasUnmergedChanges: boolean;
  ageMs: number;
  reason?: string;
}

export interface WorktreePruneResult {
  dryRun: boolean;
  maxAgeHours: number;
  includeDirty: boolean;
  removed: WorktreePruneItem[];
  skipped: WorktreePruneItem[];
  prunedBranches: string[];
  note: string;
}

export interface ManageWorktreeInput {
  action: 'list' | 'preflight' | 'sync' | 'prune';
  repoRoot?: string;
  cwd?: string;
  taskId?: string;
  taskIds?: string[];
  mode?: WorktreeSyncMode;
  targetRef?: string;
  leaveConflicts?: boolean;
  abortSync?: boolean;
  dryRun?: boolean;
  maxAgeHours?: number;
  force?: boolean;
  includeDirty?: boolean;
}

export type ManageWorktreeResult =
  | { action: 'list'; worktrees: ManagedWorktreeSummary[]; summary: string }
  | { action: 'preflight'; report: WorktreePreflightReport }
  | { action: 'sync'; result: WorktreeSyncResult }
  | { action: 'prune'; result: WorktreePruneResult };
