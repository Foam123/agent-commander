import { z } from 'zod';

export const PermissionTierSchema = z.enum(['read-only', 'workspace-write', 'full-access']);
export const IsolationModeSchema = z.enum(['auto', 'worktree', 'none']);
export const UsageTimeRangeSchema = z.enum(['today', '7d', '30d', 'all']);

export const ListAgentsInputSchema = z.object({
  cwd: z.string().optional().describe('Optional absolute workspace path used when probing ACP agents.'),
  forceProbe: z.boolean().optional().describe('Bypass 60s probe cache and re-query live models.'),
});

export const DispatchTaskInputSchema = z.object({
  prompt: z.string().min(1).describe('Clear task instructions for the external agent.'),
  cwd: z.string().min(1).describe('Absolute working directory for the task.'),
  agentId: z.string().optional().describe('Target agent ID (defaults to configured defaultAgentId, e.g., "dsh").'),
  model: z.string().optional().describe('Optional model override (opaque value, provider/model, or model name).'),
  reasoningEffort: z.string().optional().describe('Optional reasoning effort override if supported by model.'),
  sessionId: z.string().optional().describe('Existing sessionId to resume/rework in the same context and worktree.'),
  permission: PermissionTierSchema.optional().describe('Permission tier override for this task.'),
  isolation: IsolationModeSchema.optional().describe('Worktree isolation mode: auto (default), worktree, or none.'),
  waitMs: z.number().int().min(0).max(150000).optional().describe('Sync wait budget in ms (0 for async fan-out, default 120000).'),
  priority: z.number().int().optional().describe('Optional scheduling priority (higher runs first).'),
  timeoutMs: z.number().int().min(0).optional().describe('Optional task timeout in ms.'),
  ignoreQuota: z
    .boolean()
    .optional()
    .describe('Bypass blocking quota enforcement for this task (use only when explicitly intended).'),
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
});

export const GetTaskStatusInputSchema = z.object({
  taskId: z.string().optional().describe('Optional specific taskId; omit to inspect all tasks and approvals.'),
});

export const CancelTaskInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID to cancel.'),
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
  strategy: z.enum(['apply', 'merge_commit']).optional().describe('Merge strategy: apply (default 3-way patch) or merge_commit.'),
});

export const DiscardTaskInputSchema = z.object({
  taskId: z.string().min(1).describe('Task ID whose worktree changes should be discarded and cleaned up.'),
});

export const OpenCommanderPanelInputSchema = z.object({
  cwd: z.string().optional().describe('Optional workspace path for context.'),
  tab: z.enum(['workers', 'agents', 'usage']).optional().describe('Optional initial UI tab.'),
  usageRange: UsageTimeRangeSchema.optional().describe('Optional usage dashboard time range.'),
});

export const AppGetStateInputSchema = z.object({
  cwd: z.string().optional(),
  forceProbe: z.boolean().optional(),
  usageRange: UsageTimeRangeSchema.optional(),
});

export const AppUpdateSettingsInputSchema = z.object({
  commanderEnabled: z.boolean().optional(),
  defaultPermission: PermissionTierSchema.optional(),
  defaultAgentId: z.string().min(1).optional(),
  defaultModel: z.string().nullable().optional(),
  defaultReasoningEffort: z.string().nullable().optional(),
  autoWorktree: z.boolean().optional(),
  defaultWaitMs: z.number().int().min(0).max(150000).optional(),
});

export const AppSaveAgentInputSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1),
  description: z.string().optional(),
  protocol: z.enum(['acp', 'cli']),
  command: z.string().min(1),
  fallbackCommands: z.array(z.string().min(1)).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
  cliOptions: z
    .object({
      promptVia: z.enum(['arg', 'stdin']),
      argsTemplate: z.array(z.string()),
      resumeArgsTemplate: z.array(z.string()).optional(),
      outputFormat: z.enum(['text', 'ndjson']),
      ndjsonDialect: z.enum(['dsh', 'claude', 'codex', 'gemini', 'generic']).optional(),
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
});

export const AppDeleteAgentInputSchema = z.object({
  agentId: z.string().min(1),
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
});

export const AppDeleteAgentQuotaInputSchema = z.object({
  agentId: z.string().min(1),
  usageRange: UsageTimeRangeSchema.optional(),
});

export const AppResetUsageLedgerInputSchema = z.object({
  agentId: z.string().min(1).optional(),
  beforeTimestamp: z.number().finite().optional(),
  usageRange: UsageTimeRangeSchema.optional(),
});

export const AppExportUsageLedgerInputSchema = z.object({
  format: z.enum(['json', 'csv']),
  range: UsageTimeRangeSchema.optional(),
  usageRange: UsageTimeRangeSchema.optional(),
  agentId: z.string().min(1).optional(),
});

export {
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
