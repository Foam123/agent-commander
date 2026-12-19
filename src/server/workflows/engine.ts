import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentQuotaStatus,
  FallbackTarget,
  HostHandoff,
  IsolationMode,
  NodeWorkspaceMode,
  PendingApproval,
  PermissionTier,
  SchedulingSnapshot,
  TaskRecord,
  WorkflowBudget,
  WorkflowConflictMatrix,
  WorkflowGateDecision,
  WorkflowMergeResult,
  WorkflowNode,
  WorkflowNodeStatus,
  WorkflowOnNodeError,
  WorkflowPattern,
  WorkflowRecord,
  WorkflowStatus,
  WorktreeInfo,
} from '../../shared/types.js';
import {
  atomicWriteJson,
  resolveAgentDefaultModel,
  type ConfigStore,
} from '../config/store.js';
import {
  detectGitContext,
  normalizePathForCompare,
  removeWorktree,
} from '../git/worktree.js';
import type { TaskManager } from '../tasks/manager.js';
import {
  compileBestOfNNodes,
  compileMakerCheckerNodes,
  compileMapReduceNodes,
  createCheckerNodeForRound,
  createReworkMakerNodeForRound,
  parseCheckerVerdict,
  type BestOfNCandidate,
  type BestOfNInput,
  type BestOfNJudge,
  type MakerCheckerCheckerConfig,
  type MakerCheckerInput,
  type MakerCheckerMakerConfig,
  type MapReduceInput,
  type MapReduceMapAgent,
  type MapReduceReduceAgent,
} from './patterns.js';
import {
  classifyNodeFailure,
  decideNextAttempt,
  fallbackTargetKey,
  getTransitiveDependents,
  planFailurePropagation,
  resolveFallbackChain,
  topologicalSortNodes,
  validateDagNodes,
} from './resilience.js';
import { renderPromptTemplate, type TemplateDepData } from './template.js';
import {
  atomicStagingMerge,
  createInheritedWorktree,
  createIntegratedWorktree,
  pruneOrphanWorktrees,
  resetWorktreeClean,
  runVerifyCommand,
  scanOrphanWorktrees,
  type OrphanWorktreeEntry,
  type PruneOrphanWorktreesResult,
} from './workspace.js';

const MAX_PERSISTED_WORKFLOWS = 50;
const RESTART_INTERRUPTED_ERROR = 'Plugin server restarted before node completed.';
const DEFAULT_WAIT_STATUSES: WorkflowStatus[] = [
  'waiting_approval',
  'waiting_gate',
  'paused',
  'completed',
  'partial_failed',
  'failed',
  'cancelled',
];

type FallbackHistoryEntry = NonNullable<TaskRecord['fallbackHistory']>[number];

export interface WorkflowNodeInput {
  nodeId: string;
  title?: string;
  kind?: 'task' | 'gate';
  dependsOn?: string[];
  workspaceMode?: NodeWorkspaceMode;
  promptTemplate?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: PermissionTier;
  priority?: number;
  timeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
  gatePrompt?: string;
}

export interface DispatchWorkflowInput {
  pattern?: WorkflowPattern;
  name?: string;
  cwd: string;
  onNodeError?: WorkflowOnNodeError;
  budget?: WorkflowBudget;
  waitMs?: number;
  nodes?: WorkflowNodeInput[];
  // maker_checker
  makerChecker?: Omit<MakerCheckerInput, 'cwd'> & { cwd?: string };
  prompt?: string;
  maker?: MakerCheckerMakerConfig;
  checker?: MakerCheckerCheckerConfig;
  maxRounds?: number;
  verifyCommand?: string;
  // best_of_n
  bestOfN?: Omit<BestOfNInput, 'cwd'> & { cwd?: string };
  candidates?: BestOfNCandidate[];
  judge?: BestOfNJudge;
  // map_reduce
  mapReduce?: Omit<MapReduceInput, 'cwd'> & { cwd?: string };
  items?: Array<Record<string, unknown> | string>;
  mapPromptTemplate?: string;
  mapAgent?: MapReduceMapAgent;
  reducePromptTemplate?: string;
  reduceAgent?: MapReduceReduceAgent;
}

export interface WaitWorkflowOptions {
  mode?: 'any_event' | 'all_done';
  waitMs?: number;
}

export interface MergeWorkflowInput {
  workflowId: string;
  nodeIds?: string[];
  strategy?: 'apply' | 'merge_commit';
  dryRun?: boolean;
  verifyCommand?: string;
  verifyTimeoutMs?: number;
  keepStagingOnConflict?: boolean;
}

export interface DeleteWorkflowOptions {
  discardWorktrees?: boolean;
  deleteTasks?: boolean;
}

export interface DeleteWorkflowResult {
  deleted: true;
  workflowId: string;
  removedTaskIds: string[];
  worktreesDiscarded: boolean;
}

export type ClearableWorkflowStatus = 'completed' | 'partial_failed' | 'failed' | 'cancelled';

export interface ClearWorkflowHistoryOptions {
  statuses?: ClearableWorkflowStatus[];
  discardWorktrees?: boolean;
  deleteTasks?: boolean;
}

export interface ClearWorkflowHistoryResult {
  removed: number;
  skipped: number;
  remaining: number;
  removedWorkflowIds: string[];
  skippedWorkflowIds: string[];
  removedTaskIds: string[];
}

export type ManageWorkflowAction =
  | 'status'
  | 'add_nodes'
  | 'approve_gate'
  | 'retry_node'
  | 'resume'
  | 'pause'
  | 'cancel'
  | 'select_winner'
  | 'spawn_conflict_resolver'
  | 'prune_worktrees';

export interface ManageWorkflowInput {
  workflowId?: string;
  action: ManageWorkflowAction;
  nodes?: WorkflowNodeInput[];
  nodeId?: string;
  decision?: 'approve' | 'reject';
  note?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  promptTemplate?: string;
  winnerNodeId?: string;
  autoMerge?: boolean;
  strategy?: 'apply' | 'merge_commit';
  verifyCommand?: string;
  verifyTimeoutMs?: number;
  dryRun?: boolean;
}

export interface WorkflowUsageTotals {
  totalTasks: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalCostByCurrency: Record<string, number>;
  durationMs: number;
  cost: number;
  currency: string;
}

export interface ManageWorkflowResult {
  ok: boolean;
  action: ManageWorkflowAction;
  workflow: WorkflowRecord;
  pendingApprovals?: PendingApproval[];
  pendingHostHandoffs?: HostHandoff[];
  usageTotals?: WorkflowUsageTotals;
  scheduling?: SchedulingSnapshot;
  mergeResult?: WorkflowMergeResult;
  merge?: WorkflowMergeResult;
  node?: WorkflowNode;
  nodeId?: string;
  dryRun?: boolean;
  orphans?: OrphanWorktreeEntry[];
  pruned?: PruneOrphanWorktreesResult;
  removedDirs?: string[];
  removedBranches?: string[];
  errors?: string[];
  note?: string;
}

interface WorkflowWaiter {
  isReady: () => boolean;
  resolve: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unrefTimerIfPossible(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }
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

function readMetaString(
  meta: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = meta?.[key];
  return typeof value === 'string' ? value : undefined;
}

function readMetaNumber(
  meta: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = meta?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readMetaStringArray(
  meta: Record<string, unknown> | undefined,
  key: string,
): string[] {
  const value = meta?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function ensurePatternMeta(workflow: WorkflowRecord): Record<string, unknown> {
  if (
    workflow.patternMeta === undefined ||
    workflow.patternMeta === null ||
    typeof workflow.patternMeta !== 'object' ||
    Array.isArray(workflow.patternMeta)
  ) {
    workflow.patternMeta = {};
  }
  return workflow.patternMeta;
}

function parseRoundSuffix(nodeId: string, prefix: string): number | undefined {
  if (!nodeId.startsWith(prefix)) return undefined;
  const rest = nodeId.slice(prefix.length);
  if (!/^\d+$/.test(rest)) return undefined;
  const value = Number(rest);
  return Number.isFinite(value) ? value : undefined;
}

function defaultWorkspaceModeForInput(
  kind: 'task' | 'gate',
  permission: PermissionTier | undefined,
  dependsOn: string[],
): NodeWorkspaceMode {
  if (kind === 'gate') return 'none';
  if (permission === 'read-only' && dependsOn.length === 0) return 'none';
  return 'isolated';
}

function buildDagNode(input: WorkflowNodeInput): WorkflowNode {
  if (typeof input.nodeId !== 'string' || input.nodeId.trim().length === 0) {
    throw new Error('Workflow node requires a non-empty nodeId.');
  }
  const kind = input.kind ?? 'task';
  const dependsOn = [...(input.dependsOn ?? [])];
  const workspaceMode =
    input.workspaceMode ?? defaultWorkspaceModeForInput(kind, input.permission, dependsOn);
  const node: WorkflowNode = {
    nodeId: input.nodeId,
    kind,
    dependsOn,
    workspaceMode,
    status: 'pending',
    attemptTaskIds: [],
  };
  if (input.title !== undefined) node.title = input.title;
  if (input.promptTemplate !== undefined) node.promptTemplate = input.promptTemplate;
  if (input.agentId !== undefined) node.agentId = input.agentId;
  if (input.model !== undefined) node.model = input.model;
  if (input.reasoningEffort !== undefined) node.reasoningEffort = input.reasoningEffort;
  if (input.permission !== undefined) node.permission = input.permission;
  if (input.priority !== undefined) node.priority = input.priority;
  if (input.timeoutMs !== undefined) node.timeoutMs = input.timeoutMs;
  if (input.maxRetries !== undefined) node.maxRetries = input.maxRetries;
  if (input.fallbackChain !== undefined) node.fallbackChain = structuredClone(input.fallbackChain);
  if (input.gatePrompt !== undefined) node.gatePrompt = input.gatePrompt;
  return node;
}

function taskTotalTokens(task: TaskRecord): number {
  const usage = task.usage;
  if (!usage) return 0;
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    return Math.max(0, usage.totalTokens);
  }
  const sum =
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cachedInputTokens ?? 0) +
    (usage.cachedWriteTokens ?? 0) +
    (usage.thoughtTokens ?? 0);
  if (sum > 0) return sum;
  if (typeof usage.used === 'number' && Number.isFinite(usage.used)) return Math.max(0, usage.used);
  return 0;
}

function getCostInCurrency(
  costsByCurrency: Record<string, number>,
  currency: string,
): number {
  if (Object.prototype.hasOwnProperty.call(costsByCurrency, currency)) {
    return costsByCurrency[currency] ?? 0;
  }
  const normalized = currency.trim().toLowerCase();
  for (const [key, value] of Object.entries(costsByCurrency)) {
    if (key.trim().toLowerCase() === normalized) return value;
  }
  return 0;
}

function formatVerifySummary(
  command: string,
  exitCode: number,
  output: string,
  timedOut?: boolean,
): string {
  const header = timedOut
    ? `Verification command \`${command}\` timed out (exit code ${exitCode}).`
    : `Verification command \`${command}\` exited with code ${exitCode}.`;
  const trimmed = output.trim();
  return trimmed.length > 0 ? `${header}\n${trimmed}` : header;
}

function isActiveNodeWorktree(node: WorkflowNode): boolean {
  if (!node.worktree?.worktreePath) return false;
  if (node.worktreeState !== undefined && node.worktreeState !== 'active') return false;
  return existsSync(node.worktree.worktreePath);
}

function hasUsableWorktreeOnDisk(node: WorkflowNode): boolean {
  if (!node.worktree?.worktreePath) return false;
  if (node.worktreeState === 'discarded' || node.worktreeState === 'merged') return false;
  return existsSync(node.worktree.worktreePath);
}

function isActiveWorkflowStatus(status: WorkflowStatus): boolean {
  return (
    status === 'running' ||
    status === 'waiting_approval' ||
    status === 'waiting_gate' ||
    status === 'paused'
  );
}

function nodeHasProtectedWorktree(node: WorkflowNode): boolean {
  return (
    Boolean(node.worktree) &&
    (node.worktreeState === 'active' || node.worktreeState === 'conflict')
  );
}

function workflowHasProtectedWorktrees(workflow: WorkflowRecord): boolean {
  return Boolean(workflow.stagingWorktree) || workflow.nodes.some(nodeHasProtectedWorktree);
}

function collectDescendantNodeIds(
  workflow: WorkflowRecord,
  startIds: string[],
): Set<string> {
  const byId = new Map(workflow.nodes.map((node) => [node.nodeId, node]));
  const visited = new Set<string>();
  const queue = [...startIds];
  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (nodeId === undefined || visited.has(nodeId)) continue;
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) continue;
    for (const depId of node.dependsOn) {
      if (!visited.has(depId)) queue.push(depId);
    }
  }
  return visited;
}

