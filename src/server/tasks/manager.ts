import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentProtocol,
  AgentQuotaStatus,
  DashboardState,
  DashboardStateUnchanged,
  DiffSummary,
  ExclusiveResource,
  HostHandoff,
  IsolationMode,
  ManageWorktreeInput,
  ManageWorktreeResult,
  MergeTaskOptions,
  PendingApproval,
  PermissionTier,
  SchedulingSnapshot,
  TaskArtifact,
  TaskIndexEntry,
  TaskMetrics,
  TaskMode,
  TaskRecord,
  UsageDashboardSummary,
  UsageTimeRange,
  WorkflowRecord,
  WorktreeDispatchOptions,
  WorktreeInfo,
  WorktreeMergeStrategy,
} from '../../shared/types.js';
import { APP_VERSION } from '../../shared/version.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import { HostBridge, type HostTurnOutcome } from '../adapters/host-bridge.js';
import {
  resolveAgentDefaultModel,
  type ConfigStore,
} from '../config/store.js';
import { isModelBlockedByGovernance } from '../config/model-governance.js';
import {
  inspectWorktreeDiff,
  type MergeWorktreeResult,
  normalizePathForCompare,
} from '../git/worktree.js';
import { WorktreeService } from '../git/worktree-service.js';
import { evaluatePermission, resolveEffectiveTaskPermission } from '../permissions/policy.js';
import { UsageLedger } from '../usage/ledger.js';
import {
  isAutoInlineImageArtifact,
  shouldPersistTaskImageArtifact,
} from './artifacts.js';
import { SchedulerCancelledError, SchedulerQueue } from './scheduler.js';
import { classifyUpstreamRateLimit } from './rate-limit.js';
import { resolveEffectiveTaskTimeouts } from './timeouts.js';
import {
  indexEntryToSummaryTask,
  MAX_ARTIFACTS_PER_TASK,
  taskRecordToIndexEntry,
  TaskStore,
} from './task-store.js';

export {
  isAutoInlineImageArtifact,
  isLocalImageReadTool,
  isScreenshotCaptureTool,
  shouldPersistTaskImageArtifact,
} from './artifacts.js';

export const MCP_INLINE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

export interface DispatchTaskInput {
  prompt: string;
  cwd: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  sessionId?: string;
  permission?: PermissionTier;
  additionalDirectories?: string[];
  mode?: TaskMode;
  isolation?: IsolationMode;
  waitMs?: number;
  ignoreQuota?: boolean;
  workflowId?: string;
  nodeId?: string;
  priority?: number;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  attempt?: number;
  maxAttempts?: number;
  fallbackHistory?: TaskRecord['fallbackHistory'];
  precreatedWorktree?: WorktreeInfo;
  worktreeOptions?: WorktreeDispatchOptions;
}

export interface ApprovalResolutionResult {
  ok: boolean;
  alreadyResolved: boolean;
  approvalId: string;
  taskId: string;
  decision: 'allow' | 'deny';
  task?: TaskRecord;
}

export interface DeleteTaskOptions {
  discardWorktree?: boolean;
}

export interface DeleteTaskResult {
  deleted: true;
  taskId: string;
  worktreeDiscarded: boolean;
}

export type ClearableTaskStatus = 'completed' | 'failed' | 'cancelled';

export interface ClearTaskHistoryOptions {
  statuses?: ClearableTaskStatus[];
  discardWorktrees?: boolean;
  excludeWorkflowTasks?: boolean;
}

export interface ClearTaskHistoryResult {
  removed: number;
  skipped: number;
  remaining: number;
  removedTaskIds: string[];
  skippedTaskIds: string[];
}

export interface CompleteHostTaskInput {
  taskId: string;
  status?: 'completed' | 'failed';
  outputText?: string;
  error?: string;
  subagentConversationId?: string;
  waitMs?: number;
}

export interface TaskManagerOptions {
  hostBridge?: HostBridge;
  maxActiveTasks?: number;
  maxArchiveEntries?: number;
  archiveRetentionDays?: number;
  now?: () => number;
}

interface LiveApprovalEntry {
  pending: PendingApproval;
  resolve: (decision: 'allow' | 'deny' | 'cancelled') => void;
  resolved: boolean;
}

export interface TaskMetricsRuntimeState {
  record: TaskRecord;
  startedAt: number;
  firstTokenAt?: number;
  lastStreamAt?: number;
  lastActivityAt?: number;
  approvalWaitMs: number;
  approvalPauseStartedAt?: number;
  approvalWaitBeforeFirstTokenMs: number;
  approvalWaitDuringStreamMs: number;
  outputChars: number;
}

interface TaskRuntime extends TaskMetricsRuntimeState {
  approvals: Map<string, LiveApprovalEntry>;
  waiters: Set<() => void>;
  protocol?: AgentProtocol;
  finalized?: boolean;
  detailLoaded: boolean;
  detailDirty: boolean;
  hasDetailFile: boolean;
  pauseIdleWatchdog?: () => void;
  resumeIdleWatchdog?: () => void;
}

const MAX_HYDRATED_COLD_DETAILS = 24;
const DASHBOARD_OUTPUT_TEXT_LIMIT = 4000;
const DASHBOARD_TOOL_ACTIVITY_LIMIT = 8;
const DASHBOARD_ARTIFACT_LIMIT = 8;
const DASHBOARD_PROMPT_TEMPLATE_LIMIT = 2000;
const DASHBOARD_NODE_OUTPUT_LIMIT = 3000;
const DASHBOARD_NODE_VERIFY_OUTPUT_LIMIT = 3000;
const DASHBOARD_GATE_PROMPT_LIMIT = 1600;
const DASHBOARD_HOST_PROMPT_LIMIT = 2000;
const DASHBOARD_USAGE_TIME_BUCKET_MS = 15_000;
const HOST_TASK_SETTLE_WAIT_MS = 30_000;

function capText(value: string | undefined, limit: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > limit ? value.slice(0, limit) : value;
}

function normalizeAdditionalDirectories(input: string[] | undefined): string[] | undefined {
  if (!input || input.length === 0) return undefined;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of input) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) {
      throw new Error('Invalid additionalDirectories entry: path must not be empty.');
    }
    if (!path.isAbsolute(trimmed)) {
      throw new Error(
        `Invalid additionalDirectories entry: "${raw}" must be an absolute directory path.`,
      );
    }
    const resolved = path.resolve(trimmed);
    if (!path.isAbsolute(resolved) || !existsSync(resolved)) {
      throw new Error(
        `Invalid additionalDirectories entry: "${raw}" does not exist (resolved: ${resolved}).`,
      );
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(resolved).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new Error(
        `Invalid additionalDirectories entry: "${raw}" is not a directory (resolved: ${resolved}).`,
      );
    }
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(resolved);
  }
  return normalized.length > 0 ? normalized : undefined;
}

function isPendingHostHandoffRecord(record: TaskRecord): boolean {
  return record.status === 'running' && record.hostHandoff?.state === 'pending';
}

function buildSlimTask(task: TaskRecord): TaskRecord {
  const slim = structuredClone(task);
  const fullOutputLength = Math.max(slim.outputTextLength ?? 0, slim.outputText.length);
  if (slim.outputText.length > DASHBOARD_OUTPUT_TEXT_LIMIT) {
    slim.outputText = slim.outputText.slice(0, DASHBOARD_OUTPUT_TEXT_LIMIT);
    slim.outputTextTruncated = true;
  }
  slim.outputTextLength = fullOutputLength;
  const fullToolCount = Math.max(slim.toolActivityCount ?? 0, slim.toolActivities.length);
  if (slim.toolActivityCount !== undefined || slim.detailLoaded === false) {
    slim.toolActivityCount = fullToolCount;
  }
  slim.toolActivities = slim.toolActivities
    .slice(-DASHBOARD_TOOL_ACTIVITY_LIMIT)
    .map((activity) => {
      delete activity.rawInput;
      return activity;
    });
  if (slim.artifacts && slim.artifacts.length > 0) {
    const fullArtifactCount = Math.max(slim.artifactCount ?? 0, slim.artifacts.length);
    slim.artifactCount = fullArtifactCount;
    slim.artifacts = slim.artifacts.slice(-DASHBOARD_ARTIFACT_LIMIT);
  }
  if (slim.diffSummary) {
    slim.diffSummary = {
      changedFiles: slim.diffSummary.changedFiles,
      statText: slim.diffSummary.statText,
      truncated: slim.diffSummary.truncated,
      diffPreview: '',
    };
  }
  if (slim.hostHandoff) {
    slim.hostHandoff.prompt =
      capText(slim.hostHandoff.prompt, DASHBOARD_HOST_PROMPT_LIMIT) ?? '';
  }
  return slim;
}

function buildSlimWorkflow(workflow: WorkflowRecord): WorkflowRecord {
  const slim = structuredClone(workflow);
  slim.nodes = slim.nodes.map((node) => {
    if (node.diffSummary) {
      node.diffSummary = {
        ...node.diffSummary,
        diffPreview: '',
      };
    }
    if (node.promptTemplate !== undefined) {
      node.promptTemplate = capText(node.promptTemplate, DASHBOARD_PROMPT_TEMPLATE_LIMIT) ?? '';
    }
    if (node.outputText !== undefined) {
      node.outputText = capText(node.outputText, DASHBOARD_NODE_OUTPUT_LIMIT) ?? '';
    }
    if (node.verifyOutput !== undefined) {
      node.verifyOutput = capText(node.verifyOutput, DASHBOARD_NODE_VERIFY_OUTPUT_LIMIT) ?? '';
    }
    if (node.gatePrompt !== undefined) {
      node.gatePrompt = capText(node.gatePrompt, DASHBOARD_GATE_PROMPT_LIMIT) ?? '';
    }
    return node;
  });
  return slim;
}

