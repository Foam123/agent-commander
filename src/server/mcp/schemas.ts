import { z } from 'zod';

export const PermissionTierSchema = z.enum(['read-only', 'workspace-write', 'full-access']);
export const IsolationModeSchema = z.enum(['auto', 'worktree', 'none']);
export const TaskModeSchema = z.enum(['default', 'computer-use']);
export const AgentCapabilitySchema = z.enum(['computer-use', 'vision', 'browser']);
export const ToolProfileInputSchema = z.enum(['compact', 'full']);
export const UsageTimeRangeSchema = z.enum(['today', '7d', '30d', 'all']);
export const DirtyWorkspacePolicySchema = z.enum(['ask', 'snapshot-dirty', 'head', 'fail']);
export const WorktreeMergeStrategySchema = z.enum(['apply', 'merge_commit', 'squash', 'keep_branch']);
export const WorktreeSyncModeSchema = z.enum(['rebase', 'merge']);

export const ModelGovernancePolicyInputSchema = z.object({
  hiddenModels: z
    .array(z.string())
    .optional()
    .describe('Model patterns hidden from default model lists while still executable when requested explicitly.'),
  blockedModels: z
    .array(z.string())
    .optional()
    .describe('Model patterns hidden from default lists and rejected at execution time.'),
  pinnedModels: z
    .array(z.string())
    .optional()
    .describe('Model patterns pinned to the top of model lists in priority order.'),
  priority: z
    .array(z.string())
    .optional()
    .describe('Read-only input alias for pinnedModels when pinnedModels is omitted.'),
  modelTiers: z
    .record(z.string(), z.string())
    .optional()
    .describe('Map of model patterns to short tier tags (e.g. fast, balanced, premium).'),
  modelNotes: z
    .record(z.string(), z.string())
    .optional()
    .describe('Map of model patterns to short local notes appended to model descriptions.'),
});

export const ModelGovernanceConfigInputSchema = ModelGovernancePolicyInputSchema.extend({
  agents: z
    .record(z.string(), ModelGovernancePolicyInputSchema)
    .optional()
    .describe('Optional per-agent governance overrides keyed by agent ID.'),
});

export const WorktreeDispatchOptionsSchema = z.object({
  baseRef: z.string().min(1).optional().describe('Optional base Git ref (branch, tag, or commit) to branch the worktree from.'),
  branchName: z.string().min(1).optional().describe('Optional custom Git branch name for the worktree.'),
  dirtyPolicy: DirtyWorkspacePolicySchema.optional().describe('How to handle uncommitted changes in the main workspace: ask (default), snapshot-dirty, head, or fail.'),
  reuseFromTaskId: z.string().min(1).optional().describe('Existing taskId whose active worktree should be reused across tasks or agents.'),
  copyFiles: z.array(z.string().min(1)).optional().describe('Relative file paths to copy from the main repository into the worktree (auto-excluded from git).'),
  symlinkDirs: z.array(z.string().min(1)).optional().describe('Relative directory paths to symlink/junction from the main repository into the worktree (auto-excluded from git).'),
  setupCommands: z.array(z.string().min(1)).optional().describe('Post-create setup commands to run inside the worktree effectiveCwd.'),
  allowRepoSetupCommands: z.boolean().optional().describe('Explicitly allow executing setupCommands declared in repository .agent-commander.json.'),
});

export const WorktreeDefaultsInputSchema = z.object({
  dirtyPolicy: DirtyWorkspacePolicySchema.optional(),
  copyFiles: z.array(z.string().min(1)).optional(),
  symlinkDirs: z.array(z.string().min(1)).optional(),
  setupCommands: z.array(z.string().min(1)).optional(),
  trustedSetupRepos: z.array(z.string().min(1)).optional(),
  autoPruneHours: z.number().finite().min(0).max(8760).optional(),
  gitTimeoutMs: z.number().int().min(1000).max(300000).optional(),
  setupCommandTimeoutMs: z.number().int().min(1000).max(600000).optional(),
});

