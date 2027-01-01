import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type {
  AgentQuotaStatus,
  DiffSummary,
  ManageWorktreeResult,
  TaskRecord,
  ToolProfile,
  UsageDashboardSummary,
} from '../../shared/types.js';
import { APP_VERSION } from '../../shared/version.js';
import { isTransientProbeTimeoutError } from '../adapters/acp-adapter.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import {
  prefersWebPanelFallback,
  supportsAntigravityHostSubagent,
  type HostPlatform,
} from '../config/host-platform.js';
import { normalizeModelGovernancePolicy } from '../config/model-governance.js';
import type { ConfigStore } from '../config/store.js';
import type { DashboardStateOrUnchangedOptions, TaskManager } from '../tasks/manager.js';
import { isAutoInlineImageArtifact } from '../tasks/artifacts.js';
import {
  classifyUpstreamRateLimit,
  type UpstreamRateLimitClassification,
} from '../tasks/rate-limit.js';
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
  AppGetTaskArtifactInputSchema,
  AppGetTaskDetailInputSchema,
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
  ManageTaskInputSchema,
  ManageWorktreeInputSchema,
  MergeTaskInputSchema,
  OpenCommanderPanelInputSchema,
  ResolveApprovalInputSchema,
  WaitTaskInputSchema,
} from './schemas.js';
import { formatHostHandoffBlock, HOST_PROMPT_TEXT_LIMIT } from './host-handoff-text.js';
import { AppToolRegistry, WebPanelServer } from './web-panel.js';
import { registerWorkflowMcpTools } from './workflow-tools.js';

export const PANEL_URI = 'ui://agent-commander/panel.html';

export const MODEL_TASK_OUTPUT_TEXT_LIMIT = 8000;
export const DEFAULT_LIST_AGENTS_PROBE_WAIT_MS = 12_000;
export const MODEL_TASK_OUTPUT_STRUCTURED_LIMIT = 12000;
export const MODEL_DIFF_DEFAULT_MAX_CHARS = 12000;

export const COMPACT_MODEL_TOOLS = [
  'list_agents',
  'dispatch_task',
  'wait_task',
  'manage_task',
  'dispatch_workflow',
  'wait_workflow',
  'manage_workflow',
  'manage_worktree',
  'resolve_approval',
  'open_commander_panel',
] as const;

export const FULL_MODEL_TOOLS = [
  'list_agents',
  'get_usage_stats',
  'dispatch_task',
  'wait_task',
  'get_task_status',
  'cancel_task',
  'complete_host_task',
  'resolve_approval',
  'inspect_task_diff',
  'merge_task',
  'discard_task',
  'manage_worktree',
  'open_commander_panel',
  'dispatch_workflow',
  'wait_workflow',
  'manage_workflow',
  'merge_workflow',
] as const;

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

type TaskTimeoutKind = 'idle_watchdog' | 'wall_clock_active' | 'wall_clock_silent';

function isTimeoutErrorMessage(error?: string): boolean {
  return Boolean(error && /timed out|timeout/i.test(error));
}

function hasObservedTaskProgress(task: TaskRecord): boolean {
  const outputChars = task.metrics?.outputChars ?? task.outputText.length;
  const toolCount = task.toolActivityCount ?? task.toolActivities.length;
  return (
    toolCount > 0 ||
    outputChars > 0 ||
    (task.thoughtSummary?.length ?? 0) > 0 ||
    task.metrics?.lastActivityAt !== undefined
  );
}

function classifyTaskTimeout(task: TaskRecord): TaskTimeoutKind | undefined {
  if (!task.error) return undefined;
  if (task.status !== 'failed' && task.status !== 'cancelled') return undefined;
  if (!isTimeoutErrorMessage(task.error)) return undefined;
  if (/idle watchdog|inactivity/i.test(task.error)) return 'idle_watchdog';
  return hasObservedTaskProgress(task) ? 'wall_clock_active' : 'wall_clock_silent';
}

function buildTaskResumeHint(task: TaskRecord): string | undefined {
  if (!task.sessionId) return undefined;
  return `Resume this session instead of restarting: call dispatch_task({ sessionId: ${JSON.stringify(task.sessionId)}, cwd: ${JSON.stringify(task.requestedCwd)}, prompt: "Continue from where you stopped..." })`;
}

function classifyTaskRateLimit(task: TaskRecord): UpstreamRateLimitClassification | undefined {
  if (task.status !== 'failed') return undefined;
  return classifyUpstreamRateLimit(task.error);
}

function buildRateLimitHint(task: TaskRecord, classification: UpstreamRateLimitClassification): string {
  if (classification.kind === 'hard_quota_exhausted') {
    return 'Rate limit hint: Upstream quota exhausted (hard_quota_exhausted). Switch to another agent or wait for the quota reset before retrying.';
  }
  if (task.sessionId) {
    return `Rate limit hint: Upstream rate limit (transient_rate_limit). Wait briefly, then resume session ${task.sessionId} to reuse the warm prompt cache.`;
  }
  return 'Rate limit hint: Upstream rate limit (transient_rate_limit). Wait briefly before retrying.';
}

