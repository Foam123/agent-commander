import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type {
  HostHandoff,
  WorkflowMergeResult,
  WorkflowNode,
  WorkflowRecord,
} from '../../shared/types.js';
import type { ConfigStore, SchedulingSettingsPatch } from '../config/store.js';
import type { TaskManager } from '../tasks/manager.js';
import {
  WorkflowEngine,
  type DispatchWorkflowInput,
  type ManageWorkflowInput,
  type ManageWorkflowResult,
  type MergeWorkflowInput,
} from '../workflows/engine.js';
import { formatHostHandoffBlock } from './host-handoff-text.js';

// Kept local (rather than imported from schemas.ts) so schemas.ts can safely
// re-export this module without creating a circular evaluation order.
const PermissionTierInputSchema = z.enum(['read-only', 'workspace-write', 'full-access']);
const UsageTimeRangeInputSchema = z.enum(['today', '7d', '30d', 'all']);

export const FallbackTargetInputSchema = z.object({
  agentId: z.string().min(1).describe('Fallback agent ID.'),
  model: z.string().optional().describe('Optional fallback model.'),
  reasoningEffort: z.string().optional().describe('Optional fallback reasoning effort.'),
});

export const WorkflowBudgetInputSchema = z.object({
  maxTotalTokens: z.number().int().min(0).optional(),
  maxTotalCost: z.number().finite().min(0).optional(),
  currency: z.string().min(1).optional(),
  maxDurationMs: z.number().int().min(0).optional(),
  onExceed: z.enum(['pause', 'warn']).optional(),
});

export const WorkflowNodeInputSchema = z.object({
  nodeId: z.string().min(1).describe('Unique node ID within the workflow.'),
  title: z.string().optional(),
  kind: z.enum(['task', 'gate']).optional().describe('Node kind: task (default) or human gate.'),
  dependsOn: z.array(z.string().min(1)).optional().describe('Upstream nodeIds this node waits for.'),
  workspaceMode: z.enum(['isolated', 'inherit', 'integrate', 'none']).optional(),
  promptTemplate: z.string().optional(),
  agentId: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  permission: PermissionTierInputSchema.optional(),
  priority: z.number().int().optional(),
  timeoutMs: z.number().int().min(1).optional(),
  maxRetries: z.number().int().min(0).optional(),
  fallbackChain: z.array(FallbackTargetInputSchema).optional(),
  gatePrompt: z.string().optional(),
});

const MakerConfigInputSchema = z.object({
  agentId: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  permission: PermissionTierInputSchema.optional(),
  timeoutMs: z.number().int().min(1).optional(),
  maxRetries: z.number().int().min(0).optional(),
  fallbackChain: z.array(FallbackTargetInputSchema).optional(),
});

const CheckerConfigInputSchema = z.object({
  agentId: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  criteria: z.string().optional(),
  timeoutMs: z.number().int().min(1).optional(),
  maxRetries: z.number().int().min(0).optional(),
  fallbackChain: z.array(FallbackTargetInputSchema).optional(),
});

const MakerCheckerConfigInputSchema = z.object({
  name: z.string().optional(),
  cwd: z.string().min(1).optional(),
  prompt: z.string().min(1),
  maker: MakerConfigInputSchema.optional(),
  checker: CheckerConfigInputSchema.optional(),
  maxRounds: z.number().int().min(1).max(10).optional(),
  verifyCommand: z.string().optional(),
});

const BestOfNCandidateInputSchema = z.object({
  id: z.string().optional(),
  title: z.string().optional(),
  agentId: z.string().min(1),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  permission: PermissionTierInputSchema.optional(),
  timeoutMs: z.number().int().min(1).optional(),
  maxRetries: z.number().int().min(0).optional(),
  fallbackChain: z.array(FallbackTargetInputSchema).optional(),
});

const BestOfNJudgeInputSchema = z.object({
  agentId: z.string().min(1),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  criteria: z.string().optional(),
});

const BestOfNConfigInputSchema = z.object({
  name: z.string().optional(),
  cwd: z.string().min(1).optional(),
  prompt: z.string().min(1),
  candidates: z.array(BestOfNCandidateInputSchema).min(2),
  verifyCommand: z.string().optional(),
  judge: BestOfNJudgeInputSchema.optional(),
});

