import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  AgentQuotaStatus,
  ManageWorktreeResult,
  TaskRecord,
  UsageDashboardSummary,
} from '../../shared/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { ConfigStore } from '../config/store.js';
import type { DashboardStateOrUnchangedOptions, TaskManager } from '../tasks/manager.js';
import type { WorkflowEngine } from '../workflows/engine.js';
import {
  AppCancelTaskInputSchema,
  AppClearTaskHistoryInputSchema,
  AppDeleteAgentInputSchema,
  AppDeleteAgentQuotaInputSchema,
  AppDeleteTaskInputSchema,
  AppDiscardTaskInputSchema,
  AppExportUsageLedgerInputSchema,
  AppGetStateInputSchema,
  AppManageWorktreeInputSchema,
  AppMergeTaskInputSchema,
  AppResolveApprovalInputSchema,
  AppResetUsageLedgerInputSchema,
  AppSaveAgentInputSchema,
  AppSaveAgentQuotaInputSchema,
  AppUpdateSettingsInputSchema,
  CancelTaskInputSchema,
  CompleteHostTaskInputSchema,
  DiscardTaskInputSchema,
  DispatchTaskInputSchema,
  GetTaskStatusInputSchema,
  GetUsageStatsInputSchema,
  InspectTaskDiffInputSchema,
  ListAgentsInputSchema,
  ManageWorktreeInputSchema,
  MergeTaskInputSchema,
  OpenCommanderPanelInputSchema,
  ResolveApprovalInputSchema,
  WaitTaskInputSchema,
} from './schemas.js';
import { formatHostHandoffBlock, HOST_PROMPT_TEXT_LIMIT } from './host-handoff-text.js';
import { registerWorkflowMcpTools } from './workflow-tools.js';

export const PANEL_URI = 'ui://agent-commander/panel.html';

/**
 * Shared UI resource metadata. Qoder reads display-mode capabilities from
 * `_meta["qoder/ui"]` on the resource *content* item, while Antigravity reads
 * `_meta.ui` from the resource listing — both are declared here.
 */
const PANEL_RESOURCE_UI_META = {
  ui: { prefersBorder: false },
  'qoder/ui': {
    availableDisplayModes: ['inline', 'fullscreen'],
    preferredDisplayMode: 'fullscreen',
  },
};

const OPEN_PANEL_TOOL_META = {
  ui: {
    resourceUri: PANEL_URI,
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Agent Commander' },
      { type: 'global', title: 'Agent Commander' },
    ],
  },
  'qoder/ui': {
    entrypoints: [{ type: 'global' }, { type: 'thread' }],
  },
};

const SETTINGS_TOOL_META = {
  ui: {
    resourceUri: PANEL_URI,
    visibility: ['app'] as Array<'app' | 'model'>,
  },
  'qoder/ui': {
    entrypoints: [{ type: 'settings' }],
  },
};

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true };

function compactTaskForModel(task: TaskRecord): Record<string, unknown> {
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    agentId: task.agentId,
    agentName: task.agentName,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    permission: task.permission,
    status: task.status,
    stopReason: task.stopReason,
    requestedCwd: task.requestedCwd,
    effectiveCwd: task.effectiveCwd,
    isolation: task.isolation,
    isolationFallbackReason: task.isolationFallbackReason,
    worktree: task.worktree
      ? {
          branch: task.worktree.branch,
          worktreePath: task.worktree.worktreePath,
          repoRoot: task.worktree.repoRoot,
          ...(task.worktree.subdirRel ? { subdirRel: task.worktree.subdirRel } : {}),
          ...(task.worktree.effectiveCwd ? { effectiveCwd: task.worktree.effectiveCwd } : {}),
          ...(task.worktree.baselineSha ? { baselineSha: task.worktree.baselineSha } : {}),
          ...(task.worktree.customBranch ? { customBranch: task.worktree.customBranch } : {}),
          ...(task.worktree.dirtyPolicy ? { dirtyPolicy: task.worktree.dirtyPolicy } : {}),
          ...(task.worktree.hydratedCopies ? { hydratedCopies: task.worktree.hydratedCopies } : {}),
          ...(task.worktree.hydratedLinks ? { hydratedLinks: task.worktree.hydratedLinks } : {}),
          ...(task.worktree.executedSetupCommands
            ? { executedSetupCommands: task.worktree.executedSetupCommands }
            : {}),
          ...(task.worktree.skippedSetupCommands
            ? { skippedSetupCommands: task.worktree.skippedSetupCommands }
            : {}),
          ...(task.worktree.mergedFiles ? { mergedFiles: task.worktree.mergedFiles } : {}),
        }
      : undefined,
    worktreeState: task.worktreeState,
    ...(task.requiresDirtyDecision && task.dirtyDecision
      ? {
          requiresDirtyDecision: true,
          dirtyFiles: task.dirtyDecision.dirtyFiles,
          dirtyDecision: task.dirtyDecision,
          suggestedOptions: task.dirtyDecision.suggestedOptions,
        }
      : {}),
    outputText:
      task.outputText.length > 24000
        ? `${task.outputText.slice(0, 24000)}\n... [output truncated for trajectory limit]`
        : task.outputText,
    error: task.error,
    recentTools: task.toolActivities.slice(-15).map((t) => ({
      callId: t.callId,
      title: t.title,
      status: t.status,
      outputPreview: t.outputPreview,
    })),
    pendingApprovals: task.pendingApprovals,
    ...(task.hostHandoff
      ? {
          hostHandoff: {
            ...task.hostHandoff,
            prompt: task.hostHandoff.prompt.slice(0, HOST_PROMPT_TEXT_LIMIT),
          },
        }
      : {}),
    changedFiles: task.diffSummary?.changedFiles,
    diffStat: task.diffSummary?.statText,
    usage: task.usage,
    metrics: task.metrics,
    durationMs: (task.completedAt ?? Date.now()) - task.createdAt,
  };
}