export function slimTaskForDashboard(task: TaskRecord): TaskRecord {
  return buildSlimTask(task);
}

export function slimWorkflowForDashboard(workflow: WorkflowRecord): WorkflowRecord {
  return buildSlimWorkflow(workflow);
}

export interface DashboardStateOptions {
  cwd?: string;
  forceProbe?: boolean;
  probeAgentIds?: string[];
  backgroundProbe?: boolean;
  usageRange?: UsageTimeRange;
  includeUsage?: boolean;
}

export interface DashboardStateOrUnchangedOptions extends DashboardStateOptions {
  knownVersion?: string;
}

export function clampWaitMs(waitMs: number | undefined, fallback: number): number {
  const raw = waitMs ?? fallback;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.max(50, Math.min(150000, Math.round(raw)));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isRpmOnlyBlock(status: AgentQuotaStatus): boolean {
  if (!status.blocked) return false;
  if (status.rpmPct === undefined || status.rpmPct < 100) return false;
  const otherLimitPcts = [
    status.dailyTokenPct,
    status.monthlyTokenPct,
    status.dailyCostPct,
    status.monthlyCostPct,
    status.tpmPct,
  ];
  return !otherLimitPcts.some((pct) => pct !== undefined && pct >= 100);
}

function unrefTimerIfPossible(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }
}

export function computeTaskMetrics(
  runtime: TaskMetricsRuntimeState,
  now: number,
  apiDurationMs?: number,
): TaskMetrics {
  const startedAt = runtime.startedAt;
  const durationMs = Math.max(0, now - startedAt);
  const openApprovalWaitMs =
    runtime.approvalPauseStartedAt !== undefined
      ? Math.max(0, now - runtime.approvalPauseStartedAt)
      : 0;
  const approvalWaitMs = runtime.approvalWaitMs + openApprovalWaitMs;
  const activeDurationMs = Math.max(0, durationMs - approvalWaitMs);
  const firstTokenAt = runtime.firstTokenAt;
  const lastStreamAt = runtime.lastStreamAt;
  const ttftMs =
    firstTokenAt !== undefined
      ? Math.max(0, firstTokenAt - startedAt - runtime.approvalWaitBeforeFirstTokenMs)
      : undefined;
  const streamDurationMs =
    firstTokenAt !== undefined && lastStreamAt !== undefined
      ? Math.max(0, lastStreamAt - firstTokenAt - runtime.approvalWaitDuringStreamMs)
      : undefined;
  const speedMs =
    streamDurationMs !== undefined && streamDurationMs >= 100
      ? streamDurationMs
      : Math.max(1, activeDurationMs);
  const outputTokens = runtime.record.usage?.outputTokens ?? 0;
  const outputTokensPerSec =
    outputTokens > 0 ? round2(outputTokens / (speedMs / 1000)) : undefined;
  const charsPerSec =
    runtime.outputChars > 0 ? round2(runtime.outputChars / (speedMs / 1000)) : undefined;

  return {
    startedAt,
    ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    durationMs,
    approvalWaitMs,
    activeDurationMs,
    ...(streamDurationMs !== undefined ? { streamDurationMs } : {}),
    outputChars: runtime.outputChars,
    ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
    ...(charsPerSec !== undefined ? { charsPerSec } : {}),
    ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
    ...(runtime.lastActivityAt !== undefined ? { lastActivityAt: runtime.lastActivityAt } : {}),
  };
}