export const ListAgentsInputSchema = z.object({
  cwd: z.string().optional().describe('Optional absolute workspace path used when probing ACP agents.'),
  forceProbe: z.boolean().optional().describe('Bypass 60s probe cache and re-query live models.'),
  includeUnavailable: z
    .boolean()
    .optional()
    .describe('Include uninstalled or disabled presets (default false; omitted presets are summarized via unavailableCount).'),
  includeUsage: z
    .boolean()
    .optional()
    .describe('Include token/cost/speed/quota usage statistics summary (absorbs get_usage_stats).'),
  usageRange: UsageTimeRangeSchema
    .optional()
    .describe('Usage time range when includeUsage=true: today (default), 7d, 30d, or all.'),
  agentId: z
    .string()
    .optional()
    .describe('Optional agent ID filter for usage statistics when includeUsage=true.'),
  includeHiddenModels: z
    .boolean()
    .optional()
    .describe('Include models hidden or blocked by local model governance in returned agent model lists (flagged hidden/blocked).'),
});

export const DispatchTaskInputSchema = z.object({
  prompt: z.string().min(1).describe('Clear task instructions for the external agent.'),
  cwd: z.string().min(1).describe('Absolute working directory for the task.'),
  agentId: z.string().optional().describe('Target agent ID (defaults to configured defaultAgentId, e.g., "dsh").'),
  model: z.string().optional().describe('Optional model override (opaque value, provider/model, or model name).'),
  reasoningEffort: z.string().optional().describe('Optional reasoning effort override if supported by model.'),
  sessionId: z.string().optional().describe('Existing sessionId to resume/rework in the same context and worktree.'),
  permission: PermissionTierSchema.optional().describe('Permission tier override for this task.'),
  additionalDirectories: z
    .array(z.string().min(1))
    .optional()
    .describe(
      'Optional extra absolute directories the worker may read/write outside cwd. Each entry must be an existing absolute directory; synced to DSH sandbox-policy additionalWritableRoots (via --patch overlay) and to ACP session/new/resume/load when the agent advertises additionalDirectories support.',
    ),
  mode: TaskModeSchema.optional().describe('Task execution mode: default or computer-use (acquires exclusive desktop mutex, defaults isolation="none", enforces safer idle watchdog floor, and returns captured screenshots).'),
  isolation: IsolationModeSchema.optional().describe('Worktree isolation mode: auto (default; skipped to none for mode="computer-use"), worktree, or none.'),
  includeImages: z
    .boolean()
    .optional()
    .describe(
      'Inline MCP image control: omit to auto-inline only eligible screenshots/CUA captures (local read_image/read_file images are never auto-inlined), true to explicitly inline the latest saved image artifact (including requiring host opt-in for local read-tool images), false to disable inline images.',
    ),
  waitMs: z.number().int().min(0).max(150000).optional().describe('Sync wait budget in ms (0 for async fan-out, default 120000).'),
  priority: z.number().int().optional().describe('Optional scheduling priority (higher runs first).'),
  timeoutMs: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Optional task timeout in ms (bounded by scheduling.maxTaskTimeoutMs when set). When reasoningEffort is "max" or "xhigh" and this is omitted, the default timeout is raised to max(defaultTaskTimeoutMs * 2, 1200000ms), still clamped by maxTaskTimeoutMs.',
    ),
  idleTimeoutMs: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Optional no-output idle watchdog timeout in ms (0 disables watchdog for this task). When reasoningEffort is "max" or "xhigh" and this is omitted, the idle watchdog is raised to at least 180000ms (still bounded by timeoutMs).',
    ),
  ignoreQuota: z
    .boolean()
    .optional()
    .describe('Bypass blocking quota enforcement for this task (use only when explicitly intended).'),
  worktreeOptions: WorktreeDispatchOptionsSchema
    .optional()
    .describe('Optional advanced Git worktree options (baseRef, branchName, dirtyPolicy, reuseFromTaskId, copyFiles, symlinkDirs, setupCommands).'),
});

export const WaitTaskInputSchema = z.object({
  taskId: z.string().min(1).optional().describe('Task ID returned by dispatch_task.'),
  taskIds: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe('Multiple task IDs to wait on as a batch.'),
  waitMode: z
    .enum(['any', 'all'])
    .optional()
    .describe('Batch wait mode: any (first stop point) or all (default).'),
  waitMs: z.number().int().min(0).max(150000).optional().describe('Wait timeout in ms (0 to poll immediately).'),
  maxOutputChars: z
    .number()
    .int()
    .min(500)
    .max(24000)
    .optional()
    .describe('Optional character budget cap for returned task output text (defaults to compact budget).'),
  includeImages: z
    .boolean()
    .optional()
    .describe(
      'Inline MCP image control for single-task wait: omit to auto-inline only eligible screenshots/CUA captures, true to explicitly include the latest saved image artifact, false to disable inline images.',
    ),
});