function formatCostText(amount: number, currency: string, estimated?: boolean): string {
  const formatted = Number.isInteger(amount)
    ? String(amount)
    : String(Math.round(amount * 1_000_000) / 1_000_000);
  return `${formatted} ${currency}${estimated ? ' (est)' : ''}`;
}

function formatTaskUsageLine(task: TaskRecord): string | undefined {
  if (task.status !== 'completed') return undefined;
  const usage = task.usage;
  const metrics = task.metrics;
  if (!usage && !metrics) return undefined;

  const parts: string[] = [];
  if (usage) {
    const totalTokens = usage.totalTokens ?? usage.used;
    const detailParts: string[] = [];
    if (usage.inputTokens !== undefined) detailParts.push(`in=${usage.inputTokens}`);
    if (usage.outputTokens !== undefined) detailParts.push(`out=${usage.outputTokens}`);
    if (usage.cachedInputTokens !== undefined) {
      detailParts.push(`cached=${usage.cachedInputTokens}`);
    }
    parts.push(
      `tokens=${totalTokens}${detailParts.length > 0 ? ` (${detailParts.join(' ')})` : ''}`,
    );
    if (usage.cost) {
      parts.push(
        `cost=${formatCostText(usage.cost.amount, usage.cost.currency, usage.cost.estimated)}`,
      );
    }
  }
  if (metrics) {
    parts.push(`duration=${metrics.durationMs}ms`);
    if (metrics.ttftMs !== undefined) {
      parts.push(`ttft=${Math.round(metrics.ttftMs)}ms`);
    }
    if (metrics.outputTokensPerSec !== undefined) {
      parts.push(`speed=${metrics.outputTokensPerSec} tok/s`);
    }
    if (metrics.charsPerSec !== undefined) {
      parts.push(`chars/s=${metrics.charsPerSec}`);
    }
    if (metrics.apiDurationMs !== undefined) {
      parts.push(`api=${metrics.apiDurationMs}ms`);
    }
  }
  return `Usage: ${parts.join(', ')}`;
}

function formatQuotaBrief(quota: AgentQuotaStatus): string {
  const parts = [
    `todayTokens=${quota.todayTokens}`,
    `todayCost=${quota.todayCost} ${quota.currency}`,
  ];
  if (quota.blocked) {
    parts.push(
      `[QUOTA BLOCKED]${quota.reasons.length > 0 ? ` ${quota.reasons.join('; ')}` : ''}`,
    );
  } else if (quota.level === 'warning' || quota.level === 'exceeded') {
    parts.push(
      `[QUOTA WARNING]${quota.reasons.length > 0 ? ` ${quota.reasons.join('; ')}` : ''}`,
    );
  }
  return parts.join(' ');
}

function formatUsageSummaryText(summary: UsageDashboardSummary): string {
  const totals = summary.totals;
  const costText =
    Object.entries(totals.totalCostByCurrency)
      .map(([currency, amount]) => `${amount} ${currency}`)
      .join(', ') || 'none';
  const lines = [
    `Usage (${summary.range}): tasks=${totals.totalTasks} completed=${totals.succeededTasks} failed=${totals.failedTasks} cancelled=${totals.cancelledTasks} tokens=${totals.totalTokens} cost=${costText} currentRpm=${totals.currentRpm} currentTpm=${totals.currentTpm}`,
    ...summary.byAgent.map((agent) => {
      const quota = agent.quotaStatus;
      const agentCost =
        Object.entries(agent.totalCostByCurrency)
          .map(([currency, amount]) => `${amount} ${currency}`)
          .join(', ') || 'none';
      const quotaFlag = quota.blocked
        ? ' [QUOTA BLOCKED]'
        : quota.level === 'warning' || quota.level === 'exceeded'
          ? ' [QUOTA WARNING]'
          : '';
      return `- ${agent.agentId} (${agent.agentName}): tasks=${agent.totalTasks} active=${agent.activeTasks} tokens=${agent.totalTokens} cost=${agentCost} quota=${quota.level}${quotaFlag}${
        quota.reasons.length > 0 ? ` (${quota.reasons.join('; ')})` : ''
      }`;
    }),
  ];
  return lines.join('\n');
}