function compactTaskForModel(
  task: TaskRecord,
  maxOutputChars: number = MODEL_TASK_OUTPUT_STRUCTURED_LIMIT,
): Record<string, unknown> {
  const outputTotalChars = task.outputTextLength ?? task.outputText.length;
  const outputTruncated = task.outputText.length > maxOutputChars || Boolean(task.outputTextTruncated);
  const timeoutKind = classifyTaskTimeout(task);
  const rateLimit = classifyTaskRateLimit(task);
  const resumeHint =
    (task.status === 'failed' || task.status === 'cancelled') && task.sessionId
      ? buildTaskResumeHint(task)
      : undefined;
  const outputText =
    task.outputText.length > maxOutputChars
      ? `${task.outputText.slice(0, maxOutputChars)}\n... [output truncated (${maxOutputChars}/${outputTotalChars} chars); inspect full output/diff in Agent Commander panel via open_commander_panel]`
      : task.outputText;
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    agentId: task.agentId,
    agentName: task.agentName,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    permission: task.permission,
    ...(task.additionalDirectories?.length
      ? { additionalDirectories: task.additionalDirectories }
      : {}),
    ...(task.mode ? { mode: task.mode } : {}),
    ...(task.exclusiveResources?.length ? { exclusiveResources: task.exclusiveResources } : {}),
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
    outputText,
    ...(outputTruncated
      ? {
          outputTruncated: true,
          outputTotalChars,
          panelHint: 'Open Agent Commander panel via open_commander_panel to view full output and diff.',
        }
      : {}),
    error: task.error,
    ...(timeoutKind ? { timeoutKind } : {}),
    ...(rateLimit ? { rateLimitKind: rateLimit.kind } : {}),
    ...(resumeHint ? { resumeHint } : {}),
    toolActivityCount: task.toolActivityCount ?? task.toolActivities.length,
    recentTools: task.toolActivities.slice(-15).map((t) => ({
      callId: t.callId,
      title: t.title,
      status: t.status,
      outputPreview: t.outputPreview,
    })),
    ...(task.artifacts && task.artifacts.length > 0
      ? {
          artifactCount: task.artifactCount ?? task.artifacts.length,
          artifacts: task.artifacts.slice(-10).map((a) => ({
            artifactId: a.artifactId,
            kind: a.kind,
            mimeType: a.mimeType,
            filePath: a.filePath,
            bytes: a.bytes,
            source: a.source,
            ...(a.toolName ? { toolName: a.toolName } : {}),
            createdAt: a.createdAt,
          })),
        }
      : {}),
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
  if (task.status !== 'completed' && task.status !== 'failed' && task.status !== 'cancelled') {
    return undefined;
  }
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
  if (task.thoughtSummary && task.thoughtSummary.length > 0) {
    parts.push(`thoughtChars=${task.thoughtSummary.length}`);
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

function summarizeTaskText(
  task: TaskRecord,
  options?: { toolProfile?: ToolProfile; maxOutputChars?: number },
): string {
  const toolProfile = options?.toolProfile ?? 'compact';
  const maxOutputChars = options?.maxOutputChars ?? MODEL_TASK_OUTPUT_TEXT_LIMIT;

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
    task.mode ? ` mode=${task.mode}` : ''
  }${task.sessionId ? ` session=${task.sessionId}` : ''}`;
  const eligibleArtifacts = (task.artifacts ?? []).filter((artifact) =>
    isAutoInlineImageArtifact(task.mode, artifact),
  );
  const latestArtifact =
    eligibleArtifacts.length > 0
      ? eligibleArtifacts[eligibleArtifacts.length - 1]
      : undefined;
  const screenshotCount =
    eligibleArtifacts.length === (task.artifacts?.length ?? 0)
      ? (task.artifactCount ?? eligibleArtifacts.length)
      : eligibleArtifacts.length;
  const screenshotLine = latestArtifact
    ? `\nScreenshots captured (${screenshotCount}): latest=${latestArtifact.filePath}${
        latestArtifact.toolName ? ` (tool=${latestArtifact.toolName})` : ''
      }`
    : '';
  const skippedSetupNote =
    task.worktree?.skippedSetupCommands && task.worktree.skippedSetupCommands.length > 0
      ? `\nSkipped untrusted repo setupCommands: ${task.worktree.skippedSetupCommands.join(' ; ')} (add repo to worktreeDefaults.trustedSetupRepos or pass worktreeOptions.allowRepoSetupCommands=true to execute).`
      : '';
  if (task.hostHandoff?.state === 'pending') {
    return `${header}${skippedSetupNote}\n${formatHostHandoffBlock(task.hostHandoff, toolProfile)}`;
  }
  if (task.status === 'waiting_approval' && task.pendingApprovals.length > 0) {
    const first = task.pendingApprovals[0]!;
    return `${header}${skippedSetupNote}\nApproval required (${first.approvalId}): ${first.summary}\nReason: ${first.reason}\nCall resolve_approval(approvalId="${first.approvalId}", decision="allow"|"deny") or approve in Agent Commander panel.`;
  }
  if (task.status === 'running') {
    return `${header}${skippedSetupNote}\nStill running in background at ${task.effectiveCwd}. Call wait_task(taskId="${task.taskId}") to collect results or dispatch other workers in parallel.`;
  }
  if (task.status === 'failed' || task.status === 'cancelled') {
    const statusLine =
      task.status === 'failed'
        ? `Failed: ${task.error ?? 'Unknown error'}`
        : `Cancelled${task.error ? `: ${task.error}` : ''}`;
    const lines: string[] = [`${header}${skippedSetupNote}`, statusLine];
    if (screenshotLine) {
      lines.push(screenshotLine.replace(/^\n/, ''));
    }
    const timeoutKind = classifyTaskTimeout(task);
    if (timeoutKind === 'idle_watchdog') {
      lines.push(
        'Timeout kind: idle_watchdog — no stream, output, or tool activity arrived before the no-output idle watchdog expired.',
      );
    } else if (timeoutKind === 'wall_clock_active') {
      let lastActivityNote = '';
      const lastActivityAt = task.metrics?.lastActivityAt;
      if (lastActivityAt !== undefined) {
        const endedAt = task.completedAt ?? task.updatedAt;
        if (endedAt >= lastActivityAt) {
          const elapsedSeconds = Math.round(((endedAt - lastActivityAt) / 1000) * 10) / 10;
          lastActivityNote = ` (${elapsedSeconds}s since last activity)`;
        }
      }
      lines.push(
        `Timeout kind: wall_clock_active — wall-clock timeout hit while the worker was actively streaming/working (NOT hung; progress was observed)${lastActivityNote}.`,
      );
    } else if (timeoutKind === 'wall_clock_silent') {
      lines.push(
        'Timeout kind: wall_clock_silent — wall-clock timeout hit with zero observed output/tool progress.',
      );
    }
    const rateLimit = classifyTaskRateLimit(task);
    if (rateLimit) {
      lines.push(buildRateLimitHint(task, rateLimit));
    }

    const totalTools = task.toolActivityCount ?? task.toolActivities.length;
    if (totalTools > 0) {
      const activities = task.toolActivities;
      const completedCount = activities.filter((a) => a.status === 'completed').length;
      const failedCount = activities.filter((a) => a.status === 'failed').length;
      const inProgressCount = activities.filter(
        (a) => a.status === 'in_progress' || a.status === 'waiting_approval',
      ).length;
      lines.push(
        `Tool activity: total=${totalTools} completed=${completedCount} failed=${failedCount} in_progress=${inProgressCount}`,
      );
      if (activities.length > 0) {
        lines.push(
          `Last tools: ${activities
            .slice(-5)
            .map((a) => `${a.title} [${a.status}]`)
            .join(', ')}`,
        );
      }
    }
    if (task.diffSummary && task.diffSummary.changedFiles.length > 0) {
      lines.push(
        `Changed files (${task.diffSummary.changedFiles.length}): ${task.diffSummary.changedFiles
          .map((f) => `${f.status}:${f.path}`)
          .join(', ')}`,
      );
    }
    if (task.outputText) {
      const previewLimit = 1200;
      const preview =
        task.outputText.length > previewLimit
          ? `${task.outputText.slice(0, previewLimit)}... [truncated]`
          : task.outputText;
      lines.push(`Partial output (${task.outputText.length} chars):\n${preview}`);
    }
    const usageLine = formatTaskUsageLine(task);
    if (usageLine) {
      lines.push(usageLine);
    }
    if (task.sessionId) {
      const resumeHint = buildTaskResumeHint(task);
      if (resumeHint) {
        lines.push(`Resume hint: ${resumeHint}`);
      }
    }
    return lines.join('\n');
  }
  const filesInfo =
    task.diffSummary && task.diffSummary.changedFiles.length > 0
      ? `\nChanged files (${task.diffSummary.changedFiles.length}): ${task.diffSummary.changedFiles
          .map((f) => `${f.status}:${f.path}`)
          .join(', ')}`
      : '';
  const totalChars = task.outputTextLength ?? task.outputText.length;
  const truncated = task.outputText.length > maxOutputChars || Boolean(task.outputTextTruncated);
  const diffStatBlock =
    truncated && task.diffSummary?.statText ? `\nDiffStat:\n${task.diffSummary.statText}` : '';
  const body = task.outputText
    ? truncated
      ? `\n\n${task.outputText.slice(0, maxOutputChars)}\n... [output truncated (${Math.min(task.outputText.length, maxOutputChars)}/${totalChars} chars); open Agent Commander panel via open_commander_panel to inspect full output/diff]`
      : `\n\n${task.outputText}`
    : '';
  const usageLine = formatTaskUsageLine(task);
  return `${header}${skippedSetupNote}${filesInfo}${screenshotLine}${diffStatBlock}${body}${usageLine ? `\n${usageLine}` : ''}`;
}

function formatDiffResultForModel(
  res: { taskId: string; worktree?: TaskRecord['worktree']; diff: DiffSummary },
  maxChars: number,
): { content: Array<{ type: 'text'; text: string }>; structuredContent: Record<string, unknown> } {
  const needsClamp = res.diff.diffPreview.length > maxChars;
  const truncated = Boolean(res.diff.truncated || needsClamp);
  const diffPreview = needsClamp
    ? `${res.diff.diffPreview.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`
    : res.diff.diffPreview;
  const diff: DiffSummary = {
    ...res.diff,
    diffPreview,
    truncated,
  };
  const panelHint = truncated
    ? 'Diff truncated for response budget. Pass file="<path>" to inspect one file or open Agent Commander panel via open_commander_panel to view the full diff.'
    : undefined;
  const text = [
    `Task ${res.taskId} diff (${diff.changedFiles.length} file(s)):`,
    diff.statText,
    diff.diffPreview ? `\n${diff.diffPreview}` : '',
    panelHint ? `\n${panelHint}` : '',
  ]
    .filter((part) => part !== '')
    .join('\n');

  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      taskId: res.taskId,
      ...(res.worktree ? { worktree: res.worktree } : {}),
      diff,
      diffStat: diff.statText,
      truncated,
      ...(panelHint ? { panelHint } : {}),
    },
  };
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
  hostPlatform?: HostPlatform;
  enableWebPanel?: boolean;
  openBrowser?: boolean;
  webPanel?: WebPanelServer;
  appToolRegistry?: AppToolRegistry;
}

function buildAppToolInputParser(inputSchema: unknown): z.ZodTypeAny | undefined {
  if (!inputSchema || typeof inputSchema !== 'object') return undefined;
  if (typeof (inputSchema as { safeParse?: unknown }).safeParse === 'function') {
    return inputSchema as z.ZodTypeAny;
  }
  return z.object(inputSchema as z.ZodRawShape);
}

function installAppToolCapture(server: McpServer, appToolRegistry: AppToolRegistry): void {
  const originalRegisterTool = server.registerTool.bind(server) as unknown as (
    name: string,
    config: unknown,
    callback: unknown,
  ) => RegisteredTool;
  const patchedRegisterTool = (
    name: string,
    config: unknown,
    callback: unknown,
  ): RegisteredTool => {
    if (typeof name === 'string' && name.startsWith('app_')) {
      const parser = buildAppToolInputParser(
        (config as { inputSchema?: unknown } | undefined)?.inputSchema,
      );
      const toolCallback = callback as (
        args: Record<string, unknown>,
        extra?: unknown,
      ) => unknown;
      appToolRegistry.register(name, async (rawArgs) => {
        const parsedArgs = parser ? parser.parse(rawArgs ?? {}) : rawArgs ?? {};
        const result = await toolCallback(parsedArgs as Record<string, unknown>);
        return result as unknown as Record<string, unknown>;
      });
    }
    return originalRegisterTool(name, config, callback);
  };
  (server as unknown as { registerTool: typeof patchedRegisterTool }).registerTool =
    patchedRegisterTool;
}

export function createCommanderMcpServer(deps: CommanderServerDeps): McpServer {
  const { configStore, registry, taskManager, workflowEngine } = deps;
  const resolveToolProfile = (): ToolProfile =>
    configStore.getSettings().toolProfile ?? 'compact';
  const hostPlatform = deps.hostPlatform ?? 'antigravity';
  const supportsHostSubagent = supportsAntigravityHostSubagent(hostPlatform);
  const appToolRegistry = deps.appToolRegistry ?? new AppToolRegistry();
  const webPanelEnabled = deps.enableWebPanel ?? prefersWebPanelFallback(hostPlatform);
  const webPanel = webPanelEnabled
    ? deps.webPanel ??
      new WebPanelServer({
        getPanelHtml: resolvePanelHtml,
        invokeAppTool: (name, args) => appToolRegistry.invoke(name, args),
        hostPlatform,
        ...(deps.openBrowser !== undefined ? { openBrowser: deps.openBrowser } : {}),
      })
    : undefined;

  const server = new McpServer({
    name: 'agent-commander',
    version: APP_VERSION,
  });
  installAppToolCapture(server, appToolRegistry);

  if (webPanel) {
    const originalClose = server.close.bind(server);
    server.close = async (): Promise<void> => {
      try {
        await originalClose();
      } finally {
        await Promise.resolve()
          .then(() => webPanel.close())
          .catch(() => undefined);
      }
    };
    const previousOnClose = server.server.onclose;
    server.server.onclose = (): void => {
      void Promise.resolve()
        .then(() => webPanel.close())
        .catch(() => undefined);
      previousOnClose?.();
    };
  }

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

  // 2. Model-visible tools (compact profile: 10 tools; full profile: 17 legacy tools)
  const compactOnlyTools: RegisteredTool[] = [];
  const fullOnlyTools: RegisteredTool[] = [];

  const applyToolProfile = (profile: ToolProfile): void => {
    const isFull = profile === 'full';
    for (const tool of compactOnlyTools) {
      if (isFull) tool.disable();
      else tool.enable();
    }
    for (const tool of fullOnlyTools) {
      if (isFull) tool.enable();
      else tool.disable();
    }
  };

  server.registerTool(
    'list_agents',
    {
      title: 'List External Agents',
      description:
        'Check commander mode status, default permission tier, locally available & enabled external agents (DSH, Qoder Desktop / Qoder CN, and other ACP/CLI agents), live models/reasoning options, compact quota status, and active tasks. Defaults to available & enabled agents with unavailableCount summary (pass includeUnavailable=true for all presets). Pass includeUsage=true (with optional usageRange/agentId) to include token/cost/speed usage statistics.' +
        (supportsHostSubagent
          ? ' Agent agentId="antigravity-subagent" (protocol host) routes work back to the host\'s own built-in subagents via host handoffs.'
          : ''),
      inputSchema: ListAgentsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const settings = configStore.getSettings();
      const toolProfile = settings.toolProfile ?? 'compact';
      const runtimeAgents = await registry.listRuntimeInfo({
        cwd: args.cwd,
        forceProbe: args.forceProbe,
        includeHiddenModels: args.includeHiddenModels,
        ...(args.forceProbe ? {} : { waitForProbeMs: DEFAULT_LIST_AGENTS_PROBE_WAIT_MS }),
      });
      const allAgents = runtimeAgents.map((agent) => {
        const quotaStatus = taskManager.getAgentQuotaStatus?.(agent.id);
        return quotaStatus ? { ...agent, quotaStatus } : agent;
      });
      const availableAgents = allAgents.filter((agent) => agent.enabled && agent.installed);
      const unavailableCount = allAgents.length - availableAgents.length;
      const agents = args.includeUnavailable ? allAgents : availableAgents;

      const activeTasks = taskManager
        .listTasks()
        .filter((t) => t.status === 'running' || t.status === 'waiting_approval')
        .map((task) => compactTaskForModel(task));
      const pendingApprovals = taskManager.listPendingApprovals();

      const usageRange = args.usageRange ?? 'today';
      const usageSummary = args.includeUsage
        ? taskManager.getUsageSummary?.(usageRange, args.agentId)
        : undefined;

      const payload: Record<string, unknown> = {
        commanderEnabled: settings.commanderEnabled,
        defaultPermission: settings.defaultPermission,
        enforceSettingsPermission: settings.enforceSettingsPermission === true,
        interceptNativeSwarm: settings.interceptNativeSwarm !== false,
        defaultAgentId: settings.defaultAgentId,
        defaultModel: settings.defaultModel,
        defaultReasoningEffort: settings.defaultReasoningEffort,
        autoWorktree: settings.autoWorktree,
        toolProfile,
        ...(settings.scheduling ? { scheduling: settings.scheduling } : {}),
        ...(settings.worktreeDefaults ? { worktreeDefaults: settings.worktreeDefaults } : {}),
        agents,
        unavailableCount,
        activeTasks,
        pendingApprovals,
        ...(usageSummary ? { usageSummary } : {}),
      };

      const timeoutParts: string[] = [];
      if (settings.scheduling?.defaultTaskTimeoutMs !== undefined) {
        timeoutParts.push(`defaultTimeout=${settings.scheduling.defaultTaskTimeoutMs}ms`);
      }
      if (settings.scheduling?.maxTaskTimeoutMs !== undefined) {
        timeoutParts.push(`maxTimeout=${settings.scheduling.maxTaskTimeoutMs}ms`);
      }
      if (settings.scheduling?.defaultIdleTimeoutMs !== undefined) {
        timeoutParts.push(`defaultIdleTimeout=${settings.scheduling.defaultIdleTimeoutMs}ms`);
      }
      const timeoutSuffix = timeoutParts.length > 0 ? ` ${timeoutParts.join(' ')}` : '';
      const enforceSuffix = settings.enforceSettingsPermission
        ? ' enforceSettingsPermission=true'
        : '';
      const swarmSuffix = settings.interceptNativeSwarm !== false
        ? ' interceptNativeSwarm=true'
        : ' interceptNativeSwarm=false';

      const transientTimeoutDispatchableIds = agents
        .filter(
          (a) =>
            a.installed &&
            a.enabled &&
            Boolean(a.probeError) &&
            isTransientProbeTimeoutError(a.probeError),
        )
        .map((a) => a.id);
      const warmingUpAgentIds = agents
        .filter((a) => a.installed && a.enabled && Boolean(a.probing))
        .map((a) => a.id);

      const summaryLines = [
        `commanderEnabled=${settings.commanderEnabled} defaultAgent=${settings.defaultAgentId} defaultPermission=${settings.defaultPermission}${enforceSuffix}${swarmSuffix} autoWorktree=${settings.autoWorktree} toolProfile=${toolProfile}${timeoutSuffix}`,
        ...agents.map((a) => {
          const transientTimeoutDispatchable =
            a.installed &&
            a.enabled &&
            Boolean(a.probeError) &&
            isTransientProbeTimeoutError(a.probeError);
          const warmingUpDispatchable = a.installed && a.enabled && Boolean(a.probing);
          return `- ${a.id} (${a.protocol}): installed=${a.installed} enabled=${a.enabled} models=${a.models.length}${
            a.hiddenModelCount && a.hiddenModelCount > 0 ? ` hidden=${a.hiddenModelCount}` : ''
          }${
            a.blockedModelCount && a.blockedModelCount > 0 ? ` blocked=${a.blockedModelCount}` : ''
          }${
            a.probing ? ' probing=true' : ''
          }${
            transientTimeoutDispatchable || warmingUpDispatchable ? ' dispatchable=true' : ''
          }${
            a.capabilities?.length ? ` capabilities=[${a.capabilities.join(',')}]` : ''
          }${a.probeError ? ` error="${a.probeError}"` : ''}${
            a.quotaStatus ? ` ${formatQuotaBrief(a.quotaStatus)}` : ''
          }`;
        }),
        ...(transientTimeoutDispatchableIds.length > 0
          ? [
              `Note: ${transientTimeoutDispatchableIds.join(', ')} installed & enabled (transient probe timeout/abort); you can still call dispatch_task directly (omit model to use its default).`,
            ]
          : []),
        ...(warmingUpAgentIds.length > 0
          ? [
              `Note: ${warmingUpAgentIds.join(', ')} installed & enabled (warming up in background); you can call dispatch_task directly (omit model to use its default).`,
            ]
          : []),
        ...(unavailableCount > 0 && !args.includeUnavailable
          ? [`unavailableAgents=${unavailableCount} (pass includeUnavailable=true to list all presets)`]
          : []),
        `activeTasks=${activeTasks.length} pendingApprovals=${pendingApprovals.length}`,
      ];
      if (args.includeUsage) {
        summaryLines.push(
          usageSummary
            ? formatUsageSummaryText(usageSummary)
            : 'Usage statistics are unavailable for the configured task manager.',
        );
      }

      return {
        content: [{ type: 'text', text: summaryLines.join('\n') }],
        structuredContent: payload,
      };
    },
  );

  fullOnlyTools.push(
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
    ),
  );

  type McpTaskContentItem =
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string };

  const buildTaskMcpContent = async (
    task: TaskRecord,
    text: string,
    includeImages?: boolean,
  ): Promise<McpTaskContentItem[]> => {
    const content: McpTaskContentItem[] = [{ type: 'text', text }];
    if (
      includeImages !== false &&
      ((task.artifacts && task.artifacts.length > 0) || (task.artifactCount ?? 0) > 0) &&
      typeof taskManager.getLatestTaskImageArtifactData === 'function'
    ) {
      const latest = await taskManager
        .getLatestTaskImageArtifactData(
          task.taskId,
          undefined,
          includeImages === true ? { autoInlineOnly: false } : { autoInlineOnly: true },
        )
        .catch(() => undefined);
      if (latest) {
        content.push({
          type: 'image',
          data: latest.dataBase64,
          mimeType: latest.artifact.mimeType,
        });
      }
    }
    return content;
  };

  server.registerTool(
    'dispatch_task',
    {
      title: 'Dispatch Task to External Agent',
      description:
        'Delegate a coding, refactoring, debugging, shell, or desktop Computer Use task to an external agent (such as DSH, Qoder Desktop / Qoder CN, or another ACP or CLI worker). Supports hybrid async wait (waitMs=0 for parallel fan-out), Git worktree isolation, mode="computer-use" (exclusive desktop mutex, isolation="none" default, screenshot capture & inline return), model overrides, and multi-turn sessionId follow-ups.' +
        (supportsHostSubagent
          ? ' Use agentId="antigravity-subagent" to route work back to the host\'s own built-in subagents (Orchestrator mode): the response contains a HOST HANDOFF block to run with invoke_subagent, then report back via manage_task(action="complete_host") (or complete_host_task in full profile).'
          : ''),
      inputSchema: DispatchTaskInputSchema,
    },
    async (args) => {
      const { includeImages, ...dispatchArgs } = args;
      const task = await taskManager.dispatchTask({
        ...dispatchArgs,
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.idleTimeoutMs !== undefined ? { idleTimeoutMs: args.idleTimeoutMs } : {}),
      });
      const text = summarizeTaskText(task, { toolProfile: resolveToolProfile() });
      return {
        content: await buildTaskMcpContent(task, text, includeImages),
        structuredContent: compactTaskForModel(task),
      };
    },
  );

  server.registerTool(
    'wait_task',
    {
      title: 'Wait for Running External Task',
      description:
        'Wait for one or more in-progress external agent tasks to complete, fail, or pause for high-risk permission approval without re-sending the prompt. Oversized outputs are capped with a diffStat summary and panel pointer.',
      inputSchema: WaitTaskInputSchema,
    },
    async (args) => {
      const toolProfile = resolveToolProfile();
      if (args.taskIds && args.taskIds.length > 0) {
        const waitMode = args.waitMode ?? 'all';
        const tasks = await taskManager.waitTasks(args.taskIds, {
          waitMode: args.waitMode,
          waitMs: args.waitMs,
        });
        const perTaskCap =
          args.maxOutputChars ??
          Math.max(2000, Math.floor(MODEL_TASK_OUTPUT_STRUCTURED_LIMIT / tasks.length));
        const compactTasks = tasks.map((task) => compactTaskForModel(task, perTaskCap));
        const anyTruncated = compactTasks.some((entry) => entry.outputTruncated === true);
        const pendingHostBlocks = tasks
          .filter((task) => task.hostHandoff?.state === 'pending')
          .map((task) => formatHostHandoffBlock(task.hostHandoff!, toolProfile));
        const summary = [
          `Waited for ${tasks.length} task(s) (waitMode=${waitMode}):`,
          ...tasks.map((task) => {
            const approvals =
              task.pendingApprovals.length > 0
                ? ` approvals=${task.pendingApprovals.map((a) => a.approvalId).join(',')}`
                : '';
            const error = task.error ? ` error="${task.error}"` : '';
            const diffFiles =
              task.diffSummary && task.diffSummary.changedFiles.length > 0
                ? ` changedFiles=${task.diffSummary.changedFiles.length}`
                : '';
            return `- [${task.taskId}] agent=${task.agentId} status=${task.status}${diffFiles}${approvals}${error}`;
          }),
          ...(anyTruncated
            ? [
                'Note: One or more task outputs were truncated for response budget; open Agent Commander panel via open_commander_panel to inspect full output/diff.',
              ]
            : []),
          ...(pendingHostBlocks.length > 0 ? ['', ...pendingHostBlocks] : []),
        ].join('\n');
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            tasks: compactTasks,
            waitMode,
            ...(anyTruncated
              ? {
                  outputTruncated: true,
                  panelHint:
                    'Open Agent Commander panel via open_commander_panel to view full task output and diff.',
                }
              : {}),
          },
        };
      }
      if (!args.taskId) {
        throw new Error('Either taskId or taskIds must be provided.');
      }
      const task = await taskManager.waitTask(args.taskId, args.waitMs);
      const textCap = args.maxOutputChars ?? MODEL_TASK_OUTPUT_TEXT_LIMIT;
      const structuredCap = args.maxOutputChars ?? MODEL_TASK_OUTPUT_STRUCTURED_LIMIT;
      const text = summarizeTaskText(task, { toolProfile, maxOutputChars: textCap });
      return {
        content: await buildTaskMcpContent(task, text, args.includeImages),
        structuredContent: compactTaskForModel(task, structuredCap),
      };
    },
  );

  compactOnlyTools.push(
    server.registerTool(
      'manage_task',
      {
        title: 'Manage External Task',
        description:
          supportsHostSubagent
            ? 'Manage task lifecycle with flat actions: status (non-blocking check for one taskId or recent tasks), cancel (stop an active task), discard (cancel and remove task worktree/branch), or complete_host (submit host subagent final report for agentId="antigravity-subagent"; never fabricate outputText).'
            : 'Manage task lifecycle with flat actions: status (non-blocking check for one taskId or recent tasks), cancel (stop an active task), or discard (cancel and remove task worktree/branch).',
        inputSchema: ManageTaskInputSchema,
      },
      async (args) => {
        const toolProfile = resolveToolProfile();
        switch (args.action) {
          case 'status': {
            if (args.taskId) {
              const task =
                typeof taskManager.getTaskDetail === 'function'
                  ? await taskManager.getTaskDetail(args.taskId)
                  : taskManager.getTask(args.taskId);
              if (!task) {
                throw new Error(`Unknown taskId: ${args.taskId}`);
              }
              const text = summarizeTaskText(task, { toolProfile });
              return {
                content: await buildTaskMcpContent(task, text, args.includeImages),
                structuredContent: compactTaskForModel(task),
              };
            }
            const tasks = taskManager
              .listTasks()
              .slice(0, 20)
              .map((task) => compactTaskForModel(task, 2000));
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
          }
          case 'cancel': {
            if (!args.taskId) {
              throw new Error('taskId is required for action="cancel".');
            }
            const task = await taskManager.cancelTask(args.taskId);
            return {
              content: [{ type: 'text', text: summarizeTaskText(task, { toolProfile }) }],
              structuredContent: compactTaskForModel(task),
            };
          }
          case 'discard': {
            if (!args.taskId) {
              throw new Error('taskId is required for action="discard".');
            }
            const task = await taskManager.discardTask(args.taskId);
            return {
              content: [{ type: 'text', text: `Discarded worktree for task ${args.taskId}.` }],
              structuredContent: compactTaskForModel(task),
            };
          }
          case 'complete_host': {
            if (!args.taskId) {
              throw new Error('taskId is required for action="complete_host".');
            }
            const task = await taskManager.completeHostTask({
              taskId: args.taskId,
              status: args.status,
              outputText: args.outputText,
              error: args.error,
              subagentConversationId: args.subagentConversationId,
              waitMs: args.waitMs,
            });
            return {
              content: [{ type: 'text', text: summarizeTaskText(task, { toolProfile }) }],
              structuredContent: compactTaskForModel(task),
            };
          }
        }
      },
    ),
  );

  fullOnlyTools.push(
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
          const task =
            typeof taskManager.getTaskDetail === 'function'
              ? await taskManager.getTaskDetail(args.taskId)
              : taskManager.getTask(args.taskId);
          if (!task) {
            throw new Error(`Unknown taskId: ${args.taskId}`);
          }
          const text = summarizeTaskText(task, { toolProfile: resolveToolProfile() });
          return {
            content: await buildTaskMcpContent(task, text, undefined),
            structuredContent: compactTaskForModel(task),
          };
        }
        const tasks = taskManager.listTasks().slice(0, 20).map((task) => compactTaskForModel(task));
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
    ),
  );

  fullOnlyTools.push(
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
          content: [
            { type: 'text', text: summarizeTaskText(task, { toolProfile: resolveToolProfile() }) },
          ],
          structuredContent: compactTaskForModel(task),
        };
      },
    ),
  );

  fullOnlyTools.push(
    server.registerTool(
      'complete_host_task',
      {
        title: 'Complete Host Handoff Task',
        description:
          supportsHostSubagent
            ? 'Submit the result of a host handoff after running it with your own built-in subagent (invoke_subagent). Required to finish tasks routed to agentId="antigravity-subagent". Never fabricate outputText — pass the subagent\'s actual final report.'
            : 'Submit the result of a host handoff task. Never fabricate outputText — pass the subagent\'s actual final report.',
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
          content: [
            { type: 'text', text: summarizeTaskText(task, { toolProfile: resolveToolProfile() }) },
          ],
          structuredContent: compactTaskForModel(task),
        };
      },
    ),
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

  fullOnlyTools.push(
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
        const maxChars = args.maxChars ?? MODEL_DIFF_DEFAULT_MAX_CHARS;
        const res = await taskManager.inspectTaskDiff(args.taskId, {
          file: args.file,
          maxChars,
        });
        return formatDiffResultForModel(res, maxChars);
      },
    ),
  );

  fullOnlyTools.push(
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
    ),
  );

  fullOnlyTools.push(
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
    ),
  );

  server.registerTool(
    'manage_worktree',
    {
      title: 'Manage Git Worktrees',
      description:
        'Inventory (list), preflight conflict-check, sync (rebase/merge from main), prune stale/orphan worktrees, inspect task diff (action="diff"), or merge a verified task worktree (action="merge").',
      inputSchema: ManageWorktreeInputSchema,
    },
    async (args) => {
      if (args.action === 'diff') {
        if (!args.taskId) {
          throw new Error('taskId is required for action="diff".');
        }
        const maxChars = args.maxChars ?? MODEL_DIFF_DEFAULT_MAX_CHARS;
        const res = await taskManager.inspectTaskDiff(args.taskId, {
          file: args.file,
          maxChars,
        });
        return formatDiffResultForModel(res, maxChars);
      }
      if (args.action === 'merge') {
        if (!args.taskId) {
          throw new Error('taskId is required for action="merge".');
        }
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
      }
      const result = await taskManager.manageWorktree({
        action: args.action,
        repoRoot: args.repoRoot,
        cwd: args.cwd,
        taskId: args.taskId,
        taskIds: args.taskIds,
        mode: args.mode,
        targetRef: args.targetRef,
        leaveConflicts: args.leaveConflicts,
        abortSync: args.abortSync,
        dryRun: args.dryRun,
        maxAgeHours: args.maxAgeHours,
        force: args.force,
        includeDirty: args.includeDirty,
      });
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
      const initialTab = args.tab ?? 'workers';
      let panelUrl: string | undefined;
      if (webPanel) {
        panelUrl = (await webPanel.openPanel(initialTab)).url;
      }
      const panelLine = panelUrl ? `\nWeb Control Panel: ${panelUrl}` : '';
      return {
        content: [
          {
            type: 'text',
            text: `Agent Commander panel ready (commanderEnabled=${state.settings.commanderEnabled}, defaultPermission=${state.settings.defaultPermission}, tasks=${state.tasks.length}).${panelLine}`,
          },
        ],
        structuredContent: {
          ...state,
          initialTab,
          ...(panelUrl ? { panelUrl, hostPlatform } : {}),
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
      if (args.toolProfile !== undefined) {
        applyToolProfile(settings.toolProfile ?? 'compact');
      }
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
        content: [
          {
            type: 'text',
            text: `Updated settings (permission=${settings.defaultPermission}, enforceSettingsPermission=${settings.enforceSettingsPermission === true}, interceptNativeSwarm=${settings.interceptNativeSwarm !== false}, toolProfile=${settings.toolProfile ?? 'compact'})`,
          },
        ],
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
      const normalizedModelGovernance =
        args.modelGovernance === null || args.modelGovernance === undefined
          ? undefined
          : normalizeModelGovernancePolicy(args.modelGovernance);
      const {
        usageRange: _usageRange,
        includeUsage: _includeUsage,
        defaultModel: _defaultModel,
        defaultReasoningEffort: _defaultReasoningEffort,
        modelGovernance: _modelGovernance,
        ...agentInput
      } = args;
      await configStore.saveAgent({
        ...agentInput,
        ...(normalizedDefaultModel !== undefined ? { defaultModel: normalizedDefaultModel } : {}),
        ...(normalizedDefaultReasoning !== undefined
          ? { defaultReasoningEffort: normalizedDefaultReasoning }
          : {}),
        ...(normalizedModelGovernance !== undefined
          ? { modelGovernance: normalizedModelGovernance }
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
    'app_get_task_detail',
    {
      title: 'App Get Task Detail',
      description: 'Lazy-load full persisted task detail (output, tools, prompt, diff summary) when a task is expanded in the panel.',
      inputSchema: AppGetTaskDetailInputSchema.shape,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const task =
        typeof taskManager.getTaskDetail === 'function'
          ? await taskManager.getTaskDetail(args.taskId)
          : taskManager.getTask(args.taskId);
      if (!task) {
        throw new Error(`Unknown taskId: ${args.taskId}`);
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { task } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'app_get_task_artifact',
    {
      title: 'App Get Task Visual Artifact',
      description: 'Load a persisted screenshot artifact as a base64 data URL for the Agent Commander panel visual timeline and lightbox.',
      inputSchema: AppGetTaskArtifactInputSchema.shape,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const data =
        typeof taskManager.getTaskArtifactData === 'function'
          ? await taskManager.getTaskArtifactData(args.taskId, args.artifactId)
          : undefined;
      if (!data) {
        throw new Error(`Artifact not found: ${args.taskId}/${args.artifactId}`);
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          artifact: data.artifact,
          dataUrl: data.dataUrl,
        },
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

  const workflowTools = registerWorkflowMcpTools(server, {
    configStore,
    taskManager,
    workflowEngine,
    hostPlatform,
  });
  fullOnlyTools.push(...workflowTools.fullOnlyTools);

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

  applyToolProfile(resolveToolProfile());

  return server;
}