export class WorkflowEngine {
  readonly workflowsPath: string;
  private readonly workflows = new Map<string, WorkflowRecord>();
  private readonly workflowWaiters = new Map<string, Set<WorkflowWaiter>>();
  private readonly opChains = new Map<string, Promise<void>>();
  private readonly fallbackHistories = new Map<string, FallbackHistoryEntry[]>();
  private readonly triedTargetKeys = new Map<string, Set<string>>();
  private readonly budgetOverridden = new Set<string>();
  private readonly unsubscribeTaskEvents: () => void;
  private writeQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly taskManager: TaskManager,
  ) {
    this.workflowsPath = path.join(configStore.dataDir, 'workflows.json');
    this.unsubscribeTaskEvents = taskManager.onTaskEvent((task) => {
      void this.handleTaskEvent(task);
    });
    taskManager.attachWorkflowProvider(() => this.listWorkflows());
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeTaskEvents();
    for (const [workflowId, waiters] of [...this.workflowWaiters.entries()]) {
      for (const waiter of [...waiters]) {
        waiter.resolve();
      }
      this.workflowWaiters.delete(workflowId);
    }
  }

  listWorkflows(): WorkflowRecord[] {
    return [...this.workflows.values()]
      .map((workflow) => structuredClone(workflow))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getWorkflow(workflowId: string): WorkflowRecord | undefined {
    const workflow = this.workflows.get(workflowId);
    return workflow ? structuredClone(workflow) : undefined;
  }

  async load(): Promise<void> {
    this.workflows.clear();
    if (!existsSync(this.workflowsPath)) return;

    let parsed: unknown;
    try {
      const raw = await readFile(this.workflowsPath, 'utf8');
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to load workflows.json: ${errorMessage(error)}\n`,
      );
      return;
    }
    if (!Array.isArray(parsed)) return;

    let changed = false;
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as WorkflowRecord;
      if (typeof record.workflowId !== 'string' || record.workflowId.length === 0) continue;
      if (!Array.isArray(record.nodes)) record.nodes = [];
      if (!Array.isArray(record.nodes)) continue;

      let recordChanged = false;
      for (const node of record.nodes) {
        if (!Array.isArray(node.attemptTaskIds)) {
          node.attemptTaskIds = [];
          recordChanged = true;
        }
        if (!Array.isArray(node.dependsOn)) {
          node.dependsOn = [];
          recordChanged = true;
        }
        if (node.status === 'completed') {
          if (node.worktree?.worktreePath && existsSync(node.worktree.worktreePath)) {
            if (node.worktreeState !== 'active') {
              node.worktreeState = 'active';
              recordChanged = true;
            }
          }
          continue;
        }
        if (
          node.status === 'running' ||
          node.status === 'waiting_approval' ||
          node.status === 'queued'
        ) {
          node.status = 'failed';
          node.interruptedByRestart = true;
          node.error = node.error ?? RESTART_INTERRUPTED_ERROR;
          if (node.completedAt === undefined) node.completedAt = Date.now();
          if (
            node.worktree?.worktreePath &&
            existsSync(node.worktree.worktreePath) &&
            node.worktreeState === undefined
          ) {
            node.worktreeState = 'active';
          }
          recordChanged = true;
        }
      }

      if (recordChanged) changed = true;
      if (record.status === 'running' || record.status === 'waiting_approval') {
        record.status = 'paused';
        record.updatedAt = Date.now();
        changed = true;
      }

      this.workflows.set(record.workflowId, record);
    }

    if (changed) await this.save();
  }

  async dispatchWorkflow(input: DispatchWorkflowInput): Promise<WorkflowRecord> {
    if (typeof input.cwd !== 'string' || input.cwd.trim().length === 0) {
      throw new Error('Workflow requires a cwd.');
    }
    const resolvedCwd = path.resolve(input.cwd);
    if (!existsSync(resolvedCwd)) {
      throw new Error(`Invalid or non-existent workflow cwd: ${input.cwd}`);
    }
    try {
      if (!statSync(resolvedCwd).isDirectory()) {
        throw new Error(`Workflow cwd is not a directory: ${input.cwd}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Workflow cwd is not a directory')) {
        throw error;
      }
      throw new Error(`Invalid or non-existent workflow cwd: ${input.cwd}`);
    }

    const pattern: WorkflowPattern = input.pattern ?? 'dag';
    let nodes: WorkflowNode[];
    let patternMeta: Record<string, unknown> | undefined;
    let defaultName: string;

    switch (pattern) {
      case 'dag': {
        if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
          throw new Error('dag workflow requires a non-empty nodes array.');
        }
        nodes = input.nodes.map((nodeInput) => buildDagNode(nodeInput));
        defaultName = 'DAG Workflow';
        break;
      }
      case 'maker_checker': {
        const makerCheckerInput: MakerCheckerInput = input.makerChecker
          ? { ...input.makerChecker, cwd: input.makerChecker.cwd ?? resolvedCwd }
          : {
              cwd: resolvedCwd,
              prompt: input.prompt ?? '',
              ...(input.maker !== undefined ? { maker: input.maker } : {}),
              ...(input.checker !== undefined ? { checker: input.checker } : {}),
              ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
              ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}),
            };
        if (
          typeof makerCheckerInput.prompt !== 'string' ||
          makerCheckerInput.prompt.trim().length === 0
        ) {
          throw new Error('maker_checker workflow requires a non-empty prompt.');
        }
        if (
          makerCheckerInput.maxRounds === undefined &&
          input.maxRounds !== undefined &&
          input.makerChecker
        ) {
          makerCheckerInput.maxRounds = input.maxRounds;
        }
        if (
          makerCheckerInput.verifyCommand === undefined &&
          input.verifyCommand !== undefined &&
          input.makerChecker
        ) {
          makerCheckerInput.verifyCommand = input.verifyCommand;
        }
        const compiled = compileMakerCheckerNodes(makerCheckerInput);
        nodes = compiled.nodes;
        patternMeta = compiled.patternMeta;
        defaultName = 'Maker-Checker Workflow';
        break;
      }
      case 'best_of_n': {
        const bestOfNInput: BestOfNInput = input.bestOfN
          ? { ...input.bestOfN, cwd: input.bestOfN.cwd ?? resolvedCwd }
          : {
              cwd: resolvedCwd,
              prompt: input.prompt ?? '',
              candidates: input.candidates ?? [],
              ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}),
              ...(input.judge !== undefined ? { judge: input.judge } : {}),
            };
        if (
          typeof bestOfNInput.prompt !== 'string' ||
          bestOfNInput.prompt.trim().length === 0
        ) {
          throw new Error('best_of_n workflow requires a non-empty prompt.');
        }
        if (
          bestOfNInput.verifyCommand === undefined &&
          input.verifyCommand !== undefined &&
          input.bestOfN
        ) {
          bestOfNInput.verifyCommand = input.verifyCommand;
        }
        const compiled = compileBestOfNNodes(bestOfNInput);
        nodes = compiled.nodes;
        patternMeta = compiled.patternMeta;
        defaultName = 'Best-of-N Arena';
        break;
      }
      case 'map_reduce': {
        const mapReduceInput: MapReduceInput = input.mapReduce
          ? { ...input.mapReduce, cwd: input.mapReduce.cwd ?? resolvedCwd }
          : {
              cwd: resolvedCwd,
              items: input.items ?? [],
              mapPromptTemplate: input.mapPromptTemplate ?? '',
              ...(input.mapAgent !== undefined ? { mapAgent: input.mapAgent } : {}),
              ...(input.reducePromptTemplate !== undefined
                ? { reducePromptTemplate: input.reducePromptTemplate }
                : {}),
              ...(input.reduceAgent !== undefined ? { reduceAgent: input.reduceAgent } : {}),
            };
        if (
          typeof mapReduceInput.mapPromptTemplate !== 'string' ||
          mapReduceInput.mapPromptTemplate.trim().length === 0
        ) {
          throw new Error('map_reduce workflow requires a non-empty mapPromptTemplate.');
        }
        const compiled = compileMapReduceNodes(mapReduceInput);
        nodes = compiled.nodes;
        patternMeta = compiled.patternMeta;
        defaultName = 'Map-Reduce Workflow';
        break;
      }
      default: {
        const exhaustive: never = pattern;
        throw new Error(`Unsupported workflow pattern: ${String(exhaustive)}`);
      }
    }

    validateDagNodes(nodes);

    const workflowName =
      input.name ??
      (input.makerChecker?.name ||
        input.bestOfN?.name ||
        input.mapReduce?.name ||
        defaultName);
    const now = Date.now();
    const workflowId = `wf_${randomUUID().slice(0, 8)}`;
    const record: WorkflowRecord = {
      workflowId,
      name: workflowName,
      pattern,
      cwd: resolvedCwd,
      status: 'running',
      onNodeError: input.onNodeError ?? 'continue_independent',
      ...(input.budget !== undefined ? { budget: structuredClone(input.budget) } : {}),
      nodes,
      ...(patternMeta !== undefined ? { patternMeta: structuredClone(patternMeta) } : {}),
      createdAt: now,
      updatedAt: now,
    };

    this.workflows.set(workflowId, record);
    await this.save();
    void this.advanceWorkflow(workflowId);

    const waitMs = input.waitMs ?? 0;
    if (waitMs > 0) {
      return await this.waitWorkflow(workflowId, { mode: 'any_event', waitMs });
    }
    return structuredClone(record);
  }

  advanceWorkflow(workflowId: string): Promise<void> {
    return this.enqueueWorkflowOp(workflowId, async () => {
      await this.advanceWorkflowInternal(workflowId);
    }).catch((error: unknown) => {
      process.stderr.write(
        `[agent-commander] Workflow ${workflowId} advance failed: ${errorMessage(error)}\n`,
      );
    });
  }

  async waitWorkflow(
    workflowId: string,
    options?: WaitWorkflowOptions,
  ): Promise<WorkflowRecord> {
    const workflow = this.workflows.get(workflowId);
    if (!workflow) throw new Error(`Unknown workflowId: ${workflowId}`);

    const mode = options?.mode ?? 'all_done';
    const rawWaitMs = options?.waitMs ?? this.configStore.getSettings().defaultWaitMs;
    const waitMs = Number.isFinite(rawWaitMs) ? Math.max(0, Math.round(rawWaitMs)) : 0;
    const isBlockedStatus = (status: WorkflowStatus): boolean =>
      status !== 'waiting_approval' || !this.isStaleWaitingApproval(workflowId);
    if (
      waitMs === 0 ||
      this.hasPendingHostHandoff(workflowId) ||
      (DEFAULT_WAIT_STATUSES.includes(workflow.status) && isBlockedStatus(workflow.status))
    ) {
      return structuredClone(workflow);
    }

    const initialStatus = workflow.status;
    const initialNodeStatuses = new Map(workflow.nodes.map((node) => [node.nodeId, node.status]));
    const anyEventReached = (): boolean => {
      const current = this.workflows.get(workflowId);
      if (!current) return true;
      if (current.status !== initialStatus) return true;
      for (const node of current.nodes) {
        const previous = initialNodeStatuses.get(node.nodeId);
        if (previous === node.status) continue;
        if (
          node.status === 'completed' ||
          node.status === 'failed' ||
          node.status === 'cancelled'
        ) {
          return true;
        }
      }
      return false;
    };
    const isSatisfied = (): boolean => {
      const current = this.workflows.get(workflowId);
      if (!current) return true;
      if (
        DEFAULT_WAIT_STATUSES.includes(current.status) &&
        isBlockedStatus(current.status)
      ) {
        return true;
      }
      if (this.hasPendingHostHandoff(workflowId)) return true;
      if (mode === 'any_event') return anyEventReached();
      return false;
    };

    if (isSatisfied()) {
      return structuredClone(this.workflows.get(workflowId) as WorkflowRecord);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waiter!: WorkflowWaiter;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        const set = this.workflowWaiters.get(workflowId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.workflowWaiters.delete(workflowId);
        }
        resolve();
      };
      waiter = { isReady: isSatisfied, resolve: finish };
      timer = setTimeout(finish, waitMs);
      unrefTimerIfPossible(timer);
      let set = this.workflowWaiters.get(workflowId);
      if (!set) {
        set = new Set();
        this.workflowWaiters.set(workflowId, set);
      }
      set.add(waiter);
      if (isSatisfied()) finish();
    });

    const latest = this.workflows.get(workflowId);
    if (!latest) throw new Error(`Workflow ${workflowId} was removed while waiting.`);
    return structuredClone(latest);
  }

  async mergeWorkflow(input: MergeWorkflowInput): Promise<WorkflowMergeResult> {
    return await this.enqueueWorkflowOp(input.workflowId, () =>
      this.mergeWorkflowInternal(input),
    );
  }

  async manageWorkflow(input: ManageWorkflowInput): Promise<ManageWorkflowResult> {
    if (input.action === 'prune_worktrees') {
      return await this.managePruneWorktrees(input);
    }
    const workflowId = input.workflowId;
    if (!workflowId) {
      throw new Error(`workflowId is required for action "${input.action}".`);
    }
    return await this.enqueueWorkflowOp(workflowId, () =>
      this.manageWorkflowInternal(input),
    );
  }

  async deleteWorkflow(
    workflowId: string,
    options?: DeleteWorkflowOptions,
  ): Promise<DeleteWorkflowResult> {
    return await this.enqueueWorkflowOp(workflowId, () =>
      this.deleteWorkflowInternal(workflowId, options),
    );
  }

  async clearWorkflowHistory(
    options?: ClearWorkflowHistoryOptions,
  ): Promise<ClearWorkflowHistoryResult> {
    const statuses = new Set<ClearableWorkflowStatus>(
      options?.statuses ?? ['completed', 'partial_failed', 'failed', 'cancelled'],
    );
    const discardWorktrees = options?.discardWorktrees === true;
    const removedWorkflowIds: string[] = [];
    const skippedWorkflowIds: string[] = [];
    const removedTaskIds: string[] = [];

    const candidateIds = [...this.workflows.values()]
      .filter(
        (workflow) =>
          !isActiveWorkflowStatus(workflow.status) &&
          statuses.has(workflow.status as ClearableWorkflowStatus),
      )
      .map((workflow) => workflow.workflowId);

    for (const workflowId of candidateIds) {
      await this.enqueueWorkflowOp(workflowId, async () => {
        const workflow = this.workflows.get(workflowId);
        if (!workflow) return;
        if (isActiveWorkflowStatus(workflow.status)) return;
        if (!statuses.has(workflow.status as ClearableWorkflowStatus)) return;
        if (workflowHasProtectedWorktrees(workflow) && !discardWorktrees) {
          skippedWorkflowIds.push(workflowId);
          return;
        }
        const result = await this.deleteWorkflowInternal(workflowId, {
          ...(options?.discardWorktrees !== undefined
            ? { discardWorktrees: options.discardWorktrees }
            : {}),
          ...(options?.deleteTasks !== undefined ? { deleteTasks: options.deleteTasks } : {}),
        });
        removedWorkflowIds.push(result.workflowId);
        removedTaskIds.push(...result.removedTaskIds);
      });
    }

    return {
      removed: removedWorkflowIds.length,
      skipped: skippedWorkflowIds.length,
      remaining: this.workflows.size,
      removedWorkflowIds,
      skippedWorkflowIds,
      removedTaskIds,
    };
  }

  private enqueueWorkflowOp<T>(
    workflowId: string,
    operation: () => Promise<T> | T,
  ): Promise<T> {
    const previous = this.opChains.get(workflowId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => operation());
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.opChains.set(workflowId, settled);
    void settled.then(() => {
      if (this.opChains.get(workflowId) === settled) {
        this.opChains.delete(workflowId);
      }
    });
    return next;
  }

  private notifyWorkflowWaiters(workflowId: string): void {
    const waiters = this.workflowWaiters.get(workflowId);
    if (!waiters || waiters.size === 0) return;
    for (const waiter of [...waiters]) {
      try {
        if (waiter.isReady()) waiter.resolve();
      } catch {
        // Waiters are isolated so one failure never blocks notifications.
      }
    }
  }

  private async save(): Promise<void> {
    const records = [...this.workflows.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_PERSISTED_WORKFLOWS)
      .map((workflow) => structuredClone(workflow));
    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        let attempt = 0;
        for (;;) {
          try {
            await atomicWriteJson(this.workflowsPath, records);
            return;
          } catch (error) {
            attempt += 1;
            const code = (error as NodeJS.ErrnoException).code;
            if (
              attempt >= 5 ||
              (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')
            ) {
              throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 15 * attempt));
          }
        }
      });
    await this.writeQueue;
  }

  private isStaleWaitingApproval(workflowId: string): boolean {
    const workflow = this.workflows.get(workflowId);
    if (!workflow || workflow.status !== 'waiting_approval') return false;
    const waitingNodes = workflow.nodes.filter((node) => node.status === 'waiting_approval');
    if (waitingNodes.length === 0) return true;
    return waitingNodes.every((node) => {
      if (!node.taskId) return true;
      const task = this.taskManager.getTask(node.taskId);
      return task === undefined || task.status !== 'waiting_approval';
    });
  }

  private hasPendingHostHandoff(workflowId: string): boolean {
    const workflow = this.workflows.get(workflowId);
    if (!workflow) return false;
    for (const node of workflow.nodes) {
      if (!node.taskId) continue;
      if (
        node.status === 'pending' ||
        node.status === 'completed' ||
        node.status === 'failed' ||
        node.status === 'skipped' ||
        node.status === 'cancelled'
      ) {
        continue;
      }
      const task = this.taskManager.getTask(node.taskId);
      if (task && task.status === 'running' && task.hostHandoff?.state === 'pending') {
        return true;
      }
    }
    return false;
  }

  private handleTaskEvent(task: TaskRecord): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const workflowId = task.workflowId;
    if (!workflowId) return Promise.resolve();
    return this.enqueueWorkflowOp(workflowId, () => this.processTaskEvent(task)).catch(
      (error: unknown) => {
        process.stderr.write(
          `[agent-commander] Workflow ${workflowId} task event failed: ${errorMessage(error)}\n`,
        );
      },
    );
  }

  private async advanceWorkflowInternal(workflowId: string): Promise<void> {
    const workflow = this.workflows.get(workflowId);
    if (!workflow || this.disposed) return;
    if (workflow.status !== 'running') return;

    const budgetDecision = this.evaluateBudget(workflow);
    if (budgetDecision === 'pause') {
      workflow.status = 'paused';
      workflow.updatedAt = Date.now();
      await this.save();
      this.notifyWorkflowWaiters(workflow.workflowId);
      return;
    }

    const readyNodes = workflow.nodes.filter((node) => {
      if (node.status !== 'pending') return false;
      return node.dependsOn.every((depId) => {
        const dep = workflow.nodes.find((candidate) => candidate.nodeId === depId);
        return dep?.status === 'completed';
      });
    });

    for (const node of readyNodes) {
      if (workflow.status !== 'running') break;
      if (node.status !== 'pending') continue;
      if (node.kind === 'gate') {
        node.status = 'waiting_gate';
        workflow.status = 'waiting_gate';
        workflow.updatedAt = Date.now();
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        break;
      }

      // Mark queued and persist before any async workspace preparation so another
      // event/advance pass can never dispatch the same node twice.
      node.status = 'queued';
      node.startedAt = node.startedAt ?? Date.now();
      workflow.updatedAt = Date.now();
      await this.save();
      await this.launchNode(workflow, node, {
        attempt: Math.max(1, node.attemptTaskIds.length + 1),
      });
      if (workflow.status !== 'running') break;
    }

    if (workflow.status === 'running') {
      await this.maybeCompleteWorkflow(workflow);
    }
  }

  private async maybeCompleteWorkflow(workflow: WorkflowRecord): Promise<void> {
    const activeStatuses: WorkflowNodeStatus[] = [
      'pending',
      'queued',
      'running',
      'waiting_approval',
      'waiting_gate',
    ];
    if (workflow.nodes.some((node) => activeStatuses.includes(node.status))) return;

    if (workflow.nodes.some((node) => node.status === 'failed')) {
      workflow.status = workflow.onNodeError === 'fail_fast' ? 'failed' : 'partial_failed';
    } else if (
      workflow.nodes.length > 0 &&
      workflow.nodes.every((node) => node.status === 'cancelled')
    ) {
      workflow.status = 'cancelled';
    } else {
      workflow.status = 'completed';
    }
    workflow.completedAt = Date.now();
    workflow.updatedAt = Date.now();
    await this.save();
    this.notifyWorkflowWaiters(workflow.workflowId);
  }

  private evaluateBudget(workflow: WorkflowRecord): 'ok' | 'warn' | 'pause' {
    const budget = workflow.budget;
    if (!budget) return 'ok';
    if (this.budgetOverridden.has(workflow.workflowId)) return 'ok';

    const usage = this.aggregateWorkflowUsage(workflow);
    const currency = budget.currency ?? 'USD';
    const cost = getCostInCurrency(usage.totalCostByCurrency, currency);
    const elapsedMs = Math.max(0, Date.now() - workflow.createdAt);
    const reasons: string[] = [];

    if (budget.maxTotalTokens !== undefined && usage.totalTokens > budget.maxTotalTokens) {
      reasons.push(
        `Workflow total token budget exceeded: ${usage.totalTokens} > ${budget.maxTotalTokens} tokens.`,
      );
    }
    if (budget.maxTotalCost !== undefined && cost > budget.maxTotalCost) {
      reasons.push(
        `Workflow total cost budget exceeded: ${cost} > ${budget.maxTotalCost} ${currency}.`,
      );
    }
    if (budget.maxDurationMs !== undefined && elapsedMs > budget.maxDurationMs) {
      reasons.push(
        `Workflow duration budget exceeded: ${elapsedMs}ms > ${budget.maxDurationMs}ms.`,
      );
    }
    if (reasons.length === 0) return 'ok';

    workflow.budgetExceededReason = reasons.join(' ');
    workflow.updatedAt = Date.now();
    if ((budget.onExceed ?? 'pause') === 'warn') return 'warn';
    return 'pause';
  }

  private aggregateWorkflowUsage(workflow: WorkflowRecord): WorkflowUsageTotals {
    const currency = workflow.budget?.currency ?? 'USD';
    const totals: WorkflowUsageTotals = {
      totalTasks: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      totalCostByCurrency: {},
      durationMs: Math.max(0, Date.now() - workflow.createdAt),
      cost: 0,
      currency,
    };
    const seenTaskIds = new Set<string>();
    for (const node of workflow.nodes) {
      for (const taskId of node.attemptTaskIds) {
        if (seenTaskIds.has(taskId)) continue;
        seenTaskIds.add(taskId);
        const task = this.taskManager.getTask(taskId);
        if (!task) continue;
        totals.totalTasks += 1;
        const usage = task.usage;
        if (!usage) continue;
        totals.inputTokens += usage.inputTokens ?? 0;
        totals.outputTokens += usage.outputTokens ?? 0;
        totals.cachedInputTokens += usage.cachedInputTokens ?? 0;
        totals.cachedWriteTokens += usage.cachedWriteTokens ?? 0;
        totals.thoughtTokens += usage.thoughtTokens ?? 0;
        totals.totalTokens += taskTotalTokens(task);
        if (usage.cost && Number.isFinite(usage.cost.amount)) {
          const costCurrency = usage.cost.currency || 'USD';
          totals.totalCostByCurrency[costCurrency] =
            (totals.totalCostByCurrency[costCurrency] ?? 0) + usage.cost.amount;
        }
      }
    }
    totals.cost = getCostInCurrency(totals.totalCostByCurrency, currency);
    return totals;
  }

  private historyKey(workflowId: string, nodeId: string): string {
    return `${workflowId}::${nodeId}`;
  }

  private getNodeFallbackHistory(
    workflow: WorkflowRecord,
    node: WorkflowNode,
  ): FallbackHistoryEntry[] {
    const key = this.historyKey(workflow.workflowId, node.nodeId);
    const existing = this.fallbackHistories.get(key);
    if (existing) return existing;

    const rebuilt: FallbackHistoryEntry[] = [];
    for (const taskId of node.attemptTaskIds) {
      const task = this.taskManager.getTask(taskId);
      if (!task) continue;
      rebuilt.push({
        agentId: task.agentId,
        ...(task.model !== undefined ? { model: task.model } : {}),
        error:
          task.error ??
          (task.status === 'cancelled' ? 'Task cancelled.' : `Task stopped with status ${task.status}.`),
        timestamp: task.completedAt ?? task.updatedAt,
      });
    }
    this.fallbackHistories.set(key, rebuilt);
    return rebuilt;
  }

  private getNodeTriedKeys(
    workflow: WorkflowRecord,
    node: WorkflowNode,
    currentTarget: FallbackTarget,
  ): Set<string> {
    const key = this.historyKey(workflow.workflowId, node.nodeId);
    let tried = this.triedTargetKeys.get(key);
    if (!tried) {
      tried = new Set<string>();
      for (const taskId of node.attemptTaskIds) {
        const task = this.taskManager.getTask(taskId);
        if (!task) continue;
        tried.add(
          fallbackTargetKey({
            agentId: task.agentId,
            ...(task.model !== undefined ? { model: task.model } : {}),
            ...(task.reasoningEffort !== undefined
              ? { reasoningEffort: task.reasoningEffort }
              : {}),
          }),
        );
        for (const entry of task.fallbackHistory ?? []) {
          tried.add(
            fallbackTargetKey({
              agentId: entry.agentId,
              ...(entry.model !== undefined ? { model: entry.model } : {}),
            }),
          );
        }
      }
      this.triedTargetKeys.set(key, tried);
    }
    tried.add(fallbackTargetKey(currentTarget));
    return tried;
  }

  private effectiveTargetForNode(
    node: WorkflowNode,
    settings: ReturnType<ConfigStore['getSettings']>,
  ): FallbackTarget {
    const agentId = node.agentId ?? settings.defaultAgentId;
    const agentDefaults = resolveAgentDefaultModel(settings, agentId);
    const model = node.model ?? agentDefaults.defaultModel;
    const reasoningEffort = node.reasoningEffort ?? agentDefaults.defaultReasoningEffort;
    return {
      agentId,
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    };
  }

  private applyTargetToNode(node: WorkflowNode, target: FallbackTarget): void {
    node.agentId = target.agentId;
    if (target.model !== undefined) node.model = target.model;
    else delete node.model;
    if (target.reasoningEffort !== undefined) node.reasoningEffort = target.reasoningEffort;
    else delete node.reasoningEffort;
  }

  private findUpstreamWorktreeNode(
    workflow: WorkflowRecord,
    node: WorkflowNode,
  ): WorkflowNode | undefined {
    const byId = new Map(workflow.nodes.map((candidate) => [candidate.nodeId, candidate]));
    const visited = new Set<string>([node.nodeId]);
    const queue = [...node.dependsOn];
    while (queue.length > 0) {
      const nodeId = queue.shift();
      if (nodeId === undefined || visited.has(nodeId)) continue;
      visited.add(nodeId);
      const candidate = byId.get(nodeId);
      if (!candidate) continue;
      if (isActiveNodeWorktree(candidate)) return candidate;
      for (const depId of candidate.dependsOn) {
        if (!visited.has(depId)) queue.push(depId);
      }
    }
    return undefined;
  }

  private canReuseSessionWorktree(workflow: WorkflowRecord, node: WorkflowNode): boolean {
    if (!node.sessionId) return false;
    const sessionId = node.sessionId;
    const inWorkflow = workflow.nodes.some(
      (other) =>
        other.nodeId !== node.nodeId &&
        other.sessionId === sessionId &&
        isActiveNodeWorktree(other),
    );
    if (inWorkflow) return true;
    return this.taskManager
      .listTasks()
      .some(
        (task) =>
          task.sessionId === sessionId &&
          task.worktreeState === 'active' &&
          Boolean(task.worktree) &&
          existsSync((task.worktree as WorktreeInfo).worktreePath),
      );
  }

  private collectUpstreamWorktreeNodes(
    workflow: WorkflowRecord,
    node: WorkflowNode,
  ): WorkflowNode[] {
    const upstreamIds = collectDescendantNodeIds(workflow, node.dependsOn);
    upstreamIds.delete(node.nodeId);
    return topologicalSortNodes(workflow.nodes).filter(
      (candidate) => upstreamIds.has(candidate.nodeId) && isActiveNodeWorktree(candidate),
    );
  }

  private async launchNode(
    workflow: WorkflowRecord,
    node: WorkflowNode,
    options?: { attempt?: number; history?: FallbackHistoryEntry[] },
  ): Promise<void> {
    const attempt = options?.attempt ?? Math.max(1, node.attemptTaskIds.length + 1);
    const deps: Record<string, TemplateDepData> = {};
    for (const completed of workflow.nodes) {
      if (completed.status !== 'completed') continue;
      deps[completed.nodeId] = {
        ...(completed.outputText !== undefined ? { outputText: completed.outputText } : {}),
        ...(completed.diffSummary !== undefined
          ? {
              diffSummary: completed.diffSummary,
              changedFiles: completed.diffSummary.changedFiles,
            }
          : {}),
      };
    }
    const renderedPrompt = renderPromptTemplate(node.promptTemplate ?? '', { deps });

    let isolation: IsolationMode = 'none';
    let precreatedWorktree: WorktreeInfo | undefined;
    const existingWorktree =
      node.worktree && hasUsableWorktreeOnDisk(node) ? node.worktree : undefined;

    if (existingWorktree && node.worktree) {
      isolation = 'worktree';
      precreatedWorktree = structuredClone(node.worktree);
      if (node.worktreeState === undefined) node.worktreeState = 'active';
    } else {
      switch (node.workspaceMode) {
        case 'none': {
          isolation = 'none';
          break;
        }
        case 'isolated': {
          isolation = 'worktree';
          break;
        }
        case 'inherit': {
          if (this.canReuseSessionWorktree(workflow, node)) {
            // Passing sessionId lets TaskManager reuse the exact worktree of the
            // previous task in that session (e.g., maker_checker rework rounds).
            isolation = 'worktree';
            break;
          }
          const parentNode = this.findUpstreamWorktreeNode(workflow, node);
          if (parentNode?.worktree) {
            try {
              precreatedWorktree = await createInheritedWorktree(
                parentNode.worktree,
                `${workflow.workflowId}-${node.nodeId}-${attempt}`,
                this.taskManager.worktreeBaseDir,
              );
              isolation = 'worktree';
            } catch {
              isolation = 'none';
            }
          } else {
            isolation = 'none';
          }
          break;
        }
        case 'integrate': {
          const upstreamNodes = this.collectUpstreamWorktreeNodes(workflow, node);
          if (upstreamNodes.length === 0) {
            isolation = 'none';
            break;
          }
          let repoRoot: string | undefined;
          try {
            const ctx = await detectGitContext(workflow.cwd);
            if (ctx.isGitRepo && ctx.repoRoot) repoRoot = ctx.repoRoot;
          } catch {
            // Fall through to the upstream worktree repoRoot below.
          }
          repoRoot = repoRoot ?? upstreamNodes[0]?.worktree?.repoRoot ?? workflow.cwd;
          const integrateResult = await createIntegratedWorktree(
            repoRoot,
            upstreamNodes.map((upstream) => ({
              nodeId: upstream.nodeId,
              worktree: upstream.worktree as WorktreeInfo,
            })),
            `${workflow.workflowId}-${node.nodeId}-${attempt}`,
            this.taskManager.worktreeBaseDir,
            { keepOnConflict: true },
          );
          if (integrateResult.conflict) {
            node.status = 'waiting_gate';
            node.gateReason = 'integration_conflict';
            node.conflictFiles = [...integrateResult.conflictFiles];
            node.gatePrompt = `Integration merge conflict on files: ${integrateResult.conflictFiles.join(', ')}. Use spawn_conflict_resolver or approve_gate/retry_node.`;
            if (integrateResult.worktree) {
              node.worktree = structuredClone(integrateResult.worktree);
              node.baseSha = integrateResult.worktree.baseSha;
              node.worktreeState = 'active';
            }
            workflow.status = 'waiting_gate';
            workflow.updatedAt = Date.now();
            await this.save();
            this.notifyWorkflowWaiters(workflow.workflowId);
            return;
          }
          if (integrateResult.worktree) {
            precreatedWorktree = integrateResult.worktree;
            isolation = 'worktree';
          } else {
            isolation = 'none';
          }
          break;
        }
        default: {
          const exhaustive: never = node.workspaceMode;
          isolation = 'none';
          void exhaustive;
          break;
        }
      }
    }

    const settings = this.configStore.getSettings();
    const scheduling = this.configStore.getSchedulingSettings();
    let target = this.effectiveTargetForNode(node, settings);
    const history = options?.history ?? this.getNodeFallbackHistory(workflow, node);
    const triedKeys = this.getNodeTriedKeys(workflow, node, target);

    // Pre-dispatch hard quota failover: avoid creating a doomed task when the
    // target agent is hard-blocked by a quota and a fallback target is available.
    const quotaStatus = this.taskManager.getAgentQuotaStatus(target.agentId);
    const hardBlocked =
      quotaStatus.blocked && !(scheduling.rpmBackoffEnabled && isRpmOnlyBlock(quotaStatus));
    if (hardBlocked) {
      const quotaError = `Quota exceeded for agent "${target.agentId}" (enforcement=block): ${quotaStatus.reasons.join('; ')}.`;
      const fallbackDecision = decideNextAttempt({
        currentTarget: target,
        currentAttempt: attempt,
        maxRetries: node.maxRetries ?? 0,
        failureKind: 'hard_quota_blocked',
        fallbackChain: resolveFallbackChain(node, target.agentId, scheduling),
        triedKeys,
      });
      if (fallbackDecision.action === 'fallback' && fallbackDecision.nextTarget) {
        history.push({
          agentId: target.agentId,
          ...(target.model !== undefined ? { model: target.model } : {}),
          error: quotaError,
          timestamp: Date.now(),
        });
        triedKeys.add(fallbackTargetKey(target));
        target = { ...fallbackDecision.nextTarget };
        triedKeys.add(fallbackTargetKey(target));
        this.applyTargetToNode(node, target);
      }
    }

    const maxAttempts =
      1 +
      (node.maxRetries ?? 0) +
      resolveFallbackChain(node, target.agentId, scheduling).length;

    let task: TaskRecord;
    try {
      const dispatchInput: Parameters<TaskManager['dispatchTask']>[0] = {
        prompt: renderedPrompt,
        cwd: workflow.cwd,
        agentId: target.agentId,
        ...(target.model !== undefined ? { model: target.model } : {}),
        ...(target.reasoningEffort !== undefined
          ? { reasoningEffort: target.reasoningEffort }
          : {}),
        ...(node.sessionId !== undefined ? { sessionId: node.sessionId } : {}),
        ...(node.permission !== undefined ? { permission: node.permission } : {}),
        isolation,
        ...(precreatedWorktree ? { precreatedWorktree } : {}),
        priority: node.priority ?? 0,
        ...(node.timeoutMs !== undefined ? { timeoutMs: node.timeoutMs } : {}),
        workflowId: workflow.workflowId,
        nodeId: node.nodeId,
        attempt,
        maxAttempts,
        ...(history.length > 0 ? { fallbackHistory: structuredClone(history) } : {}),
        waitMs: 0,
      };
      task = await this.taskManager.dispatchTask(dispatchInput);
      if (task.requiresDirtyDecision) {
        // Workflow nodes run unattended and cannot answer an interactive dirty
        // decision, so fall back to a clean HEAD worktree instead of stalling.
        task = await this.taskManager.dispatchTask({
          ...dispatchInput,
          worktreeOptions: { ...(dispatchInput.worktreeOptions ?? {}), dirtyPolicy: 'head' },
        });
      }
    } catch (error) {
      await this.handleNodeFailure(workflow, node, undefined, errorMessage(error), attempt);
      return;
    }

    node.taskId = task.taskId;
    node.attemptTaskIds.push(task.taskId);
    if (task.sessionId !== undefined) node.sessionId = task.sessionId;
    if (task.worktree) {
      node.worktree = structuredClone(task.worktree);
      node.baseSha = task.worktree.baseSha;
      node.worktreeState = task.worktreeState ?? 'active';
    } else {
      delete node.worktree;
      delete node.baseSha;
      delete node.worktreeState;
    }
    node.startedAt = node.startedAt ?? Date.now();
    if (task.status === 'queued') node.status = 'queued';
    else if (task.status === 'waiting_approval') node.status = 'waiting_approval';
    else node.status = 'running';
    if (task.status === 'waiting_approval' && workflow.status === 'running') {
      workflow.status = 'waiting_approval';
    }
    workflow.updatedAt = Date.now();
    await this.save();
    this.notifyWorkflowWaiters(workflow.workflowId);
  }

  private async processTaskEvent(task: TaskRecord): Promise<void> {
    if (this.disposed) return;
    const workflowId = task.workflowId;
    const nodeId = task.nodeId;
    if (!workflowId || !nodeId) return;
    const workflow = this.workflows.get(workflowId);
    if (!workflow) return;
    if (workflow.status === 'cancelled') return;
    const node = workflow.nodes.find((candidate) => candidate.nodeId === nodeId);
    if (!node) return;
    if (node.taskId !== task.taskId) return; // Ignore stale events from older attempts.
    if (
      node.status === 'completed' ||
      node.status === 'failed' ||
      node.status === 'skipped' ||
      node.status === 'cancelled'
    ) {
      return;
    }

    if (task.sessionId !== undefined) node.sessionId = task.sessionId;
    if (task.worktree) {
      node.worktree = structuredClone(task.worktree);
      if (task.worktree.baseSha) node.baseSha = task.worktree.baseSha;
      if (task.worktreeState) node.worktreeState = task.worktreeState;
      else if (node.worktreeState === undefined) node.worktreeState = 'active';
    } else if (task.worktreeState && node.worktree) {
      node.worktreeState = task.worktreeState;
    }
    node.outputText = task.outputText;
    if (task.diffSummary) node.diffSummary = structuredClone(task.diffSummary);

    if (task.status === 'queued' || task.status === 'running') {
      node.status = task.status === 'queued' ? 'queued' : 'running';
      if (task.status === 'running') this.restoreRunningAfterApproval(workflow, node);
      workflow.updatedAt = Date.now();
      await this.save();
      this.notifyWorkflowWaiters(workflow.workflowId);
      return;
    }

    if (task.status === 'waiting_approval') {
      node.status = 'waiting_approval';
      workflow.status = 'waiting_approval';
      workflow.updatedAt = Date.now();
      await this.save();
      this.notifyWorkflowWaiters(workflow.workflowId);
      return;
    }

    if (task.status === 'completed') {
      if (task.deniedByApproval === true) {
        this.restoreRunningAfterApproval(workflow, node);
        await this.handleNodeFailure(
          workflow,
          node,
          task,
          task.error ?? 'Permission denied by approval.',
          task.attempt,
        );
        await this.advanceWorkflowInternal(workflow.workflowId);
        return;
      }
      node.status = 'completed';
      node.completedAt = Date.now();
      delete node.interruptedByRestart;
      delete node.error;
      this.restoreRunningAfterApproval(workflow, node);
      workflow.updatedAt = Date.now();
      await this.applyCompletedPatternHooks(workflow, node);
      workflow.updatedAt = Date.now();
      await this.save();
      this.notifyWorkflowWaiters(workflow.workflowId);
      await this.advanceWorkflowInternal(workflow.workflowId);
      return;
    }

    if (task.status === 'failed' || task.status === 'cancelled') {
      this.restoreRunningAfterApproval(workflow, node);
      await this.handleNodeFailure(workflow, node, task, task.error, task.attempt);
      await this.advanceWorkflowInternal(workflow.workflowId);
    }
  }

  private restoreRunningAfterApproval(workflow: WorkflowRecord, node: WorkflowNode): void {
    if (workflow.status !== 'waiting_approval') return;
    const otherWaitingApproval = workflow.nodes.some(
      (candidate) =>
        candidate.nodeId !== node.nodeId && candidate.status === 'waiting_approval',
    );
    if (!otherWaitingApproval) {
      workflow.status = 'running';
    }
  }

  private async applyCompletedPatternHooks(
    workflow: WorkflowRecord,
    node: WorkflowNode,
  ): Promise<void> {
    if (workflow.pattern === 'maker_checker') {
      const meta = ensurePatternMeta(workflow);
      const verifyCommand = readMetaString(meta, 'verifyCommand')?.trim();
      if (node.nodeId.startsWith('maker_r')) {
        const round = parseRoundSuffix(node.nodeId, 'maker_r') ?? 1;
        let verifySummary: string | undefined;
        if (
          verifyCommand &&
          verifyCommand.length > 0 &&
          node.worktree?.worktreePath &&
          existsSync(node.worktree.worktreePath)
        ) {
          const verify = await runVerifyCommand(node.worktree.worktreePath, verifyCommand);
          node.verifyExitCode = verify.exitCode;
          node.verifyOutput = verify.output;
          verifySummary = formatVerifySummary(
            verifyCommand,
            verify.exitCode,
            verify.output,
            verify.timedOut,
          );
        }
        const checkerId = `checker_r${round}`;
        if (!workflow.nodes.some((candidate) => candidate.nodeId === checkerId)) {
          workflow.nodes.push(createCheckerNodeForRound(workflow, node, round, verifySummary));
        }
        return;
      }
      if (node.nodeId.startsWith('checker_r')) {
        const round = parseRoundSuffix(node.nodeId, 'checker_r') ?? 1;
        const verdict = parseCheckerVerdict(node.outputText ?? '');
        const makerNode = workflow.nodes.find(
          (candidate) => candidate.nodeId === `maker_r${round}`,
        );
        const maxRounds = readMetaNumber(meta, 'maxRounds') ?? 3;
        const verifyFailed =
          verifyCommand !== undefined &&
          verifyCommand.length > 0 &&
          makerNode?.verifyExitCode !== 0;
        if (verdict.verdict === 'approve' && !verifyFailed) {
          return;
        }
        const verifySummary =
          verifyCommand !== undefined &&
          verifyCommand.length > 0 &&
          makerNode?.verifyExitCode !== undefined
            ? formatVerifySummary(
                verifyCommand,
                makerNode.verifyExitCode,
                makerNode.verifyOutput ?? '',
                false,
              )
            : undefined;
        if ((verdict.verdict === 'reject' || verifyFailed) && round < maxRounds && makerNode) {
          meta.currentRound = round + 1;
          const reworkId = `maker_r${round + 1}`;
          if (!workflow.nodes.some((candidate) => candidate.nodeId === reworkId)) {
            const feedback =
              verdict.feedback.trim().length > 0
                ? verdict.feedback
                : verifyFailed
                  ? `Verification command failed: ${verifySummary ?? verifyCommand ?? 'unknown command'}`
                  : '';
            workflow.nodes.push(
              createReworkMakerNodeForRound(
                workflow,
                node,
                makerNode,
                round + 1,
                feedback,
                verifySummary,
              ),
            );
          }
          return;
        }
        const gateId = `gate_r${round}`;
        if (!workflow.nodes.some((candidate) => candidate.nodeId === gateId)) {
          let gateReason: string;
          let gatePrompt: string;
          if (verdict.verdict === 'unknown') {
            gateReason = 'checker_verdict_unparseable';
            gatePrompt = `Checker round ${round} output did not contain a parseable VERDICT line (expected "VERDICT: APPROVE" or "VERDICT: REJECT"). Review Checker round ${round} output and use approve_gate, retry_node, or add_nodes to decide how to proceed.`;
          } else {
            gateReason = 'max_rounds_reached';
            gatePrompt = `maker_checker reached maxRounds (${maxRounds}) at round ${round} without approval (last verdict: ${verdict.verdict}${verifyFailed ? ', verification command failed' : ''}). Review the work and use approve_gate to accept it or retry_node to request another round.`;
          }
          workflow.nodes.push({
            nodeId: gateId,
            title: `Maker-Checker Gate (Round ${round})`,
            kind: 'gate',
            dependsOn: [node.nodeId],
            workspaceMode: 'none',
            gatePrompt,
            gateReason,
            status: 'pending',
            attemptTaskIds: [],
          });
        }
      }
      return;
    }

    if (workflow.pattern === 'best_of_n') {
      const meta = ensurePatternMeta(workflow);
      const candidateIds = readMetaStringArray(meta, 'candidateNodeIds');
      const verifyCommand = readMetaString(meta, 'verifyCommand')?.trim();
      if (
        candidateIds.includes(node.nodeId) &&
        verifyCommand &&
        verifyCommand.length > 0 &&
        node.worktree?.worktreePath &&
        existsSync(node.worktree.worktreePath)
      ) {
        const verify = await runVerifyCommand(node.worktree.worktreePath, verifyCommand);
        node.verifyExitCode = verify.exitCode;
        node.verifyOutput = verify.output;
      }
    }
  }

  private async handleNodeFailure(
    workflow: WorkflowRecord,
    node: WorkflowNode,
    task: TaskRecord | undefined,
    errorTextInput: string | undefined,
    fallbackAttempt?: number,
  ): Promise<void> {
    const failedStatus: WorkflowNodeStatus =
      task?.status === 'cancelled' ? 'cancelled' : 'failed';
    const errorText =
      errorTextInput ??
      task?.error ??
      (failedStatus === 'cancelled' ? 'Task cancelled.' : 'Task failed.');
    if (node.status === 'cancelled' && failedStatus === 'cancelled') return;

    const settings = this.configStore.getSettings();
    const scheduling = this.configStore.getSchedulingSettings();
    const failureKind = classifyNodeFailure(task, errorText);
    const currentTarget = this.effectiveTargetForNode(node, settings);
    const currentAttempt =
      task?.attempt ?? fallbackAttempt ?? Math.max(1, node.attemptTaskIds.length);
    const maxRetries = node.maxRetries ?? 0;
    const fallbackChain = resolveFallbackChain(node, currentTarget.agentId, scheduling);
    const triedKeys = this.getNodeTriedKeys(workflow, node, currentTarget);

    const historyKey = this.historyKey(workflow.workflowId, node.nodeId);
    const hadHistory = this.fallbackHistories.has(historyKey);
    const history = this.getNodeFallbackHistory(workflow, node);
    if (hadHistory) {
      history.push({
        agentId: task?.agentId ?? currentTarget.agentId,
        ...((task?.model ?? currentTarget.model) !== undefined
          ? { model: task?.model ?? currentTarget.model }
          : {}),
        error: errorText,
        timestamp: task?.completedAt ?? Date.now(),
      });
    } else if (!task || !node.attemptTaskIds.includes(task.taskId)) {
      history.push({
        agentId: currentTarget.agentId,
        ...(currentTarget.model !== undefined ? { model: currentTarget.model } : {}),
        error: errorText,
        timestamp: task?.completedAt ?? Date.now(),
      });
    }

    const decision = decideNextAttempt({
      currentTarget,
      currentAttempt,
      maxRetries,
      failureKind,
      fallbackChain,
      triedKeys,
    });

    if (decision.action === 'retry_same' || decision.action === 'fallback') {
      if (node.worktree && existsSync(node.worktree.worktreePath)) {
        try {
          await resetWorktreeClean(node.worktree, node.baseSha ?? node.worktree.baseSha);
        } catch (error) {
          process.stderr.write(
            `[agent-commander] Failed to reset worktree for retry of ${node.nodeId}: ${errorMessage(error)}\n`,
          );
        }
      }
      const nextTarget = decision.nextTarget ?? currentTarget;
      if (decision.action === 'fallback') {
        this.applyTargetToNode(node, nextTarget);
        triedKeys.add(fallbackTargetKey(nextTarget));
      }
      delete node.taskId;
      delete node.error;
      delete node.interruptedByRestart;
      delete node.completedAt;
      delete node.outputText;
      delete node.diffSummary;
      delete node.verifyExitCode;
      delete node.verifyOutput;
      node.status = 'queued';
      workflow.updatedAt = Date.now();
      await this.save();
      this.notifyWorkflowWaiters(workflow.workflowId);
      await this.launchNode(workflow, node, {
        attempt: decision.nextAttempt,
        history,
      });
      return;
    }

    node.status = failedStatus;
    node.error = errorText;
    node.completedAt = Date.now();
    await this.applyFailurePropagation(workflow, node);
  }

  private async applyFailurePropagation(
    workflow: WorkflowRecord,
    failedNode: WorkflowNode,
  ): Promise<void> {
    const plan = planFailurePropagation(workflow, failedNode.nodeId);
    const byId = new Map(workflow.nodes.map((node) => [node.nodeId, node]));

    for (const skippedId of plan.skippedNodeIds) {
      const skipped = byId.get(skippedId);
      if (!skipped) continue;
      if (skipped.status !== 'pending' && skipped.status !== 'queued') continue;
      skipped.status = 'skipped';
      skipped.error = `Skipped because dependency node "${failedNode.nodeId}" ${
        failedNode.status === 'cancelled' ? 'was cancelled' : 'failed'
      }.`;
      skipped.completedAt = Date.now();
    }

    for (const cancelId of plan.cancelNodeIds) {
      const other = byId.get(cancelId);
      if (!other) continue;
      const taskId = other.taskId;
      other.status = 'cancelled';
      other.completedAt = Date.now();
      other.error = `Cancelled because node "${failedNode.nodeId}" failed in fail_fast mode.`;
      if (taskId) {
        try {
          await this.taskManager.cancelTask(taskId);
        } catch {
          // The task may have finished between planning and cancellation.
        }
      }
    }

    if (plan.workflowStatus) {
      workflow.status = plan.workflowStatus;
      if (plan.workflowStatus === 'failed') {
        workflow.completedAt = Date.now();
      }
    }
    workflow.updatedAt = Date.now();
    await this.save();
    this.notifyWorkflowWaiters(workflow.workflowId);
  }

  private async manageWorkflowInternal(
    input: ManageWorkflowInput,
  ): Promise<ManageWorkflowResult> {
    const workflowId = input.workflowId;
    if (!workflowId) {
      throw new Error(`workflowId is required for action "${input.action}".`);
    }
    const workflow = this.workflows.get(workflowId);
    if (!workflow) throw new Error(`Unknown workflowId: ${workflowId}`);

    switch (input.action) {
      case 'status': {
        const taskIds = this.collectWorkflowTaskIds(workflow);
        const pendingApprovals = this.taskManager
          .listPendingApprovals()
          .filter((approval) => taskIds.has(approval.taskId));
        const pendingHostHandoffs =
          typeof this.taskManager.listPendingHostHandoffs === 'function'
            ? this.taskManager
                .listPendingHostHandoffs()
                .filter((handoff) => taskIds.has(handoff.taskId))
            : [];
        return {
          ok: true,
          action: 'status',
          workflow: structuredClone(workflow),
          pendingApprovals,
          pendingHostHandoffs,
          usageTotals: this.aggregateWorkflowUsage(workflow),
          scheduling: this.taskManager.getSchedulingSnapshot(),
        };
      }
      case 'add_nodes': {
        if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
          throw new Error('add_nodes requires a non-empty nodes array.');
        }
        const newNodes = input.nodes.map((nodeInput) => buildDagNode(nodeInput));
        validateDagNodes([...workflow.nodes, ...newNodes]);
        workflow.nodes.push(...newNodes);
        if (workflow.status === 'completed' || workflow.status === 'waiting_gate') {
          workflow.status = 'running';
          delete workflow.completedAt;
        }
        workflow.updatedAt = Date.now();
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        await this.advanceWorkflowInternal(workflow.workflowId);
        return this.buildManageResult('add_nodes', workflow);
      }
      case 'approve_gate': {
        const decisionAction = input.decision ?? 'approve';
        let gateNode: WorkflowNode | undefined;
        if (input.nodeId) {
          gateNode = workflow.nodes.find((node) => node.nodeId === input.nodeId);
          if (!gateNode) {
            throw new Error(`Unknown nodeId "${input.nodeId}" in workflow ${workflowId}.`);
          }
          if (gateNode.status !== 'waiting_gate') {
            throw new Error(
              `Node "${gateNode.nodeId}" is not waiting at a gate (status: ${gateNode.status}).`,
            );
          }
        } else {
          const waiting = workflow.nodes.filter((node) => node.status === 'waiting_gate');
          if (waiting.length === 0) {
            throw new Error(`Workflow ${workflowId} has no gate waiting for a decision.`);
          }
          if (waiting.length > 1) {
            throw new Error(
              `Workflow ${workflowId} has multiple gates waiting; specify nodeId.`,
            );
          }
          gateNode = waiting[0];
        }
        if (!gateNode) {
          throw new Error(`Workflow ${workflowId} has no gate waiting for a decision.`);
        }
        const decidedAt = Date.now();
        const gateDecision: WorkflowGateDecision = {
          action: decisionAction,
          ...(input.note !== undefined ? { note: input.note } : {}),
          decidedAt,
        };
        gateNode.gateDecision = gateDecision;
        if (decisionAction === 'approve') {
          gateNode.status = 'completed';
          gateNode.completedAt = decidedAt;
          delete gateNode.error;
          delete gateNode.interruptedByRestart;
          workflow.status = 'running';
          delete workflow.completedAt;
          workflow.updatedAt = decidedAt;
          await this.save();
          this.notifyWorkflowWaiters(workflow.workflowId);
          await this.advanceWorkflowInternal(workflow.workflowId);
        } else {
          gateNode.status = 'failed';
          gateNode.completedAt = decidedAt;
          gateNode.error =
            input.note !== undefined && input.note.trim().length > 0
              ? `Gate rejected by commander: ${input.note}`
              : 'Gate rejected by commander.';
          workflow.updatedAt = decidedAt;
          await this.applyFailurePropagation(workflow, gateNode);
          await this.advanceWorkflowInternal(workflow.workflowId);
        }
        return this.buildManageResult('approve_gate', workflow);
      }
      case 'retry_node': {
        if (!input.nodeId) throw new Error('retry_node requires nodeId.');
        const node = workflow.nodes.find((candidate) => candidate.nodeId === input.nodeId);
        if (!node) {
          throw new Error(`Unknown nodeId "${input.nodeId}" in workflow ${workflowId}.`);
        }
        const retryable =
          node.status === 'failed' ||
          node.status === 'skipped' ||
          node.status === 'cancelled' ||
          node.status === 'waiting_gate';
        if (!retryable) {
          throw new Error(
            `Node "${node.nodeId}" cannot be retried from status "${node.status}".`,
          );
        }
        if (input.agentId !== undefined) node.agentId = input.agentId;
        if (input.model !== undefined) {
          if (input.model === '') delete node.model;
          else node.model = input.model;
        }
        if (input.reasoningEffort !== undefined) {
          if (input.reasoningEffort === '') delete node.reasoningEffort;
          else node.reasoningEffort = input.reasoningEffort;
        }
        if (input.promptTemplate !== undefined) node.promptTemplate = input.promptTemplate;
        if (node.worktree && existsSync(node.worktree.worktreePath)) {
          try {
            await resetWorktreeClean(node.worktree, node.baseSha ?? node.worktree.baseSha);
          } catch (error) {
            process.stderr.write(
              `[agent-commander] Failed to reset worktree while retrying ${node.nodeId}: ${errorMessage(error)}\n`,
            );
          }
        }
        const byId = new Map(workflow.nodes.map((candidate) => [candidate.nodeId, candidate]));
        for (const dependentId of getTransitiveDependents(workflow.nodes, node.nodeId)) {
          const dependent = byId.get(dependentId);
          if (!dependent || dependent.status !== 'skipped') continue;
          dependent.status = 'pending';
          delete dependent.error;
          delete dependent.completedAt;
          delete dependent.interruptedByRestart;
        }
        node.status = 'pending';
        delete node.taskId;
        delete node.error;
        delete node.completedAt;
        delete node.interruptedByRestart;
        delete node.outputText;
        delete node.diffSummary;
        delete node.verifyExitCode;
        delete node.verifyOutput;
        delete node.gateDecision;
        delete node.gateReason;
        delete node.conflictFiles;
        workflow.status = 'running';
        delete workflow.completedAt;
        workflow.updatedAt = Date.now();
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        await this.advanceWorkflowInternal(workflow.workflowId);
        return this.buildManageResult('retry_node', workflow);
      }
      case 'resume': {
        if (workflow.status !== 'paused') {
          throw new Error(
            `Workflow ${workflowId} is not paused (current status: ${workflow.status}).`,
          );
        }
        const hadBudgetExceeded = Boolean(workflow.budgetExceededReason);
        const interruptedNodeIds: string[] = [];
        for (const node of workflow.nodes) {
          if (node.status !== 'failed' || node.interruptedByRestart !== true) continue;
          if (node.worktree && existsSync(node.worktree.worktreePath)) {
            try {
              await resetWorktreeClean(node.worktree, node.baseSha ?? node.worktree.baseSha);
            } catch (error) {
              process.stderr.write(
                `[agent-commander] Failed to reset interrupted worktree for ${node.nodeId}: ${errorMessage(error)}\n`,
              );
            }
          }
          node.status = 'pending';
          delete node.taskId;
          delete node.interruptedByRestart;
          delete node.error;
          delete node.completedAt;
          delete node.outputText;
          delete node.diffSummary;
          delete node.verifyExitCode;
          delete node.verifyOutput;
          interruptedNodeIds.push(node.nodeId);
        }
        const byId = new Map(workflow.nodes.map((node) => [node.nodeId, node]));
        for (const interruptedId of interruptedNodeIds) {
          for (const dependentId of getTransitiveDependents(workflow.nodes, interruptedId)) {
            const dependent = byId.get(dependentId);
            if (!dependent || dependent.status !== 'skipped') continue;
            dependent.status = 'pending';
            delete dependent.error;
            delete dependent.completedAt;
            delete dependent.interruptedByRestart;
          }
        }
        if (hadBudgetExceeded) {
          // An explicit commander resume after a budget pause is treated as an
          // override so remaining nodes can actually run instead of pausing again.
          this.budgetOverridden.add(workflow.workflowId);
        }
        delete workflow.budgetExceededReason;
        workflow.status = 'running';
        delete workflow.completedAt;
        workflow.updatedAt = Date.now();
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        await this.advanceWorkflowInternal(workflow.workflowId);
        return this.buildManageResult('resume', workflow);
      }
      case 'pause': {
        workflow.status = 'paused';
        workflow.updatedAt = Date.now();
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        return this.buildManageResult('pause', workflow);
      }
      case 'cancel': {
        const now = Date.now();
        const taskIdsToCancel = new Set<string>();
        for (const node of workflow.nodes) {
          if (
            (node.status === 'queued' ||
              node.status === 'running' ||
              node.status === 'waiting_approval') &&
            node.taskId
          ) {
            taskIdsToCancel.add(node.taskId);
          }
        }
        for (const task of this.taskManager.listTasks()) {
          if (task.workflowId !== workflow.workflowId) continue;
          if (
            task.status === 'queued' ||
            task.status === 'running' ||
            task.status === 'waiting_approval'
          ) {
            taskIdsToCancel.add(task.taskId);
          }
        }
        for (const node of workflow.nodes) {
          if (
            node.status === 'pending' ||
            node.status === 'queued' ||
            node.status === 'running' ||
            node.status === 'waiting_approval' ||
            node.status === 'waiting_gate'
          ) {
            node.status = 'cancelled';
            node.completedAt = now;
            delete node.interruptedByRestart;
            if (!node.error) node.error = 'Workflow cancelled by commander.';
          }
        }
        workflow.status = 'cancelled';
        workflow.completedAt = now;
        workflow.updatedAt = now;
        for (const taskId of taskIdsToCancel) {
          try {
            await this.taskManager.cancelTask(taskId);
          } catch {
            // Task may already be gone; cancellation is best-effort per task.
          }
        }
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        return this.buildManageResult('cancel', workflow);
      }
      case 'select_winner': {
        if (workflow.pattern !== 'best_of_n') {
          throw new Error(
            `select_winner is only valid for best_of_n workflows (pattern: ${workflow.pattern}).`,
          );
        }
        const winnerNodeId = input.winnerNodeId;
        if (!winnerNodeId) throw new Error('select_winner requires winnerNodeId.');
        const meta = ensurePatternMeta(workflow);
        const candidateIds = readMetaStringArray(meta, 'candidateNodeIds');
        if (!candidateIds.includes(winnerNodeId)) {
          throw new Error(
            `Node "${winnerNodeId}" is not a candidate in this best_of_n workflow.`,
          );
        }
        const winnerNode = workflow.nodes.find((node) => node.nodeId === winnerNodeId);
        if (!winnerNode) {
          throw new Error(`Unknown winner node "${winnerNodeId}".`);
        }
        if (winnerNode.status !== 'completed') {
          throw new Error(
            `Winner node "${winnerNodeId}" must be completed before selection (status: ${winnerNode.status}).`,
          );
        }
        meta.winnerNodeId = winnerNodeId;
        for (const candidateId of candidateIds) {
          if (candidateId === winnerNodeId) continue;
          const candidate = workflow.nodes.find((node) => node.nodeId === candidateId);
          if (!candidate) continue;
          if (candidate.taskId) {
            try {
              await this.taskManager.discardTask(candidate.taskId);
            } catch (error) {
              process.stderr.write(
                `[agent-commander] Failed to discard losing candidate ${candidateId}: ${errorMessage(error)}\n`,
              );
            }
          }
          candidate.worktreeState = 'discarded';
        }
        const now = Date.now();
        const arenaNode = workflow.nodes.find((node) => node.nodeId === 'arena_decision');
        if (
          arenaNode &&
          (arenaNode.status === 'waiting_gate' || arenaNode.status === 'pending')
        ) {
          arenaNode.status = 'completed';
          arenaNode.completedAt = now;
          arenaNode.gateDecision = {
            action: 'approve',
            note: `Winner selected: ${winnerNodeId}`,
            decidedAt: now,
          };
          delete arenaNode.error;
        }
        workflow.status = 'completed';
        workflow.completedAt = now;
        workflow.updatedAt = now;
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        let mergeResult: WorkflowMergeResult | undefined;
        if (input.autoMerge === true) {
          mergeResult = await this.mergeWorkflowInternal({
            workflowId: workflow.workflowId,
            nodeIds: [winnerNodeId],
            ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
            ...(input.verifyCommand !== undefined
              ? { verifyCommand: input.verifyCommand }
              : {}),
            ...(input.verifyTimeoutMs !== undefined
              ? { verifyTimeoutMs: input.verifyTimeoutMs }
              : {}),
          });
        }
        return {
          ...this.buildManageResult('select_winner', workflow),
          ...(mergeResult !== undefined ? { mergeResult, merge: mergeResult } : {}),
        };
      }
      case 'spawn_conflict_resolver': {
        const conflictGateNodes = workflow.nodes.filter(
          (node) => node.status === 'waiting_gate' && node.gateReason === 'integration_conflict',
        );
        const hasMergeConflict = workflow.mergeState === 'conflict';
        if (!hasMergeConflict && conflictGateNodes.length === 0) {
          throw new Error(
            `Workflow ${workflowId} has no merge or integration conflict to resolve.`,
          );
        }
        const conflictFiles = new Set<string>();
        for (const gate of conflictGateNodes) {
          for (const file of gate.conflictFiles ?? []) conflictFiles.add(file);
        }
        if (workflow.lastConflictMatrix) {
          for (const file of workflow.lastConflictMatrix.conflictFiles) conflictFiles.add(file);
        }
        const conflictingNodeIds = new Set<string>();
        if (hasMergeConflict && workflow.lastConflictMatrix) {
          for (const nodeId of workflow.lastConflictMatrix.checkedNodeIds) {
            conflictingNodeIds.add(nodeId);
          }
          for (const overlap of workflow.lastConflictMatrix.overlaps) {
            for (const nodeId of overlap.nodeIds) conflictingNodeIds.add(nodeId);
          }
        }
        if (conflictGateNodes.length > 0) {
          const gateDeps: string[] = [];
          for (const gate of conflictGateNodes) gateDeps.push(...gate.dependsOn);
          for (const nodeId of collectDescendantNodeIds(workflow, gateDeps)) {
            conflictingNodeIds.add(nodeId);
          }
        }
        if (conflictingNodeIds.size === 0) {
          for (const node of workflow.nodes) {
            if (isActiveNodeWorktree(node)) conflictingNodeIds.add(node.nodeId);
          }
        }
        const conflictingNodes = workflow.nodes.filter(
          (node) => conflictingNodeIds.has(node.nodeId) && Boolean(node.worktree),
        );

        let targetWorktree: WorktreeInfo | undefined;
        if (
          workflow.stagingWorktree &&
          existsSync(workflow.stagingWorktree.worktreePath)
        ) {
          targetWorktree = workflow.stagingWorktree;
        }
        if (!targetWorktree) {
          for (const gate of conflictGateNodes) {
            if (gate.worktree && existsSync(gate.worktree.worktreePath)) {
              targetWorktree = gate.worktree;
              break;
            }
          }
        }

        let resolverNodeId = `resolve_conflict_${randomUUID().slice(0, 6)}`;
        while (workflow.nodes.some((node) => node.nodeId === resolverNodeId)) {
          resolverNodeId = `resolve_conflict_${randomUUID().slice(0, 6)}`;
        }
        const filesList = [...conflictFiles];
        const branchLines =
          conflictingNodes.length > 0
            ? conflictingNodes.map(
                (node) =>
                  `- node "${node.nodeId}": branch ${node.worktree?.branch ?? '(unknown)'} at ${node.worktree?.worktreePath ?? '(unknown)'}`,
              )
            : ['- (branch details unavailable; inspect agent-commander/* branches)'];
        const promptLines = [
          `You are the conflict resolver for workflow ${workflow.workflowId}. Resolve the Git merge conflicts cleanly and preserve valid changes from every branch.`,
          '',
          '## Conflict Files',
          ...(filesList.length > 0
            ? filesList.map((file) => `- ${file}`)
            : ['- (no specific files reported; inspect the repository for unmerged paths)']),
          '',
          '## Conflicting Branches',
          ...branchLines,
          '',
          '## Target Worktree',
          targetWorktree
            ? `Work in the existing staging/integration worktree at ${targetWorktree.worktreePath} (branch ${targetWorktree.branch}).`
            : 'No staging/integration worktree is available; resolve the conflicts in this isolated worktree using the conflict context above.',
          '',
          '## Instructions',
          '1. Inspect every conflicting branch and file listed above.',
          '2. Resolve every conflict hunk by combining the intent of both sides; never discard valid changes.',
          '3. Remove all conflict markers and verify the resolved files are syntactically valid.',
          '4. Leave the resolved changes in the target worktree and report exactly what you resolved.',
        ];
        const resolverNode: WorkflowNode = {
          nodeId: resolverNodeId,
          title: 'Resolve Merge Conflicts',
          kind: 'task',
          dependsOn: [],
          workspaceMode: targetWorktree ? 'inherit' : 'isolated',
          promptTemplate: promptLines.join('\n'),
          priority: 10,
          status: 'pending',
          attemptTaskIds: [],
          ...(targetWorktree
            ? {
                worktree: structuredClone(targetWorktree),
                worktreeState: 'active',
                baseSha: targetWorktree.baseSha,
              }
            : {}),
        };
        workflow.nodes.push(resolverNode);
        workflow.status = 'running';
        delete workflow.completedAt;
        workflow.updatedAt = Date.now();
        await this.save();
        this.notifyWorkflowWaiters(workflow.workflowId);
        await this.advanceWorkflowInternal(workflow.workflowId);
        return {
          ...this.buildManageResult('spawn_conflict_resolver', workflow),
          node: structuredClone(resolverNode),
          nodeId: resolverNode.nodeId,
        };
      }
      default: {
        throw new Error(
          `Unsupported manage workflow action in workflow op: ${String(input.action)}`,
        );
      }
    }
  }

  private buildManageResult(
    action: ManageWorkflowAction,
    workflow: WorkflowRecord,
  ): ManageWorkflowResult {
    return {
      ok: true,
      action,
      workflow: structuredClone(workflow),
    };
  }

  private async deleteWorkflowInternal(
    workflowId: string,
    options?: DeleteWorkflowOptions,
  ): Promise<DeleteWorkflowResult> {
    const workflow = this.workflows.get(workflowId);
    if (!workflow) {
      throw new Error(`Unknown workflowId: ${workflowId}`);
    }
    if (isActiveWorkflowStatus(workflow.status)) {
      throw new Error(
        `Cannot delete workflow ${workflowId} with active/paused status "${workflow.status}". Cancel or wait for it to finish first.`,
      );
    }

    const hasProtectedWorktrees = workflowHasProtectedWorktrees(workflow);
    let worktreesDiscarded = false;
    if (hasProtectedWorktrees) {
      if (options?.discardWorktrees !== true) {
        throw new Error(
          `Workflow ${workflowId} still has active/unmerged worktrees or a staging worktree. Merge or discard them first, or pass discardWorktrees: true to discard the worktrees and delete the workflow.`,
        );
      }
      await this.cleanupWorkflowWorktrees(workflow);
      worktreesDiscarded = true;
    }

    const removedTaskIds: string[] = [];
    if (options?.deleteTasks !== false) {
      const taskIds = new Set<string>();
      for (const node of workflow.nodes) {
        if (node.taskId) taskIds.add(node.taskId);
        for (const taskId of node.attemptTaskIds) taskIds.add(taskId);
      }
      for (const taskId of taskIds) {
        try {
          const result = await this.taskManager.deleteTask(taskId, {
            discardWorktree: options?.discardWorktrees === true,
          });
          removedTaskIds.push(result.taskId);
        } catch {
          // Task cascade is best-effort: tasks may already be deleted, active, or unknown.
        }
      }
    }

    this.workflows.delete(workflowId);
    this.notifyWorkflowWaiters(workflowId);
    await this.save();

    return {
      deleted: true,
      workflowId,
      removedTaskIds,
      worktreesDiscarded,
    };
  }

  private async cleanupWorkflowWorktrees(workflow: WorkflowRecord): Promise<void> {
    const timeoutMs = this.configStore.getSettings().worktreeDefaults?.gitTimeoutMs;
    const cleanedPaths = new Set<string>();
    for (const node of workflow.nodes) {
      if (!node.worktree || !nodeHasProtectedWorktree(node)) continue;
      const normalized = normalizePathForCompare(node.worktree.worktreePath);
      if (cleanedPaths.has(normalized)) continue;
      cleanedPaths.add(normalized);

      let discardedViaTask = false;
      if (node.taskId && this.taskManager.getTask(node.taskId)) {
        try {
          await this.taskManager.discardTask(node.taskId);
          discardedViaTask = true;
        } catch (error) {
          process.stderr.write(
            `[agent-commander] Failed to discard worktree for task ${node.taskId} while deleting workflow ${workflow.workflowId}: ${errorMessage(error)}\n`,
          );
        }
      }
      if (!discardedViaTask || existsSync(node.worktree.worktreePath)) {
        try {
          await removeWorktree(node.worktree, { timeoutMs });
        } catch (error) {
          process.stderr.write(
            `[agent-commander] Failed to remove worktree ${node.worktree.worktreePath} while deleting workflow ${workflow.workflowId}: ${errorMessage(error)}\n`,
          );
        }
      }
    }
    if (workflow.stagingWorktree) {
      try {
        await removeWorktree(workflow.stagingWorktree, { timeoutMs });
      } catch (error) {
        process.stderr.write(
          `[agent-commander] Failed to remove staging worktree ${workflow.stagingWorktree.worktreePath} while deleting workflow ${workflow.workflowId}: ${errorMessage(error)}\n`,
        );
      }
    }
  }

  private collectWorkflowTaskIds(workflow: WorkflowRecord): Set<string> {
    const ids = new Set<string>();
    for (const node of workflow.nodes) {
      if (node.taskId) ids.add(node.taskId);
      for (const taskId of node.attemptTaskIds) ids.add(taskId);
    }
    for (const task of this.taskManager.listTasks()) {
      if (task.workflowId === workflow.workflowId) ids.add(task.taskId);
    }
    return ids;
  }

  private async managePruneWorktrees(
    input: ManageWorkflowInput,
  ): Promise<ManageWorkflowResult> {
    let workflow: WorkflowRecord | undefined;
    if (input.workflowId) {
      workflow = this.workflows.get(input.workflowId);
      if (!workflow) throw new Error(`Unknown workflowId: ${input.workflowId}`);
    }

    const activePaths = new Set<string>(this.taskManager.listActiveWorktreePaths());
    const repoRoots = new Set<string>();
    for (const candidate of this.workflows.values()) {
      if (candidate.cwd) repoRoots.add(candidate.cwd);
      for (const node of candidate.nodes) {
        if (node.worktree?.repoRoot) repoRoots.add(node.worktree.repoRoot);
        if (!node.worktree) continue;
        const state = node.worktreeState;
        const protectedNode = state !== 'merged' && state !== 'discarded';
        if (protectedNode) activePaths.add(path.resolve(node.worktree.worktreePath));
      }
      if (candidate.stagingWorktree?.worktreePath) {
        activePaths.add(path.resolve(candidate.stagingWorktree.worktreePath));
        if (candidate.stagingWorktree.repoRoot) {
          repoRoots.add(candidate.stagingWorktree.repoRoot);
        }
      }
    }

    const dryRun = input.dryRun === true;
    const roots = [...repoRoots];
    let orphans: OrphanWorktreeEntry[] | undefined;
    let pruned: PruneOrphanWorktreesResult | undefined;
    if (dryRun) {
      orphans = await scanOrphanWorktrees(
        this.taskManager.worktreeBaseDir,
        activePaths,
        roots,
      );
    } else {
      pruned = await pruneOrphanWorktrees(
        this.taskManager.worktreeBaseDir,
        activePaths,
        roots,
      );
    }

    const resultWorkflow: WorkflowRecord = workflow
      ? structuredClone(workflow)
      : {
          workflowId: input.workflowId ?? 'workflow-prune',
          name: 'Worktree Prune',
          pattern: 'dag',
          cwd: process.cwd(),
          status: 'completed',
          onNodeError: 'continue_independent',
          nodes: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };

    return {
      ok: true,
      action: 'prune_worktrees',
      workflow: resultWorkflow,
      dryRun,
      ...(dryRun
        ? { orphans: orphans ?? [] }
        : {
            pruned: pruned as PruneOrphanWorktreesResult,
            removedDirs: (pruned as PruneOrphanWorktreesResult).removedDirs,
            removedBranches: (pruned as PruneOrphanWorktreesResult).removedBranches,
            errors: (pruned as PruneOrphanWorktreesResult).errors,
          }),
    };
  }

  private nodeHasActiveWorktreeOnDisk(node: WorkflowNode): boolean {
    if (!node.worktree?.worktreePath) return false;
    if (node.worktreeState !== undefined && node.worktreeState !== 'active') return false;
    return existsSync(node.worktree.worktreePath);
  }

  private selectDefaultMergeNodes(workflow: WorkflowRecord): WorkflowNode[] {
    const candidates = workflow.nodes.filter(
      (node) => node.status === 'completed' && this.nodeHasActiveWorktreeOnDisk(node),
    );
    if (workflow.pattern === 'best_of_n') {
      const winnerId = readMetaString(workflow.patternMeta, 'winnerNodeId');
      if (winnerId) {
        const winner = candidates.find((node) => node.nodeId === winnerId);
        return winner ? [winner] : [];
      }
    }
    if (candidates.length === 0) return [];
    const candidateIds = new Set(candidates.map((node) => node.nodeId));
    const byId = new Map(workflow.nodes.map((node) => [node.nodeId, node]));

    const transitiveDeps = (nodeId: string): Set<string> => {
      const result = new Set<string>();
      const stack = [...(byId.get(nodeId)?.dependsOn ?? [])];
      while (stack.length > 0) {
        const currentId = stack.pop();
        if (currentId === undefined || result.has(currentId)) continue;
        result.add(currentId);
        const dependency = byId.get(currentId);
        if (dependency) stack.push(...dependency.dependsOn);
      }
      return result;
    };

    const superseded = new Set<string>();
    for (const consumer of candidates) {
      if (consumer.workspaceMode !== 'inherit' && consumer.workspaceMode !== 'integrate') {
        continue;
      }
      for (const depId of transitiveDeps(consumer.nodeId)) {
        if (candidateIds.has(depId) && depId !== consumer.nodeId) {
          superseded.add(depId);
        }
      }
    }
    const leaves = candidates.filter((node) => !superseded.has(node.nodeId));
    const selected = leaves.length > 0 ? leaves : candidates;
    const selectedIds = new Set(selected.map((node) => node.nodeId));
    return topologicalSortNodes(workflow.nodes).filter((node) =>
      selectedIds.has(node.nodeId),
    );
  }

  private async mergeWorkflowInternal(
    input: MergeWorkflowInput,
  ): Promise<WorkflowMergeResult> {
    const workflow = this.workflows.get(input.workflowId);
    if (!workflow) throw new Error(`Unknown workflowId: ${input.workflowId}`);
    const dryRun = input.dryRun === true;

    let selectedNodes: WorkflowNode[];
    if (Array.isArray(input.nodeIds) && input.nodeIds.length > 0) {
      const byId = new Map(workflow.nodes.map((node) => [node.nodeId, node]));
      const unique: WorkflowNode[] = [];
      for (const nodeId of input.nodeIds) {
        const node = byId.get(nodeId);
        if (!node) {
          throw new Error(`Unknown nodeId "${nodeId}" in workflow ${workflow.workflowId}.`);
        }
        if (node.status !== 'completed') {
          throw new Error(
            `Node "${node.nodeId}" is not completed (status: ${node.status}); cannot merge.`,
          );
        }
        if (!this.nodeHasActiveWorktreeOnDisk(node)) {
          throw new Error(`Node "${node.nodeId}" has no active worktree to merge.`);
        }
        if (!unique.some((existing) => existing.nodeId === node.nodeId)) unique.push(node);
      }
      const selectedIds = new Set(unique.map((node) => node.nodeId));
      selectedNodes = topologicalSortNodes(workflow.nodes).filter((node) =>
        selectedIds.has(node.nodeId),
      );
    } else {
      selectedNodes = this.selectDefaultMergeNodes(workflow);
    }

    const nodeIds = selectedNodes.map((node) => node.nodeId);
    if (selectedNodes.length === 0) {
      workflow.lastConflictMatrix = {
        hasOverlap: false,
        hasConflict: false,
        overlaps: [],
        conflictFiles: [],
        checkedNodeIds: [],
      };
      workflow.updatedAt = Date.now();
      await this.save();
      return {
        ok: false,
        dryRun,
        merged: false,
        workflowId: workflow.workflowId,
        nodeIds: [],
        changedFiles: [],
        error: 'No completed nodes with active worktrees are available to merge.',
      };
    }

    let gitCtx;
    try {
      gitCtx = await detectGitContext(workflow.cwd);
    } catch (error) {
      gitCtx = { isGitRepo: false, reason: errorMessage(error) };
    }
    if (!gitCtx.isGitRepo || !gitCtx.repoRoot) {
      workflow.updatedAt = Date.now();
      await this.save();
      return {
        ok: false,
        dryRun,
        merged: false,
        workflowId: workflow.workflowId,
        nodeIds,
        changedFiles: [],
        error:
          gitCtx.reason ?? `Workflow cwd is not a git repository: ${workflow.cwd}`,
      };
    }

    const res = await atomicStagingMerge({
      repoRoot: gitCtx.repoRoot,
      workflowId: workflow.workflowId,
      branches: selectedNodes.map((node) => ({
        nodeId: node.nodeId,
        worktree: structuredClone(node.worktree as WorktreeInfo),
      })),
      worktreeBaseDir: this.taskManager.worktreeBaseDir,
      ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
      dryRun,
      ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}),
      ...(input.verifyTimeoutMs !== undefined
        ? { verifyTimeoutMs: input.verifyTimeoutMs }
        : {}),
      keepStagingOnConflict: input.keepStagingOnConflict ?? true,
    });

    workflow.lastConflictMatrix = structuredClone(res.conflictMatrix);
    if (!dryRun) {
      if (res.merged) {
        workflow.mergeState = 'merged';
        for (const node of selectedNodes) {
          node.worktreeState = 'merged';
        }
        delete workflow.stagingWorktree;
      } else if (res.conflict) {
        workflow.mergeState = 'conflict';
        if (res.stagingWorktree) {
          workflow.stagingWorktree = structuredClone(res.stagingWorktree);
        } else {
          delete workflow.stagingWorktree;
        }
      } else if (res.stagingWorktree) {
        workflow.stagingWorktree = structuredClone(res.stagingWorktree);
      } else {
        delete workflow.stagingWorktree;
      }
    }
    workflow.updatedAt = Date.now();
    await this.save();

    return {
      ok: res.ok,
      dryRun: res.dryRun,
      merged: res.merged,
      ...(res.conflict !== undefined ? { conflict: res.conflict } : {}),
      workflowId: workflow.workflowId,
      nodeIds,
      changedFiles: res.changedFiles,
      conflictMatrix: res.conflictMatrix,
      ...(res.verifyPassed !== undefined ? { verifyPassed: res.verifyPassed } : {}),
      ...(res.verifyExitCode !== undefined ? { verifyExitCode: res.verifyExitCode } : {}),
      ...(res.verifyOutput !== undefined ? { verifyOutput: res.verifyOutput } : {}),
      ...(res.stagingWorktree ? { stagingWorktree: res.stagingWorktree } : {}),
      ...(res.note ? { note: res.note } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  }
}