function summarizeTaskText(task: TaskRecord): string {
  if (task.requiresDirtyDecision && task.dirtyDecision) {
    const decision = task.dirtyDecision;
    const filesText = decision.dirtyFiles
      .slice(0, 20)
      .map((f) => `${f.status}:${f.path}`)
      .join(', ');
    return [
      `Dirty workspace decision required before creating worktree (${decision.repoRoot}, branch=${decision.baseBranch}):`,
      `Uncommitted files (${decision.dirtyFiles.length}): ${filesText}${decision.dirtyFiles.length > 20 ? ', ...' : ''}`,
      `No worktree was created and no worker was started. Re-dispatch with worktreeOptions.dirtyPolicy="snapshot-dirty" (carry current edits as baseline; merge only worker delta) or worktreeOptions.dirtyPolicy="head" (clean HEAD).`,
    ].join('\n');
  }

  const header = `[${task.taskId}] agent=${task.agentId} status=${task.status}${
    task.sessionId ? ` session=${task.sessionId}` : ''
  }`;
  const skippedSetupNote =
    task.worktree?.skippedSetupCommands && task.worktree.skippedSetupCommands.length > 0
      ? `\nSkipped untrusted repo setupCommands: ${task.worktree.skippedSetupCommands.join(' ; ')} (add repo to worktreeDefaults.trustedSetupRepos or pass worktreeOptions.allowRepoSetupCommands=true to execute).`
      : '';
  if (task.hostHandoff?.state === 'pending') {
    return `${header}${skippedSetupNote}\n${formatHostHandoffBlock(task.hostHandoff)}`;
  }
  if (task.status === 'waiting_approval' && task.pendingApprovals.length > 0) {
    const first = task.pendingApprovals[0]!;
    return `${header}${skippedSetupNote}\nApproval required (${first.approvalId}): ${first.summary}\nReason: ${first.reason}\nCall resolve_approval(approvalId="${first.approvalId}", decision="allow"|"deny") or approve in Agent Commander panel.`;
  }
  if (task.status === 'running') {
    return `${header}${skippedSetupNote}\nStill running in background at ${task.effectiveCwd}. Call wait_task(taskId="${task.taskId}") to collect results or dispatch other workers in parallel.`;
  }
  if (task.status === 'failed') {
    return `${header}${skippedSetupNote}\nFailed: ${task.error ?? 'Unknown error'}`;
  }
  const filesInfo =
    task.diffSummary && task.diffSummary.changedFiles.length > 0
      ? `\nChanged files (${task.diffSummary.changedFiles.length}): ${task.diffSummary.changedFiles
          .map((f) => `${f.status}:${f.path}`)
          .join(', ')}`
      : '';
  const body = task.outputText ? `\n\n${task.outputText.slice(0, 12000)}` : '';
  const usageLine = formatTaskUsageLine(task);
  return `${header}${skippedSetupNote}${filesInfo}${body}${usageLine ? `\n${usageLine}` : ''}`;
}

function formatManageWorktreeText(res: ManageWorktreeResult): string {
  switch (res.action) {
    case 'list': {
      const lines = [
        res.summary,
        ...res.worktrees.map(
          (w) =>
            `- [${w.state}${w.isOrphan ? '/orphan' : ''}] ${w.worktreePath} branch=${w.branch ?? 'detached'} tasks=[${w.taskIds.join(',')}] changed=${w.changedFileCount} unmerged=${w.hasUnmergedChanges}${
              w.activeWriterTaskId ? ` writer=${w.activeWriterTaskId}` : ''
            }${w.activeReaderTaskIds.length > 0 ? ` readers=${w.activeReaderTaskIds.length}` : ''}${
              w.midOperation ? ` midOp=${w.midOperation}` : ''
            }`,
        ),
      ];
      return lines.join('\n');
    }
    case 'preflight':
      return res.report.summary;
    case 'sync': {
      const r = res.result;
      if (r.aborted) return r.note ?? `Aborted sync for ${r.taskId}.`;
      if (r.synced) return r.note ?? `Synced ${r.taskId} onto ${r.targetRef}.`;
      return `${r.error ?? 'Sync conflict'}${r.note ? `\n${r.note}` : ''}`;
    }
    case 'prune':
      return res.result.note;
  }
}

interface PanelHtmlCacheEntry {
  resolvedPath: string;
  mtimeMs: number;
  html: string;
}

const panelHtmlCache = new Map<string, PanelHtmlCacheEntry>();

async function resolvePanelHtml(): Promise<string> {
  const override = process.env.AGENT_COMMANDER_APP_HTML;
  const candidates: string[] = [];
  if (override && existsSync(override)) {
    candidates.push(override);
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(
    path.resolve(currentDir, '../ui/commander.html'),
    path.resolve(currentDir, '../../dist/ui/commander.html'),
    path.resolve(currentDir, '../../../dist/ui/commander.html'),
  );

  for (const candidate of candidates) {
    let mtimeMs: number;
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      mtimeMs = info.mtimeMs;
    } catch {
      continue;
    }
    const cached = panelHtmlCache.get(candidate);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.html;
    }
    const html = await readFile(candidate, 'utf8');
    panelHtmlCache.set(candidate, { resolvedPath: candidate, mtimeMs, html });
    return html;
  }

  return '<!doctype html><html><body><p>Agent Commander UI bundle not found. Run npm run build.</p></body></html>';
}

export interface CommanderServerDeps {
  configStore: ConfigStore;
  registry: AdapterRegistry;
  taskManager: TaskManager;
  workflowEngine?: WorkflowEngine;
}