export const ManageTaskInputSchema = z.object({
  action: z
    .enum(['status', 'cancel', 'discard', 'complete_host'])
    .describe('Task lifecycle action: status (non-blocking check), cancel, discard (delete worktree), or complete_host (report host subagent result).'),
  taskId: z
    .string()
    .min(1)
    .optional()
    .describe('Target task ID (optional for action="status" to list recent tasks and approvals; required for cancel, discard, complete_host).'),
  status: z
    .enum(['completed', 'failed'])
    .optional()
    .describe('Outcome for action="complete_host" (default: completed).'),
  outputText: z
    .string()
    .optional()
    .describe('Host subagent actual final report for action="complete_host" when status="completed".'),
  error: z
    .string()
    .optional()
    .describe('Failure reason for action="complete_host" when status="failed".'),
  subagentConversationId: z
    .string()
    .optional()
    .describe('Optional host subagent conversation ID for action="complete_host".'),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(150000)
    .optional()
    .describe('Optional wait budget in ms for action="complete_host" to settle (default 30000).'),
  includeImages: z
    .boolean()
    .optional()
    .describe(
      'Inline MCP image control for action="status" with a specific taskId: omit to auto-inline only eligible screenshots/CUA captures, true to explicitly include the latest saved image artifact, false to disable inline images.',
    ),
});

export const GetTaskStatusInputSchema = z.object({
  taskId: z.string().optional().describe('Optional specific taskId; omit to inspect all tasks and approvals.'),
});

export const CancelTaskInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID to cancel.'),
});

export const CompleteHostTaskInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID from a HOST HANDOFF REQUIRED block.'),
  status: z
    .enum(['completed', 'failed'])
    .optional()
    .describe('Outcome of the host subagent run (default: completed).'),
  outputText: z
    .string()
    .optional()
    .describe('The subagent\'s actual final report (required when status="completed").'),
  error: z.string().optional().describe('Failure reason when status="failed".'),
  subagentConversationId: z
    .string()
    .optional()
    .describe('Optional host subagent conversation ID for traceability.'),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(150000)
    .optional()
    .describe('Optional wait budget in ms for the task to settle (default 30000).'),
});

export const ResolveApprovalInputSchema = z.object({
  approvalId: z
    .string()
    .min(1)
    .optional()
    .describe('Pending approvalId from waiting_approval response or status.'),
  approvalIds: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe('Multiple pending approvalIds to resolve as a batch.'),
  workflowId: z
    .string()
    .min(1)
    .optional()
    .describe('Resolve all pending approvals belonging to this workflow.'),
  decision: z.enum(['allow', 'deny']).describe('Allow once or reject this operation.'),
});

export const InspectTaskDiffInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID to inspect diffs for.'),
  file: z.string().optional().describe('Optional relative file path filter.'),
  maxChars: z.number().int().min(500).max(60000).optional().describe('Max diff preview character budget.'),
});

export const MergeTaskInputSchema = z.object({
  taskId: z.string().min(1).describe('Completed worktree taskId to merge into the main workspace.'),
  strategy: WorktreeMergeStrategySchema.optional().describe('Merge strategy: apply (default 3-way patch), merge_commit, squash, or keep_branch.'),
  files: z.array(z.string().min(1)).optional().describe('Optional relative file paths for selective merge (supported by apply and squash).'),
  commitMessage: z.string().min(1).optional().describe('Optional commit message for merge_commit, squash, or keep_branch.'),
  keepBranch: z.boolean().optional().describe('Keep the worktree Git branch after merging.'),
  keepWorktree: z.boolean().optional().describe('Keep the worktree directory active after merging.'),
});

export const DiscardTaskInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID whose worktree changes should be discarded and cleaned up.'),
});

export const OpenCommanderPanelInputSchema = z.object({
  cwd: z.string().optional().describe('Optional workspace path for context.'),
  tab: z.enum(['workers', 'agents', 'usage']).optional().describe('Optional initial UI tab.'),
  usageRange: UsageTimeRangeSchema.optional().describe('Optional usage dashboard time range.'),
  includeUsage: z.boolean().optional(),
});

export const AppGetStateInputSchema = z.object({
  cwd: z.string().optional(),
  forceProbe: z.boolean().optional(),
  usageRange: UsageTimeRangeSchema.optional(),
  knownVersion: z.string().min(1).optional(),
  includeUsage: z.boolean().optional(),
  probeAgentIds: z.array(z.string().min(1)).optional(),
});

