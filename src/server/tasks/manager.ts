import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentProtocol,
  AgentQuotaStatus,
  DashboardState,
  DiffSummary,
  IsolationMode,
  ManageWorktreeInput,
  ManageWorktreeResult,
  MergeTaskOptions,
  PendingApproval,
  PermissionTier,
  TaskMetrics,
  TaskRecord,
  UsageDashboardSummary,
  UsageTimeRange,
  WorktreeDispatchOptions,
  WorktreeMergeStrategy,
} from '../../shared/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import { atomicWriteJson, type ConfigStore } from '../config/store.js';
import {
  inspectWorktreeDiff,
  type MergeWorktreeResult,
  normalizePathForCompare,
} from '../git/worktree.js';
import { WorktreeService } from '../git/worktree-service.js';
import { evaluatePermission } from '../permissions/policy.js';
import { UsageLedger } from '../usage/ledger.js';

export interface DispatchTaskInput {
  prompt: string;
  cwd: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  sessionId?: string;
  permission?: PermissionTier;
  isolation?: IsolationMode;
  waitMs?: number;
  ignoreQuota?: boolean;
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
}

const MAX_PERSISTED_TASKS = 50;

export function clampWaitMs(waitMs: number | undefined, fallback: number): number {
  const raw = waitMs ?? fallback;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.max(50, Math.min(150000, Math.round(raw)));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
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
  };
}