const MapReduceMapAgentInputSchema = z.object({
  agentId: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  permission: PermissionTierInputSchema.optional(),
  workspaceMode: z.enum(['isolated', 'inherit', 'integrate', 'none']).optional(),
  timeoutMs: z.number().int().min(1).optional(),
  maxRetries: z.number().int().min(0).optional(),
  fallbackChain: z.array(FallbackTargetInputSchema).optional(),
});

const MapReduceReduceAgentInputSchema = z.object({
  agentId: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  permission: PermissionTierInputSchema.optional(),
  workspaceMode: z.enum(['none', 'integrate']).optional(),
  timeoutMs: z.number().int().min(1).optional(),
  maxRetries: z.number().int().min(0).optional(),
  fallbackChain: z.array(FallbackTargetInputSchema).optional(),
});

const MapReduceConfigInputSchema = z.object({
  name: z.string().optional(),
  cwd: z.string().min(1).optional(),
  items: z.array(z.union([z.record(z.string(), z.unknown()), z.string()])).min(1),
  mapPromptTemplate: z.string().min(1),
  mapAgent: MapReduceMapAgentInputSchema.optional(),
  reducePromptTemplate: z.string().optional(),
  reduceAgent: MapReduceReduceAgentInputSchema.optional(),
});

export const DispatchWorkflowInputSchema = z.object({
  pattern: z
    .enum(['dag', 'maker_checker', 'best_of_n', 'map_reduce'])
    .optional()
    .describe('Workflow collaboration pattern (default: dag).'),
  name: z.string().optional(),
  cwd: z.string().min(1).describe('Absolute workspace directory for the workflow.'),
  onNodeError: z.enum(['continue_independent', 'fail_fast', 'pause_for_commander']).optional(),
  budget: WorkflowBudgetInputSchema.optional(),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(150000)
    .optional()
    .describe('Initial wait budget in ms (0 for async dispatch).'),
  nodes: z.array(WorkflowNodeInputSchema).optional(),
  makerChecker: MakerCheckerConfigInputSchema.optional(),
  bestOfN: BestOfNConfigInputSchema.optional(),
  mapReduce: MapReduceConfigInputSchema.optional(),
  prompt: z.string().optional(),
  maker: MakerConfigInputSchema.optional(),
  checker: CheckerConfigInputSchema.optional(),
  maxRounds: z.number().int().min(1).max(10).optional(),
  verifyCommand: z.string().optional(),
  candidates: z.array(BestOfNCandidateInputSchema).optional(),
  judge: BestOfNJudgeInputSchema.optional(),
  items: z.array(z.union([z.record(z.string(), z.unknown()), z.string()])).optional(),
  mapPromptTemplate: z.string().optional(),
  mapAgent: MapReduceMapAgentInputSchema.optional(),
  reducePromptTemplate: z.string().optional(),
  reduceAgent: MapReduceReduceAgentInputSchema.optional(),
});

export const WaitWorkflowInputSchema = z.object({
  workflowId: z.string().min(1),
  mode: z.enum(['any_event', 'all_done']).optional(),
  waitMs: z.number().int().min(0).max(150000).optional(),
});

export const ManageWorkflowInputSchema = z.object({
  workflowId: z
    .string()
    .min(1)
    .optional()
    .describe('Workflow ID. Required for every action except prune_worktrees.'),
  action: z.enum([
    'status',
    'add_nodes',
    'approve_gate',
    'retry_node',
    'resume',
    'pause',
    'cancel',
    'select_winner',
    'spawn_conflict_resolver',
    'prune_worktrees',
  ]),
  nodes: z.array(WorkflowNodeInputSchema).optional(),
  nodeId: z.string().min(1).optional(),
  decision: z.enum(['approve', 'reject']).optional(),
  note: z.string().optional(),
  agentId: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  promptTemplate: z.string().optional(),
  winnerNodeId: z.string().min(1).optional(),
  autoMerge: z.boolean().optional(),
  strategy: z.enum(['apply', 'merge_commit']).optional(),
  verifyCommand: z.string().optional(),
  verifyTimeoutMs: z.number().int().min(1).optional(),
  dryRun: z.boolean().optional(),
});