export class TaskManager {
  readonly tasksPath: string;
  readonly tasksIndexPath: string;
  readonly tasksDir: string;
  readonly taskArchiveDir: string;
  readonly taskArchivePath: string;
  readonly taskStore: TaskStore;
  readonly worktreeBaseDir: string;
  readonly usageLedger: UsageLedger;
  readonly worktreeService: WorktreeService;
  private readonly runtimes = new Map<string, TaskRuntime>();
  private readonly resolvedApprovals = new Map<string, { decision: 'allow' | 'deny'; taskId: string }>();
  private readonly scheduler: SchedulerQueue;
  private readonly rateLimitCooldownUntil = new Map<string, number>();
  private readonly taskListeners = new Set<(task: TaskRecord) => void>();
  private readonly pendingDeletedDetailIds = new Set<string>();
  private readonly pendingArchivedEntries: TaskIndexEntry[] = [];
  private readonly hydratedDetailLru: string[] = [];
  private workflowProvider?: () => WorkflowRecord[];
  private writeQueue: Promise<void> = Promise.resolve();
  private stateRevision = 0;
  private unsubscribeProbeUpdate?: () => void;
  private readonly hostBridge: HostBridge;
  private disposed = false;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly registry: AdapterRegistry,
    usageLedger?: UsageLedger,
    options?: TaskManagerOptions,
  ) {
    this.taskStore = new TaskStore(configStore.dataDir, {
      ...(options?.maxActiveTasks !== undefined ? { maxActiveTasks: options.maxActiveTasks } : {}),
      ...(options?.maxArchiveEntries !== undefined
        ? { maxArchiveEntries: options.maxArchiveEntries }
        : {}),
      ...(options?.archiveRetentionDays !== undefined
        ? { archiveRetentionDays: options.archiveRetentionDays }
        : {}),
      ...(options?.now !== undefined ? { now: options.now } : {}),
    });
    this.tasksPath = this.taskStore.legacyTasksPath;
    this.tasksIndexPath = this.taskStore.indexPath;
    this.tasksDir = this.taskStore.tasksDir;
    this.taskArchiveDir = this.taskStore.archiveDir;
    this.taskArchivePath = this.taskStore.archivePath;
    this.worktreeBaseDir = path.join(configStore.dataDir, 'worktrees');
    this.usageLedger = usageLedger ?? new UsageLedger(configStore.dataDir);
    const registryBridge =
      typeof (this.registry as Partial<AdapterRegistry>).getHostBridge === 'function'
        ? this.registry.getHostBridge()
        : undefined;
    this.hostBridge = options?.hostBridge ?? registryBridge ?? new HostBridge();
    this.scheduler = new SchedulerQueue({
      getSettings: () => this.configStore.getSchedulingSettings(),
      getRpmDelayMs: (agentId, now) => {
        const q = this.configStore.getSettings().quotas?.[agentId];
        const ledgerDelay =
          q && q.enforcement === 'block' && q.rpmLimit
            ? this.usageLedger.getRpmBackoffDelayMs(agentId, q.rpmLimit, now)
            : 0;
        const cooldownUntil = this.rateLimitCooldownUntil.get(agentId);
        let cooldownDelay = 0;
        if (cooldownUntil !== undefined) {
          if (cooldownUntil <= now) {
            this.rateLimitCooldownUntil.delete(agentId);
          } else {
            cooldownDelay = cooldownUntil - now;
          }
        }
        return Math.max(ledgerDelay, cooldownDelay);
      },
      onQueueChange: (snapshot) => this.syncQueuePositions(snapshot),
    });
    this.worktreeService = new WorktreeService({
      worktreeBaseDir: this.worktreeBaseDir,
      getSettings: () => this.configStore.getSettings(),
      listTaskRecords: () => [...this.runtimes.values()].map((rt) => rt.record),
      getTaskRecord: (taskId) => this.runtimes.get(taskId)?.record,
      updateWorktreeAcrossTasks: (worktreePath, updater) => {
        const norm = normalizePathForCompare(worktreePath);
        let updated = false;
        for (const rt of this.runtimes.values()) {
          if (
            rt.record.worktree &&
            normalizePathForCompare(rt.record.worktree.worktreePath) === norm
          ) {
            updater(rt.record);
            rt.record.updatedAt = Date.now();
            if (rt.detailLoaded) {
              rt.detailDirty = true;
            }
            updated = true;
          }
        }
        if (updated) this.touchState();
      },
      saveTasks: () => this.save(),
    });
    if (typeof this.registry.onProbeUpdate === 'function') {
      this.unsubscribeProbeUpdate = this.registry.onProbeUpdate(() => this.touchState());
    }
  }

  async load(): Promise<void> {
    await mkdir(this.configStore.dataDir, { recursive: true });
    await this.usageLedger.load();
    this.runtimes.clear();
    this.hydratedDetailLru.length = 0;
    this.pendingDeletedDetailIds.clear();
    this.pendingArchivedEntries.length = 0;

    const loaded = await this.taskStore.load();
    for (const entry of loaded.entries) {
      const rec = indexEntryToSummaryTask(entry);
      this.runtimes.set(rec.taskId, {
        record: rec,
        approvals: new Map(),
        waiters: new Set(),
        startedAt: rec.createdAt,
        approvalWaitMs: 0,
        approvalWaitBeforeFirstTokenMs: 0,
        approvalWaitDuringStreamMs: 0,
        outputChars: rec.outputTextLength ?? 0,
        finalized: true,
        detailLoaded: false,
        detailDirty: false,
        hasDetailFile: entry.hasDetail,
      });
    }

    await this.worktreeService.runStartupAutoPrune();
    this.touchState();
  }

  listTasks(): TaskRecord[] {
    return [...this.runtimes.values()]
      .map((rt) => structuredClone(rt.record))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getTask(taskId: string): TaskRecord | undefined {
    const rt = this.runtimes.get(taskId);
    return rt ? structuredClone(rt.record) : undefined;
  }

  async getTaskDetail(taskId: string): Promise<TaskRecord | undefined> {
    const rt = this.runtimes.get(taskId);
    if (!rt) return undefined;
    if (rt.detailLoaded) {
      if (rt.finalized) {
        this.touchHydratedLru(taskId);
      }
      return structuredClone(rt.record);
    }
    await this.hydrateRuntime(rt);
    return structuredClone(rt.record);
  }

  async getTaskArtifactData(
    taskId: string,
    artifactId: string,
    maxBytes?: number,
  ): Promise<{ artifact: TaskArtifact; dataBase64: string; dataUrl: string } | undefined> {
    const task = await this.getTaskDetail(taskId);
    if (!task?.artifacts?.length) return undefined;
    const artifact = task.artifacts.find((entry) => entry.artifactId === artifactId);
    if (!artifact) return undefined;
    const loaded = await this.taskStore.readArtifactBase64(taskId, artifact, maxBytes);
    if (!loaded) return undefined;
    return {
      artifact: structuredClone(artifact),
      dataBase64: loaded.dataBase64,
      dataUrl: `data:${artifact.mimeType};base64,${loaded.dataBase64}`,
    };
  }

  async getLatestTaskImageArtifactData(
    taskId: string,
    maxBytes = MCP_INLINE_IMAGE_MAX_BYTES,
    options?: { autoInlineOnly?: boolean },
  ): Promise<{ artifact: TaskArtifact; dataBase64: string; dataUrl: string } | undefined> {
    const task = await this.getTaskDetail(taskId);
    const artifacts = task?.artifacts;
    if (!task || !artifacts || artifacts.length === 0) return undefined;
    const autoInlineOnly = options?.autoInlineOnly === true;
    const readCandidate = async (
      candidate: TaskArtifact | undefined,
    ): Promise<{ artifact: TaskArtifact; dataBase64: string; dataUrl: string } | undefined> => {
      if (!candidate || candidate.kind !== 'image') return undefined;
      if (candidate.bytes > maxBytes) return undefined;
      const loaded = await this.taskStore.readArtifactBase64(taskId, candidate, maxBytes);
      if (!loaded) return undefined;
      return {
        artifact: structuredClone(candidate),
        dataBase64: loaded.dataBase64,
        dataUrl: `data:${candidate.mimeType};base64,${loaded.dataBase64}`,
      };
    };
    const readNewest = async (
      eligibleOnly: boolean,
    ): Promise<{ artifact: TaskArtifact; dataBase64: string; dataUrl: string } | undefined> => {
      for (let i = artifacts.length - 1; i >= 0; i -= 1) {
        const candidate = artifacts[i];
        if (!candidate || candidate.kind !== 'image') continue;
        if (eligibleOnly && !isAutoInlineImageArtifact(task.mode, candidate)) continue;
        const result = await readCandidate(candidate);
        if (result) return result;
      }
      return undefined;
    };
    if (autoInlineOnly) {
      return await readNewest(true);
    }
    const preferred = await readNewest(true);
    if (preferred) return preferred;
    return await readNewest(false);
  }

  listPendingApprovals(): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const rt of this.runtimes.values()) {
      for (const entry of rt.approvals.values()) {
        if (!entry.resolved) {
          out.push(structuredClone(entry.pending));
        }
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  slimTaskForDashboard(task: TaskRecord): TaskRecord {
    return buildSlimTask(task);
  }

  slimWorkflowForDashboard(workflow: WorkflowRecord): WorkflowRecord {
    return buildSlimWorkflow(workflow);
  }

  async getDashboardState(options?: DashboardStateOptions): Promise<DashboardState> {
    const usageRange = options?.usageRange ?? 'today';
    const includeUsage = options?.includeUsage ?? true;
    const agents = await this.registry.listRuntimeInfo({
      cwd: options?.cwd,
      forceProbe: options?.forceProbe,
      agentIds: options?.probeAgentIds,
      backgroundProbe: options?.backgroundProbe,
      probeDisabled: false,
    });
    const settings = this.configStore.getSettings();
    const now = Date.now();
    const quotaByAgent = new Map<string, AgentQuotaStatus>();
    for (const agent of agents) {
      quotaByAgent.set(
        agent.id,
        this.usageLedger.evaluateAgentQuota(agent.id, settings.quotas?.[agent.id], now),
      );
    }
    const enrichedAgents = agents.map((agent) => ({
      ...agent,
      quotaStatus: quotaByAgent.get(agent.id)!,
    }));
    const tasks = [...this.runtimes.values()]
      .sort((a, b) => b.record.createdAt - a.record.createdAt)
      .map((rt) => this.slimTaskForDashboard(rt.record));
    const pendingApprovals = this.listPendingApprovals();
    const workflows = this.workflowProvider
      ? this.workflowProvider().map((workflow) => this.slimWorkflowForDashboard(workflow))
      : undefined;
    const usageSummary = includeUsage
      ? this.getUsageSummary(usageRange, undefined, quotaByAgent)
      : undefined;
    const scheduling = this.getSchedulingSnapshot();
    const probingAgents = enrichedAgents.some((agent) => Boolean(agent.probing));
    const hasQuotaTraffic = [...quotaByAgent.values()].some(
      (quota) => quota.rpm > 0 || quota.tpm > 0,
    );
    const stateVersion = this.computeDashboardStateVersion({
      probingAgents,
      includeUsage,
      usageRange,
      workflows: workflows ?? [],
      scheduling,
      hasQuotaTraffic,
      now,
    });
    return {
      settings,
      agents: enrichedAgents,
      tasks,
      pendingApprovals,
      ...(usageSummary !== undefined ? { usageSummary } : {}),
      serverTime: Date.now(),
      serverVersion: APP_VERSION,
      scheduling,
      stateVersion,
      probingAgents,
      ...(workflows !== undefined ? { workflows } : {}),
    };
  }

  async getDashboardStateOrUnchanged(
    options?: DashboardStateOrUnchangedOptions,
  ): Promise<DashboardState | DashboardStateUnchanged> {
    if (options?.knownVersion && !options.forceProbe) {
      const includeUsage = options.includeUsage ?? true;
      const usageRange = options.usageRange ?? 'today';
      const agents = await this.registry.listRuntimeInfo({
        cwd: options.cwd,
        forceProbe: false,
        agentIds: options.probeAgentIds,
        backgroundProbe: true,
        probeDisabled: false,
      });
      const now = Date.now();
      const probingAgents = agents.some((agent) => Boolean(agent.probing));
      const agentIds = new Set(agents.map((agent) => agent.id));
      const hasQuotaTraffic = includeUsage
        ? typeof this.usageLedger.hasQuotaTraffic === 'function'
          ? this.usageLedger.hasQuotaTraffic(agentIds, now)
          : false
        : false;
      const currentVersion = this.computeDashboardStateVersion({
        probingAgents,
        includeUsage,
        usageRange,
        workflows: this.workflowProvider?.() ?? [],
        scheduling: this.getSchedulingSnapshot(),
        hasQuotaTraffic,
        now,
      });
      if (currentVersion === options.knownVersion) {
        return {
          unchanged: true,
          stateVersion: currentVersion,
          serverTime: Date.now(),
          probingAgents: Boolean(this.registry.isProbing?.()),
        };
      }
    }
    return await this.getDashboardState(options);
  }

  getUsageSummary(
    range: UsageTimeRange,
    agentId?: string,
    precomputedQuotaByAgent?: ReadonlyMap<string, AgentQuotaStatus>,
  ): UsageDashboardSummary {
    const settings = this.configStore.getSettings();
    const activeTasksByAgent = new Map<string, number>();
    for (const runtime of this.runtimes.values()) {
      const status = runtime.record.status;
      if (status === 'running' || status === 'waiting_approval' || status === 'queued') {
        const agentIdKey = runtime.record.agentId;
        activeTasksByAgent.set(agentIdKey, (activeTasksByAgent.get(agentIdKey) ?? 0) + 1);
      }
    }
    return this.usageLedger.getSummary({
      range,
      agents: settings.agents.map((agent) => ({ id: agent.id, name: agent.name })),
      activeTasksByAgent,
      quotas: settings.quotas,
      ...(agentId ? { agentId } : {}),
      ...(precomputedQuotaByAgent ? { precomputedQuotaByAgent } : {}),
    });
  }

  private touchState(): void {
    this.stateRevision += 1;
  }

  private computeDashboardStateVersion(input: {
    probingAgents: boolean;
    includeUsage: boolean;
    usageRange: UsageTimeRange;
    workflows: WorkflowRecord[];
    scheduling: SchedulingSnapshot;
    hasQuotaTraffic: boolean;
    now: number;
  }): string {
    const workflowSummary = [...input.workflows]
      .sort((a, b) => a.workflowId.localeCompare(b.workflowId))
      .map((workflow) => `${workflow.workflowId}:${workflow.updatedAt}:${workflow.status}`)
      .join(',');
    const includeTimeBucket = input.includeUsage && input.hasQuotaTraffic;
    const timeBucket = includeTimeBucket
      ? String(Math.floor(input.now / DASHBOARD_USAGE_TIME_BUCKET_MS))
      : '-';
    const activeResourcesKey = input.scheduling.activeResources
      ? Object.entries(input.scheduling.activeResources)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join(',')
      : '';
    return [
      this.stateRevision,
      this.configStore.getRevision?.() ?? 0,
      this.configStore.getExternalModelGovernanceStamp?.() ?? 'none',
      this.registry.getProbeRevision?.() ?? 0,
      this.usageLedger.getRevision?.() ?? 0,
      input.probingAgents ? 1 : 0,
      workflowSummary,
      `${input.scheduling.runningGlobal}:${input.scheduling.queuedCount}:${activeResourcesKey}`,
      input.includeUsage ? input.usageRange : 'no-usage',
      timeBucket,
    ].join('|');
  }

  getAgentQuotaStatus(agentId: string): AgentQuotaStatus {
    const settings = this.configStore.getSettings();
    return this.usageLedger.evaluateAgentQuota(agentId, settings.quotas?.[agentId]);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeProbeUpdate?.();
    this.unsubscribeProbeUpdate = undefined;
    this.rateLimitCooldownUntil.clear();
    this.scheduler.dispose();
    this.hostBridge.dispose();
  }

  attachWorkflowProvider(provider: () => WorkflowRecord[]): void {
    this.workflowProvider = provider;
    this.touchState();
  }

  getSchedulingSnapshot(): SchedulingSnapshot {
    return this.scheduler.getSnapshot();
  }

  onTaskEvent(listener: (task: TaskRecord) => void): () => void {
    this.taskListeners.add(listener);
    return () => {
      this.taskListeners.delete(listener);
    };
  }

  listActiveWorktreePaths(): Set<string> {
    const active = new Set<string>();
    for (const runtime of this.runtimes.values()) {
      const rec = runtime.record;
      if (!rec.worktree) continue;
      if (rec.worktreeState !== 'active' && rec.worktreeState !== 'conflict') continue;
      const resolved = path.resolve(rec.worktree.worktreePath);
      active.add(process.platform === 'win32' ? resolved.toLowerCase() : resolved);
    }
    return active;
  }

  async resetUsageLedger(options?: {
    agentId?: string;
    beforeTimestamp?: number;
  }): Promise<{ removed: number; remaining: number }> {
    const result = await this.usageLedger.reset(options);
    this.touchState();
    await this.configStore.touchCompanionQuotaSignal().catch(() => undefined);
    return result;
  }

  exportUsageLedger(
    format: 'json' | 'csv',
    range: UsageTimeRange,
    agentId?: string,
  ): string {
    return this.usageLedger.exportRecords(format, range, agentId);
  }

  async dispatchTask(input: DispatchTaskInput): Promise<TaskRecord> {
    const absCwd = path.resolve(input.cwd);
    if (!path.isAbsolute(absCwd) || !existsSync(absCwd)) {
      throw new Error(`Invalid or non-existent cwd: ${input.cwd}`);
    }
    const additionalDirectories = normalizeAdditionalDirectories(input.additionalDirectories);

    const settings = this.configStore.getSettings();
    const agentId = input.agentId ?? settings.defaultAgentId;
    const adapter = this.registry.getAdapter(agentId);
    const permission = resolveEffectiveTaskPermission(
      input.permission,
      settings.defaultPermission,
      settings.enforceSettingsPermission === true,
    );
    const agentDefaults = resolveAgentDefaultModel(settings, agentId);
    const requestedModel = input.model ?? agentDefaults.defaultModel;
    const requestedReasoning = input.reasoningEffort ?? agentDefaults.defaultReasoningEffort;
    const modelGovernance = this.configStore.getEffectiveModelGovernance?.(agentId) ?? {};
    const governanceCheck = isModelBlockedByGovernance(
      agentId,
      requestedModel,
      modelGovernance,
      adapter.getCachedProbe?.()?.models,
    );
    if (governanceCheck.blocked) {
      throw new Error(
        `Model "${requestedModel}" is blocked by local model governance for agent "${agentId}" (matched "${governanceCheck.matchedPattern}").`,
      );
    }
    const mode: TaskMode | undefined =
      input.mode === 'computer-use' ? 'computer-use' : undefined;
    const exclusiveResources: ExclusiveResource[] | undefined =
      mode === 'computer-use' ? ['desktop'] : undefined;
    const isolation: IsolationMode =
      input.isolation ??
      (mode === 'computer-use' ? 'none' : settings.autoWorktree ? 'auto' : 'none');
    const waitMs = clampWaitMs(input.waitMs, settings.defaultWaitMs);

    const taskId = `tsk_${randomUUID().slice(0, 8)}`;
    const quotaStatus = this.usageLedger.evaluateAgentQuota(agentId, settings.quotas?.[agentId]);
    if (quotaStatus.blocked && !input.ignoreQuota) {
      const scheduling = this.configStore.getSchedulingSettings();
      if (!(scheduling.rpmBackoffEnabled && isRpmOnlyBlock(quotaStatus))) {
        throw new Error(
          `Quota exceeded for agent "${agentId}" (enforcement=block): ${quotaStatus.reasons.join('; ')}. Adjust quota in the Agent Commander panel, switch to another agent, or pass ignoreQuota=true.`,
        );
      }
    }
    const now = Date.now();
    let effectiveCwd = absCwd;
    let worktree: WorktreeInfo | undefined;
    let worktreeState: TaskRecord['worktreeState'];
    let isolationFallbackReason: string | undefined;

    if (input.precreatedWorktree) {
      worktree = structuredClone(input.precreatedWorktree);
      worktreeState = 'active';
      effectiveCwd = worktree.effectiveCwd ?? worktree.worktreePath;
    } else {
      const wtPrep = await this.worktreeService.prepareForDispatch({
        taskId,
        absCwd,
        isolation,
        permission,
        sessionId: input.sessionId,
        worktreeOptions: input.worktreeOptions,
      });

      if (wtPrep.kind === 'dirty_decision') {
        return {
          taskId,
          agentId,
          agentName: adapter.config.name,
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(requestedReasoning ? { reasoningEffort: requestedReasoning } : {}),
          permission,
          ...(additionalDirectories?.length ? { additionalDirectories } : {}),
          prompt: input.prompt,
          requestedCwd: absCwd,
          effectiveCwd: absCwd,
          isolation,
          requiresDirtyDecision: true,
          dirtyDecision: wtPrep.decision,
          status: 'queued',
          outputText: wtPrep.decision.message,
          toolActivities: [],
          pendingApprovals: [],
          createdAt: now,
          updatedAt: now,
        };
      }

      effectiveCwd = wtPrep.effectiveCwd;
      worktree = wtPrep.kind === 'ready' ? wtPrep.worktree : undefined;
      worktreeState = wtPrep.kind === 'ready' ? wtPrep.worktreeState : undefined;
      isolationFallbackReason =
        wtPrep.kind === 'none' ? wtPrep.fallbackReason : undefined;
    }

    const contextLines: string[] = [];
    if (worktree) {
      contextLines.push(
        `[Agent Commander Context] You are executing inside an isolated Git worktree (${effectiveCwd}). Implement and test changes directly in this directory. Do NOT run git commit, git push, or switch branches — the Commander will review diffs and merge.`,
      );
    }
    if (mode === 'computer-use') {
      contextLines.push(
        `[Agent Commander Computer Use Context] You hold exclusive desktop control for this task. Keep GUI actions minimal and verifiable, capture a screenshot after key transitions or final verification, avoid unnecessary background window disruption, and stop cleanly to report if blocked by login, payment, or CAPTCHA gates.`,
      );
    }
    const effectivePrompt =
      contextLines.length > 0 ? `${contextLines.join('\n')}\n\n${input.prompt}` : input.prompt;

    const { timeoutMs, idleTimeoutMs } = resolveEffectiveTaskTimeouts({
      agentId,
      ...(mode ? { mode } : {}),
      requestedTimeoutMs: input.timeoutMs,
      requestedIdleTimeoutMs: input.idleTimeoutMs,
      reasoningEffort: requestedReasoning,
      scheduling: settings.scheduling,
    });
    const record: TaskRecord = {
      taskId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      agentId,
      agentName: adapter.config.name,
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(requestedReasoning ? { reasoningEffort: requestedReasoning } : {}),
      permission,
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
      ...(mode ? { mode } : {}),
      ...(exclusiveResources ? { exclusiveResources } : {}),
      prompt: input.prompt,
      requestedCwd: absCwd,
      effectiveCwd,
      isolation,
      ...(isolationFallbackReason ? { isolationFallbackReason } : {}),
      ...(worktree ? { worktree } : {}),
      ...(worktreeState ? { worktreeState } : {}),
      status: 'queued',
      outputText: '',
      toolActivities: [],
      pendingApprovals: [],
      createdAt: now,
      updatedAt: now,
      ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      ...(input.fallbackHistory !== undefined
        ? { fallbackHistory: structuredClone(input.fallbackHistory) }
        : {}),
    };

    const runtime: TaskRuntime = {
      record: { ...record, detailLoaded: true },
      approvals: new Map(),
      waiters: new Set(),
      startedAt: now,
      approvalWaitMs: 0,
      approvalWaitBeforeFirstTokenMs: 0,
      approvalWaitDuringStreamMs: 0,
      outputChars: 0,
      protocol: adapter.config.protocol,
      detailLoaded: true,
      detailDirty: true,
      hasDetailFile: true,
    };
    this.runtimes.set(taskId, runtime);
    this.trimOldHistory();
    this.touchState();
    await this.save();

    const enqueuePromise = this.scheduler.enqueue({
      taskId,
      agentId,
      priority: input.priority ?? 0,
      ...(exclusiveResources ? { exclusiveResources } : {}),
      onStart: () => {
        runtime.record.status = 'running';
        delete runtime.record.queuePosition;
        delete runtime.record.queueReason;
        runtime.startedAt = Date.now();
        runtime.record.updatedAt = runtime.startedAt;
        runtime.detailDirty = true;
        this.usageLedger.recordRequestStart(agentId, runtime.startedAt, taskId);
        this.touchState();
        this.notifyWaiters(runtime);
      },
      run: async () => {
        await this.executeInBackground(runtime, adapter, effectivePrompt);
      },
    });
    void enqueuePromise.catch(async (error: unknown) => {
      if (error instanceof SchedulerCancelledError) {
        return;
      }
      runtime.record.status = 'failed';
      runtime.record.error = error instanceof Error ? error.message : String(error);
      runtime.record.completedAt = Date.now();
      runtime.record.updatedAt = runtime.record.completedAt;
      delete runtime.record.queuePosition;
      delete runtime.record.queueReason;
      runtime.detailDirty = true;
      this.touchState();
      await this.finalizeRuntime(runtime);
      await this.safeSave();
      this.notifyWaiters(runtime);
    });
    if (runtime.record.status === 'queued' && this.scheduler.isQueued(taskId)) {
      this.notifyWaiters(runtime);
    }

    return await this.waitTask(taskId, waitMs);
  }

  private async executeInBackground(
    runtime: TaskRuntime,
    adapter: ReturnType<AdapterRegistry['getAdapter']>,
    effectivePrompt: string,
  ): Promise<void> {
    const rec = runtime.record;
    let apiDurationMs: number | undefined;
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let idleTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let idlePaused = false;
    let artifactSequence = rec.artifacts?.length ?? 0;
    let artifactSaveChain: Promise<void> = Promise.resolve();

    const clearIdleTimer = (): void => {
      if (idleTimeoutHandle !== undefined) {
        clearTimeout(idleTimeoutHandle);
        idleTimeoutHandle = undefined;
      }
    };

    const clearTimers = (): void => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      clearIdleTimer();
    };

    const triggerTimeout = (reason: string): void => {
      if (timedOut) return;
      if (rec.status !== 'running' && rec.status !== 'waiting_approval') return;
      timedOut = true;
      clearTimers();
      if (rec.sessionId) {
        try {
          void adapter.cancel(rec.sessionId).catch(() => undefined);
        } catch {
          // Ignore synchronous cancel errors; the timeout state is already recorded.
        }
      }
      for (const [id, entry] of runtime.approvals.entries()) {
        if (!entry.resolved) {
          entry.resolved = true;
          entry.resolve('cancelled');
        }
        runtime.approvals.delete(id);
      }
      rec.pendingApprovals = [];
      this.closeApprovalWait(runtime);
      rec.status = 'failed';
      rec.error = reason;
      const timedOutAt = Date.now();
      if (rec.hostHandoff && rec.hostHandoff.state === 'pending') {
        rec.hostHandoff = {
          ...rec.hostHandoff,
          state: 'cancelled',
          completedAt: timedOutAt,
          error: rec.hostHandoff.error ?? rec.error,
        };
        if (rec.sessionId) {
          this.hostBridge.cancelBySession(rec.sessionId);
        }
      }
      rec.completedAt = rec.completedAt ?? timedOutAt;
      rec.updatedAt = timedOutAt;
      // Expose metrics (duration/progress/lastActivityAt) to waiters woken below,
      // since the adapter turn may not have settled yet.
      rec.metrics = computeTaskMetrics(runtime, timedOutAt);
      runtime.detailDirty = true;
      this.touchState();
      this.notifyWaiters(runtime);
      this.saveInBackground();
    };

    const scheduleIdleTimer = (): void => {
      clearIdleTimer();
      if (!rec.idleTimeoutMs || rec.idleTimeoutMs <= 0 || timedOut || idlePaused) {
        return;
      }
      if (rec.status !== 'running') {
        return;
      }
      const idleMs = rec.idleTimeoutMs;
      idleTimeoutHandle = setTimeout(() => {
        if (idlePaused || rec.status !== 'running') return;
        triggerTimeout(`Task timed out after ${idleMs}ms of inactivity (idle watchdog)`);
      }, idleMs);
      unrefTimerIfPossible(idleTimeoutHandle);
    };

    const touchIdleActivity = (): void => {
      if (!idlePaused) {
        scheduleIdleTimer();
      }
    };

    runtime.pauseIdleWatchdog = () => {
      idlePaused = true;
      clearIdleTimer();
    };
    runtime.resumeIdleWatchdog = () => {
      idlePaused = false;
      scheduleIdleTimer();
    };

    if (rec.timeoutMs && rec.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        triggerTimeout(`Task timed out after ${rec.timeoutMs}ms`);
      }, rec.timeoutMs);
      unrefTimerIfPossible(timeoutHandle);
    }
    scheduleIdleTimer();

    const trackStreamChunk = (chunk: string): void => {
      if (!chunk) return;
      touchIdleActivity();
      const chunkAt = Date.now();
      if (runtime.firstTokenAt === undefined) {
        runtime.firstTokenAt = chunkAt;
        runtime.approvalWaitBeforeFirstTokenMs = runtime.approvalWaitMs;
      }
      runtime.lastStreamAt = chunkAt;
      runtime.lastActivityAt = chunkAt;
      runtime.outputChars += chunk.length;
      this.touchState();
    };

    try {
      const result = await adapter.runTurn(
        {
          cwd: rec.effectiveCwd,
          prompt: effectivePrompt,
          sessionId: rec.sessionId,
          model: rec.model,
          reasoningEffort: rec.reasoningEffort,
          permission: rec.permission,
          additionalDirectories: rec.additionalDirectories,
          taskId: rec.taskId,
        },
        {
          onSessionCreated: (sid) => {
            touchIdleActivity();
            rec.sessionId = sid;
            rec.updatedAt = Date.now();
            runtime.detailDirty = true;
            this.touchState();
            this.saveInBackground();
          },
          onHostHandoff: (handoff) => {
            runtime.pauseIdleWatchdog?.();
            rec.hostHandoff = { ...handoff };
            rec.updatedAt = Date.now();
            runtime.detailDirty = true;
            this.touchState();
            this.saveInBackground();
            this.notifyWaiters(runtime);
          },
          onText: (chunk) => {
            trackStreamChunk(chunk);
            if (rec.outputText.length < 400_000) {
              rec.outputText += chunk;
            }
            rec.updatedAt = Date.now();
            this.touchState();
          },
          onThought: (chunk) => {
            trackStreamChunk(chunk);
            const current = rec.thoughtSummary ?? '';
            if (current.length < 100_000) {
              rec.thoughtSummary = current + chunk;
            }
            rec.updatedAt = Date.now();
            this.touchState();
          },
          onToolCall: (activity) => {
            touchIdleActivity();
            runtime.lastActivityAt = Date.now();
            rec.toolActivities.push(activity);
            if (rec.toolActivities.length > 100) {
              rec.toolActivities.shift();
            }
            rec.updatedAt = Date.now();
            this.touchState();
          },
          onToolResult: (callId, status, preview) => {
            touchIdleActivity();
            runtime.lastActivityAt = Date.now();
            const found = [...rec.toolActivities].reverse().find((a) => a.callId === callId);
            if (found) {
              found.status = status;
              found.finishedAt = Date.now();
              if (preview) found.outputPreview = preview;
            }
            rec.updatedAt = Date.now();
            this.touchState();
          },
          onImage: (imageArtifact) => {
            touchIdleActivity();
            runtime.lastActivityAt = Date.now();
            if (!shouldPersistTaskImageArtifact(rec.mode, imageArtifact)) {
              return;
            }
            const seq = ++artifactSequence;
            artifactSaveChain = artifactSaveChain
              .catch(() => undefined)
              .then(async () => {
                if (this.disposed) return;
                const saved = await this.taskStore.saveImageArtifact(rec.taskId, {
                  mimeType: imageArtifact.mimeType,
                  dataBase64: imageArtifact.dataBase64,
                  source: imageArtifact.source,
                  ...(imageArtifact.toolCallId ? { toolCallId: imageArtifact.toolCallId } : {}),
                  ...(imageArtifact.toolName ? { toolName: imageArtifact.toolName } : {}),
                  sequence: seq,
                });
                if (!saved) return;
                if (!rec.artifacts) rec.artifacts = [];
                rec.artifacts.push(saved);
                if (rec.artifacts.length > MAX_ARTIFACTS_PER_TASK) {
                  rec.artifacts.shift();
                }
                rec.artifactCount = Math.max(rec.artifactCount ?? 0, seq);
                rec.updatedAt = Date.now();
                runtime.detailDirty = true;
                this.touchState();
              });
          },
          onUsage: (usage) => {
            touchIdleActivity();
            runtime.lastActivityAt = Date.now();
            rec.usage = usage;
            rec.updatedAt = Date.now();
            this.touchState();
          },
          onConfigOptions: (_models, currentModel, _reasoning, currentEffort) => {
            touchIdleActivity();
            if (currentModel) rec.model = currentModel;
            if (currentEffort !== undefined) rec.reasoningEffort = currentEffort;
            this.touchState();
          },
          onPermissionRequest: async (permReq, signal) => {
            const evaluation = evaluatePermission({
              tier: rec.permission,
              workspaceRoot: rec.effectiveCwd,
              toolName: permReq.toolName,
              toolKind: permReq.kind,
              rawInput: permReq.rawInput,
              additionalDirectories: rec.additionalDirectories,
            });

            if (evaluation.action === 'allow') {
              touchIdleActivity();
              return 'allow';
            }

            runtime.pauseIdleWatchdog?.();

            const approvalId = `apr_${randomUUID().slice(0, 8)}`;
            const pending: PendingApproval = {
              approvalId,
              taskId: rec.taskId,
              agentId: rec.agentId,
              toolName: permReq.toolName,
              summary: evaluation.summary,
              ...(permReq.rawInput !== undefined ? { rawInput: permReq.rawInput } : {}),
              reason: evaluation.reason,
              riskLevel: evaluation.riskLevel,
              createdAt: Date.now(),
            };

            const activity = [...rec.toolActivities]
              .reverse()
              .find((a) => a.callId === permReq.toolCallId);
            if (activity) {
              activity.status = 'waiting_approval';
            }

            rec.pendingApprovals.push(pending);
            rec.status = 'waiting_approval';
            if (runtime.approvalPauseStartedAt === undefined) {
              runtime.approvalPauseStartedAt = Date.now();
            }
            rec.updatedAt = Date.now();
            this.touchState();

            let resolvePromise!: (decision: 'allow' | 'deny' | 'cancelled') => void;
            const decisionPromise = new Promise<'allow' | 'deny' | 'cancelled'>((res) => {
              resolvePromise = res;
            });

            const entry: LiveApprovalEntry = {
              pending,
              resolve: resolvePromise,
              resolved: false,
            };
            runtime.approvals.set(approvalId, entry);

            const onAbort = (): void => {
              if (!entry.resolved) {
                entry.resolved = true;
                runtime.approvals.delete(approvalId);
                rec.pendingApprovals = rec.pendingApprovals.filter(
                  (a) => a.approvalId !== approvalId,
                );
                if (rec.pendingApprovals.length === 0) {
                  this.closeApprovalWait(runtime);
                }
                this.touchState();
                entry.resolve('cancelled');
              }
            };
            signal.addEventListener('abort', onAbort, { once: true });

            runtime.detailDirty = true;
            await this.safeSave();
            this.notifyWaiters(runtime);

            try {
              const outcome = await decisionPromise;
              if (activity) {
                activity.status = outcome === 'allow' ? 'in_progress' : 'failed';
              }
              this.touchState();
              return outcome;
            } finally {
              signal.removeEventListener('abort', onAbort);
            }
          },
        },
      );

      this.rateLimitCooldownUntil.delete(rec.agentId);
      apiDurationMs = result.apiDurationMs;
      rec.sessionId = result.sessionId;
      if (result.outputText) {
        rec.outputText = result.outputText;
      }
      if (result.thoughtSummary) {
        rec.thoughtSummary = result.thoughtSummary;
      }
      if (result.usage) {
        rec.usage = result.usage;
      }
      if (result.currentModel) {
        rec.model = result.currentModel;
      }
      if (result.currentReasoningEffort !== undefined) {
        rec.reasoningEffort = result.currentReasoningEffort;
      }

      if (rec.worktree && existsSync(rec.worktree.worktreePath)) {
        rec.diffSummary = await inspectWorktreeDiff(rec.worktree.worktreePath, {
          baseSha: rec.worktree.baseSha,
          baselineSha: rec.worktree.baselineSha,
          maxChars: 16000,
        }).catch(() => undefined);
      }

      rec.stopReason = result.stopReason;
      const finishedAt = Date.now();
      if (rec.hostHandoff && rec.hostHandoff.state === 'pending') {
        rec.hostHandoff = {
          ...rec.hostHandoff,
          state: result.stopReason === 'cancelled' ? 'cancelled' : 'completed',
          completedAt: finishedAt,
        };
      }
      if (!timedOut && rec.status !== 'cancelled') {
        rec.status = result.stopReason === 'cancelled' ? 'cancelled' : 'completed';
      }
      rec.completedAt = finishedAt;
      rec.updatedAt = finishedAt;
      this.touchState();
    } catch (error) {
      const failedAt = Date.now();
      const failureMessage = error instanceof Error ? error.message : String(error);
      if (rec.hostHandoff && rec.hostHandoff.state === 'pending') {
        rec.hostHandoff = {
          ...rec.hostHandoff,
          state: rec.status === 'cancelled' ? 'cancelled' : 'failed',
          completedAt: failedAt,
          error: rec.hostHandoff.error ?? failureMessage,
        };
      }
      if (!timedOut && rec.status !== 'cancelled') {
        rec.status = 'failed';
        rec.error = failureMessage;
        const classification = classifyUpstreamRateLimit(failureMessage);
        if (classification?.kind === 'transient_rate_limit') {
          const scheduling = this.configStore.getSchedulingSettings();
          if (scheduling.rpmBackoffEnabled && scheduling.rpmBackoffMaxWaitMs > 0) {
            const cooldownMs = Math.min(
              classification.retryAfterMs ?? 15_000,
              scheduling.rpmBackoffMaxWaitMs,
            );
            const existingUntil = this.rateLimitCooldownUntil.get(rec.agentId) ?? 0;
            this.rateLimitCooldownUntil.set(
              rec.agentId,
              Math.max(existingUntil, failedAt + cooldownMs),
            );
          }
        }
      }
      rec.completedAt = failedAt;
      rec.updatedAt = failedAt;
      this.touchState();
    } finally {
      await artifactSaveChain.catch(() => undefined);
      clearTimers();
      delete runtime.pauseIdleWatchdog;
      delete runtime.resumeIdleWatchdog;
      for (const [id, entry] of runtime.approvals.entries()) {
        if (!entry.resolved) {
          entry.resolved = true;
          entry.resolve('cancelled');
        }
        runtime.approvals.delete(id);
      }
      rec.pendingApprovals = [];
      this.closeApprovalWait(runtime);
      runtime.detailDirty = true;
      this.touchState();
      await this.finalizeRuntime(runtime, apiDurationMs);
      await this.safeSave();
      this.notifyWaiters(runtime);
    }
  }

  private closeApprovalWait(runtime: TaskRuntime, now = Date.now()): void {
    if (runtime.approvalPauseStartedAt === undefined) return;
    const elapsed = Math.max(0, now - runtime.approvalPauseStartedAt);
    runtime.approvalWaitMs += elapsed;
    if (runtime.firstTokenAt !== undefined) {
      runtime.approvalWaitDuringStreamMs += elapsed;
    }
    runtime.approvalPauseStartedAt = undefined;
  }

  private async finalizeRuntime(
    runtime: TaskRuntime,
    apiDurationMs?: number,
  ): Promise<void> {
    this.closeApprovalWait(runtime);
    if (runtime.finalized) return;
    runtime.finalized = true;
    const rec = runtime.record;
    rec.metrics = computeTaskMetrics(runtime, Date.now(), apiDurationMs ?? rec.metrics?.apiDurationMs);
    this.touchState();
    try {
      const settings = this.configStore.getSettings();
      const entry = await this.usageLedger.recordTask(
        rec,
        settings.quotas?.[rec.agentId],
        runtime.protocol,
      );
      if (entry.costAmount !== undefined && rec.usage && !rec.usage.cost) {
        rec.usage.cost = {
          amount: entry.costAmount,
          currency: entry.costCurrency ?? 'USD',
          ...(entry.costEstimated ? { estimated: true } : {}),
        };
        this.touchState();
      }
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to record usage ledger entry: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }

  async waitTask(taskId: string, waitMs?: number): Promise<TaskRecord> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }

    const clamped = clampWaitMs(waitMs, this.configStore.getSettings().defaultWaitMs);
    const isStoppedOrPaused = (): boolean =>
      runtime.record.status === 'completed' ||
      runtime.record.status === 'failed' ||
      runtime.record.status === 'cancelled' ||
      runtime.record.status === 'waiting_approval' ||
      isPendingHostHandoffRecord(runtime.record);

    if (clamped === 0 || isStoppedOrPaused()) {
      return structuredClone(runtime.record);
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        runtime.waiters.delete(onSignal);
        resolve();
      };
      const onSignal = (): void => {
        if (isStoppedOrPaused()) {
          finish();
        }
      };
      const timer = setTimeout(finish, clamped);
      runtime.waiters.add(onSignal);
    });

    return structuredClone(runtime.record);
  }

  async waitTasks(
    taskIds: string[],
    options?: { waitMode?: 'any' | 'all'; waitMs?: number },
  ): Promise<TaskRecord[]> {
    const runtimesInOrder: TaskRuntime[] = [];
    const uniqueRuntimes = new Set<TaskRuntime>();
    for (const taskId of taskIds) {
      const runtime = this.runtimes.get(taskId);
      if (!runtime) {
        throw new Error(`Unknown taskId: ${taskId}`);
      }
      runtimesInOrder.push(runtime);
      uniqueRuntimes.add(runtime);
    }
    if (runtimesInOrder.length === 0) return [];

    const waitMode = options?.waitMode ?? 'all';
    const clamped = clampWaitMs(options?.waitMs, this.configStore.getSettings().defaultWaitMs);
    const isTerminal = (status: TaskRecord['status']): boolean =>
      status === 'completed' || status === 'failed' || status === 'cancelled';
    const isPaused = (record: TaskRecord): boolean =>
      record.status === 'waiting_approval' || isPendingHostHandoffRecord(record);
    const shouldFinish = (): boolean => {
      const list = [...uniqueRuntimes];
      if (waitMode === 'any') {
        return list.some((rt) => isTerminal(rt.record.status) || isPaused(rt.record));
      }
      if (list.some((rt) => isPaused(rt.record))) {
        return true;
      }
      return list.every((rt) => isTerminal(rt.record.status));
    };
    const snapshot = (): TaskRecord[] =>
      runtimesInOrder.map((runtime) => structuredClone(runtime.record));

    if (clamped === 0 || shouldFinish()) {
      return snapshot();
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const runtime of uniqueRuntimes) {
          runtime.waiters.delete(onSignal);
        }
        resolve();
      };
      const onSignal = (): void => {
        if (shouldFinish()) {
          finish();
        }
      };
      const timer = setTimeout(finish, clamped);
      for (const runtime of uniqueRuntimes) {
        runtime.waiters.add(onSignal);
      }
    });

    return snapshot();
  }

  async resolveApproval(
    approvalId: string,
    decision: 'allow' | 'deny',
  ): Promise<ApprovalResolutionResult> {
    for (const runtime of this.runtimes.values()) {
      const entry = runtime.approvals.get(approvalId);
      if (entry) {
        if (entry.resolved) {
          const prev = this.resolvedApprovals.get(approvalId);
          return {
            ok: true,
            alreadyResolved: true,
            approvalId,
            taskId: runtime.record.taskId,
            decision: prev?.decision ?? decision,
            task: structuredClone(runtime.record),
          };
        }
        entry.resolved = true;
        runtime.approvals.delete(approvalId);
        this.rememberResolvedApproval(approvalId, decision, runtime.record.taskId);
        if (decision === 'deny') {
          runtime.record.deniedByApproval = true;
        }

        runtime.record.pendingApprovals = runtime.record.pendingApprovals.filter(
          (p) => p.approvalId !== approvalId,
        );
        if (
          runtime.record.pendingApprovals.length === 0 &&
          runtime.record.status === 'waiting_approval'
        ) {
          runtime.record.status = 'running';
          this.closeApprovalWait(runtime);
          runtime.resumeIdleWatchdog?.();
        }
        runtime.record.updatedAt = Date.now();
        runtime.detailDirty = true;
        this.touchState();
        entry.resolve(decision);
        await this.save();
        this.notifyWaiters(runtime);

        return {
          ok: true,
          alreadyResolved: false,
          approvalId,
          taskId: runtime.record.taskId,
          decision,
          task: structuredClone(runtime.record),
        };
      }
    }

    const prev = this.resolvedApprovals.get(approvalId);
    if (prev) {
      return {
        ok: true,
        alreadyResolved: true,
        approvalId,
        taskId: prev.taskId,
        decision: prev.decision,
        task: this.getTask(prev.taskId),
      };
    }

    throw new Error(`Approval request not found or already expired: ${approvalId}`);
  }

  async resolveApprovalsBatch(options: {
    approvalIds?: string[];
    workflowId?: string;
    decision: 'allow' | 'deny';
  }): Promise<ApprovalResolutionResult[]> {
    const targetIds = new Set<string>();
    for (const approvalId of options.approvalIds ?? []) {
      targetIds.add(approvalId);
    }
    if (options.workflowId !== undefined) {
      for (const runtime of this.runtimes.values()) {
        if (runtime.record.workflowId !== options.workflowId) continue;
        for (const pending of runtime.record.pendingApprovals) {
          targetIds.add(pending.approvalId);
        }
      }
    }

    const results: ApprovalResolutionResult[] = [];
    for (const approvalId of targetIds) {
      results.push(await this.resolveApproval(approvalId, options.decision));
    }
    return results;
  }

  listPendingHostHandoffs(): HostHandoff[] {
    const out: HostHandoff[] = [];
    for (const runtime of this.runtimes.values()) {
      const rec = runtime.record;
      if (rec.status === 'running' && rec.hostHandoff?.state === 'pending') {
        out.push(structuredClone(rec.hostHandoff));
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  async completeHostTask(input: CompleteHostTaskInput): Promise<TaskRecord> {
    const runtime = this.runtimes.get(input.taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${input.taskId}`);
    }
    const rec = runtime.record;
    const protocol =
      runtime.protocol ??
      this.configStore
        .getSettings()
        .agents.find((agent) => agent.id === rec.agentId)?.protocol;
    if (protocol !== 'host') {
      throw new Error(
        `Task ${input.taskId} does not belong to a host-protocol agent (agent "${rec.agentId}", protocol "${protocol ?? 'unknown'}").`,
      );
    }
    const handoff = rec.hostHandoff;
    if (!handoff) {
      throw new Error(`Task ${input.taskId} has no host handoff to complete.`);
    }
    if (handoff.state !== 'pending') {
      throw new Error(
        `Host handoff ${handoff.handoffId} for task ${input.taskId} is already ${handoff.state}.`,
      );
    }

    const status = input.status ?? 'completed';
    if (status === 'completed' && (!input.outputText || input.outputText.trim().length === 0)) {
      throw new Error(
        'outputText is required (non-empty) when completing a host task with status="completed". Pass the subagent\'s actual final report.',
      );
    }

    const completedAt = Date.now();
    const error =
      status === 'failed' ? input.error?.trim() || 'Host subagent reported failure' : undefined;
    rec.hostHandoff = {
      ...handoff,
      state: status,
      completedAt,
      ...(input.subagentConversationId
        ? { subagentConversationId: input.subagentConversationId }
        : {}),
      ...(error !== undefined ? { error } : {}),
    };
    rec.updatedAt = completedAt;
    this.touchState();

    const outcome: HostTurnOutcome =
      status === 'completed'
        ? {
            status: 'completed',
            outputText: input.outputText,
            ...(input.subagentConversationId
              ? { subagentConversationId: input.subagentConversationId }
              : {}),
          }
        : {
            status: 'failed',
            ...(input.outputText ? { outputText: input.outputText } : {}),
            error,
            ...(input.subagentConversationId
              ? { subagentConversationId: input.subagentConversationId }
              : {}),
          };
    if (!this.hostBridge.complete(handoff.handoffId, outcome)) {
      this.hostBridge.complete(rec.taskId, outcome);
    }
    runtime.detailDirty = true;
    await this.save();
    return await this.waitTask(input.taskId, clampWaitMs(input.waitMs, HOST_TASK_SETTLE_WAIT_MS));
  }

  async cancelTask(taskId: string): Promise<TaskRecord> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    const rec = runtime.record;

    if (rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') {
      return structuredClone(rec);
    }

    if (rec.status === 'queued') {
      this.scheduler.cancel(taskId);
      delete rec.queuePosition;
      delete rec.queueReason;
    }

    rec.status = 'cancelled';
    rec.stopReason = 'cancelled';
    runtime.pauseIdleWatchdog?.();
    const cancelledAt = Date.now();
    this.closeApprovalWait(runtime, cancelledAt);
    rec.updatedAt = cancelledAt;
    if (rec.hostHandoff && rec.hostHandoff.state === 'pending') {
      rec.hostHandoff = {
        ...rec.hostHandoff,
        state: 'cancelled',
        completedAt: cancelledAt,
      };
      if (rec.sessionId) {
        this.hostBridge.cancelBySession(rec.sessionId);
      }
    }

    for (const [id, entry] of runtime.approvals.entries()) {
      if (!entry.resolved) {
        entry.resolved = true;
        entry.resolve('cancelled');
      }
      runtime.approvals.delete(id);
    }
    rec.pendingApprovals = [];
    rec.completedAt = rec.completedAt ?? cancelledAt;
    this.touchState();

    if (rec.sessionId) {
      try {
        const adapter = this.registry.getAdapter(rec.agentId);
        await adapter.cancel(rec.sessionId);
      } catch {
        // ignore if already exited/disabled
      }
    }

    await this.finalizeRuntime(runtime);
    runtime.detailDirty = true;
    await this.save();
    this.notifyWaiters(runtime);
    return structuredClone(rec);
  }

  async inspectTaskDiff(
    taskId: string,
    options?: { file?: string; maxChars?: number },
  ): Promise<{ taskId: string; worktree?: TaskRecord['worktree']; diff: DiffSummary }> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (!runtime.detailLoaded) {
      await this.hydrateRuntime(runtime);
    }
    const rec = runtime.record;
    const diff = await this.worktreeService.inspectTaskDiff(rec, options);
    if (!options?.file) {
      rec.diffSummary = {
        ...diff,
        diffPreview: diff.diffPreview.slice(0, 16000),
      };
      runtime.detailDirty = true;
      runtime.hasDetailFile = true;
      this.touchState();
      await this.save();
    }
    return {
      taskId,
      worktree: rec.worktree,
      diff,
    };
  }

  async mergeTask(
    taskId: string,
    strategyOrOptions: WorktreeMergeStrategy | MergeTaskOptions = 'apply',
  ): Promise<MergeWorktreeResult & { task: TaskRecord }> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (!runtime.detailLoaded) {
      await this.hydrateRuntime(runtime);
    }
    const rec = runtime.record;

    const res = await this.worktreeService.mergeTask(rec, strategyOrOptions);
    if (res.ok && res.merged && !res.worktreeKept && rec.sessionId) {
      try {
        const adapter = this.registry.getAdapter(rec.agentId);
        await adapter.closeSession(rec.sessionId);
      } catch {
        // ignore if already closed
      }
    }

    rec.updatedAt = Date.now();
    if (runtime.detailLoaded) {
      runtime.detailDirty = true;
      runtime.hasDetailFile = true;
    }
    this.touchState();
    await this.save();

    return {
      ...res,
      task: structuredClone(rec),
    };
  }

  async discardTask(taskId: string): Promise<TaskRecord> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (!runtime.detailLoaded) {
      await this.hydrateRuntime(runtime);
    }
    const rec = runtime.record;

    if (rec.status === 'running' || rec.status === 'waiting_approval') {
      await this.cancelTask(taskId);
    }

    if (rec.sessionId) {
      try {
        const adapter = this.registry.getAdapter(rec.agentId);
        await adapter.closeSession(rec.sessionId);
      } catch {
        // ignore
      }
    }

    await this.worktreeService.discardTask(rec);
    rec.updatedAt = Date.now();
    if (runtime.detailLoaded) {
      runtime.detailDirty = true;
      runtime.hasDetailFile = true;
    }
    this.touchState();
    await this.save();
    return structuredClone(rec);
  }

  async deleteTask(taskId: string, options?: DeleteTaskOptions): Promise<DeleteTaskResult> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    const rec = runtime.record;
    if (rec.status === 'running' || rec.status === 'waiting_approval' || rec.status === 'queued') {
      throw new Error(
        `Cannot delete active task ${taskId} (status: ${rec.status}). Cancel or wait for it to finish first.`,
      );
    }

    let worktreeDiscarded = false;
    const hasProtectedWorktree =
      Boolean(rec.worktree) &&
      (rec.worktreeState === 'active' || rec.worktreeState === 'conflict');
    if (hasProtectedWorktree) {
      if (options?.discardWorktree !== true) {
        throw new Error(
          `Task ${taskId} still has an active/unmerged worktree (${rec.worktree?.worktreePath ?? 'unknown path'}, state: ${rec.worktreeState ?? 'unknown'}). Merge it first or pass discardWorktree: true to discard the worktree and delete the task.`,
        );
      }
      if (rec.sessionId) {
        try {
          const adapter = this.registry.getAdapter(rec.agentId);
          await adapter.closeSession(rec.sessionId);
        } catch {
          // Best-effort: the session may already be closed or unavailable.
        }
      }
      await this.worktreeService.discardTask(rec);
      worktreeDiscarded = true;
    }

    this.runtimes.delete(taskId);
    this.removeFromHydratedLru(taskId);
    this.pendingDeletedDetailIds.add(taskId);
    this.touchState();
    await this.save();
    return { deleted: true, taskId, worktreeDiscarded };
  }

  async clearTaskHistory(options?: ClearTaskHistoryOptions): Promise<ClearTaskHistoryResult> {
    const statuses = new Set<ClearableTaskStatus>(
      options?.statuses ?? ['completed', 'failed', 'cancelled'],
    );
    const discardWorktrees = options?.discardWorktrees === true;
    const excludeWorkflowTasks = options?.excludeWorkflowTasks === true;
    const removedTaskIds: string[] = [];
    const skippedTaskIds: string[] = [];

    for (const runtime of [...this.runtimes.values()]) {
      const rec = runtime.record;
      if (
        rec.status === 'running' ||
        rec.status === 'waiting_approval' ||
        rec.status === 'queued'
      ) {
        continue;
      }
      if (!statuses.has(rec.status as ClearableTaskStatus)) continue;
      if (excludeWorkflowTasks && rec.workflowId !== undefined) continue;

      const hasProtectedWorktree =
        Boolean(rec.worktree) &&
        (rec.worktreeState === 'active' || rec.worktreeState === 'conflict');
      if (hasProtectedWorktree) {
        if (!discardWorktrees) {
          skippedTaskIds.push(rec.taskId);
          continue;
        }
        if (rec.sessionId) {
          try {
            const adapter = this.registry.getAdapter(rec.agentId);
            await adapter.closeSession(rec.sessionId);
          } catch {
            // Best-effort: the session may already be closed or unavailable.
          }
        }
        await this.worktreeService.discardTask(rec);
      }

      this.runtimes.delete(rec.taskId);
      this.removeFromHydratedLru(rec.taskId);
      this.pendingDeletedDetailIds.add(rec.taskId);
      removedTaskIds.push(rec.taskId);
    }

    if (removedTaskIds.length > 0) {
      this.touchState();
      await this.save();
    }
    return {
      removed: removedTaskIds.length,
      skipped: skippedTaskIds.length,
      remaining: this.runtimes.size,
      removedTaskIds,
      skippedTaskIds,
    };
  }

  async manageWorktree(input: ManageWorktreeInput): Promise<ManageWorktreeResult> {
    const result = await this.worktreeService.manageWorktree(input);
    if (input.action === 'sync' || input.action === 'prune') {
      this.touchState();
    }
    return result;
  }

  private notifyWaiters(runtime: TaskRuntime): void {
    for (const waiter of runtime.waiters) {
      waiter();
    }
    if (this.taskListeners.size === 0) return;
    for (const listener of this.taskListeners) {
      try {
        listener(structuredClone(runtime.record));
      } catch {
        // Ignore listener errors so task lifecycle transitions still complete.
      }
    }
  }

  private syncQueuePositions(snapshot: SchedulingSnapshot): void {
    const queued = new Map(snapshot.queuedTasks.map((item) => [item.taskId, item]));
    let changed = false;
    for (const runtime of this.runtimes.values()) {
      const rec = runtime.record;
      const queuedTask = queued.get(rec.taskId);
      if (queuedTask) {
        if (rec.queuePosition !== queuedTask.position || rec.queueReason !== queuedTask.reason) {
          rec.queuePosition = queuedTask.position;
          rec.queueReason = queuedTask.reason;
          changed = true;
        }
      } else {
        if (rec.queuePosition !== undefined) {
          delete rec.queuePosition;
          changed = true;
        }
        if (rec.queueReason !== undefined) {
          delete rec.queueReason;
          changed = true;
        }
      }
    }
    if (changed) {
      this.touchState();
    }
  }

  private rememberResolvedApproval(
    approvalId: string,
    decision: 'allow' | 'deny',
    taskId: string,
  ): void {
    this.resolvedApprovals.set(approvalId, { decision, taskId });
    if (this.resolvedApprovals.size > 200) {
      const oldestKey = this.resolvedApprovals.keys().next().value;
      if (oldestKey) this.resolvedApprovals.delete(oldestKey);
    }
  }

  private async hydrateRuntime(runtime: TaskRuntime): Promise<boolean> {
    if (runtime.detailLoaded) return true;
    if (!runtime.hasDetailFile) return false;
    const detail = await this.taskStore.loadTaskDetail(runtime.record.taskId);
    if (!detail) return false;

    const current = runtime.record;
    const merged: TaskRecord = {
      ...detail,
      status: current.status,
      updatedAt: Math.max(detail.updatedAt, current.updatedAt),
      ...(current.completedAt !== undefined ? { completedAt: current.completedAt } : {}),
      ...(current.worktree !== undefined ? { worktree: structuredClone(current.worktree) } : {}),
      ...(current.worktreeState !== undefined ? { worktreeState: current.worktreeState } : {}),
      ...(current.error !== undefined && detail.error === undefined ? { error: current.error } : {}),
      ...(detail.hostHandoff && current.hostHandoff
        ? {
            hostHandoff: {
              ...detail.hostHandoff,
              state: current.hostHandoff.state,
              ...(current.hostHandoff.completedAt !== undefined
                ? { completedAt: current.hostHandoff.completedAt }
                : {}),
              ...(current.hostHandoff.error !== undefined && detail.hostHandoff.error === undefined
                ? { error: current.hostHandoff.error }
                : {}),
            },
          }
        : {}),
      pendingApprovals: structuredClone(current.pendingApprovals),
      detailLoaded: true,
    };
    runtime.record = merged;
    runtime.detailLoaded = true;
    this.touchHydratedLru(merged.taskId);
    return true;
  }

  private removeFromHydratedLru(taskId: string): void {
    const idx = this.hydratedDetailLru.indexOf(taskId);
    if (idx >= 0) this.hydratedDetailLru.splice(idx, 1);
  }

  private touchHydratedLru(taskId: string): void {
    this.removeFromHydratedLru(taskId);
    this.hydratedDetailLru.push(taskId);
    while (this.hydratedDetailLru.length > MAX_HYDRATED_COLD_DETAILS) {
      const oldestId = this.hydratedDetailLru.shift();
      if (!oldestId) break;
      const candidate = this.runtimes.get(oldestId);
      if (!candidate || !candidate.finalized || candidate.detailDirty || !candidate.detailLoaded) {
        continue;
      }
      if (!candidate.hasDetailFile) continue;
      const summary = indexEntryToSummaryTask(
        taskRecordToIndexEntry(candidate.record, candidate.hasDetailFile),
      );
      candidate.record = summary;
      candidate.detailLoaded = false;
    }
  }

  private trimOldHistory(): void {
    if (this.runtimes.size <= this.taskStore.maxActiveTasks) return;
    const allRecords = [...this.runtimes.values()].map((rt) => rt.record);
    const { archived } = this.taskStore.partitionRetention(allRecords);
    if (archived.length === 0) return;

    for (const item of archived) {
      const rt = this.runtimes.get(item.taskId);
      if (!rt) continue;
      this.pendingArchivedEntries.push(taskRecordToIndexEntry(rt.record, false));
      this.runtimes.delete(item.taskId);
      this.removeFromHydratedLru(item.taskId);
    }
  }

  private saveInBackground(): void {
    if (this.disposed) return;
    void this.save().catch((error) => {
      if (this.disposed) return;
      process.stderr.write(
        `[agent-commander] Background task save failed: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    });
  }

  private async safeSave(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.save();
    } catch (error) {
      if (this.disposed) return;
      process.stderr.write(
        `[agent-commander] Task persistence failed: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }

  private async save(): Promise<void> {
    if (this.disposed) return;
    this.trimOldHistory();

    const orderedRuntimes = [...this.runtimes.values()].sort(
      (a, b) => b.record.createdAt - a.record.createdAt || b.record.updatedAt - a.record.updatedAt,
    );
    const indexEntries: TaskIndexEntry[] = orderedRuntimes.map((rt) =>
      taskRecordToIndexEntry(rt.record, rt.hasDetailFile),
    );
    const dirtyDetails: TaskRecord[] = [];
    for (const rt of orderedRuntimes) {
      if (rt.detailDirty && rt.detailLoaded) {
        dirtyDetails.push(structuredClone(rt.record));
        rt.detailDirty = false;
      }
    }

    const archivedEntries =
      this.pendingArchivedEntries.length > 0 ? this.pendingArchivedEntries.splice(0) : [];
    const deletedTaskIds =
      this.pendingDeletedDetailIds.size > 0 ? [...this.pendingDeletedDetailIds] : [];
    this.pendingDeletedDetailIds.clear();

    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) return;
        await this.taskStore.persist({
          indexEntries,
          dirtyDetails,
          archivedEntries,
          deletedTaskIds,
        });
      });
    await this.writeQueue;
  }
}
