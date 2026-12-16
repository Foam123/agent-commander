export type PermissionTier = 'read-only' | 'workspace-write' | 'full-access';

export type CliPermissionTier = 'read-only' | 'workspace-write' | 'workspace-exec' | 'full-access';

export type CliNdjsonDialect = 'dsh' | 'claude' | 'codex' | 'gemini' | 'generic';

export type IsolationMode = 'auto' | 'worktree' | 'none';

export type AgentProtocol = 'acp' | 'cli';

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
}

export interface ModelOption {
  value: string;
  name: string;
  provider?: string;
  description?: string;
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
  quotaStatus?: AgentQuotaStatus;
}

export interface CommanderSettings {
  commanderEnabled: boolean;
  defaultPermission: PermissionTier;
  defaultAgentId: string;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  autoWorktree: boolean;
  defaultWaitMs: number;
  agents: AgentConfig[];
  quotas?: Record<string, AgentQuotaConfig>;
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
  prompt: string;
  requestedCwd: string;
  effectiveCwd: string;
  isolation: IsolationMode;
  isolationFallbackReason?: string;
  worktree?: WorktreeInfo;
  worktreeState?: 'active' | 'merged' | 'discarded' | 'conflict';
  status: TaskStatus;
  stopReason?: string;
  outputText: string;
  thoughtSummary?: string;
  error?: string;
  toolActivities: ToolActivity[];
  pendingApprovals: PendingApproval[];
  diffSummary?: DiffSummary;
  usage?: UsageInfo;
  metrics?: TaskMetrics;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface DashboardState {
  settings: CommanderSettings;
  agents: AgentRuntimeInfo[];
  tasks: TaskRecord[];
  pendingApprovals: PendingApproval[];
  usageSummary?: UsageDashboardSummary;
  serverTime: number;
}