export const MergeWorkflowInputSchema = z.object({
  workflowId: z.string().min(1),
  nodeIds: z.array(z.string().min(1)).optional(),
  dryRun: z.boolean().optional(),
  strategy: z.enum(['apply', 'merge_commit']).optional(),
  verifyCommand: z.string().optional(),
  verifyTimeoutMs: z.number().int().min(1).optional(),
  keepStagingOnConflict: z.boolean().optional(),
});

export const AppGetWorkflowsInputSchema = z.object({
  workflowId: z.string().min(1).optional(),
});

export const AppManageWorkflowInputSchema = ManageWorkflowInputSchema.extend({
  usageRange: UsageTimeRangeInputSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppMergeWorkflowInputSchema = MergeWorkflowInputSchema.extend({
  usageRange: UsageTimeRangeInputSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppDeleteWorkflowInputSchema = z.object({
  workflowId: z.string().min(1).describe('Terminal workflow ID to delete from history.'),
  discardWorktrees: z
    .boolean()
    .optional()
    .describe('Discard active/unmerged node worktrees and any staging worktree before deleting.'),
  deleteTasks: z
    .boolean()
    .optional()
    .describe('Cascade-delete child tasks belonging to the workflow (default true).'),
  usageRange: UsageTimeRangeInputSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppClearWorkflowHistoryInputSchema = z.object({
  statuses: z
    .array(z.enum(['completed', 'partial_failed', 'failed', 'cancelled']))
    .optional()
    .describe('Terminal workflow statuses eligible for removal (defaults to completed, partial_failed, failed, and cancelled).'),
  discardWorktrees: z
    .boolean()
    .optional()
    .describe('Discard active/unmerged node worktrees and staging worktrees before removing workflows.'),
  deleteTasks: z
    .boolean()
    .optional()
    .describe('Cascade-delete child tasks belonging to removed workflows (default true).'),
  usageRange: UsageTimeRangeInputSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppResolveApprovalsBatchInputSchema = z.object({
  approvalIds: z.array(z.string().min(1)).min(1).optional(),
  workflowId: z.string().min(1).optional(),
  decision: z.enum(['allow', 'deny']),
  usageRange: UsageTimeRangeInputSchema.optional(),
  includeUsage: z.boolean().optional(),
});

export const AppUpdateSchedulingInputSchema = z.object({
  maxConcurrentTasks: z.number().int().min(1).optional(),
  perAgentMaxConcurrency: z.record(z.string(), z.number().int().min(1)).optional(),
  rpmBackoffEnabled: z.boolean().optional(),
  rpmBackoffMaxWaitMs: z.number().finite().min(0).optional(),
  defaultTaskTimeoutMs: z.number().finite().min(0).nullable().optional(),
  fallbackChains: z.record(z.string(), z.array(FallbackTargetInputSchema)).optional(),
  usageRange: UsageTimeRangeInputSchema.optional(),
  includeUsage: z.boolean().optional(),
});

const APP_ONLY_META = {
  ui: {
    visibility: ['app'] as Array<'app' | 'model'>,
  },
};

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true };

const NODE_OUTPUT_LIMIT = 12000;
const NODE_DIFF_PREVIEW_LIMIT = 2000;
const NODE_VERIFY_OUTPUT_LIMIT = 2000;
const MERGE_VERIFY_OUTPUT_LIMIT = 4000;
const SUMMARY_TEXT_LIMIT = 240;

function truncateText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... [truncated]`;
}

function truncateLine(text: string, limit = SUMMARY_TEXT_LIMIT): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= limit) return singleLine;
  return `${singleLine.slice(0, limit - 3)}...`;
}

function compactNodeForModel(node: WorkflowNode): Record<string, unknown> {
  return {
    nodeId: node.nodeId,
    title: node.title,
    kind: node.kind,
    status: node.status,
    dependsOn: node.dependsOn,
    workspaceMode: node.workspaceMode,
    agentId: node.agentId,
    model: node.model,
    reasoningEffort: node.reasoningEffort,
    permission: node.permission,
    priority: node.priority,
    timeoutMs: node.timeoutMs,
    maxRetries: node.maxRetries,
    taskId: node.taskId,
    attemptTaskIds: node.attemptTaskIds,
    sessionId: node.sessionId,
    worktree: node.worktree
      ? {
          branch: node.worktree.branch,
          worktreePath: node.worktree.worktreePath,
          repoRoot: node.worktree.repoRoot,
        }
      : undefined,
    worktreeState: node.worktreeState,
    gatePrompt: node.gatePrompt !== undefined ? truncateText(node.gatePrompt, 1000) : undefined,
    gateReason: node.gateReason,
    gateDecision: node.gateDecision,
    conflictFiles: node.conflictFiles,
    outputText:
      node.outputText !== undefined ? truncateText(node.outputText, NODE_OUTPUT_LIMIT) : undefined,
    diffSummary: node.diffSummary
      ? {
          changedFiles: node.diffSummary.changedFiles,
          statText: node.diffSummary.statText,
          diffPreview: truncateText(node.diffSummary.diffPreview, NODE_DIFF_PREVIEW_LIMIT),
          truncated: node.diffSummary.truncated,
        }
      : undefined,
    verifyExitCode: node.verifyExitCode,
    verifyOutput:
      node.verifyOutput !== undefined
        ? truncateText(node.verifyOutput, NODE_VERIFY_OUTPUT_LIMIT)
        : undefined,
    error: node.error,
    interruptedByRestart: node.interruptedByRestart,
    startedAt: node.startedAt,
    completedAt: node.completedAt,
  };
}

function compactWorkflowForModel(workflow: WorkflowRecord): Record<string, unknown> {
  return {
    workflowId: workflow.workflowId,
    name: workflow.name,
    pattern: workflow.pattern,
    cwd: workflow.cwd,
    status: workflow.status,
    onNodeError: workflow.onNodeError,
    budget: workflow.budget,
    budgetExceededReason: workflow.budgetExceededReason,
    mergeState: workflow.mergeState,
    stagingWorktree: workflow.stagingWorktree
      ? {
          branch: workflow.stagingWorktree.branch,
          worktreePath: workflow.stagingWorktree.worktreePath,
          repoRoot: workflow.stagingWorktree.repoRoot,
        }
      : undefined,
    lastConflictMatrix: workflow.lastConflictMatrix,
    patternMeta: workflow.patternMeta,
    nodes: workflow.nodes.map(compactNodeForModel),
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
    completedAt: workflow.completedAt,
  };
}

function compactMergeResultForModel(result: WorkflowMergeResult): Record<string, unknown> {
  return {
    ...result,
    verifyOutput:
      result.verifyOutput !== undefined
        ? truncateText(result.verifyOutput, MERGE_VERIFY_OUTPUT_LIMIT)
        : undefined,
  };
}

function formatWorkflowSummary(workflow: WorkflowRecord): string {
  const header = `Workflow [${workflow.workflowId}] "${workflow.name}" pattern=${workflow.pattern} status=${workflow.status} nodes=${workflow.nodes.length}`;
  const meta = [
    `cwd=${workflow.cwd}`,
    `onNodeError=${workflow.onNodeError}`,
    ...(workflow.mergeState ? [`mergeState=${workflow.mergeState}`] : []),
    ...(workflow.budgetExceededReason
      ? [`budgetExceeded=${truncateLine(workflow.budgetExceededReason)}`]
      : []),
  ].join(' ');
  const nodeLines = workflow.nodes.map((node) => {
    const parts = [
      `kind=${node.kind}`,
      `deps=${node.dependsOn.length > 0 ? node.dependsOn.join(',') : 'none'}`,
      `ws=${node.workspaceMode}`,
    ];
    if (node.taskId) parts.push(`task=${node.taskId}`);
    if (node.status === 'waiting_gate' && node.gatePrompt) {
      parts.push(`gate="${truncateLine(node.gatePrompt)}"`);
    }
    if (node.status === 'waiting_approval') parts.push('approval-required');
    if (node.error) parts.push(`error="${truncateLine(node.error)}"`);
    return `- ${node.nodeId} [${node.status}] ${parts.join(' ')}`;
  });
  const hints: string[] = [];
  if (workflow.status === 'waiting_approval') {
    hints.push(
      'Pending approval(s) require resolve_approval(...) or manage_workflow(action="status") to inspect approvalIds.',
    );
  }
  if (workflow.status === 'waiting_gate') {
    hints.push(
      `Gate waiting: call manage_workflow(workflowId="${workflow.workflowId}", action="approve_gate", decision="approve"|"reject").`,
    );
  }
  if (workflow.status === 'completed') {
    hints.push(`Merge changes with merge_workflow(workflowId="${workflow.workflowId}").`);
  }
  return [header, meta, ...nodeLines, ...hints].join('\n');
}

function formatPendingHostHandoffsSection(
  entries: Array<{ nodeId?: string; handoff: HostHandoff }>,
): string | undefined {
  if (entries.length === 0) return undefined;
  const lines = [`Pending host handoffs (${entries.length}):`];
  for (const { nodeId, handoff } of entries) {
    lines.push(
      `${nodeId ? `node=${nodeId} ` : ''}[${handoff.taskId}] agent=${handoff.agentId} status=running${handoff.sessionId ? ` session=${handoff.sessionId}` : ''}`,
    );
    lines.push(formatHostHandoffBlock(handoff));
  }
  return lines.join('\n');
}

function collectWorkflowPendingHostHandoffs(
  workflow: WorkflowRecord,
  taskManager: TaskManager,
): Array<{ nodeId: string; handoff: HostHandoff }> {
  const entries: Array<{ nodeId: string; handoff: HostHandoff }> = [];
  if (typeof taskManager.getTask !== 'function') return entries;
  for (const node of workflow.nodes) {
    if (!node.taskId) continue;
    const task = taskManager.getTask(node.taskId);
    if (task && task.status === 'running' && task.hostHandoff?.state === 'pending') {
      entries.push({ nodeId: node.nodeId, handoff: task.hostHandoff });
    }
  }
  return entries;
}

function formatWorkflowWithHostHandoffs(
  workflow: WorkflowRecord,
  taskManager: TaskManager,
): string {
  const section = formatPendingHostHandoffsSection(
    collectWorkflowPendingHostHandoffs(workflow, taskManager),
  );
  return section ? `${formatWorkflowSummary(workflow)}\n${section}` : formatWorkflowSummary(workflow);
}

function formatManageResultText(result: ManageWorkflowResult): string {
  const lines = [
    `manage_workflow action=${result.action} ok=${result.ok}`,
    formatWorkflowSummary(result.workflow),
  ];
  if (result.node) {
    lines.push(
      `node=${result.node.nodeId} status=${result.node.status}${result.node.taskId ? ` task=${result.node.taskId}` : ''}`,
    );
  }
  if (result.pendingApprovals && result.pendingApprovals.length > 0) {
    lines.push(`pendingApprovals=${result.pendingApprovals.length}:`);
    for (const approval of result.pendingApprovals) {
      lines.push(
        `- ${approval.approvalId} task=${approval.taskId} tool=${approval.toolName} summary="${truncateLine(approval.summary)}"`,
      );
    }
  }
  if (result.pendingHostHandoffs && result.pendingHostHandoffs.length > 0) {
    const nodeIdByTaskId = new Map<string, string>();
    for (const node of result.workflow.nodes) {
      if (node.taskId) nodeIdByTaskId.set(node.taskId, node.nodeId);
    }
    const section = formatPendingHostHandoffsSection(
      result.pendingHostHandoffs.map((handoff) => ({
        nodeId: nodeIdByTaskId.get(handoff.taskId),
        handoff,
      })),
    );
    if (section) lines.push(section);
  }
  if (result.usageTotals) {
    const costParts = Object.entries(result.usageTotals.totalCostByCurrency).map(
      ([currency, amount]) => `${amount} ${currency}`,
    );
    lines.push(
      `usage: tasks=${result.usageTotals.totalTasks} tokens=${result.usageTotals.totalTokens} cost=${costParts.join(', ') || `0 ${result.usageTotals.currency}`} duration=${result.usageTotals.durationMs}ms`,
    );
  }
  if (result.scheduling) {
    lines.push(
      `scheduling: running=${result.scheduling.runningGlobal}/${result.scheduling.maxConcurrentTasks} queued=${result.scheduling.queuedCount} rpmBackoff=${result.scheduling.rpmBackoffEnabled}`,
    );
  }
  if (result.mergeResult ?? result.merge) {
    lines.push(formatMergeResultText((result.mergeResult ?? result.merge) as WorkflowMergeResult));
  }
  if (result.orphans) {
    lines.push(`orphans=${result.orphans.length}`);
  }
  if (result.pruned) {
    lines.push(
      `pruned: dirs=${result.pruned.removedDirs.length} branches=${result.pruned.removedBranches.length} errors=${result.pruned.errors.length}`,
    );
  }
  if (result.errors && result.errors.length > 0) {
    lines.push(`errors: ${result.errors.join('; ')}`);
  }
  if (result.note) {
    lines.push(result.note);
  }
  return lines.join('\n');
}

function compactManageResultForModel(result: ManageWorkflowResult): Record<string, unknown> {
  return {
    ...result,
    workflow: compactWorkflowForModel(result.workflow),
    node: result.node ? compactNodeForModel(result.node) : undefined,
    mergeResult: result.mergeResult
      ? compactMergeResultForModel(result.mergeResult)
      : undefined,
    merge: result.merge ? compactMergeResultForModel(result.merge) : undefined,
  };
}

function formatMergeResultText(result: WorkflowMergeResult): string {
  const nodeList = result.nodeIds.length > 0 ? result.nodeIds.join(', ') : 'none';
  const header = result.dryRun
    ? result.ok
      ? `Merge dry-run for workflow ${result.workflowId} succeeded (no conflicts; nodes=${nodeList}). ${result.note ?? ''}`
      : `Merge dry-run for workflow ${result.workflowId} failed: ${result.error ?? 'conflict'}`
    : result.merged
      ? `Merged workflow ${result.workflowId} (${result.changedFiles.length} file(s), nodes=${nodeList}). ${result.note ?? ''}`
      : `Merge blocked for workflow ${result.workflowId} (nodes=${nodeList}): ${result.error ?? 'conflict'}`;
  const extra: string[] = [];
  if (result.changedFiles.length > 0) {
    extra.push(
      `Changed files (${result.changedFiles.length}): ${result.changedFiles
        .slice(0, 30)
        .map((file) => `${file.status}:${file.path}`)
        .join(', ')}`,
    );
  }
  if (result.conflict) {
    const files = result.conflictMatrix?.conflictFiles ?? [];
    extra.push(`Conflict detected${files.length > 0 ? `: ${files.join(', ')}` : ''}.`);
  }
  if (result.verifyExitCode !== undefined) {
    extra.push(
      `Verification exit code: ${result.verifyExitCode}${result.verifyPassed === false ? ' (failed)' : ''}`,
    );
  }
  if (result.stagingWorktree) {
    extra.push(`Staging worktree preserved at ${result.stagingWorktree.worktreePath}.`);
  }
  return [header, ...extra].join('\n');
}

export function registerWorkflowMcpTools(
  server: McpServer,
  deps: {
    configStore: ConfigStore;
    taskManager: TaskManager;
    workflowEngine?: WorkflowEngine;
  },
): void {
  const { configStore, taskManager, workflowEngine } = deps;
  let lazyEngine: WorkflowEngine | undefined;
  let lazyEngineLoad: Promise<WorkflowEngine> | undefined;

  const resolveWorkflowEngine = async (): Promise<WorkflowEngine> => {
    if (workflowEngine) return workflowEngine;
    if (typeof taskManager.onTaskEvent !== 'function') {
      throw new Error(
        'Workflow tools require a WorkflowEngine. Provide workflowEngine to createCommanderMcpServer or use a TaskManager that supports task events.',
      );
    }
    if (!lazyEngine) {
      lazyEngine = new WorkflowEngine(configStore, taskManager);
      const engine = lazyEngine;
      lazyEngineLoad = engine.load().then(() => engine);
    }
    return await (lazyEngineLoad as Promise<WorkflowEngine>);
  };

  server.registerTool(
    'dispatch_workflow',
    {
      title: 'Dispatch Workflow',
      description:
        'Dispatch an autonomous multi-node workflow (DAG, maker-checker, best-of-n arena, or map-reduce) to external agents with dependency injection, worktree isolation, gates, budgets, and fallback chains. Nodes with agentId="antigravity-subagent" route work back to the host\'s own built-in subagents (Orchestrator mode); responses include a Pending host handoffs section to execute with invoke_subagent and report via complete_host_task.',
      inputSchema: DispatchWorkflowInputSchema,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const workflow = await engine.dispatchWorkflow(args as DispatchWorkflowInput);
      return {
        content: [{ type: 'text', text: formatWorkflowWithHostHandoffs(workflow, taskManager) }],
        structuredContent: compactWorkflowForModel(workflow),
      };
    },
  );

  server.registerTool(
    'wait_workflow',
    {
      title: 'Wait for Workflow',
      description:
        'Wait for a dispatched workflow to reach a stop point (waiting approval, waiting gate, paused, completed, partial_failed, failed, or cancelled), or until the first node event with mode="any_event".',
      inputSchema: WaitWorkflowInputSchema,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const workflow = await engine.waitWorkflow(args.workflowId, {
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.waitMs !== undefined ? { waitMs: args.waitMs } : {}),
      });
      return {
        content: [{ type: 'text', text: formatWorkflowWithHostHandoffs(workflow, taskManager) }],
        structuredContent: compactWorkflowForModel(workflow),
      };
    },
  );

  server.registerTool(
    'manage_workflow',
    {
      title: 'Manage Workflow',
      description:
        'Inspect or control a workflow: status, add_nodes, approve_gate, retry_node, resume, pause, cancel, select_winner, spawn_conflict_resolver, or prune_worktrees.',
      inputSchema: ManageWorkflowInputSchema,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const result = await engine.manageWorkflow(args as ManageWorkflowInput);
      return {
        content: [{ type: 'text', text: formatManageResultText(result) }],
        structuredContent: compactManageResultForModel(result),
      };
    },
  );

  server.registerTool(
    'merge_workflow',
    {
      title: 'Merge Workflow Worktrees',
      description:
        'Staging-merge completed workflow node worktrees into the main workspace, with conflict matrix checks, optional dry-run, verification command, and automatic cleanup.',
      inputSchema: MergeWorkflowInputSchema,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const result = await engine.mergeWorkflow(args as MergeWorkflowInput);
      return {
        content: [{ type: 'text', text: formatMergeResultText(result) }],
        structuredContent: compactMergeResultForModel(result),
      };
    },
  );

  registerAppTool(
    server,
    'app_get_workflows',
    {
      title: 'App Get Workflows',
      description: 'Fetch all workflow records or one workflow record by ID.',
      inputSchema: AppGetWorkflowsInputSchema.shape,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      if (args.workflowId) {
        const workflow = engine.getWorkflow(args.workflowId);
        if (!workflow) throw new Error(`Unknown workflowId: ${args.workflowId}`);
        return {
          content: [
            { type: 'text', text: `Workflow ${workflow.workflowId} status=${workflow.status}` },
          ],
          structuredContent: { workflow } as unknown as Record<string, unknown>,
        };
      }
      const workflows = engine.listWorkflows();
      return {
        content: [{ type: 'text', text: `Workflows: ${workflows.length}` }],
        structuredContent: { workflows } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_manage_workflow',
    {
      title: 'App Manage Workflow',
      description: 'Execute a workflow control action and return the result with refreshed dashboard state.',
      inputSchema: AppManageWorkflowInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const { usageRange, includeUsage, ...manageInput } = args;
      const result = await engine.manageWorkflow(manageInput as ManageWorkflowInput);
      const state = await taskManager.getDashboardState({
        usageRange,
        includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: formatManageResultText(result) }],
        structuredContent: { result, state } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_merge_workflow',
    {
      title: 'App Merge Workflow',
      description: 'Execute a workflow staging merge and return the merge result with refreshed dashboard state.',
      inputSchema: AppMergeWorkflowInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const { usageRange, includeUsage, ...mergeInput } = args;
      const mergeResult = await engine.mergeWorkflow(mergeInput as MergeWorkflowInput);
      const state = await taskManager.getDashboardState({
        usageRange,
        includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: formatMergeResultText(mergeResult) }],
        structuredContent: { mergeResult, state } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_delete_workflow',
    {
      title: 'App Delete Workflow',
      description:
        'Delete a single terminal workflow from history, optionally cascading child tasks and discarding worktrees.',
      inputSchema: AppDeleteWorkflowInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const result = await engine.deleteWorkflow(args.workflowId, {
        ...(args.discardWorktrees !== undefined
          ? { discardWorktrees: args.discardWorktrees }
          : {}),
        ...(args.deleteTasks !== undefined ? { deleteTasks: args.deleteTasks } : {}),
      });
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Deleted workflow ${result.workflowId} (removedTasks=${result.removedTaskIds.length}, worktreesDiscarded=${result.worktreesDiscarded}).`,
          },
        ],
        structuredContent: { ...result, state } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_clear_workflow_history',
    {
      title: 'App Clear Workflow History',
      description:
        'Batch-delete terminal workflow history records, optionally cascading child tasks and discarding worktrees.',
      inputSchema: AppClearWorkflowHistoryInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const engine = await resolveWorkflowEngine();
      const result = await engine.clearWorkflowHistory({
        ...(args.statuses !== undefined ? { statuses: args.statuses } : {}),
        ...(args.discardWorktrees !== undefined
          ? { discardWorktrees: args.discardWorktrees }
          : {}),
        ...(args.deleteTasks !== undefined ? { deleteTasks: args.deleteTasks } : {}),
      });
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Cleared workflow history: removed=${result.removed}, skipped=${result.skipped}, remaining=${result.remaining}.`,
          },
        ],
        structuredContent: { ...result, state } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_resolve_approvals_batch',
    {
      title: 'App Resolve Approvals Batch',
      description: 'Approve or reject multiple pending permission requests by approvalIds and/or workflowId.',
      inputSchema: AppResolveApprovalsBatchInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { usageRange, includeUsage, approvalIds, workflowId, decision } = args;
      const resolutions = await taskManager.resolveApprovalsBatch({
        ...(approvalIds !== undefined ? { approvalIds } : {}),
        ...(workflowId !== undefined ? { workflowId } : {}),
        decision,
      });
      const state = await taskManager.getDashboardState({
        usageRange,
        includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Resolved ${resolutions.length} approval(s) as "${decision}".`,
          },
        ],
        structuredContent: { resolutions, state } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_update_scheduling',
    {
      title: 'App Update Scheduling',
      description:
        'Persist workflow/task scheduling settings: global concurrency, per-agent limits, RPM backoff, default task timeout, and fallback chains.',
      inputSchema: AppUpdateSchedulingInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { usageRange, includeUsage, ...schedule } = args;
      const patch: SchedulingSettingsPatch = {};
      if (schedule.maxConcurrentTasks !== undefined) {
        patch.maxConcurrentTasks = schedule.maxConcurrentTasks;
      }
      if (schedule.perAgentMaxConcurrency !== undefined) {
        patch.perAgentMaxConcurrency = schedule.perAgentMaxConcurrency;
      }
      if (schedule.rpmBackoffEnabled !== undefined) {
        patch.rpmBackoffEnabled = schedule.rpmBackoffEnabled;
      }
      if (schedule.rpmBackoffMaxWaitMs !== undefined) {
        patch.rpmBackoffMaxWaitMs = schedule.rpmBackoffMaxWaitMs;
      }
      if (schedule.defaultTaskTimeoutMs !== undefined) {
        patch.defaultTaskTimeoutMs = schedule.defaultTaskTimeoutMs;
      }
      if (schedule.fallbackChains !== undefined) {
        patch.fallbackChains = schedule.fallbackChains;
      }
      await configStore.updateSchedulingSettings(patch);
      const state = await taskManager.getDashboardState({
        usageRange,
        includeUsage,
        backgroundProbe: true,
      });
      const effectiveScheduling = state.scheduling ?? taskManager.getSchedulingSnapshot();
      return {
        content: [
          {
            type: 'text',
            text: `Updated scheduling (maxConcurrentTasks=${effectiveScheduling.maxConcurrentTasks}, rpmBackoffEnabled=${effectiveScheduling.rpmBackoffEnabled}).`,
          },
        ],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );
}