export const AppUpdateSettingsInputSchema = z.object({
  commanderEnabled: z.boolean().optional(),
  defaultPermission: PermissionTierSchema.optional(),
  enforceSettingsPermission: z.boolean().optional(),
  interceptNativeSwarm: z.boolean().optional(),
  defaultAgentId: z.string().min(1).optional(),
  defaultModel: z.string().nullable().optional(),
  defaultReasoningEffort: z.string().nullable().optional(),
  autoWorktree: z.boolean().optional(),
  defaultWaitMs: z.number().int().min(0).max(150000).optional(),
  toolProfile: ToolProfileInputSchema.optional(),
  worktreeDefaults: WorktreeDefaultsInputSchema.nullable().optional(),
  modelGovernance: ModelGovernanceConfigInputSchema.nullable().optional(),
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppSaveAgentInputSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1),
  description: z.string().optional(),
  verificationTier: z.enum(['verified', 'acp-standard', 'experimental']).optional(),
  capabilities: z.array(AgentCapabilitySchema).optional(),
  protocol: z.enum(['acp', 'cli', 'host']),
  command: z.string().min(1),
  fallbackCommands: z.array(z.string().min(1)).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
  defaultModel: z.string().nullable().optional(),
  defaultReasoningEffort: z.string().nullable().optional(),
  modelGovernance: ModelGovernancePolicyInputSchema.nullable().optional(),
  cliOptions: z
    .object({
      promptVia: z.enum(['arg', 'stdin']),
      argsTemplate: z.array(z.string()),
      resumeArgsTemplate: z.array(z.string()).optional(),
      outputFormat: z.enum(['text', 'ndjson']),
      ndjsonDialect: z.enum(['dsh', 'claude', 'codex', 'gemini', 'opencode', 'generic']).optional(),
      sessionIdField: z.string().optional(),
      permissionArgs: z
        .object({
          'read-only': z.array(z.string()).optional(),
          'workspace-write': z.array(z.string()).optional(),
          'workspace-exec': z.array(z.string()).optional(),
          'full-access': z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppDeleteAgentInputSchema = z.object({
  agentId: z.string().min(1),
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const GetUsageStatsInputSchema = z.object({
  range: UsageTimeRangeSchema.optional().describe('Usage time range: today (default), 7d, 30d, or all.'),
  usageRange: UsageTimeRangeSchema.optional().describe('Alias for range.'),
  agentId: z.string().optional().describe('Optional agent ID filter.'),
});

const PricingConfigInputSchema = z.object({
  currency: z.string().min(1),
  inputPerMillion: z.number().finite().min(0),
  outputPerMillion: z.number().finite().min(0),
  cachedInputPerMillion: z.number().finite().min(0).optional(),
});

export const AppSaveAgentQuotaInputSchema = z.object({
  agentId: z.string().min(1),
  usageRange: UsageTimeRangeSchema.optional(),
  dailyTokenLimit: z.number().finite().min(0).optional(),
  monthlyTokenLimit: z.number().finite().min(0).optional(),
  dailyCostLimit: z.number().finite().min(0).optional(),
  monthlyCostLimit: z.number().finite().min(0).optional(),
  rpmLimit: z.number().finite().min(0).optional(),
  tpmLimit: z.number().finite().min(0).optional(),
  warnThresholdPct: z.number().finite().min(1).max(100).optional(),
  enforcement: z.enum(['warn', 'block']).default('warn'),
  pricing: PricingConfigInputSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppDeleteAgentQuotaInputSchema = z.object({
  agentId: z.string().min(1),
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppResetUsageLedgerInputSchema = z.object({
  agentId: z.string().min(1).optional(),
  beforeTimestamp: z.number().finite().optional(),
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppExportUsageLedgerInputSchema = z.object({
  format: z.enum(['json', 'csv']),
  range: UsageTimeRangeSchema.optional(),
  usageRange: UsageTimeRangeSchema.optional(),
  agentId: z.string().min(1).optional(),
});

export {
  AppClearWorkflowHistoryInputSchema,
  AppDeleteWorkflowInputSchema,
  AppGetWorkflowsInputSchema,
  AppManageWorkflowInputSchema,
  AppMergeWorkflowInputSchema,
  AppResolveApprovalsBatchInputSchema,
  AppUpdateSchedulingInputSchema,
  DispatchWorkflowInputSchema,
  FallbackTargetInputSchema,
  ManageWorkflowInputSchema,
  MergeWorkflowInputSchema,
  WaitWorkflowInputSchema,
  WorkflowBudgetInputSchema,
  WorkflowNodeInputSchema,
} from './workflow-tools.js';

const BaseManageWorktreeFields = {
  repoRoot: z.string().min(1).optional().describe('Optional repository root filter for list, preflight, or prune.'),
  cwd: z.string().min(1).optional().describe('Optional working directory inside a Git repo for list, preflight, or prune.'),
  taskId: z.string().min(1).optional().describe('Target taskId for action="sync", "diff", or "merge".'),
  taskIds: z.array(z.string().min(1)).optional().describe('Optional list of taskIds for action="preflight".'),
  mode: WorktreeSyncModeSchema.optional().describe('Sync mode for action="sync": rebase (default) or merge.'),
  targetRef: z.string().min(1).optional().describe('Target ref to sync onto (defaults to current main repo branch/HEAD).'),
  leaveConflicts: z.boolean().optional().describe('When sync hits conflicts, keep conflicted state in the worktree instead of aborting (default false).'),
  abortSync: z.boolean().optional().describe('Abort an unfinished rebase/merge previously left in the worktree.'),
  dryRun: z.boolean().optional().describe('Preview prune candidates without deleting anything.'),
  maxAgeHours: z.number().finite().min(0).max(8760).optional().describe('Minimum age in hours before clean/orphan worktrees are pruned.'),
  force: z.boolean().optional().describe('Include dirty/unmerged inactive worktrees when pruning (alias for includeDirty; default false).'),
  includeDirty: z.boolean().optional().describe('Include dirty/unmerged inactive worktrees when pruning (default false).'),
};

export const ManageWorktreeInputSchema = z.object({
  action: z
    .enum(['list', 'preflight', 'sync', 'prune', 'diff', 'merge'])
    .describe('Worktree action: list, preflight, sync, prune, diff (inspect task diff), or merge (merge task worktree).'),
  ...BaseManageWorktreeFields,
  file: z.string().optional().describe('Optional relative file path filter for action="diff".'),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(60000)
    .optional()
    .describe('Max diff preview character budget for action="diff" (defaults to 12000).'),
  strategy: WorktreeMergeStrategySchema
    .optional()
    .describe('Merge strategy for action="merge": apply (default 3-way patch), merge_commit, squash, or keep_branch.'),
  files: z
    .array(z.string().min(1))
    .optional()
    .describe('Optional relative file paths for selective merge when action="merge".'),
  commitMessage: z
    .string()
    .min(1)
    .optional()
    .describe('Optional commit message for action="merge" (merge_commit, squash, or keep_branch).'),
  keepBranch: z.boolean().optional().describe('Keep the worktree Git branch after action="merge".'),
  keepWorktree: z.boolean().optional().describe('Keep the worktree directory active after action="merge".'),
});

export const AppResolveApprovalInputSchema = ResolveApprovalInputSchema.extend({
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppCancelTaskInputSchema = CancelTaskInputSchema.extend({
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppMergeTaskInputSchema = MergeTaskInputSchema.extend({
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppDiscardTaskInputSchema = DiscardTaskInputSchema.extend({
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppGetTaskDetailInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID to lazy-load full task detail for.'),
});

export const AppGetTaskArtifactInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID owning the visual artifact.'),
  artifactId: z.string().min(1).describe('Artifact ID to fetch as a base64 data URL for panel preview.'),
});

export const AppDeleteTaskInputSchema = z.object({
  taskId: z.string().min(1).describe('Terminal task ID (completed, failed, or cancelled) to delete from history.'),
  discardWorktree: z
    .boolean()
    .optional()
    .describe('Discard an active/unmerged worktree before deleting the task.'),
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppClearTaskHistoryInputSchema = z.object({
  statuses: z
    .array(z.enum(['completed', 'failed', 'cancelled']))
    .optional()
    .describe('Terminal task statuses eligible for removal (defaults to completed, failed, and cancelled).'),
  discardWorktrees: z
    .boolean()
    .optional()
    .describe('Discard active/unmerged worktrees before removing their tasks.'),
  excludeWorkflowTasks: z
    .boolean()
    .optional()
    .describe('Keep tasks that belong to a workflow.'),
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppManageWorktreeInputSchema = z.object({
  action: z.enum(['list', 'preflight', 'sync', 'prune']).describe('Worktree management action: list, preflight, sync, or prune.'),
  ...BaseManageWorktreeFields,
  usageRange: UsageTimeRangeSchema.optional(),
  includeUsage: z.boolean().optional(),
});