export class TaskManager {
  readonly tasksPath: string;
  readonly worktreeBaseDir: string;
  readonly usageLedger: UsageLedger;
  readonly worktreeService: WorktreeService;
  private readonly runtimes = new Map<string, TaskRuntime>();
  private readonly resolvedApprovals = new Map<string, { decision: 'allow' | 'deny'; taskId: string }>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly registry: AdapterRegistry,
    usageLedger?: UsageLedger,
  ) {
    this.tasksPath = path.join(configStore.dataDir, 'tasks.json');
    this.worktreeBaseDir = path.join(configStore.dataDir, 'worktrees');
    this.usageLedger = usageLedger ?? new UsageLedger(configStore.dataDir);
    this.worktreeService = new WorktreeService({
      worktreeBaseDir: this.worktreeBaseDir,
      getSettings: () => this.configStore.getSettings(),
      listTaskRecords: () => [...this.runtimes.values()].map((rt) => rt.record),
      getTaskRecord: (taskId) => this.runtimes.get(taskId)?.record,
      updateWorktreeAcrossTasks: (worktreePath, updater) => {
        const norm = normalizePathForCompare(worktreePath);
        for (const rt of this.runtimes.values()) {
          if (
            rt.record.worktree &&
            normalizePathForCompare(rt.record.worktree.worktreePath) === norm
          ) {
            updater(rt.record);
            rt.record.updatedAt = Date.now();
          }
        }
      },
      saveTasks: () => this.save(),
    });
  }

  async load(): Promise<void> {
    await mkdir(this.configStore.dataDir, { recursive: true });
    await this.usageLedger.load();
    if (existsSync(this.tasksPath)) {
      try {
        const raw = await readFile(this.tasksPath, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as TaskRecord;
            if (!rec.taskId) continue;
            if (
              rec.status === 'running' ||
              rec.status === 'waiting_approval' ||
              rec.status === 'queued'
            ) {
              rec.status = 'failed';
              rec.error = rec.error ?? 'Plugin server restarted before task completed.';
              rec.pendingApprovals = [];
              rec.completedAt = rec.completedAt ?? Date.now();
            }
            this.runtimes.set(rec.taskId, {
              record: rec,
              approvals: new Map(),
              waiters: new Set(),
              startedAt: rec.createdAt,
              approvalWaitMs: 0,
              approvalWaitBeforeFirstTokenMs: 0,
              approvalWaitDuringStreamMs: 0,
              outputChars: 0,
              finalized: true,
            });
          }
        }
      } catch (error) {
        process.stderr.write(
          `[agent-commander] Failed to load tasks.json: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
    await this.worktreeService.runStartupAutoPrune();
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

  async getDashboardState(options?: {
    cwd?: string;
    forceProbe?: boolean;
    usageRange?: UsageTimeRange;
  }): Promise<DashboardState> {
    const agents = await this.registry.listRuntimeInfo({
      cwd: options?.cwd,
      forceProbe: options?.forceProbe,
      probeDisabled: false,
    });
    const settings = this.configStore.getSettings();
    const enrichedAgents = agents.map((agent) => ({
      ...agent,
      quotaStatus: this.usageLedger.evaluateAgentQuota(agent.id, settings.quotas?.[agent.id]),
    }));
    return {
      settings,
      agents: enrichedAgents,
      tasks: this.listTasks(),
      pendingApprovals: this.listPendingApprovals(),
      usageSummary: this.getUsageSummary(options?.usageRange ?? 'today'),
      serverTime: Date.now(),
    };
  }

  getUsageSummary(range: UsageTimeRange, agentId?: string): UsageDashboardSummary {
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
    });
  }

  getAgentQuotaStatus(agentId: string): AgentQuotaStatus {
    const settings = this.configStore.getSettings();
    return this.usageLedger.evaluateAgentQuota(agentId, settings.quotas?.[agentId]);
  }

  resetUsageLedger(options?: {
    agentId?: string;
    beforeTimestamp?: number;
  }): Promise<{ removed: number; remaining: number }> {
    return this.usageLedger.reset(options);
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

    const settings = this.configStore.getSettings();
    const agentId = input.agentId ?? settings.defaultAgentId;
    const adapter = this.registry.getAdapter(agentId);
    const permission = input.permission ?? settings.defaultPermission;
    const requestedModel = input.model ?? settings.defaultModel;
    const requestedReasoning = input.reasoningEffort ?? settings.defaultReasoningEffort;
    const isolation: IsolationMode = input.isolation ?? (settings.autoWorktree ? 'auto' : 'none');
    const waitMs = clampWaitMs(input.waitMs, settings.defaultWaitMs);

    const taskId = `tsk_${randomUUID().slice(0, 8)}`;
    const quotaStatus = this.usageLedger.evaluateAgentQuota(agentId, settings.quotas?.[agentId]);
    if (quotaStatus.blocked && !input.ignoreQuota) {
      throw new Error(
        `Quota exceeded for agent "${agentId}" (enforcement=block): ${quotaStatus.reasons.join('; ')}. Adjust quota in the Agent Commander panel, switch to another agent, or pass ignoreQuota=true.`,
      );
    }
    const now = Date.now();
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

    this.usageLedger.recordRequestStart(agentId, now, taskId);

    const effectiveCwd = wtPrep.effectiveCwd;
    const worktree = wtPrep.kind === 'ready' ? wtPrep.worktree : undefined;
    const worktreeState: TaskRecord['worktreeState'] =
      wtPrep.kind === 'ready' ? wtPrep.worktreeState : undefined;
    const isolationFallbackReason =
      wtPrep.kind === 'none' ? wtPrep.fallbackReason : undefined;

    const effectivePrompt = worktree
      ? `[Agent Commander Context] You are executing inside an isolated Git worktree (${effectiveCwd}). Implement and test changes directly in this directory. Do NOT run git commit, git push, or switch branches — the Commander will review diffs and merge.\n\n${input.prompt}`
      : input.prompt;

    const record: TaskRecord = {
      taskId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      agentId,
      agentName: adapter.config.name,
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(requestedReasoning ? { reasoningEffort: requestedReasoning } : {}),
      permission,
      prompt: input.prompt,
      requestedCwd: absCwd,
      effectiveCwd,
      isolation,
      ...(isolationFallbackReason ? { isolationFallbackReason } : {}),
      ...(worktree ? { worktree } : {}),
      ...(worktreeState ? { worktreeState } : {}),
      status: 'running',
      outputText: '',
      toolActivities: [],
      pendingApprovals: [],
      createdAt: now,
      updatedAt: now,
    };

    const runtime: TaskRuntime = {
      record,
      approvals: new Map(),
      waiters: new Set(),
      startedAt: now,
      approvalWaitMs: 0,
      approvalWaitBeforeFirstTokenMs: 0,
      approvalWaitDuringStreamMs: 0,
      outputChars: 0,
      protocol: adapter.config.protocol,
    };
    this.runtimes.set(taskId, runtime);
    this.trimOldHistory();
    await this.save();

    void this.executeInBackground(runtime, adapter, effectivePrompt);

    return await this.waitTask(taskId, waitMs);
  }

  private async executeInBackground(
    runtime: TaskRuntime,
    adapter: ReturnType<AdapterRegistry['getAdapter']>,
    effectivePrompt: string,
  ): Promise<void> {
    const rec = runtime.record;
    let apiDurationMs: number | undefined;

    const trackStreamChunk = (chunk: string): void => {
      if (!chunk) return;
      const chunkAt = Date.now();
      if (runtime.firstTokenAt === undefined) {
        runtime.firstTokenAt = chunkAt;
        runtime.approvalWaitBeforeFirstTokenMs = runtime.approvalWaitMs;
      }
      runtime.lastStreamAt = chunkAt;
      runtime.outputChars += chunk.length;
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
        },
        {
          onSessionCreated: (sid) => {
            rec.sessionId = sid;
            rec.updatedAt = Date.now();
            void this.save();
          },
          onText: (chunk) => {
            trackStreamChunk(chunk);
            if (rec.outputText.length < 400_000) {
              rec.outputText += chunk;
            }
            rec.updatedAt = Date.now();
          },
          onThought: (chunk) => {
            trackStreamChunk(chunk);
            const current = rec.thoughtSummary ?? '';
            if (current.length < 100_000) {
              rec.thoughtSummary = current + chunk;
            }
            rec.updatedAt = Date.now();
          },
          onToolCall: (activity) => {
            rec.toolActivities.push(activity);
            if (rec.toolActivities.length > 100) {
              rec.toolActivities.shift();
            }
            rec.updatedAt = Date.now();
          },
          onToolResult: (callId, status, preview) => {
            const found = [...rec.toolActivities].reverse().find((a) => a.callId === callId);
            if (found) {
              found.status = status;
              found.finishedAt = Date.now();
              if (preview) found.outputPreview = preview;
            }
            rec.updatedAt = Date.now();
          },
          onUsage: (usage) => {
            rec.usage = usage;
            rec.updatedAt = Date.now();
          },
          onConfigOptions: (_models, currentModel, _reasoning, currentEffort) => {
            if (currentModel) rec.model = currentModel;
            if (currentEffort !== undefined) rec.reasoningEffort = currentEffort;
          },
          onPermissionRequest: async (permReq, signal) => {
            const evaluation = evaluatePermission({
              tier: rec.permission,
              workspaceRoot: rec.effectiveCwd,
              toolName: permReq.toolName,
              toolKind: permReq.kind,
              rawInput: permReq.rawInput,
            });

            if (evaluation.action === 'allow') {
              return 'allow';
            }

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
                entry.resolve('cancelled');
              }
            };
            signal.addEventListener('abort', onAbort, { once: true });

            await this.save();
            this.notifyWaiters(runtime);

            try {
              const outcome = await decisionPromise;
              if (activity) {
                activity.status = outcome === 'allow' ? 'in_progress' : 'failed';
              }
              return outcome;
            } finally {
              signal.removeEventListener('abort', onAbort);
            }
          },
        },
      );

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
      if (rec.status !== 'cancelled') {
        rec.status = result.stopReason === 'cancelled' ? 'cancelled' : 'completed';
      }
      rec.completedAt = Date.now();
      rec.updatedAt = Date.now();
    } catch (error) {
      if (rec.status !== 'cancelled') {
        rec.status = 'failed';
        rec.error = error instanceof Error ? error.message : String(error);
      }
      rec.completedAt = Date.now();
      rec.updatedAt = Date.now();
    } finally {
      for (const [id, entry] of runtime.approvals.entries()) {
        if (!entry.resolved) {
          entry.resolved = true;
          entry.resolve('cancelled');
        }
        runtime.approvals.delete(id);
      }
      rec.pendingApprovals = [];
      this.closeApprovalWait(runtime);
      await this.finalizeRuntime(runtime, apiDurationMs);
      await this.save();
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
      runtime.record.status === 'waiting_approval';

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

        runtime.record.pendingApprovals = runtime.record.pendingApprovals.filter(
          (p) => p.approvalId !== approvalId,
        );
        if (
          runtime.record.pendingApprovals.length === 0 &&
          runtime.record.status === 'waiting_approval'
        ) {
          runtime.record.status = 'running';
          this.closeApprovalWait(runtime);
        }
        runtime.record.updatedAt = Date.now();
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

  async cancelTask(taskId: string): Promise<TaskRecord> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    const rec = runtime.record;

    if (rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') {
      return structuredClone(rec);
    }

    rec.status = 'cancelled';
    rec.stopReason = 'cancelled';
    const cancelledAt = Date.now();
    this.closeApprovalWait(runtime, cancelledAt);
    rec.updatedAt = cancelledAt;

    for (const [id, entry] of runtime.approvals.entries()) {
      if (!entry.resolved) {
        entry.resolved = true;
        entry.resolve('cancelled');
      }
      runtime.approvals.delete(id);
    }
    rec.pendingApprovals = [];
    rec.completedAt = rec.completedAt ?? cancelledAt;

    if (rec.sessionId) {
      try {
        const adapter = this.registry.getAdapter(rec.agentId);
        await adapter.cancel(rec.sessionId);
      } catch {
        // ignore if already exited/disabled
      }
    }

    await this.finalizeRuntime(runtime);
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
    const rec = runtime.record;
    const diff = await this.worktreeService.inspectTaskDiff(rec, options);
    if (!options?.file) {
      rec.diffSummary = {
        ...diff,
        diffPreview: diff.diffPreview.slice(0, 16000),
      };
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
    await this.save();
    return structuredClone(rec);
  }

  async manageWorktree(input: ManageWorktreeInput): Promise<ManageWorktreeResult> {
    return await this.worktreeService.manageWorktree(input);
  }

  private notifyWaiters(runtime: TaskRuntime): void {
    for (const waiter of runtime.waiters) {
      waiter();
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

  private trimOldHistory(): void {
    if (this.runtimes.size <= MAX_PERSISTED_TASKS) return;
    const sorted = [...this.runtimes.values()].sort(
      (a, b) => a.record.createdAt - b.record.createdAt,
    );
    for (const item of sorted) {
      if (this.runtimes.size <= MAX_PERSISTED_TASKS) break;
      if (item.record.status === 'running' || item.record.status === 'waiting_approval') {
        continue;
      }
      if (item.record.worktreeState === 'active' || item.record.worktreeState === 'conflict') {
        continue;
      }
      this.runtimes.delete(item.record.taskId);
    }
  }

  private async save(): Promise<void> {
    const records = this.listTasks().slice(0, MAX_PERSISTED_TASKS);
    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(() => atomicWriteJson(this.tasksPath, records));
    await this.writeQueue;
  }
}