export function createCommanderMcpServer(deps: CommanderServerDeps): McpServer {
  const { configStore, registry, taskManager, workflowEngine } = deps;

  const server = new McpServer({
    name: 'agent-commander',
    version: '0.5.1',
  });

  // 1. Register MCP App UI HTML resource
  registerAppResource(
    server,
    'Agent Commander Control Panel',
    PANEL_URI,
    {
      description: 'Unified Agent Commander side-pane and sidebar dashboard.',
      _meta: PANEL_RESOURCE_UI_META,
    },
    async () => ({
      contents: [
        {
          uri: PANEL_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await resolvePanelHtml(),
          // Qoder placeholders/entrypoints read display modes from the resource content.
          _meta: PANEL_RESOURCE_UI_META,
        },
      ],
    }),
  );

  // 2. Model-visible tools (11 single-task tools; 6 more workflow tools registered below)
  server.registerTool(
    'list_agents',
    {
      title: 'List External Agents',
      description:
        'Check commander mode status, default permission tier, installed external agents (DSH, Qoder Desktop / Qoder CN, and other ACP or CLI agents), live available models/reasoning options, and active tasks. Agent agentId="antigravity-subagent" (protocol host) routes work back to the host\'s own built-in subagents via host handoffs.',
      inputSchema: ListAgentsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const settings = configStore.getSettings();
      const runtimeAgents = await registry.listRuntimeInfo({
        cwd: args.cwd,
        forceProbe: args.forceProbe,
      });
      const agents = runtimeAgents.map((agent) => {
        const quotaStatus = taskManager.getAgentQuotaStatus?.(agent.id);
        return quotaStatus ? { ...agent, quotaStatus } : agent;
      });
      const activeTasks = taskManager
        .listTasks()
        .filter((t) => t.status === 'running' || t.status === 'waiting_approval')
        .map(compactTaskForModel);
      const pendingApprovals = taskManager.listPendingApprovals();

      const payload = {
        commanderEnabled: settings.commanderEnabled,
        defaultPermission: settings.defaultPermission,
        defaultAgentId: settings.defaultAgentId,
        defaultModel: settings.defaultModel,
        defaultReasoningEffort: settings.defaultReasoningEffort,
        autoWorktree: settings.autoWorktree,
        ...(settings.worktreeDefaults ? { worktreeDefaults: settings.worktreeDefaults } : {}),
        agents,
        activeTasks,
        pendingApprovals,
      };

      const summary = [
        `commanderEnabled=${settings.commanderEnabled} defaultAgent=${settings.defaultAgentId} defaultPermission=${settings.defaultPermission} autoWorktree=${settings.autoWorktree}`,
        ...agents.map(
          (a) =>
            `- ${a.id} (${a.protocol}): installed=${a.installed} enabled=${a.enabled} models=${a.models.length}${
              a.probeError ? ` error="${a.probeError}"` : ''
            }${a.quotaStatus ? ` ${formatQuotaBrief(a.quotaStatus)}` : ''}`,
        ),
        `activeTasks=${activeTasks.length} pendingApprovals=${pendingApprovals.length}`,
      ].join('\n');

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: payload,
      };
    },
  );

  server.registerTool(
    'get_usage_stats',
    {
      title: 'Get Agent Usage Statistics',
      description:
        'Inspect token, cost, speed, request-rate, and quota usage statistics for external agents across today, 7d, 30d, or all time.',
      inputSchema: GetUsageStatsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const range = args.range ?? args.usageRange ?? 'today';
      const summary = taskManager.getUsageSummary?.(range, args.agentId);
      if (!summary) {
        return {
          content: [
            {
              type: 'text',
              text: 'Usage statistics are unavailable for the configured task manager.',
            },
          ],
          structuredContent: { range } as unknown as Record<string, unknown>,
        };
      }
      return {
        content: [{ type: 'text', text: formatUsageSummaryText(summary) }],
        structuredContent: summary as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'dispatch_task',
    {
      title: 'Dispatch Task to External Agent',
      description:
        'Delegate a coding, refactoring, debugging, or shell task to an external agent (such as DSH, Qoder Desktop / Qoder CN, or another ACP or CLI worker). Supports hybrid async wait (waitMs=0 for parallel fan-out), Git worktree isolation, model overrides, and multi-turn sessionId follow-ups. Use agentId="antigravity-subagent" to route work back to the host\'s own built-in subagents (Orchestrator mode): the response contains a HOST HANDOFF block to run with invoke_subagent, then report back via complete_host_task.',
      inputSchema: DispatchTaskInputSchema,
    },
    async (args) => {
      const task = await taskManager.dispatchTask({
        ...args,
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      });
      return {
        content: [{ type: 'text', text: summarizeTaskText(task) }],
        structuredContent: compactTaskForModel(task),
      };
    },
  );

  server.registerTool(
    'wait_task',
    {
      title: 'Wait for Running External Task',
      description:
        'Wait for an in-progress external agent task to complete, fail, or pause for high-risk permission approval without re-sending the prompt.',
      inputSchema: WaitTaskInputSchema,
    },
    async (args) => {
      if (args.taskIds && args.taskIds.length > 0) {
        const waitMode = args.waitMode ?? 'all';
        const tasks = await taskManager.waitTasks(args.taskIds, {
          waitMode: args.waitMode,
          waitMs: args.waitMs,
        });
        const pendingHostBlocks = tasks
          .filter((task) => task.hostHandoff?.state === 'pending')
          .map((task) => formatHostHandoffBlock(task.hostHandoff!));
        const summary = [
          `Waited for ${tasks.length} task(s) (waitMode=${waitMode}):`,
          ...tasks.map((task) => {
            const approvals =
              task.pendingApprovals.length > 0
                ? ` approvals=${task.pendingApprovals.map((a) => a.approvalId).join(',')}`
                : '';
            const error = task.error ? ` error="${task.error}"` : '';
            return `- [${task.taskId}] agent=${task.agentId} status=${task.status}${approvals}${error}`;
          }),
          ...(pendingHostBlocks.length > 0 ? ['', ...pendingHostBlocks] : []),
        ].join('\n');
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            tasks: tasks.map(compactTaskForModel),
            waitMode,
          },
        };
      }
      if (!args.taskId) {
        throw new Error('Either taskId or taskIds must be provided.');
      }
      const task = await taskManager.waitTask(args.taskId, args.waitMs);
      return {
        content: [{ type: 'text', text: summarizeTaskText(task) }],
        structuredContent: compactTaskForModel(task),
      };
    },
  );

  server.registerTool(
    'get_task_status',
    {
      title: 'Get External Task Status',
      description:
        'Non-blocking status check for one task or all recent tasks and pending approvals.',
      inputSchema: GetTaskStatusInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      if (args.taskId) {
        const task = taskManager.getTask(args.taskId);
        if (!task) {
          throw new Error(`Unknown taskId: ${args.taskId}`);
        }
        return {
          content: [{ type: 'text', text: summarizeTaskText(task) }],
          structuredContent: compactTaskForModel(task),
        };
      }
      const tasks = taskManager.listTasks().slice(0, 20).map(compactTaskForModel);
      const pendingApprovals = taskManager.listPendingApprovals();
      return {
        content: [
          {
            type: 'text',
            text: `Tasks: ${tasks.length}, pendingApprovals: ${pendingApprovals.length}`,
          },
        ],
        structuredContent: { tasks, pendingApprovals },
      };
    },
  );

  server.registerTool(
    'cancel_task',
    {
      title: 'Cancel External Task',
      description: 'Cancel an active external agent task and release pending approvals.',
      inputSchema: CancelTaskInputSchema,
    },
    async (args) => {
      const task = await taskManager.cancelTask(args.taskId);
      return {
        content: [{ type: 'text', text: summarizeTaskText(task) }],
        structuredContent: compactTaskForModel(task),
      };
    },
  );

  server.registerTool(
    'complete_host_task',
    {
      title: 'Complete Host Handoff Task',
      description:
        'Submit the result of a host handoff after running it with your own built-in subagent (invoke_subagent). Required to finish tasks routed to agentId="antigravity-subagent". Never fabricate outputText — pass the subagent\'s actual final report.',
      inputSchema: CompleteHostTaskInputSchema,
    },
    async (args) => {
      const task = await taskManager.completeHostTask({
        taskId: args.taskId,
        status: args.status,
        outputText: args.outputText,
        error: args.error,
        subagentConversationId: args.subagentConversationId,
        waitMs: args.waitMs,
      });
      return {
        content: [{ type: 'text', text: summarizeTaskText(task) }],
        structuredContent: compactTaskForModel(task),
      };
    },
  );

  server.registerTool(
    'resolve_approval',
    {
      title: 'Resolve Pending Permission Approval',
      description:
        'Approve (allow) or reject (deny) a high-risk operation requested by an external agent.',
      inputSchema: ResolveApprovalInputSchema,
    },
    async (args) => {
      if ((args.approvalIds && args.approvalIds.length > 0) || args.workflowId) {
        const approvalIds = [
          ...(args.approvalId ? [args.approvalId] : []),
          ...(args.approvalIds ?? []),
        ];
        const resolutions = await taskManager.resolveApprovalsBatch({
          ...(approvalIds.length > 0 ? { approvalIds } : {}),
          ...(args.workflowId !== undefined ? { workflowId: args.workflowId } : {}),
          decision: args.decision,
        });
        const summary = [
          `Resolved ${resolutions.length} approval(s) as "${args.decision}":`,
          ...resolutions.map(
            (res) =>
              `- ${res.approvalId} (task ${res.taskId}) -> ${res.decision}${res.alreadyResolved ? ' (already resolved)' : ''}`,
          ),
        ].join('\n');
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            resolutions: resolutions.map((res) => ({
              ...res,
              ...(res.task ? { task: compactTaskForModel(res.task) } : {}),
            })),
            count: resolutions.length,
          },
        };
      }
      if (!args.approvalId) {
        throw new Error('Either approvalId, approvalIds, or workflowId must be provided.');
      }
      const res = await taskManager.resolveApproval(args.approvalId, args.decision);
      return {
        content: [
          {
            type: 'text',
            text: res.alreadyResolved
              ? `Approval ${res.approvalId} was already resolved (${res.decision}).`
              : `Approval ${res.approvalId} resolved as "${res.decision}" for task ${res.taskId}.`,
          },
        ],
        structuredContent: {
          ...res,
          task: res.task ? compactTaskForModel(res.task) : undefined,
        },
      };
    },
  );

  server.registerTool(
    'inspect_task_diff',
    {
      title: 'Inspect Task Worktree Diff',
      description:
        'Review changed files and unified git diff produced by an external agent task before merging or requesting rework.',
      inputSchema: InspectTaskDiffInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = await taskManager.inspectTaskDiff(args.taskId, {
        file: args.file,
        maxChars: args.maxChars,
      });
      const text = [
        `Task ${res.taskId} diff (${res.diff.changedFiles.length} file(s)):`,
        res.diff.statText,
        res.diff.diffPreview ? `\n${res.diff.diffPreview}` : '',
      ].join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'merge_task',
    {
      title: 'Merge Worktree Task Changes',
      description:
        'Merge a verified worktree task back into the main workspace and clean up the temporary worktree. Preserves worktree intact if a merge conflict occurs.',
      inputSchema: MergeTaskInputSchema,
    },
    async (args) => {
      const res = await taskManager.mergeTask(args.taskId, {
        strategy: args.strategy,
        files: args.files,
        commitMessage: args.commitMessage,
        keepBranch: args.keepBranch,
        keepWorktree: args.keepWorktree,
      });
      const conflictSuffix =
        res.conflictFiles && res.conflictFiles.length > 0
          ? ` Conflict files: ${res.conflictFiles.join(', ')}.`
          : '';
      const summary = res.merged
        ? `Merged task ${args.taskId} (${res.changedFiles.length} file(s)). ${res.note ?? ''}`
        : `Merge blocked for task ${args.taskId}: ${res.error ?? 'conflict'}${conflictSuffix}`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...res,
          task: compactTaskForModel(res.task),
        },
      };
    },
  );

  server.registerTool(
    'discard_task',
    {
      title: 'Discard Worktree Task',
      description: 'Cancel (if active) and delete a task worktree and temporary branch.',
      inputSchema: DiscardTaskInputSchema,
    },
    async (args) => {
      const task = await taskManager.discardTask(args.taskId);
      return {
        content: [{ type: 'text', text: `Discarded worktree for task ${args.taskId}.` }],
        structuredContent: compactTaskForModel(task),
      };
    },
  );

  server.registerTool(
    'manage_worktree',
    {
      title: 'Manage Git Worktrees',
      description:
        'Inventory, preflight conflict-check, sync (rebase/merge from main), or prune managed and orphan Git worktrees.',
      inputSchema: ManageWorktreeInputSchema,
    },
    async (args) => {
      const result = await taskManager.manageWorktree(args);
      return {
        content: [{ type: 'text', text: formatManageWorktreeText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // Entrypoint tool for aux_pane + global sidebar (all arguments optional!)
  registerAppTool(
    server,
    'open_commander_panel',
    {
      title: 'Agent Commander',
      description:
        'Open the interactive Agent Commander control panel to switch permission tier, configure agents/models, monitor workers, and handle approvals.',
      inputSchema: OpenCommanderPanelInputSchema.shape,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: OPEN_PANEL_TOOL_META,
    },
    async (args) => {
      const state = await taskManager.getDashboardState({
        cwd: args.cwd,
        backgroundProbe: true,
        usageRange: args.usageRange,
        includeUsage: args.includeUsage ?? true,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Agent Commander panel ready (commanderEnabled=${state.settings.commanderEnabled}, defaultPermission=${state.settings.defaultPermission}, tasks=${state.tasks.length}).`,
          },
        ],
        structuredContent: {
          ...state,
          initialTab: args.tab ?? 'workers',
        },
      };
    },
  );

  // Qoder plugin "Configure" entrypoint. Qoder requires an empty input schema and
  // routes `_meta["qoder/ui"].entrypoints = [{ type: "settings" }]` here.
  registerAppTool(
    server,
    'app_commander_settings',
    {
      title: 'Agent Commander Settings',
      description:
        'Open Agent Commander configuration view (agents, models, permissions, and worktree defaults).',
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: SETTINGS_TOOL_META,
    },
    async () => {
      const state = await taskManager.getDashboardState({ backgroundProbe: true });
      const summary = [
        `Agent Commander settings (defaultAgent=${state.settings.defaultAgentId}, defaultPermission=${state.settings.defaultPermission}, autoWorktree=${state.settings.autoWorktree})`,
        `agents=${state.agents.length} tasks=${state.tasks.length} pendingApprovals=${state.pendingApprovals.length}`,
        'Open the panel and switch to the "Agent 与模型" tab to edit agents, models, permissions, and worktree defaults.',
      ].join('\n');
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...state,
          initialTab: 'agents',
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // 3. App-only tools (hidden from model, callable only by the UI iframe)
  const APP_ONLY_META = {
    ui: {
      visibility: ['app'] as Array<'app' | 'model'>,
    },
  };

  registerAppTool(
    server,
    'app_get_state',
    {
      title: 'App Get Dashboard State',
      description: 'Fetch latest commander settings, agents, tasks, and pending approvals.',
      inputSchema: AppGetStateInputSchema.shape,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const options: DashboardStateOrUnchangedOptions = {
        cwd: args.cwd,
        forceProbe: args.forceProbe,
        probeAgentIds: args.probeAgentIds,
        backgroundProbe: !args.forceProbe,
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        knownVersion: args.knownVersion,
      };
      const state =
        typeof taskManager.getDashboardStateOrUnchanged === 'function'
          ? await taskManager.getDashboardStateOrUnchanged(options)
          : await taskManager.getDashboardState(options);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_update_settings',
    {
      title: 'App Update Settings',
      description: 'Persist commander toggle, default permission tier, default agent/model, or worktree preference.',
      inputSchema: AppUpdateSettingsInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const settings = await configStore.updateSettings(args);
      await registry.syncFromConfig();
      const needModelReprobe =
        args.defaultModel !== undefined || args.defaultAgentId !== undefined;
      const state = await taskManager.getDashboardState({
        ...(needModelReprobe
          ? { forceProbe: true, probeAgentIds: [settings.defaultAgentId] }
          : { backgroundProbe: true }),
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
      });
      return {
        content: [{ type: 'text', text: `Updated settings (permission=${settings.defaultPermission})` }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_save_agent',
    {
      title: 'App Save External Agent',
      description: 'Create or update an external ACP or CLI agent definition.',
      inputSchema: AppSaveAgentInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const normalizedDefaultModel =
        typeof args.defaultModel === 'string' && args.defaultModel.trim()
          ? args.defaultModel.trim()
          : undefined;
      const normalizedDefaultReasoning =
        typeof args.defaultReasoningEffort === 'string' && args.defaultReasoningEffort.trim()
          ? args.defaultReasoningEffort.trim()
          : undefined;
      const {
        usageRange: _usageRange,
        includeUsage: _includeUsage,
        defaultModel: _defaultModel,
        defaultReasoningEffort: _defaultReasoningEffort,
        ...agentInput
      } = args;
      await configStore.saveAgent({
        ...agentInput,
        ...(normalizedDefaultModel !== undefined ? { defaultModel: normalizedDefaultModel } : {}),
        ...(normalizedDefaultReasoning !== undefined
          ? { defaultReasoningEffort: normalizedDefaultReasoning }
          : {}),
      });
      await registry.syncFromConfig();
      const state = await taskManager.getDashboardState({
        forceProbe: args.enabled !== false,
        probeAgentIds: [args.id],
        backgroundProbe: args.enabled === false,
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
      });
      return {
        content: [{ type: 'text', text: `Saved agent ${args.id}` }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_delete_agent',
    {
      title: 'App Delete External Agent',
      description: 'Delete a custom external agent definition.',
      inputSchema: AppDeleteAgentInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      await configStore.deleteAgent(args.agentId);
      await registry.syncFromConfig();
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: `Deleted agent ${args.agentId}` }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_refresh_agents',
    {
      title: 'App Refresh Agent Probes',
      description: 'Force re-probing all enabled external agents and their live models.',
      inputSchema: AppGetStateInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const state = await taskManager.getDashboardState({
        cwd: args.cwd,
        forceProbe: true,
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
      });
      return {
        content: [{ type: 'text', text: 'Probes refreshed' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_resolve_approval',
    {
      title: 'App Resolve Approval',
      description: 'Approve or reject a pending permission request from the control panel.',
      inputSchema: AppResolveApprovalInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if ((args.approvalIds && args.approvalIds.length > 0) || args.workflowId) {
        const approvalIds = [
          ...(args.approvalId ? [args.approvalId] : []),
          ...(args.approvalIds ?? []),
        ];
        const resolutions = await taskManager.resolveApprovalsBatch({
          ...(approvalIds.length > 0 ? { approvalIds } : {}),
          ...(args.workflowId !== undefined ? { workflowId: args.workflowId } : {}),
          decision: args.decision,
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
              text: `Resolved ${resolutions.length} approval(s) as "${args.decision}".`,
            },
          ],
          structuredContent: {
            resolutions,
            count: resolutions.length,
            state,
          },
        };
      }
      if (!args.approvalId) {
        throw new Error('Either approvalId, approvalIds, or workflowId must be provided.');
      }
      const res = await taskManager.resolveApproval(args.approvalId, args.decision);
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: `Approval ${res.decision}` }],
        structuredContent: {
          resolution: res,
          state,
        },
      };
    },
  );

  registerAppTool(
    server,
    'app_cancel_task',
    {
      title: 'App Cancel Task',
      description: 'Cancel a running task from the control panel.',
      inputSchema: AppCancelTaskInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      await taskManager.cancelTask(args.taskId);
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: `Cancelled ${args.taskId}` }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_merge_task',
    {
      title: 'App Merge Task',
      description: 'Merge a completed worktree task into main workspace from the panel.',
      inputSchema: AppMergeTaskInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const mergeResult = await taskManager.mergeTask(args.taskId, {
        strategy: args.strategy,
        files: args.files,
        commitMessage: args.commitMessage,
        keepBranch: args.keepBranch,
        keepWorktree: args.keepWorktree,
      });
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: mergeResult.merged ? 'Merged' : mergeResult.error ?? 'Failed' }],
        structuredContent: {
          mergeResult,
          state,
        },
      };
    },
  );

  registerAppTool(
    server,
    'app_discard_task',
    {
      title: 'App Discard Task',
      description: 'Discard a task worktree from the panel.',
      inputSchema: AppDiscardTaskInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      await taskManager.discardTask(args.taskId);
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: `Discarded ${args.taskId}` }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_delete_task',
    {
      title: 'App Delete Task',
      description:
        'Delete a single terminal task from history without altering usage ledger entries.',
      inputSchema: AppDeleteTaskInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result = await taskManager.deleteTask(args.taskId, {
        ...(args.discardWorktree !== undefined
          ? { discardWorktree: args.discardWorktree }
          : {}),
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
            text: `Deleted task ${result.taskId}${result.worktreeDiscarded ? ' (worktree discarded)' : ''}.`,
          },
        ],
        structuredContent: { ...result, state } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_clear_task_history',
    {
      title: 'App Clear Task History',
      description:
        'Batch-delete terminal task history records without altering usage ledger entries.',
      inputSchema: AppClearTaskHistoryInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result = await taskManager.clearTaskHistory({
        ...(args.statuses !== undefined ? { statuses: args.statuses } : {}),
        ...(args.discardWorktrees !== undefined
          ? { discardWorktrees: args.discardWorktrees }
          : {}),
        ...(args.excludeWorkflowTasks !== undefined
          ? { excludeWorkflowTasks: args.excludeWorkflowTasks }
          : {}),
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
            text: `Cleared task history: removed=${result.removed}, skipped=${result.skipped}, remaining=${result.remaining}.`,
          },
        ],
        structuredContent: { ...result, state } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_get_task_diff',
    {
      title: 'App Get Task Diff',
      description: 'Fetch detailed diff for a task inside the UI modal.',
      inputSchema: InspectTaskDiffInputSchema.shape,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const diffResult = await taskManager.inspectTaskDiff(args.taskId, {
        file: args.file,
        maxChars: args.maxChars ?? 60000,
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: diffResult as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_save_agent_quota',
    {
      title: 'App Save Agent Quota',
      description:
        'Create or update token, cost, RPM/TPM, warning threshold, enforcement mode, and pricing quota settings for an agent.',
      inputSchema: AppSaveAgentQuotaInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { usageRange, includeUsage, ...quotaInput } = args;
      await configStore.saveAgentQuota(quotaInput);
      const state = await taskManager.getDashboardState({
        usageRange,
        includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: `Saved quota for agent ${args.agentId}` }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_delete_agent_quota',
    {
      title: 'App Delete Agent Quota',
      description: 'Remove quota configuration for an agent.',
      inputSchema: AppDeleteAgentQuotaInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      await configStore.deleteAgentQuota(args.agentId);
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: `Deleted quota for agent ${args.agentId}` }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_reset_usage_ledger',
    {
      title: 'App Reset Usage Ledger',
      description:
        'Clear usage ledger entries, optionally scoped to one agent and/or entries before a timestamp.',
      inputSchema: AppResetUsageLedgerInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result =
        (await taskManager.resetUsageLedger?.({
          ...(args.agentId ? { agentId: args.agentId } : {}),
          ...(args.beforeTimestamp !== undefined
            ? { beforeTimestamp: args.beforeTimestamp }
            : {}),
        })) ?? { removed: 0, remaining: 0 };
      const state = await taskManager.getDashboardState({
        usageRange: args.usageRange,
        includeUsage: args.includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Reset usage ledger (removed=${result.removed}, remaining=${result.remaining})`,
          },
        ],
        structuredContent: {
          removed: result.removed,
          remaining: result.remaining,
          state,
        },
      };
    },
  );

  registerAppTool(
    server,
    'app_export_usage_ledger',
    {
      title: 'App Export Usage Ledger',
      description: 'Export filtered usage ledger entries as JSON or CSV.',
      inputSchema: AppExportUsageLedgerInputSchema.shape,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const range = args.range ?? args.usageRange ?? 'today';
      const exported = taskManager.exportUsageLedger?.(args.format, range, args.agentId) ?? '';
      return {
        content: [{ type: 'text', text: exported }],
        structuredContent: {
          format: args.format,
          range,
          ...(args.agentId ? { agentId: args.agentId } : {}),
          content: exported,
        },
      };
    },
  );

  registerWorkflowMcpTools(server, { configStore, taskManager, workflowEngine });

  registerAppTool(
    server,
    'app_manage_worktree',
    {
      title: 'App Manage Worktrees',
      description:
        'List, preflight, sync, or prune managed and orphan Git worktrees from the control panel.',
      inputSchema: AppManageWorktreeInputSchema.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { usageRange, includeUsage, ...manageInput } = args;
      const result = await taskManager.manageWorktree(manageInput);
      const state = await taskManager.getDashboardState({
        usageRange,
        includeUsage,
        backgroundProbe: true,
      });
      return {
        content: [{ type: 'text', text: formatManageWorktreeText(result) }],
        structuredContent: {
          result,
          state,
        },
      };
    },
  );

  return server;
}
