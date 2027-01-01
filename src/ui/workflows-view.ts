import {
  HOST_MODELS,
  hostReasoningOptionsForModel,
  parseHostGeminiModel,
} from '../shared/host-models.js';
import type {
  AgentCapability,
  AgentConfig,
  AgentRuntimeInfo,
  CostInfo,
  DashboardState,
  FallbackTarget,
  ModelGovernanceConfig,
  ModelGovernancePolicy,
  ModelOption,
  PendingApproval,
  PermissionTier,
  SchedulingSnapshot,
  TaskArtifact,
  TaskRecord,
  TaskStatus,
  WorkflowNode,
  WorkflowNodeStatus,
  WorkflowPattern,
  WorkflowRecord,
  WorkflowStatus,
} from '../shared/types.js';
import { APP_VERSION } from '../shared/version.js';

const DAG_NODE_WIDTH = 196;
const DAG_NODE_HEIGHT = 68;
const DAG_COL_GAP = 58;
const DAG_ROW_GAP = 14;
const DAG_PADDING = 14;

const PATTERN_LABELS: Record<WorkflowPattern, string> = {
  dag: 'DAG',
  maker_checker: 'Maker-Checker',
  best_of_n: 'Best-of-N Arena',
  map_reduce: 'Map-Reduce',
};

const WORKFLOW_STATUS_LABELS: Record<WorkflowStatus, string> = {
  running: '运行中',
  waiting_approval: '待审批',
  waiting_gate: '等待门禁',
  paused: '已暂停',
  completed: '已完成',
  partial_failed: '部分失败',
  failed: '失败',
  cancelled: '已取消',
};

const NODE_STATUS_LABELS: Record<WorkflowNodeStatus, string> = {
  pending: '等待中',
  queued: '排队中',
  running: '运行中',
  waiting_approval: '待审批',
  waiting_gate: '待门禁',
  completed: '已完成',
  failed: '失败',
  skipped: '已跳过',
  cancelled: '已取消',
};

const QUEUE_REASON_LABELS: Record<NonNullable<TaskRecord['queueReason']>, string> = {
  global_limit: '全局并发上限',
  agent_limit: 'Agent 并发上限',
  rpm_backoff: 'RPM 退避',
  resource_busy: '桌面资源独占中',
};

const CAPABILITY_META: Record<
  AgentCapability,
  { label: string; badge: string; formLabel: string; className: string }
> = {
  'computer-use': {
    label: 'Computer Use',
    badge: '🖥 Computer Use',
    formLabel: 'Computer Use (桌面操作)',
    className: 'ac-badge ac-badge--cu',
  },
  vision: {
    label: 'Vision',
    badge: '👁 Vision',
    formLabel: 'Vision (视觉理解)',
    className: 'ac-badge ac-badge--info',
  },
  browser: {
    label: 'Browser',
    badge: '🌐 Browser',
    formLabel: 'Browser (网页自动化)',
    className: 'ac-badge',
  },
};

const ALL_CAPABILITIES: readonly AgentCapability[] = ['computer-use', 'vision', 'browser'];

export interface WorkflowsViewOptions {
  busyAction: boolean;
  selectedNode?: { workflowId: string; nodeId: string } | undefined;
  expandedWorkflowIds?: ReadonlySet<string>;
  collapsedWorkflowIds?: ReadonlySet<string>;
  confirmDeleteWorkflowId?: string | undefined;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateBlock(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... [truncated]`;
}

function visualTextUnits(char: string): number {
  return char.charCodeAt(0) > 0x2e7f ? 2 : 1;
}

function estimateVisualUnits(text: string): number {
  let units = 0;
  for (const ch of text) units += visualTextUnits(ch);
  return units;
}

function truncateVisual(text: string, maxUnits: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  let units = 0;
  let result = '';
  for (const ch of singleLine) {
    const width = visualTextUnits(ch);
    if (units + width > maxUnits - 1) {
      return `${result}…`;
    }
    result += ch;
    units += width;
  }
  return result;
}

function trimFixed(value: number, digits = 1): string {
  return value.toFixed(digits).replace(/\.?0+$/, '');
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${trimFixed(value / 1_000_000_000)}B`;
  if (abs >= 1_000_000) return `${trimFixed(value / 1_000_000)}M`;
  if (abs >= 1_000) return `${trimFixed(value / 1_000)}k`;
  return String(Math.round(value));
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '--';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function currencySymbol(currency: string): string {
  const upper = currency.trim().toUpperCase();
  if (upper === 'USD' || upper === 'US$') return '$';
  if (upper === 'CNY' || upper === 'RMB' || upper === '¥') return '¥';
  return `${currency.trim() || 'USD'} `;
}

function formatCostAmount(amount: number, currency: string, estimated?: boolean): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const abs = Math.abs(safe);
  let digits = 2;
  if (abs > 0 && abs < 0.0001) digits = 8;
  else if (abs < 0.01) digits = 6;
  else if (abs < 0.1) digits = 4;
  else if (abs < 1) digits = 3;
  let formatted = safe.toFixed(digits);
  if (digits > 2) {
    formatted = formatted.replace(/(\.\d{2}\d*?)0+$/, '$1');
  }
  return `${estimated ? '~' : ''}${currencySymbol(currency)}${formatted}`;
}

function formatCostText(cost: CostInfo | undefined): string {
  if (!cost) return '';
  return formatCostAmount(cost.amount, cost.currency, cost.estimated);
}

function workflowStatusBadgeClass(status: WorkflowStatus): string {
  switch (status) {
    case 'completed':
      return 'ac-badge ac-badge--ok';
    case 'running':
      return 'ac-badge ac-badge--info';
    case 'waiting_approval':
    case 'waiting_gate':
    case 'paused':
    case 'partial_failed':
      return 'ac-badge ac-badge--warn';
    case 'failed':
    case 'cancelled':
      return 'ac-badge ac-badge--danger';
    default:
      return 'ac-badge ac-badge--info';
  }
}

function nodeStatusBadgeClass(status: WorkflowNodeStatus): string {
  switch (status) {
    case 'completed':
      return 'ac-badge ac-badge--ok';
    case 'running':
    case 'queued':
      return 'ac-badge ac-badge--info';
    case 'waiting_approval':
    case 'waiting_gate':
    case 'skipped':
      return 'ac-badge ac-badge--warn';
    case 'failed':
    case 'cancelled':
      return 'ac-badge ac-badge--danger';
    case 'pending':
      return 'ac-badge';
    default:
      return 'ac-badge';
  }
}

function mergeStateLabel(mergeState: NonNullable<WorkflowRecord['mergeState']>): string {
  switch (mergeState) {
    case 'pending':
      return '待合并';
    case 'merged':
      return '已合并';
    case 'conflict':
      return '合并冲突';
    case 'discarded':
      return '已丢弃';
    default:
      return mergeState;
  }
}

function mergeStateBadgeClass(mergeState: NonNullable<WorkflowRecord['mergeState']>): string {
  switch (mergeState) {
    case 'merged':
      return 'ac-badge ac-badge--ok';
    case 'conflict':
      return 'ac-badge ac-badge--danger';
    case 'pending':
      return 'ac-badge ac-badge--info';
    case 'discarded':
      return 'ac-badge';
    default:
      return 'ac-badge';
  }
}

function gateReasonLabel(reason: string): string {
  if (reason === 'integration_conflict') return '集成冲突 (integration_conflict)';
  if (reason === 'max_rounds_reached') return '达到最大轮次 (max_rounds_reached)';
  return reason;
}

function isLiveWorkflowStatus(status: WorkflowStatus): boolean {
  return status === 'running' || status === 'waiting_approval' || status === 'waiting_gate';
}

function isActiveWorkflowStatus(status: WorkflowStatus): boolean {
  return (
    status === 'running' ||
    status === 'waiting_approval' ||
    status === 'waiting_gate' ||
    status === 'paused'
  );
}

const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);
const TERMINAL_WORKFLOW_STATUSES: ReadonlySet<WorkflowStatus> = new Set([
  'completed',
  'partial_failed',
  'failed',
  'cancelled',
]);

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

export function isTerminalWorkflowStatus(status: WorkflowStatus): boolean {
  return TERMINAL_WORKFLOW_STATUSES.has(status);
}

export function taskHasActiveWorktree(task: TaskRecord): boolean {
  return (
    Boolean(task.worktree) && (task.worktreeState === 'active' || task.worktreeState === 'conflict')
  );
}

function nodeHasActiveWorktree(node: WorkflowNode): boolean {
  return (
    Boolean(node.worktree) && (node.worktreeState === 'active' || node.worktreeState === 'conflict')
  );
}

export function workflowHasUnmergedWorktrees(workflow: WorkflowRecord): boolean {
  if (workflow.stagingWorktree) return true;
  return workflow.nodes.some(
    (node) =>
      Boolean(node.worktree) &&
      node.worktreeState !== 'merged' &&
      node.worktreeState !== 'discarded',
  );
}

export function isAttentionTask(task: TaskRecord): boolean {
  return (
    task.status === 'running' ||
    task.status === 'queued' ||
    task.status === 'waiting_approval' ||
    taskHasActiveWorktree(task)
  );
}

export function isAttentionWorkflow(workflow: WorkflowRecord): boolean {
  return (
    isActiveWorkflowStatus(workflow.status) ||
    workflow.nodes.some(nodeHasActiveWorktree) ||
    Boolean(workflow.stagingWorktree)
  );
}

function readMetaString(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = meta?.[key];
  return typeof value === 'string' ? value : undefined;
}

function readMetaStringArray(
  meta: Record<string, unknown> | undefined,
  key: string,
): string[] {
  const value = meta?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function agentModelShortLabel(node: WorkflowNode): string {
  const agent = node.agentId?.trim() || '默认路由';
  const model = node.model?.trim();
  return model ? `${agent}:${model}` : agent;
}

export function parseFallbackChainInput(raw: string): FallbackTarget[] {
  const targets: FallbackTarget[] = [];
  for (const segment of raw.split(',')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const colonIndex = trimmed.indexOf(':');
    if (colonIndex === -1) {
      targets.push({ agentId: trimmed });
      continue;
    }
    const agentId = trimmed.slice(0, colonIndex).trim();
    if (!agentId) continue;
    const model = trimmed.slice(colonIndex + 1).trim();
    targets.push({ agentId, ...(model ? { model } : {}) });
  }
  return targets;
}

export function formatFallbackChain(targets: FallbackTarget[] | undefined): string {
  if (!targets || targets.length === 0) return '';
  return targets
    .map((target) => (target.model ? `${target.agentId}:${target.model}` : target.agentId))
    .join(', ');
}

export function renderBatchApprovalBar(
  approvals: PendingApproval[],
  busyAction: boolean,
): string {
  if (approvals.length <= 1) return '';
  const count = approvals.length;
  return `
    <div class="ac-batch-approval-bar">
      <div class="ac-approval-head">
        <div>
          <strong>批量审批</strong>
          <span class="ac-muted" style="margin-left:6px;">${count} 项待审批请求</span>
        </div>
        <div class="ac-control-group">
          <button class="ac-btn ac-btn--success ac-btn--sm" data-action="resolve-approvals-batch" data-decision="allow" ${busyAction ? 'disabled' : ''}>全部允许 (${count})</button>
          <button class="ac-btn ac-btn--danger ac-btn--sm" data-action="resolve-approvals-batch" data-decision="deny" ${busyAction ? 'disabled' : ''}>全部拒绝 (${count})</button>
        </div>
      </div>
    </div>
  `;
}

export type BoardFilter = 'all' | 'active' | 'history';

export interface BoardToolbarOptions {
  filter: BoardFilter;
  activeCount: number;
  historyCount: number;
  totalCount: number;
  workflowTaskCount: number;
  showAllWorkflowTasks: boolean;
  scheduling?: SchedulingSnapshot;
  agents?: ReadonlyArray<{ id: string; name: string }>;
  busyAction: boolean;
  cleanupBarOpen: boolean;
}

export function renderBoardSchedulingChip(
  scheduling: SchedulingSnapshot | undefined,
  agents?: ReadonlyArray<{ id: string; name: string }>,
): string {
  if (!scheduling) return '';
  const limit = scheduling.maxConcurrentTasks;
  const activeResources = scheduling.activeResources ?? {};
  const desktopOwner = activeResources.desktop;
  const idle =
    scheduling.runningGlobal === 0 && scheduling.queuedCount === 0 && !desktopOwner;
  const rpmHint = `RPM 退避: ${scheduling.rpmBackoffEnabled ? '开' : '关'}`;
  if (idle) {
    return `<div class="ac-board-sched ac-board-sched--idle" title="${escapeHtml(rpmHint)}"><span class="ac-sched-idle-text">调度池 空闲 ${scheduling.runningGlobal}/${limit}</span></div>`;
  }

  const agentIds = new Set<string>([
    ...Object.keys(scheduling.runningByAgent),
    ...Object.keys(scheduling.queuedByAgent),
  ]);
  const agentPills = [...agentIds]
    .sort((a, b) => a.localeCompare(b))
    .map((agentId) => {
      const running = scheduling.runningByAgent[agentId] ?? 0;
      const queued = scheduling.queuedByAgent[agentId] ?? 0;
      if (running <= 0 && queued <= 0) return '';
      const name = agents?.find((agent) => agent.id === agentId)?.name ?? agentId;
      const agentLimit = scheduling.perAgentMaxConcurrency[agentId];
      const runningText = agentLimit !== undefined ? `运行 ${running}/${agentLimit}` : `运行 ${running}`;
      const queuedText = queued > 0 ? ` · 排队 ${queued}` : '';
      return `<span class="ac-sched-agent-pill" title="${escapeHtml(`Agent ${name} (${agentId})`)}"><span class="ac-mono">${escapeHtml(name)}</span> ${escapeHtml(`${runningText}${queuedText}`)}</span>`;
    })
    .filter(Boolean)
    .join('');

  return `
    <div class="ac-board-sched ac-board-sched--busy" title="${escapeHtml(rpmHint)}">
      <span class="ac-sched-run">运行 ${scheduling.runningGlobal}/${limit}</span>
      ${scheduling.queuedCount > 0 ? `<span class="ac-sched-queue">排队 ${scheduling.queuedCount}</span>` : ''}
      ${desktopOwner ? `<span class="ac-sched-resource-pill" title="${escapeHtml(`桌面键鼠互斥锁由 ${desktopOwner} 持有`)}">🖥 桌面独占 · ${escapeHtml(desktopOwner)}</span>` : ''}
      ${agentPills ? `<span class="ac-sched-agents">${agentPills}</span>` : ''}
    </div>
  `;
}

export function renderCleanupBar(busyAction: boolean): string {
  const disabled = busyAction ? 'disabled' : '';
  return `
    <div class="ac-cleanup-bar" aria-label="历史清理与维护">
      <span class="ac-cleanup-hint">清理已结束的工作流与任务记录；含未合并 Worktree 的条目会自动跳过。</span>
      <div class="ac-control-group">
        <button class="ac-btn ac-btn--sm" data-action="clear-history" data-scope="all" ${disabled}>清理已结束历史</button>
        <button class="ac-btn ac-btn--sm" data-action="clear-history" data-scope="failed" ${disabled}>仅清理失败/取消</button>
        <button class="ac-btn ac-btn--sm" data-action="prune-orphan-worktrees" ${disabled}>清理孤儿 Worktree</button>
        <button class="ac-btn ac-btn--sm" data-action="toggle-cleanup-bar" ${disabled}>收起</button>
      </div>
    </div>
  `;
}

export function renderBoardToolbar(options: BoardToolbarOptions): string {
  const disabled = options.busyAction ? 'disabled' : '';
  const filterButton = (value: BoardFilter, label: string, count: number): string =>
    `<button class="ac-seg-btn ${options.filter === value ? 'is-active' : ''}" data-action="set-board-filter" data-filter="${value}" ${disabled}>${label}<span class="ac-seg-count">${count}</span></button>`;
  const childToggle =
    options.workflowTaskCount > 0
      ? `<button class="ac-chip-toggle ${options.showAllWorkflowTasks ? 'is-active' : ''}" data-action="toggle-workflow-tasks" aria-pressed="${options.showAllWorkflowTasks ? 'true' : 'false'}" title="显示或隐藏工作流节点派生的子任务" ${disabled}>含子任务 (${options.workflowTaskCount})</button>`
      : '';
  return `
    <div class="ac-board-toolbar">
      <div class="ac-segmented ac-board-filter" role="group" aria-label="看板筛选">
        ${filterButton('all', '全部', options.totalCount)}
        ${filterButton('active', '活跃', options.activeCount)}
        ${filterButton('history', '历史', options.historyCount)}
      </div>
      ${renderBoardSchedulingChip(options.scheduling, options.agents)}
      <div class="ac-board-actions">
        ${childToggle}
        <button class="ac-btn ac-btn--sm ac-board-cleanup-toggle ${options.cleanupBarOpen ? 'is-active' : ''}" data-action="toggle-cleanup-bar" aria-expanded="${options.cleanupBarOpen ? 'true' : 'false'}" ${disabled}>清理</button>
      </div>
    </div>
    ${options.cleanupBarOpen ? renderCleanupBar(options.busyAction) : ''}
  `;
}

interface DagLayerInfo {
  layers: Map<string, number>;
  maxLayer: number;
}

function computeWorkflowLayers(nodes: WorkflowNode[]): DagLayerInfo {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const layers = new Map<string, number>();
  const visiting = new Set<string>();

  const resolveLayer = (nodeId: string): number => {
    const cached = layers.get(nodeId);
    if (cached !== undefined) return cached;
    const node = byId.get(nodeId);
    if (!node) return 0;
    if (visiting.has(nodeId)) return 0;
    visiting.add(nodeId);
    let layer = 0;
    for (const depId of node.dependsOn) {
      if (!byId.has(depId)) continue;
      layer = Math.max(layer, resolveLayer(depId) + 1);
    }
    visiting.delete(nodeId);
    layers.set(nodeId, layer);
    return layer;
  };

  let maxLayer = 0;
  for (const node of nodes) {
    const layer = resolveLayer(node.nodeId);
    if (layer > maxLayer) maxLayer = layer;
  }
  return { layers, maxLayer };
}

interface DagNodeLayout {
  node: WorkflowNode;
  x: number;
  y: number;
  layer: number;
}

interface DagPill {
  label: string;
  className: string;
}

function renderDagNodeSvg(
  workflowId: string,
  layout: DagNodeLayout,
  selected: boolean,
  task: TaskRecord | undefined,
): string {
  const { node, x, y } = layout;
  const title = truncateVisual(node.title?.trim() || node.nodeId, 25);
  const subtitleParts: string[] = [];
  if (node.kind === 'gate') subtitleParts.push('门禁');
  subtitleParts.push(agentModelShortLabel(node));
  const subtitle = truncateVisual(subtitleParts.join(' · '), 28);

  const pills: DagPill[] = [
    {
      label: node.workspaceMode,
      className: `ac-dag-pill ac-dag-pill--${escapeHtml(node.workspaceMode)}`,
    },
  ];
  const attempts = node.attemptTaskIds.length;
  if (attempts > 1) {
    pills.push({ label: `#${attempts}`, className: 'ac-dag-pill ac-dag-pill--warn' });
  }
  const fallbackCount = task?.fallbackHistory?.length ?? 0;
  if (fallbackCount > 0) {
    pills.push({ label: 'FB', className: 'ac-dag-pill ac-dag-pill--warn' });
  }
  if (node.status === 'queued') {
    const queuePosition = task?.queuePosition;
    pills.push({
      label: queuePosition !== undefined ? `排队#${queuePosition}` : '排队',
      className: 'ac-dag-pill ac-dag-pill--queue',
    });
  }
  if (node.status === 'waiting_gate' && node.gateReason === 'integration_conflict') {
    pills.push({ label: '冲突', className: 'ac-dag-pill ac-dag-pill--danger' });
  }

  const pillY = y + DAG_NODE_HEIGHT - 20;
  const pillHeight = 14;
  let cursorX = x + 10;
  const pillMarkup: string[] = [];
  for (const pill of pills) {
    const width = Math.max(24, Math.ceil(estimateVisualUnits(pill.label) * 5.6) + 10);
    if (cursorX + width > x + DAG_NODE_WIDTH - 8) break;
    pillMarkup.push(
      `<rect class="${pill.className}" x="${cursorX}" y="${pillY}" width="${width}" height="${pillHeight}" rx="4" /><text class="ac-dag-pill-text" x="${cursorX + width / 2}" y="${pillY + 10}" text-anchor="middle">${escapeHtml(pill.label)}</text>`,
    );
    cursorX += width + 4;
  }

  const statusLabel = NODE_STATUS_LABELS[node.status];
  const displayLabel = node.title?.trim()
    ? `${node.title.trim()} (${node.nodeId})`
    : node.nodeId;
  const ariaLabel = `${displayLabel} (${statusLabel})`;

  return `
    <g class="ac-dag-node ac-dag-node--${escapeHtml(node.status)}${selected ? ' is-selected' : ''}" data-action="select-wf-node" data-wf-id="${escapeHtml(workflowId)}" data-node-id="${escapeHtml(node.nodeId)}" tabindex="0" role="button" aria-label="${escapeHtml(ariaLabel)}">
      <title>${escapeHtml(`${displayLabel} [${statusLabel}] ${agentModelShortLabel(node)}`)}</title>
      <rect class="ac-dag-rect" x="${x}" y="${y}" width="${DAG_NODE_WIDTH}" height="${DAG_NODE_HEIGHT}" rx="9" />
      <circle class="ac-dag-dot ac-dag-dot--${escapeHtml(node.status)}" cx="${x + 16}" cy="${y + 17}" r="4.5" />
      <text class="ac-dag-title" x="${x + 27}" y="${y + 21}">${escapeHtml(title)}</text>
      <text class="ac-dag-sub" x="${x + 11}" y="${y + 37}">${escapeHtml(subtitle)}</text>
      ${pillMarkup.join('')}
    </g>
  `;
}

export function renderWorkflowDagSvg(
  workflow: WorkflowRecord,
  selectedNodeId?: string,
  taskById?: ReadonlyMap<string, TaskRecord>,
): string {
  const nodes = workflow.nodes;
  if (nodes.length === 0) {
    return `<div class="ac-empty">该工作流暂无节点。</div>`;
  }

  const { layers, maxLayer } = computeWorkflowLayers(nodes);
  const columns: WorkflowNode[][] = Array.from({ length: maxLayer + 1 }, (): WorkflowNode[] => []);
  for (const node of nodes) {
    const layer = layers.get(node.nodeId) ?? 0;
    const column = columns[layer];
    if (column) column.push(node);
  }

  const maxRows = Math.max(1, ...columns.map((column) => column.length));
  const svgWidth = DAG_PADDING * 2 + (maxLayer + 1) * DAG_NODE_WIDTH + maxLayer * DAG_COL_GAP;
  const svgHeight = DAG_PADDING * 2 + maxRows * DAG_NODE_HEIGHT + (maxRows - 1) * DAG_ROW_GAP;

  const layoutById = new Map<string, DagNodeLayout>();
  columns.forEach((column, layer) => {
    const offsetY =
      DAG_PADDING + ((maxRows - column.length) * (DAG_NODE_HEIGHT + DAG_ROW_GAP)) / 2;
    column.forEach((node, rowIndex) => {
      const x = DAG_PADDING + layer * (DAG_NODE_WIDTH + DAG_COL_GAP);
      const y = offsetY + rowIndex * (DAG_NODE_HEIGHT + DAG_ROW_GAP);
      layoutById.set(node.nodeId, { node, x, y, layer });
    });
  });

  const markerId = `ac-dag-arrow-${workflow.workflowId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const edgePaths: string[] = [];
  for (const node of nodes) {
    const target = layoutById.get(node.nodeId);
    if (!target) continue;
    for (const depId of node.dependsOn) {
      const dep = layoutById.get(depId);
      if (!dep) continue;
      const x1 = dep.x + DAG_NODE_WIDTH;
      const y1 = dep.y + DAG_NODE_HEIGHT / 2;
      const x2 = target.x - 2;
      const y2 = target.y + DAG_NODE_HEIGHT / 2;
      const curve = Math.max(18, Math.abs(x2 - x1) * 0.45);
      const pathData = `M ${x1} ${y1} C ${x1 + curve} ${y1}, ${x2 - curve} ${y2}, ${x2} ${y2}`;
      const active = dep.node.status === 'completed' && target.node.status !== 'pending';
      edgePaths.push(
        `<path class="ac-dag-edge${active ? ' ac-dag-edge--active' : ''}" d="${pathData}" marker-end="url(#${escapeHtml(markerId)})" />`,
      );
    }
  }

  const nodeMarkup = nodes
    .map((node) => {
      const layout = layoutById.get(node.nodeId);
      if (!layout) return '';
      const taskId = node.taskId;
      const task = taskId && taskById ? taskById.get(taskId) : undefined;
      return renderDagNodeSvg(
        workflow.workflowId,
        layout,
        selectedNodeId === node.nodeId,
        task,
      );
    })
    .join('');

  const svgLabel = `工作流 ${workflow.name || workflow.workflowId} DAG 拓扑`;

  return `
    <div class="ac-dag-wrap" data-preserve-scroll="dag:${escapeHtml(workflow.workflowId)}">
      <svg class="ac-dag-svg" width="${svgWidth}" height="${svgHeight}" viewBox="0 0 ${svgWidth} ${svgHeight}" role="img" aria-label="${escapeHtml(svgLabel)}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker id="${escapeHtml(markerId)}" markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse">
            <path class="ac-dag-arrow-path" d="M 0 0 L 8 4 L 0 8 z" />
          </marker>
        </defs>
        <g class="ac-dag-edges">${edgePaths.join('')}</g>
        <g class="ac-dag-nodes">${nodeMarkup}</g>
      </svg>
    </div>
  `;
}

function renderNodeDetailDrawer(
  workflow: WorkflowRecord,
  node: WorkflowNode,
  task: TaskRecord | undefined,
  now: number,
  busyAction: boolean,
): string {
  const title = node.title?.trim() || node.nodeId;
  const workflowId = escapeHtml(workflow.workflowId);
  const nodeId = escapeHtml(node.nodeId);
  const attempts = node.attemptTaskIds.length;
  const hasWorktree = Boolean(node.taskId) && Boolean(node.worktree || task?.worktree);
  const durationMs =
    node.startedAt !== undefined
      ? Math.max(0, (node.completedAt ?? now) - node.startedAt)
      : undefined;
  const promptPreview = node.promptTemplate ?? '';
  const outputPreview = node.outputText ?? '';
  const verifyOutput = node.verifyOutput ?? '';
  const verifyVisible = node.verifyExitCode !== undefined || verifyOutput.trim().length > 0;
  const verifyBadgeClass =
    node.verifyExitCode === 0
      ? 'ac-badge ac-badge--ok'
      : node.verifyExitCode !== undefined
        ? 'ac-badge ac-badge--danger'
        : 'ac-badge';
  const verifyLabel =
    node.verifyExitCode === 0
      ? '验证通过'
      : node.verifyExitCode !== undefined
        ? '验证失败'
        : '验证输出';
  const conflictFiles = node.conflictFiles ?? [];

  const actionButtons: string[] = [];
  if (hasWorktree && node.taskId) {
    actionButtons.push(
      `<button class="ac-btn ac-btn--sm" data-action="view-diff" data-id="${escapeHtml(node.taskId)}" ${busyAction ? 'disabled' : ''}>查看 Diff</button>`,
    );
  }
  if (node.status === 'failed' || node.status === 'skipped' || node.status === 'cancelled') {
    actionButtons.push(
      `<button class="ac-btn ac-btn--primary ac-btn--sm" data-action="wf-retry-node" data-wf-id="${workflowId}" data-node-id="${nodeId}" ${busyAction ? 'disabled' : ''}>重试节点</button>`,
    );
  }
  if (node.status === 'waiting_gate') {
    actionButtons.push(
      `<button class="ac-btn ac-btn--success ac-btn--sm" data-action="wf-approve-gate" data-decision="approve" data-wf-id="${workflowId}" data-node-id="${nodeId}" ${busyAction ? 'disabled' : ''}>批准门禁</button>`,
      `<button class="ac-btn ac-btn--danger ac-btn--sm" data-action="wf-approve-gate" data-decision="reject" data-wf-id="${workflowId}" data-node-id="${nodeId}" ${busyAction ? 'disabled' : ''}>拒绝门禁</button>`,
    );
  }

  return `
    <div class="ac-node-detail" data-wf-id="${workflowId}" data-node-id="${nodeId}">
      <div class="ac-card-row">
        <div>
          <span class="${nodeStatusBadgeClass(node.status)}">${escapeHtml(NODE_STATUS_LABELS[node.status])}</span>
          <strong class="ac-card-title" style="margin-left:6px;">${escapeHtml(title)}</strong>
          <span class="ac-muted ac-mono" style="margin-left:6px;">${nodeId}</span>
          ${node.kind === 'gate' ? '<span class="ac-badge ac-badge--warn" style="margin-left:4px;">门禁</span>' : ''}
          ${task?.hostHandoff?.state === 'pending' ? '<span class="ac-badge ac-badge--warn" style="margin-left:4px;" title="Host 交接等待指挥官调用内置子代理执行">等待指挥官执行</span>' : ''}
          ${attempts > 1 ? `<span class="ac-badge ac-badge--warn" style="margin-left:4px;">#${attempts}</span>` : ''}
          ${(task?.fallbackHistory?.length ?? 0) > 0 ? '<span class="ac-badge ac-badge--warn" style="margin-left:4px;">FB</span>' : ''}
        </div>
        <button class="ac-btn ac-btn--sm" data-action="select-wf-node" data-wf-id="${workflowId}" data-node-id="${nodeId}">收起</button>
      </div>
      <div class="ac-muted ac-mono">
        Agent: ${escapeHtml(node.agentId ?? '默认')}${node.model ? ` · 模型: ${escapeHtml(node.model)}` : ''}${node.reasoningEffort ? ` · 推理: ${escapeHtml(node.reasoningEffort)}` : ''} · 工作区: ${escapeHtml(node.workspaceMode)}${attempts > 0 ? ` · 尝试次数: ${attempts}` : ''}${durationMs !== undefined ? ` · 耗时: ${escapeHtml(formatDuration(durationMs))}` : ''}
      </div>
      ${
        task?.hostHandoff?.state === 'pending'
          ? `<div class="ac-muted ac-mono">Host 交接 ${escapeHtml(task.hostHandoff.handoffId)} · 建议子代理: ${escapeHtml(task.hostHandoff.suggestedSubagent)} · cwd: ${escapeHtml(task.hostHandoff.cwd)}</div>`
          : ''
      }
      ${
        node.gatePrompt || node.gateReason || node.gateDecision
          ? `<div class="ac-node-detail-block">
              <div class="ac-label">门禁信息</div>
              ${node.gateReason ? `<div class="ac-muted">原因: ${escapeHtml(gateReasonLabel(node.gateReason))}</div>` : ''}
              ${node.gatePrompt ? `<pre class="ac-pre">${escapeHtml(truncateBlock(node.gatePrompt, 1200))}</pre>` : ''}
              ${
                node.gateDecision
                  ? `<div class="ac-muted">决策: ${node.gateDecision.action === 'approve' ? '批准' : '拒绝'}${node.gateDecision.note ? ` · ${escapeHtml(node.gateDecision.note)}` : ''}</div>`
                  : ''
              }
            </div>`
          : ''
      }
      <div class="ac-node-detail-block">
        <div class="ac-label">Prompt 预览</div>
        ${
          promptPreview.trim().length > 0
            ? `<pre class="ac-pre">${escapeHtml(truncateBlock(promptPreview, 1600))}</pre>`
            : '<div class="ac-muted">(无 Prompt 模板)</div>'
        }
      </div>
      <div class="ac-node-detail-block">
        <div class="ac-label">输出预览</div>
        ${
          outputPreview.trim().length > 0
            ? `<pre class="ac-pre">${escapeHtml(truncateBlock(outputPreview, 2400))}</pre>`
            : '<div class="ac-muted">(暂无输出)</div>'
        }
      </div>
      ${
        verifyVisible
          ? `<div class="ac-node-detail-block">
              <div class="ac-label">验证结果 <span class="${verifyBadgeClass}" style="margin-left:4px;">${escapeHtml(verifyLabel)}</span></div>
              ${node.verifyExitCode !== undefined ? `<div class="ac-muted ac-mono">verifyExitCode: ${node.verifyExitCode}</div>` : ''}
              ${verifyOutput.trim().length > 0 ? `<pre class="ac-pre">${escapeHtml(truncateBlock(verifyOutput, 2400))}</pre>` : ''}
            </div>`
          : ''
      }
      ${
        node.error
          ? `<div class="ac-node-detail-block">
              <div class="ac-label">错误信息</div>
              <pre class="ac-pre" style="color:var(--ac-danger);">${escapeHtml(node.error)}</pre>
            </div>`
          : ''
      }
      ${
        conflictFiles.length > 0
          ? `<div class="ac-node-detail-block">
              <div class="ac-label">冲突文件 (${conflictFiles.length})</div>
              <div class="ac-files">${conflictFiles.map((file) => `<span class="ac-file-chip ac-file-chip--danger">${escapeHtml(file)}</span>`).join('')}</div>
            </div>`
          : ''
      }
      ${actionButtons.length > 0 ? `<div class="ac-control-group">${actionButtons.join('')}</div>` : ''}
    </div>
  `;
}

function getBestOfNCandidateNodes(workflow: WorkflowRecord): WorkflowNode[] {
  const candidateIds = readMetaStringArray(workflow.patternMeta, 'candidateNodeIds');
  if (candidateIds.length > 0) {
    const byId = new Map(workflow.nodes.map((node) => [node.nodeId, node]));
    const candidates: WorkflowNode[] = [];
    for (const candidateId of candidateIds) {
      const node = byId.get(candidateId);
      if (node) candidates.push(node);
    }
    if (candidates.length > 0) return candidates;
  }
  return workflow.nodes.filter(
    (node) => node.kind === 'task' && node.nodeId !== 'judge' && node.nodeId !== 'arena_decision',
  );
}

function renderArenaCard(
  workflow: WorkflowRecord,
  node: WorkflowNode,
  task: TaskRecord | undefined,
  winnerNodeId: string | undefined,
  now: number,
  busyAction: boolean,
): string {
  const workflowId = escapeHtml(workflow.workflowId);
  const nodeId = escapeHtml(node.nodeId);
  const isWinner = winnerNodeId === node.nodeId;
  const taskUsage = task?.usage;
  const totalTokens = taskUsage?.totalTokens ?? taskUsage?.used;
  const tokenText = totalTokens !== undefined ? `${formatCompactNumber(totalTokens)} tok` : '--';
  const costText = formatCostText(taskUsage?.cost);
  const usageSummary = costText ? `${tokenText} · ${costText}` : tokenText;
  const changedCount =
    node.diffSummary?.changedFiles.length ?? task?.diffSummary?.changedFiles.length ?? 0;
  const durationText =
    node.startedAt !== undefined
      ? formatDuration(Math.max(0, (node.completedAt ?? now) - node.startedAt))
      : '--';
  const verifyBadge =
    node.verifyExitCode === undefined
      ? ''
      : node.verifyExitCode === 0
        ? '<span class="ac-badge ac-badge--ok">测试通过</span>'
        : '<span class="ac-badge ac-badge--danger">测试失败</span>';
  const canSelectWinner =
    node.status === 'completed' && !busyAction && winnerNodeId === undefined;
  const selectDisabledReason =
    winnerNodeId !== undefined
      ? '已选定其他胜出方案'
      : node.status !== 'completed'
        ? '节点完成后可选为胜出'
        : '';

  const diffButton = node.taskId
    ? `<button class="ac-btn ac-btn--sm" data-action="view-diff" data-id="${escapeHtml(node.taskId)}" ${busyAction ? 'disabled' : ''}>查看 Diff</button>`
    : '';

  return `
    <div class="ac-arena-card${isWinner ? ' is-winner' : ''}" data-wf-id="${workflowId}" data-node-id="${nodeId}">
      <div class="ac-card-row">
        <div>
          <strong>${escapeHtml(node.title?.trim() || node.nodeId)}</strong>
          <span class="ac-muted ac-mono" style="margin-left:4px;">${nodeId}</span>
        </div>
        <span class="${nodeStatusBadgeClass(node.status)}">${escapeHtml(NODE_STATUS_LABELS[node.status])}</span>
      </div>
      <div class="ac-metrics-bar">
        <span class="ac-metric-pill">${escapeHtml(agentModelShortLabel(node))}</span>
        <span class="ac-metric-pill">变更文件: ${changedCount}</span>
        <span class="ac-metric-pill">耗时: ${escapeHtml(durationText)}</span>
        <span class="ac-metric-pill">Token/费用: ${escapeHtml(usageSummary)}</span>
        ${verifyBadge}
      </div>
      <div class="ac-control-group">
        ${diffButton}
        ${
          isWinner
            ? '<span class="ac-badge ac-badge--ok">已胜出 🏆</span>'
            : `<button class="ac-btn ac-btn--primary ac-btn--sm" data-action="wf-select-winner" data-wf-id="${workflowId}" data-node-id="${nodeId}" ${canSelectWinner ? '' : 'disabled'}${selectDisabledReason ? ` title="${escapeHtml(selectDisabledReason)}"` : ''}>设为胜出并合并</button>`
        }
      </div>
    </div>
  `;
}

function renderArenaView(
  workflow: WorkflowRecord,
  taskById: ReadonlyMap<string, TaskRecord>,
  now: number,
  busyAction: boolean,
): string {
  const candidates = getBestOfNCandidateNodes(workflow);
  if (candidates.length === 0) return '';
  const winnerNodeId = readMetaString(workflow.patternMeta, 'winnerNodeId');
  const cards = candidates
    .map((node) => {
      const taskId = node.taskId;
      const task = taskId ? taskById.get(taskId) : undefined;
      return renderArenaCard(workflow, node, task, winnerNodeId, now, busyAction);
    })
    .join('');
  return `
    <div class="ac-arena">
      <div class="ac-card-row">
        <strong>Arena 候选对比</strong>
        <span class="ac-muted">${candidates.length} 个候选 · 选定胜出后将丢弃其余候选并自动合并胜出分支</span>
      </div>
      <div class="ac-arena-grid">${cards}</div>
    </div>
  `;
}

function renderConflictMatrix(workflow: WorkflowRecord): string {
  const matrix = workflow.lastConflictMatrix;
  if (!matrix) return '';
  const conflictFiles = matrix.conflictFiles ?? [];
  const overlaps = matrix.overlaps ?? [];
  const conflictSet = new Set(conflictFiles);
  const hasConflict = matrix.hasConflict || conflictFiles.length > 0;
  const mergeState = workflow.mergeState;

  return `
    <div class="ac-conflict-box ${hasConflict ? 'ac-conflict-box--danger' : 'ac-conflict-box--ok'}">
      <div class="ac-card-row">
        <div>
          <span class="ac-badge ${hasConflict ? 'ac-badge--danger' : 'ac-badge--ok'}">${hasConflict ? `发现冲突 (${conflictFiles.length} 个文件)` : '无冲突，可原子合并'}</span>
          ${overlaps.length > 0 ? `<span class="ac-badge ac-badge--warn" style="margin-left:4px;">重叠修改 ${overlaps.length} 处</span>` : ''}
          ${(matrix.checkedNodeIds ?? []).length > 0 ? `<span class="ac-muted" style="margin-left:6px;">已检查节点: ${escapeHtml((matrix.checkedNodeIds ?? []).join(', '))}</span>` : ''}
        </div>
        ${mergeState ? `<span class="${mergeStateBadgeClass(mergeState)}">合并状态: ${escapeHtml(mergeStateLabel(mergeState))}</span>` : ''}
      </div>
      ${
        conflictFiles.length > 0
          ? `<div class="ac-conflict-files">${conflictFiles.map((file) => `<span class="ac-file-chip ac-file-chip--danger">${escapeHtml(file)}</span>`).join('')}</div>`
          : ''
      }
      ${
        overlaps.length > 0
          ? `<div class="ac-conflict-overlaps">${overlaps
              .map(
                (overlap) =>
                  `<div class="ac-mono"><span class="${conflictSet.has(overlap.file) ? 'ac-conflict-path' : ''}">${escapeHtml(overlap.file)}</span>: ${escapeHtml(overlap.nodeIds.join(', '))}</div>`,
              )
              .join('')}</div>`
          : ''
      }
      ${matrix.error ? `<div class="ac-muted" style="color:var(--ac-danger);">${escapeHtml(matrix.error)}</div>` : ''}
    </div>
  `;
}

function renderWorkflowActionBar(workflow: WorkflowRecord, busyAction: boolean): string {
  const workflowId = escapeHtml(workflow.workflowId);
  const disabled = busyAction ? 'disabled' : '';
  const buttons: string[] = [];
  const status = workflow.status;

  if (status === 'running') {
    buttons.push(
      `<button class="ac-btn ac-btn--sm" data-action="wf-pause" data-wf-id="${workflowId}" ${disabled}>暂停</button>`,
    );
  }
  if (status === 'paused') {
    buttons.push(
      `<button class="ac-btn ac-btn--primary ac-btn--sm" data-action="wf-resume" data-wf-id="${workflowId}" ${disabled}>断点续跑</button>`,
    );
  }
  if (isActiveWorkflowStatus(status)) {
    buttons.push(
      `<button class="ac-btn ac-btn--danger ac-btn--sm" data-action="wf-cancel" data-wf-id="${workflowId}" ${disabled}>取消</button>`,
    );
  }

  const hasCompletedWorktreeNodes = workflow.nodes.some(
    (node) =>
      node.status === 'completed' &&
      Boolean(node.worktree) &&
      node.worktreeState !== 'merged' &&
      node.worktreeState !== 'discarded',
  );
  if (hasCompletedWorktreeNodes && workflow.mergeState !== 'merged') {
    buttons.push(
      `<button class="ac-btn ac-btn--sm" data-action="wf-dry-run-merge" data-wf-id="${workflowId}" ${disabled}>预检冲突</button>`,
      `<button class="ac-btn ac-btn--primary ac-btn--sm" data-action="wf-merge" data-wf-id="${workflowId}" ${disabled}>原子集成合并</button>`,
    );
  }

  const hasIntegrationConflict =
    workflow.mergeState === 'conflict' ||
    workflow.nodes.some((node) => node.gateReason === 'integration_conflict');
  if (hasIntegrationConflict) {
    buttons.push(
      `<button class="ac-btn ac-btn--sm" data-action="wf-spawn-conflict-resolver" data-wf-id="${workflowId}" ${disabled}>派发冲突消解</button>`,
    );
  }

  if (buttons.length === 0) return '';
  return `<div class="ac-wf-actions ac-control-group">${buttons.join('')}</div>`;
}

function renderConflictAndMergeBar(workflow: WorkflowRecord, busyAction: boolean): string {
  const matrixHtml = renderConflictMatrix(workflow);
  const actionHtml = renderWorkflowActionBar(workflow, busyAction);
  if (!matrixHtml && !actionHtml) return '';
  return `<div class="ac-wf-merge-bar">${matrixHtml}${actionHtml}</div>`;
}

function renderWorkflowDeleteButton(
  workflow: WorkflowRecord,
  options: WorkflowsViewOptions,
): string {
  if (!isTerminalWorkflowStatus(workflow.status)) return '';
  const workflowId = escapeHtml(workflow.workflowId);
  const disabled = options.busyAction ? 'disabled' : '';
  return `<button class="ac-btn ac-btn--sm ac-btn--ghost-danger ac-wf-delete" data-action="delete-workflow" data-wf-id="${workflowId}" ${disabled}>删除</button>`;
}

function renderWorkflowDeleteConfirm(
  workflow: WorkflowRecord,
  options: WorkflowsViewOptions,
): string {
  if (!isTerminalWorkflowStatus(workflow.status)) return '';
  if (options.confirmDeleteWorkflowId !== workflow.workflowId) return '';
  const workflowId = escapeHtml(workflow.workflowId);
  const disabled = options.busyAction ? 'disabled' : '';
  return `
    <div class="ac-inline-confirm">
      <span class="ac-muted">该工作流含有未合并的 Worktree，删除将同时丢弃节点 Worktree 与子任务。</span>
      <button class="ac-btn ac-btn--danger ac-btn--sm" data-action="confirm-delete-workflow" data-wf-id="${workflowId}" ${disabled}>删除并丢弃 Worktree</button>
      <button class="ac-btn ac-btn--sm" data-action="cancel-delete-confirm" ${disabled}>取消</button>
    </div>
  `;
}

function renderWorkflowCard(
  workflow: WorkflowRecord,
  taskById: ReadonlyMap<string, TaskRecord>,
  now: number,
  options: WorkflowsViewOptions,
): string {
  const workflowId = escapeHtml(workflow.workflowId);
  const attention = isAttentionWorkflow(workflow);
  const expanded = attention
    ? !options.collapsedWorkflowIds?.has(workflow.workflowId)
    : Boolean(options.expandedWorkflowIds?.has(workflow.workflowId));
  const totalNodes = workflow.nodes.length;
  const completedNodes = workflow.nodes.filter((node) => node.status === 'completed').length;
  const liveWorkflow = isLiveWorkflowStatus(workflow.status);
  const elapsedEnd = workflow.completedAt ?? (liveWorkflow ? now : workflow.updatedAt);
  const elapsedMs = Math.max(0, elapsedEnd - workflow.createdAt);
  const elapsedHtml =
    liveWorkflow && workflow.completedAt === undefined
      ? `<span data-elapsed-start="${workflow.createdAt}">${escapeHtml(formatDuration(elapsedMs))}</span>`
      : escapeHtml(formatDuration(elapsedMs));
  const selectedNodeId =
    options.selectedNode !== undefined &&
    options.selectedNode.workflowId === workflow.workflowId
      ? options.selectedNode.nodeId
      : undefined;
  const selectedNode = selectedNodeId
    ? workflow.nodes.find((node) => node.nodeId === selectedNodeId)
    : undefined;
  const selectedTaskId = selectedNode?.taskId;
  const selectedTask = selectedTaskId ? taskById.get(selectedTaskId) : undefined;
  const patternLabel = PATTERN_LABELS[workflow.pattern];
  const statusLabel = WORKFLOW_STATUS_LABELS[workflow.status];
  const budgetWarning = workflow.budgetExceededReason
    ? `<span class="ac-badge ac-badge--warn" title="${escapeHtml(workflow.budgetExceededReason)}">预算超限: ${escapeHtml(truncateVisual(workflow.budgetExceededReason, 30))}</span>`
    : '';
  const chevron = expanded ? '▾' : '▸';
  const summaryRow = `
    <div class="ac-wf-summary-row">
      <button class="ac-wf-summary" type="button" data-action="toggle-wf-expand" data-wf-id="${workflowId}" aria-expanded="${expanded ? 'true' : 'false'}" title="${expanded ? '点击折叠工作流' : '点击展开工作流'}">
        <span class="ac-chevron" aria-hidden="true">${chevron}</span>
        <span class="ac-badge ac-badge--info">${escapeHtml(patternLabel)}</span>
        <span class="${workflowStatusBadgeClass(workflow.status)}">${escapeHtml(statusLabel)}</span>
        <strong class="ac-card-title ac-wf-name">${escapeHtml(workflow.name || workflow.workflowId)}</strong>
        ${expanded ? `<span class="ac-muted ac-mono ac-wf-id">${workflowId}</span>` : ''}
        ${budgetWarning}
        <span class="ac-wf-summary-meta ac-muted ac-mono">节点 ${completedNodes}/${totalNodes} · ${elapsedHtml}</span>
      </button>
      ${renderWorkflowDeleteButton(workflow, options)}
    </div>
    ${renderWorkflowDeleteConfirm(workflow, options)}
  `;

  if (!expanded) {
    return `
      <article class="ac-card ac-wf-card ac-wf-card--compact" data-key="wf:${workflowId}" data-wf-id="${workflowId}">
        ${summaryRow}
      </article>
    `;
  }

  return `
    <article class="ac-card ac-wf-card" data-key="wf:${workflowId}" data-wf-id="${workflowId}">
      ${summaryRow}
      <div class="ac-muted ac-mono">
        cwd: ${escapeHtml(workflow.cwd)} · onNodeError: ${escapeHtml(workflow.onNodeError)}
      </div>
      ${renderWorkflowDagSvg(workflow, selectedNodeId, taskById)}
      ${
        selectedNode
          ? renderNodeDetailDrawer(workflow, selectedNode, selectedTask, now, options.busyAction)
          : ''
      }
      ${
        workflow.pattern === 'best_of_n'
          ? renderArenaView(workflow, taskById, now, options.busyAction)
          : ''
      }
      ${renderConflictAndMergeBar(workflow, options.busyAction)}
    </article>
  `;
}

export function renderWorkflowCards(
  workflows: WorkflowRecord[],
  tasks: TaskRecord[],
  now: number,
  options: WorkflowsViewOptions,
): string {
  if (workflows.length === 0) return '';
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  return workflows
    .map((workflow) => renderWorkflowCard(workflow, taskById, now, options))
    .join('');
}

export function renderWorkflowsSection(
  workflows: WorkflowRecord[],
  tasks: TaskRecord[],
  now: number,
  options: WorkflowsViewOptions,
): string {
  if (workflows.length === 0) return '';
  const cards = renderWorkflowCards(workflows, tasks, now, options);
  return `
    <section class="ac-wf-section">
      <div class="ac-card-row">
        <div>
          <strong>多任务编排工作流</strong>
          <span class="ac-muted" style="margin-left:6px;">${workflows.length} 个</span>
        </div>
        <span class="ac-muted">点击卡片展开/折叠；点击 DAG 节点查看详情、重试或处理门禁</span>
      </div>
      <div class="ac-list">${cards}</div>
    </section>
  `;
}

export function renderTaskBadges(task: TaskRecord): string {
  const badges: string[] = [];
  const isDesktopTask =
    task.mode === 'computer-use' || Boolean(task.exclusiveResources?.includes('desktop'));
  if (isDesktopTask) {
    badges.push(
      `<span class="ac-badge ac-badge--cu" style="margin-left:4px;" title="Computer Use 模式：独占桌面互斥锁、默认免 Worktree、自动回传截图">🖥 Computer Use</span>`,
    );
  }
  const artifactTotal = Math.max(task.artifactCount ?? 0, task.artifacts?.length ?? 0);
  if (artifactTotal > 0) {
    badges.push(
      `<span class="ac-badge ac-badge--info" style="margin-left:4px;" title="已捕获视觉截图">🖼 ${artifactTotal} 截图</span>`,
    );
  }
  if (task.workflowId) {
    const workflowLabel = task.nodeId
      ? `wf:${task.workflowId}/${task.nodeId}`
      : `wf:${task.workflowId}`;
    badges.push(
      `<span class="ac-badge ac-badge--info" style="margin-left:4px;" title="工作流节点任务">${escapeHtml(workflowLabel)}</span>`,
    );
  }
  if (task.status === 'queued') {
    const reasonCode = task.queueReason;
    const positionPart = task.queuePosition !== undefined ? ` #${task.queuePosition}` : '';
    const reasonPart = reasonCode ? ` (${QUEUE_REASON_LABELS[reasonCode]})` : '';
    const title = reasonCode ? `排队原因: ${reasonCode}` : '任务排队中';
    badges.push(
      `<span class="ac-badge ac-badge--warn" style="margin-left:4px;" title="${escapeHtml(title)}">${escapeHtml(`排队${positionPart}${reasonPart}`)}</span>`,
    );
  }
  if (task.hostHandoff?.state === 'pending') {
    const title = `Host 交接 ${task.hostHandoff.handoffId} · 建议子代理: ${task.hostHandoff.suggestedSubagent} · cwd: ${task.hostHandoff.cwd}`;
    badges.push(
      `<span class="ac-badge ac-badge--warn" style="margin-left:4px;" title="${escapeHtml(title)}">等待指挥官执行</span>`,
    );
  }

  const retryParts: string[] = [];
  if (task.timeoutMs !== undefined) {
    retryParts.push(`超时 ${formatDuration(task.timeoutMs)}`);
  }
  if (task.idleTimeoutMs !== undefined) {
    retryParts.push(`看门狗 ${formatDuration(task.idleTimeoutMs)}`);
  }
  if (task.attempt !== undefined && task.attempt > 1) {
    retryParts.push(
      task.maxAttempts !== undefined
        ? `重试 ${task.attempt}/${task.maxAttempts}`
        : `重试 #${task.attempt}`,
    );
  } else if (task.maxAttempts !== undefined && task.maxAttempts > 1) {
    retryParts.push(`最大尝试 ${task.maxAttempts} 次`);
  }
  if (task.fallbackHistory && task.fallbackHistory.length > 0) {
    retryParts.push(`降级 ${task.fallbackHistory.length} 次`);
  }
  if (task.interruptedByRestart) {
    retryParts.push('重启中断');
  }
  if (retryParts.length > 0) {
    const detailParts: string[] = [];
    if (task.timeoutMs !== undefined) detailParts.push(`超时配置: ${task.timeoutMs}ms`);
    if (task.idleTimeoutMs !== undefined) detailParts.push(`无输出看门狗: ${task.idleTimeoutMs}ms`);
    if (task.fallbackHistory && task.fallbackHistory.length > 0) {
      detailParts.push(
        `Fallback 历史: ${task.fallbackHistory
          .map((entry) => `${entry.agentId}${entry.model ? `:${entry.model}` : ''}`)
          .join(' → ')}`,
      );
    }
    const detailTitle = detailParts.join(' | ') || '超时/重试';
    badges.push(
      `<span class="ac-badge ac-badge--warn" style="margin-left:4px;" title="${escapeHtml(detailTitle)}">${escapeHtml(retryParts.join(' · '))}</span>`,
    );
  }
  return badges.join('');
}

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '待审批',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

function taskStatusBadgeClass(status: string): string {
  if (status === 'completed' || status === 'merged') return 'ac-badge ac-badge--ok';
  if (status === 'waiting_approval' || status === 'conflict') return 'ac-badge ac-badge--warn';
  if (status === 'failed' || status === 'cancelled' || status === 'discarded') {
    return 'ac-badge ac-badge--danger';
  }
  return 'ac-badge ac-badge--info';
}

function taskWorktreeBadge(task: TaskRecord): string {
  if (!task.worktree) return '';
  const state = task.worktreeState ?? 'active';
  const label =
    state === 'merged'
      ? '已合并'
      : state === 'discarded'
        ? '已丢弃'
        : state === 'conflict'
          ? '合并冲突'
          : 'Worktree 待合并';
  const cls =
    state === 'merged'
      ? 'ac-badge ac-badge--ok'
      : state === 'discarded'
        ? 'ac-badge'
        : state === 'conflict'
          ? 'ac-badge ac-badge--warn'
          : 'ac-badge ac-badge--info';
  return `<span class="${cls}" title="${escapeHtml(`Worktree: ${state}`)}">${escapeHtml(label)}</span>`;
}

function renderTaskMetricsBar(task: TaskRecord): string {
  const usage = task.usage;
  const metrics = task.metrics;
  if (!usage && !metrics) return '';

  const pills: string[] = [];
  if (usage) {
    const totalTokens = usage.totalTokens ?? usage.used;
    const breakdown: string[] = [];
    if (usage.inputTokens !== undefined) {
      breakdown.push(`↑ ${formatCompactNumber(usage.inputTokens)} in`);
    }
    if (usage.outputTokens !== undefined) {
      breakdown.push(`↓ ${formatCompactNumber(usage.outputTokens)} out`);
    }
    if (usage.cachedInputTokens !== undefined) {
      breakdown.push(`⚡ ${formatCompactNumber(usage.cachedInputTokens)} cache`);
    }
    if (usage.thoughtTokens !== undefined) {
      breakdown.push(`💭 ${formatCompactNumber(usage.thoughtTokens)} thought`);
    }
    pills.push(
      `<span class="ac-metric-pill ac-metric-pill--strong">${escapeHtml(formatCompactNumber(totalTokens))} tok</span>`,
    );
    if (breakdown.length > 0) {
      pills.push(
        `<span class="ac-metric-pill ac-metric-pill--muted">${escapeHtml(breakdown.join(' · '))}</span>`,
      );
    }
    if (usage.size > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((usage.used / usage.size) * 100)));
      const fillClass =
        pct >= 100
          ? 'ac-ctx-fill ac-ctx-fill--danger'
          : pct >= 80
            ? 'ac-ctx-fill ac-ctx-fill--warn'
            : 'ac-ctx-fill';
      pills.push(
        `<span class="ac-metric-pill ac-ctx" title="上下文占用"><span>Ctx ${pct}% (${escapeHtml(formatCompactNumber(usage.used))}/${escapeHtml(formatCompactNumber(usage.size))})</span><span class="ac-ctx-bar"><span class="${fillClass}" style="width:${pct}%"></span></span></span>`,
      );
    }
    if (usage.cost) {
      pills.push(
        `<span class="ac-metric-pill ac-metric-cost">${escapeHtml(formatCostText(usage.cost))}</span>`,
      );
    }
  }

  if (metrics) {
    if (metrics.outputTokensPerSec !== undefined) {
      pills.push(
        `<span class="ac-metric-pill">${escapeHtml(`${metrics.outputTokensPerSec.toFixed(1)} tok/s`)}</span>`,
      );
    } else if (metrics.charsPerSec !== undefined) {
      pills.push(
        `<span class="ac-metric-pill">${escapeHtml(`${metrics.charsPerSec.toFixed(1)} chars/s`)}</span>`,
      );
    }
    if (metrics.ttftMs !== undefined) {
      pills.push(
        `<span class="ac-metric-pill">${escapeHtml(`TTFT ${(metrics.ttftMs / 1000).toFixed(1)}s`)}</span>`,
      );
    }
    if (metrics.approvalWaitMs >= 1000) {
      pills.push(
        `<span class="ac-metric-pill ac-metric-pill--warn">${escapeHtml(`审批暂停 ${(metrics.approvalWaitMs / 1000).toFixed(1)}s`)}</span>`,
      );
    }
  }

  return `<div class="ac-metrics-bar">${pills.join('')}</div>`;
}

export interface TaskCardOptions {
  busyAction?: boolean;
  expanded?: boolean;
  confirmDelete?: boolean;
  detailLoading?: boolean;
  artifactDataUrls?: ReadonlyMap<string, string>;
}

function formatArtifactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function renderTaskArtifactsTimeline(
  task: TaskRecord,
  artifactDataUrls?: ReadonlyMap<string, string>,
): string {
  const artifacts: TaskArtifact[] = task.artifacts ?? [];
  const totalCount = Math.max(task.artifactCount ?? 0, artifacts.length);
  if (artifacts.length === 0) return '';
  const visible = artifacts.slice(-8);
  const offset = Math.max(0, totalCount - visible.length);
  const itemsHtml = visible
    .map((art, idx) => {
      const stepNum = offset + idx + 1;
      const cacheKey = `${task.taskId}:${art.artifactId}`;
      const dataUrl = artifactDataUrls?.get(cacheKey);
      const label = art.toolName ? `${art.toolName}` : art.source;
      const meta = `#${stepNum} · ${label}`;
      return `
        <button
          type="button"
          class="ac-cu-item"
          data-action="open-artifact"
          data-task-id="${escapeHtml(task.taskId)}"
          data-artifact-id="${escapeHtml(art.artifactId)}"
          title="${escapeHtml(`点击查看大图 · ${meta} (${formatArtifactBytes(art.bytes)})`)}"
        >
          ${
            dataUrl
              ? `<img class="ac-cu-thumb" src="${escapeHtml(dataUrl)}" alt="${escapeHtml(meta)}" loading="lazy" />`
              : `<span class="ac-cu-thumb-placeholder">🖼 #${stepNum}</span>`
          }
          <span class="ac-cu-caption ac-mono">${escapeHtml(meta)}</span>
        </button>
      `;
    })
    .join('');
  return `
    <div class="ac-cu-timeline">
      <div class="ac-label" style="margin-bottom:4px;">视觉截图时间线 (${totalCount})：</div>
      <div class="ac-cu-strip">${itemsHtml}</div>
    </div>
  `;
}

export function renderTaskCard(
  task: TaskRecord,
  now: number,
  options: TaskCardOptions = {},
): string {
  const busyAction = options.busyAction ?? false;
  const attention = isAttentionTask(task);
  const expanded = options.expanded ?? attention;
  const confirmDelete = options.confirmDelete ?? false;
  const detailLoading = options.detailLoading ?? false;
  const disabled = busyAction ? 'disabled' : '';
  const taskId = escapeHtml(task.taskId);
  const duration = formatDuration((task.completedAt ?? now) - task.createdAt);
  const durationHtml =
    task.completedAt === undefined
      ? `<span data-elapsed-start="${task.createdAt}">${escapeHtml(duration)}</span>`
      : escapeHtml(duration);
  const outputLen = task.outputTextLength ?? task.outputText.length;
  const canStop = task.status === 'running' || task.status === 'waiting_approval';
  const canWorktreeAct = taskHasActiveWorktree(task) && !canStop;
  const terminal = isTerminalTaskStatus(task.status);
  const basePath = task.worktree?.worktreePath ?? task.effectiveCwd;
  const changed = task.diffSummary?.changedFiles ?? [];
  const recentTools = task.toolActivities.slice(-5);
  const chevron = expanded ? '▾' : '▸';
  const promptSingleLine = task.prompt.replace(/\s+/g, ' ').trim();
  const promptPreview =
    promptSingleLine.length > 300 ? `${promptSingleLine.slice(0, 300)}…` : promptSingleLine;

  let compactUsage = '';
  if (task.usage) {
    const totalTokens = task.usage.totalTokens ?? task.usage.used;
    const usageParts = [`${formatCompactNumber(totalTokens)} tok`];
    if (task.usage.cost) usageParts.push(formatCostText(task.usage.cost));
    compactUsage = usageParts.join(' · ');
  }

  const deleteButton = `<button class="ac-btn ac-btn--sm ac-btn--ghost-danger ac-task-delete" data-action="delete-task" data-id="${taskId}" ${disabled}>删除</button>`;
  const confirmButtons = `
    <button class="ac-btn ac-btn--danger ac-btn--sm" data-action="confirm-delete-task" data-id="${taskId}" ${disabled}>删除并丢弃 Worktree</button>
    <button class="ac-btn ac-btn--sm" data-action="cancel-delete-confirm" ${disabled}>取消</button>
  `;
  const confirmStrip = `
    <div class="ac-inline-confirm">
      <span class="ac-muted">该任务含有未合并的 Worktree，删除将同时丢弃？</span>
      ${confirmButtons}
    </div>
  `;

  const expandedBadges = `
    <span class="ac-badge">${escapeHtml(task.permission)}</span>
    ${task.worktree ? taskWorktreeBadge(task) : ''}
    ${renderTaskBadges(task)}
  `;
  const compactMeta = `
    <span class="ac-task-compact-meta">
      ${taskWorktreeBadge(task)}
      <span class="ac-muted ac-mono">${durationHtml}</span>
      ${compactUsage ? `<span class="ac-muted ac-mono">${escapeHtml(compactUsage)}</span>` : ''}
    </span>
  `;

  const summaryRow = `
    <div class="ac-task-summary-row">
      <button class="ac-task-summary" type="button" data-action="toggle-task-expand" data-id="${taskId}" aria-expanded="${expanded ? 'true' : 'false'}" title="${expanded ? '点击折叠任务详情' : '点击展开任务详情'}">
        <span class="ac-chevron" aria-hidden="true">${chevron}</span>
        <span class="${taskStatusBadgeClass(task.status)}">${escapeHtml(TASK_STATUS_LABELS[task.status])}</span>
        <strong class="ac-card-title ac-task-agent">${escapeHtml(task.agentName)}</strong>
        ${expanded ? expandedBadges : `<span class="ac-task-prompt-line">${escapeHtml(promptPreview)}</span>`}
        ${expanded ? `<span class="ac-task-header-meta ac-muted ac-mono">${taskId} · ${durationHtml}</span>` : compactMeta}
      </button>
      ${!expanded && terminal && !confirmDelete ? deleteButton : ''}
    </div>
    ${!expanded && confirmDelete ? confirmStrip : ''}
  `;

  if (!expanded) {
    return `
      <article class="ac-card ac-task-card ac-task-card--compact${attention ? ' ac-task-card--active' : ''}" data-key="task:${taskId}">
        ${summaryRow}
      </article>
    `;
  }

  const actionButtons: string[] = [];
  const isDesktopTask =
    task.mode === 'computer-use' || Boolean(task.exclusiveResources?.includes('desktop'));
  if (canStop) {
    actionButtons.push(
      `<button class="ac-btn ac-btn--danger ac-btn--sm" data-action="cancel-task" data-id="${taskId}" ${disabled}>${isDesktopTask ? '紧急停止桌面操作' : '停止任务'}</button>`,
    );
  }
  if (task.worktree) {
    actionButtons.push(
      `<button class="ac-btn ac-btn--sm" data-action="view-diff" data-id="${taskId}" ${disabled}>查看 Diff</button>`,
    );
  }
  if (canWorktreeAct) {
    actionButtons.push(
      `<button class="ac-btn ac-btn--primary ac-btn--sm" data-action="merge-task" data-id="${taskId}" ${disabled}>合并到主工作区</button>`,
      `<button class="ac-btn ac-btn--sm" data-action="discard-task" data-id="${taskId}" ${disabled}>丢弃</button>`,
    );
  }
  if (terminal) {
    actionButtons.push(confirmDelete ? confirmButtons : deleteButton);
  }

  return `
    <article class="ac-card ac-task-card ac-task-card--expanded${attention ? ' ac-task-card--active' : ''}" data-key="task:${taskId}">
      ${summaryRow}

      <div class="ac-task-prompt-full">${escapeHtml(task.prompt)}</div>

      <div class="ac-muted ac-mono">
        cwd: ${escapeHtml(task.effectiveCwd)}${task.model ? ` · model: ${escapeHtml(task.model)}` : ''}${task.sessionId ? ` · ses: ${escapeHtml(task.sessionId.slice(0, 12))}` : ''}
      </div>

      ${
        task.hostHandoff
          ? `<div class="ac-muted ac-mono">
        host handoff: ${escapeHtml(task.hostHandoff.handoffId)} · 状态: ${escapeHtml(task.hostHandoff.state)} · 建议子代理: ${escapeHtml(task.hostHandoff.suggestedSubagent)} · cwd: ${escapeHtml(task.hostHandoff.cwd)}${task.hostHandoff.suggestedModel ? ` · model: ${escapeHtml(task.hostHandoff.suggestedModel)}` : ''}
      </div>`
          : ''
      }

      ${renderTaskMetricsBar(task)}

      ${task.isolationFallbackReason ? `<div class="ac-muted">ⓘ ${escapeHtml(task.isolationFallbackReason)}</div>` : ''}

      ${
        recentTools.length > 0
          ? `<div class="ac-tools-list">
              ${recentTools
                .map(
                  (tool) => `
                <div class="ac-tool-item">
                  <span class="ac-mono">${escapeHtml(tool.title)}</span>
                  <span class="${taskStatusBadgeClass(tool.status)}">${escapeHtml(tool.status)}</span>
                </div>
              `,
                )
                .join('')}
            </div>`
          : ''
      }

      ${renderTaskArtifactsTimeline(task, options.artifactDataUrls)}

      ${
        changed.length > 0
          ? `<div>
              <div class="ac-label" style="margin-bottom:4px;">变更文件 (${changed.length})：</div>
              <div class="ac-files">
                ${changed
                  .slice(0, 12)
                  .map(
                    (f) => `<button class="ac-file-chip" data-action="open-file" data-path="${escapeHtml(`${basePath.replace(/[\\/]$/, '')}/${f.path}`)}" title="打开文件">${escapeHtml(f.status[0]?.toUpperCase() ?? 'M')} ${escapeHtml(f.path)}</button>`,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${task.error ? `<pre class="ac-pre" style="color:var(--ac-danger);">${escapeHtml(task.error)}</pre>` : ''}

      ${
        detailLoading
          ? '<div class="ac-muted">正在加载任务详情...</div>'
          : task.detailLoaded === false &&
              !task.outputText &&
              (outputLen > 0 ||
                (task.toolActivityCount ?? 0) > 0 ||
                (task.promptLength ?? 0) > task.prompt.length)
            ? `<div class="ac-control-group"><button class="ac-btn ac-btn--sm" data-action="load-task-detail" data-id="${taskId}" ${disabled}>加载完整详情</button></div>`
            : ''
      }

      ${
        task.outputText
          ? `<details data-preserve-open data-key="task-out:${taskId}">
              <summary class="ac-muted" style="cursor:pointer;">查看输出摘要 (${outputLen} 字符)</summary>
              <pre class="ac-pre">${escapeHtml(task.outputText.slice(0, 4000))}</pre>
            </details>`
          : ''
      }

      <div class="ac-control-group ac-task-actions">
        ${actionButtons.join('')}
      </div>
    </article>
  `;
}

const PERMISSION_TIERS: ReadonlyArray<{ id: PermissionTier; label: string }> = [
  { id: 'read-only', label: '只读' },
  { id: 'workspace-write', label: '工作区写入' },
  { id: 'full-access', label: '完全权限' },
];

export function permissionTierLabel(tier: PermissionTier): string {
  return PERMISSION_TIERS.find((item) => item.id === tier)?.label ?? tier;
}

export function renderHeaderView(state: DashboardState, busyAction: boolean): string {
  const { settings } = state;
  const disabled = busyAction ? 'disabled' : '';
  const commanderEnabled = settings.commanderEnabled;
  const permissionSuffix = settings.enforceSettingsPermission ? '(强制)' : '';
  const permissionText = `${permissionTierLabel(settings.defaultPermission)}${permissionSuffix} · Worktree ${settings.autoWorktree ? '开' : '关'}`;
  const uiVersion = APP_VERSION;
  const serverVersion = state.serverVersion;
  const versionMismatch =
    typeof serverVersion === 'string' &&
    serverVersion.length > 0 &&
    serverVersion !== uiVersion;
  return `
    <header class="ac-header">
      <div class="ac-brand">
        <span class="ac-brand-title">Agent Commander</span>
        <span class="ac-version-badge" data-ui-version="${escapeHtml(uiVersion)}" title="前端面板版本">v${escapeHtml(uiVersion)}</span>
        ${versionMismatch ? `<span class="ac-version-badge ac-version-badge--warn" data-server-version="${escapeHtml(serverVersion ?? '')}" title="服务端版本与当前前端面板不一致，请刷新面板">服务端 v${escapeHtml(serverVersion ?? '')} · 请刷新面板</span>` : ''}
        <button class="ac-toggle ac-commander-toggle ${commanderEnabled ? 'is-on' : 'is-off'}" data-action="toggle-commander" aria-pressed="${commanderEnabled ? 'true' : 'false'}" title="点击切换指挥模式" ${disabled}>
          <span class="ac-dot ${commanderEnabled ? 'ac-dot--on' : ''}"></span>
          <span>${commanderEnabled ? '指挥中' : '已暂停'}</span>
        </button>
      </div>
      <div class="ac-header-actions">
        <button class="ac-settings-pill ${settings.defaultPermission === 'full-access' ? 'ac-settings-pill--warn' : ''}" data-action="open-settings-tab" title="打开「Agent 与模型」修改运行配置" ${disabled}>${escapeHtml(permissionText)}</button>
        <button class="ac-btn ac-btn--sm" data-action="refresh" ${disabled}>刷新</button>
      </div>
    </header>
  `;
}

function renderReasoningOptionsHtml(
  options: ReadonlyArray<{ value: string; name: string }>,
  selected?: string,
): string {
  const fallback =
    selected && !options.some((option) => option.value === selected)
      ? `<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)} (当前配置)</option>`
      : '';
  return `<option value="">跟随模型默认</option>${fallback}${options
    .map(
      (option) =>
        `<option value="${escapeHtml(option.value)}" ${selected === option.value ? 'selected' : ''}>${escapeHtml(option.name)}</option>`,
    )
    .join('')}`;
}

export function renderHostReasoningSelectContent(
  model: string,
  currentEffort?: string,
): { optionsHtml: string; disabled: boolean } {
  if (!parseHostGeminiModel(model)) {
    return { optionsHtml: '<option value="">跟随模型默认</option>', disabled: true };
  }
  const options = hostReasoningOptionsForModel(model);
  const attempted = currentEffort?.trim().toLowerCase();
  const matched = attempted
    ? options.find((option) => option.value.toLowerCase() === attempted)
    : undefined;
  return {
    optionsHtml: renderReasoningOptionsHtml(options, matched?.value),
    disabled: false,
  };
}

const MODEL_OPTION_NOTE_MAX_LEN = 48;

function clipModelOptionNote(note: string, maxLen = MODEL_OPTION_NOTE_MAX_LEN): string {
  const clean = note.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  let cut = clean.slice(0, Math.max(0, maxLen - 1));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

function formatModelOptionLabel(model: ModelOption): string {
  const pinned = model.pinned === true;
  const rawTier = typeof model.tier === 'string' ? model.tier.trim() : '';
  const rawNote = typeof model.note === 'string' ? model.note.trim() : '';
  if (!pinned && !rawTier && !rawNote) return model.name;
  const tierTag = rawTier
    ? /^\[[^\]]+\]$/.test(rawTier)
      ? rawTier
      : `[${rawTier}]`
    : '';
  const parts: string[] = [];
  if (pinned) parts.push('★');
  if (tierTag) parts.push(tierTag);
  parts.push(model.name);
  let label = parts.join(' ');
  if (rawNote) label += ` — ${clipModelOptionNote(rawNote)}`;
  return label;
}

export function formatModelPatternListInput(list?: string[]): string {
  if (!Array.isArray(list)) return '';
  return list
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .join('\n');
}

export function parseModelPatternListInput(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of String(raw ?? '').split(/[\r\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function formatModelKeyValueMapInput(map?: Record<string, string>): string {
  if (!map || typeof map !== 'object') return '';
  const lines: string[] = [];
  for (const [rawKey, rawValue] of Object.entries(map)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (!key || !value) continue;
    lines.push(`${key}=${value}`);
  }
  return lines.join('\n');
}

export function parseModelKeyValueMapInput(
  raw: string,
  fieldLabel: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = String(raw ?? '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line) continue;
    const separatorIndex = line.indexOf('=');
    const lineNumber = index + 1;
    if (separatorIndex === -1) {
      throw new Error(
        `${fieldLabel}第 ${lineNumber} 行格式无效，应为 "模型=值"（例如 claude-opus-4-6=high）`,
      );
    }
    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    if (!key) {
      throw new Error(`${fieldLabel}第 ${lineNumber} 行缺少模型名，应为 "模型=值"`);
    }
    if (!value) {
      throw new Error(`${fieldLabel}第 ${lineNumber} 行缺少值，应为 "模型=值"`);
    }
    out[key] = value;
  }
  return out;
}

function hasConfiguredModelGovernance(policy?: ModelGovernancePolicy): boolean {
  if (!policy) return false;
  return Boolean(
    policy.hiddenModels?.length ||
      policy.blockedModels?.length ||
      policy.pinnedModels?.length ||
      (policy.modelTiers && Object.keys(policy.modelTiers).length > 0) ||
      (policy.modelNotes && Object.keys(policy.modelNotes).length > 0),
  );
}

function renderModelGovernanceFieldsHtml(policy?: ModelGovernancePolicy): string {
  const hiddenModels = formatModelPatternListInput(policy?.hiddenModels);
  const blockedModels = formatModelPatternListInput(policy?.blockedModels);
  const pinnedModels = formatModelPatternListInput(policy?.pinnedModels);
  const modelTiers = formatModelKeyValueMapInput(policy?.modelTiers);
  const modelNotes = formatModelKeyValueMapInput(policy?.modelNotes);
  return `
    <div class="ac-grid">
      <div class="ac-field" style="grid-column: 1 / -1;">
        <label class="ac-label">隐藏模型列表（每行或逗号分隔，支持通配符如 *-paid；仅从列表隐藏，显式指定仍可运行）</label>
        <textarea class="ac-textarea" name="hiddenModels" rows="2" placeholder="例如 *-paid, claude-opus-4-6">${escapeHtml(hiddenModels)}</textarea>
      </div>
      <div class="ac-field" style="grid-column: 1 / -1;">
        <label class="ac-label">拉黑模型列表（每行或逗号分隔；既从列表隐藏又拒绝调用）</label>
        <textarea class="ac-textarea" name="blockedModels" rows="2" placeholder="例如 *-preview, claude-opus-4-6">${escapeHtml(blockedModels)}</textarea>
      </div>
      <div class="ac-field" style="grid-column: 1 / -1;">
        <label class="ac-label">置顶排序（按优先顺序每行一个模型，其余保持原序）</label>
        <textarea class="ac-textarea" name="pinnedModels" rows="2" placeholder="按优先顺序每行一个，例如 claude-opus-4-6">${escapeHtml(pinnedModels)}</textarea>
      </div>
      <div class="ac-field" style="grid-column: 1 / -1;">
        <label class="ac-label">模型分档映射（每行 模型=分档，如 claude-opus-4-6=high）</label>
        <textarea class="ac-textarea" name="modelTiers" rows="2" placeholder="例如 claude-opus-4-6=high">${escapeHtml(modelTiers)}</textarea>
      </div>
      <div class="ac-field" style="grid-column: 1 / -1;">
        <label class="ac-label">模型备注映射（每行 模型=备注，如 claude-opus-4-6=AA:44 性价比主力）</label>
        <textarea class="ac-textarea" name="modelNotes" rows="2" placeholder="例如 claude-opus-4-6=AA:44 性价比主力">${escapeHtml(modelNotes)}</textarea>
      </div>
    </div>
  `;
}

export function renderAgentForm(options: {
  show: boolean;
  editing?: AgentConfig | undefined;
  runtimeInfo?: AgentRuntimeInfo | undefined;
  busyAction: boolean;
  formError?: string | undefined;
}): string {
  if (!options.show) return '';
  const editing = options.editing;
  const busyAction = options.busyAction;
  const formError = options.formError;
  const agentModelGovernanceOpen = hasConfiguredModelGovernance(editing?.modelGovernance);
  const isEdit = Boolean(editing);
  const formKeySuffix = escapeHtml(editing?.id ?? 'new');
  const protocol = editing?.protocol ?? 'acp';
  const fallbackCommands = editing?.fallbackCommands?.join(', ') ?? '';
  const cliArgs = editing?.cliOptions?.argsTemplate?.join(' ') ?? '-p {{prompt}}';
  const resumeArgs = editing?.cliOptions?.resumeArgsTemplate?.join(' ') ?? '';
  const promptVia = editing?.cliOptions?.promptVia ?? 'arg';
  const outputFormat = editing?.cliOptions?.outputFormat ?? 'text';
  const ndjsonDialect = editing?.cliOptions?.ndjsonDialect ?? 'dsh';
  const defaultModel = editing?.defaultModel ?? '';
  const defaultReasoningEffort = editing?.defaultReasoningEffort ?? '';
  const runtimeModels = options.runtimeInfo?.models ?? [];
  const runtimeReasoningOptions = options.runtimeInfo?.reasoningOptions ?? [];
  const modelOptions = protocol === 'host'
    ? runtimeModels.length > 0
      ? runtimeModels
      : HOST_MODELS
    : runtimeModels;
  const useModelSelect = protocol === 'host' || runtimeModels.length > 0;
  const useReasoningSelect =
    protocol === 'host' || runtimeReasoningOptions.length > 0;
  const modelFallbackOption =
    defaultModel && !modelOptions.some((model) => model.value === defaultModel)
      ? `<option value="${escapeHtml(defaultModel)}" selected>${escapeHtml(defaultModel)} (当前配置)</option>`
      : '';
  const hostReasoningSelect = protocol === 'host'
    ? renderHostReasoningSelectContent(defaultModel, defaultReasoningEffort)
    : undefined;

  return `
    <div class="ac-card" style="border-color: var(--ac-accent);" data-key="agent-form-card:${formKeySuffix}">
      <div class="ac-card-row">
        <strong>${isEdit ? `编辑 Agent: ${escapeHtml(editing!.id)}` : '注册自定义外部 Agent'}</strong>
        <button type="button" class="ac-btn ac-btn--sm" data-action="close-agent-form">取消</button>
      </div>
      <div id="agent-form" class="ac-list" style="gap:8px;" data-form-container="agent-form" data-preserve-inputs data-key="agent-form:${formKeySuffix}" role="region">
        <div class="ac-grid">
          <div class="ac-field">
            <label class="ac-label">ID (唯一标识)</label>
            <input class="ac-input" name="id" required pattern="[a-zA-Z0-9_-]+" value="${escapeHtml(editing?.id ?? '')}" ${isEdit ? 'readonly' : ''} placeholder="例如 my-agent" />
          </div>
          <div class="ac-field">
            <label class="ac-label">显示名称</label>
            <input class="ac-input" name="name" required value="${escapeHtml(editing?.name ?? '')}" placeholder="例如 My Coding Agent" />
          </div>
          <div class="ac-field">
            <label class="ac-label">协议类型</label>
            <select class="ac-select" name="protocol" id="agent-form-protocol">
              <option value="acp" ${protocol === 'acp' ? 'selected' : ''}>ACP (JSON-RPC stdio)</option>
              <option value="cli" ${protocol === 'cli' ? 'selected' : ''}>通用 CLI 子进程</option>
              <option value="host" ${protocol === 'host' ? 'selected' : ''}>Host 内置子代理 (invoke_subagent)</option>
            </select>
          </div>
          <div class="ac-field" id="agent-command-field" style="${protocol === 'host' ? 'display:none;' : ''}">
            <label class="ac-label">可执行命令</label>
            <input class="ac-input" name="command" ${protocol === 'host' ? 'disabled' : 'required'} value="${escapeHtml(editing?.command ?? '')}" placeholder="例如 dsh 或 claude-code-acp" />
          </div>
        </div>
        <div class="ac-field" id="agent-args-field" style="${protocol === 'host' ? 'display:none;' : ''}">
          <label class="ac-label">固定启动参数 (空格分隔)</label>
          <input class="ac-input" name="args" ${protocol === 'host' ? 'disabled' : ''} value="${escapeHtml(editing?.args?.join(' ') ?? '')}" placeholder="例如 --profile acp" />
        </div>
        <div class="ac-field" id="agent-fallback-field" style="${protocol === 'host' ? 'display:none;' : ''}">
          <label class="ac-label">备选命令别名 (逗号或空格分隔，可选)</label>
          <input class="ac-input" name="fallbackCommands" ${protocol === 'host' ? 'disabled' : ''} value="${escapeHtml(fallbackCommands)}" placeholder="例如 agent 或 qoderclicn" />
        </div>
        <div class="ac-grid">
          <div class="ac-field">
            <label class="ac-label">默认模型 (可选)</label>
            ${
              useModelSelect
                ? `<select class="ac-select" name="defaultModel" id="agent-form-default-model">
                    <option value="">跟随 Agent 默认</option>
                    ${modelFallbackOption}
                    ${renderGroupedModelOptions(modelOptions, defaultModel)}
                  </select>`
                : `<input class="ac-input" name="defaultModel" id="agent-form-default-model" value="${escapeHtml(defaultModel)}" placeholder="留空跟随 Agent 默认" />`
            }
          </div>
          <div class="ac-field">
            <label class="ac-label">默认推理强度 (可选)</label>
            ${
              useReasoningSelect
                ? `<select class="ac-select" name="defaultReasoningEffort" id="agent-form-default-reasoning" ${hostReasoningSelect?.disabled ? 'disabled' : ''}>
                    ${
                      hostReasoningSelect
                        ? hostReasoningSelect.optionsHtml
                        : renderReasoningOptionsHtml(runtimeReasoningOptions, defaultReasoningEffort)
                    }
                  </select>`
                : `<input class="ac-input" name="defaultReasoningEffort" id="agent-form-default-reasoning" value="${escapeHtml(defaultReasoningEffort)}" placeholder="留空跟随模型默认" />`
            }
          </div>
        </div>
        <div id="cli-extra-fields" class="ac-grid" style="${protocol === 'cli' ? '' : 'display:none;'}">
          <div class="ac-field">
            <label class="ac-label">CLI Prompt 传入方式</label>
            <select class="ac-select" name="promptVia">
              <option value="arg" ${promptVia === 'arg' ? 'selected' : ''}>命令行参数 ({{prompt}})</option>
              <option value="stdin" ${promptVia === 'stdin' ? 'selected' : ''}>标准输入 stdin</option>
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">CLI 输出格式</label>
            <select class="ac-select" name="outputFormat">
              <option value="text" ${outputFormat === 'text' ? 'selected' : ''}>纯文本 stdout</option>
              <option value="ndjson" ${outputFormat === 'ndjson' ? 'selected' : ''}>NDJSON 事件流</option>
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">NDJSON 方言 (输出为 NDJSON 时生效)</label>
            <select class="ac-select" name="ndjsonDialect">
              <option value="dsh" ${ndjsonDialect === 'dsh' ? 'selected' : ''}>DSH 默认事件流</option>
              <option value="claude" ${ndjsonDialect === 'claude' ? 'selected' : ''}>Claude stream-json</option>
              <option value="codex" ${ndjsonDialect === 'codex' ? 'selected' : ''}>Codex exec --json</option>
              <option value="gemini" ${ndjsonDialect === 'gemini' ? 'selected' : ''}>Gemini stream-json</option>
              <option value="opencode" ${ndjsonDialect === 'opencode' ? 'selected' : ''}>OpenCode (--format json)</option>
              <option value="generic" ${ndjsonDialect === 'generic' ? 'selected' : ''}>通用兼容 (generic)</option>
            </select>
          </div>
          <div class="ac-field" style="grid-column: 1 / -1;">
            <label class="ac-label">CLI 参数模板 (支持 {{prompt}} {{cwd}} {{model}} {{reasoningEffort}} {{sessionId}} {{permissionArgs}})</label>
            <input class="ac-input" name="argsTemplate" value="${escapeHtml(cliArgs)}" />
          </div>
          <div class="ac-field" style="grid-column: 1 / -1;">
            <label class="ac-label">会话恢复参数模板 (可选，留空表示不启用恢复)</label>
            <input class="ac-input" name="resumeArgsTemplate" value="${escapeHtml(resumeArgs)}" placeholder="例如 -p --resume {{sessionId}} --output-format stream-json" />
          </div>
        </div>
        <div class="ac-field">
          <label class="ac-label">Agent 能力标签 (用于路由与桌面独占锁提示)</label>
          <div class="ac-cap-checks">
            ${ALL_CAPABILITIES.map((cap) => {
              const checked = editing?.capabilities?.includes(cap) ? 'checked' : '';
              return `<label class="ac-check-row"><input type="checkbox" name="capabilities" value="${escapeHtml(cap)}" ${checked} /><span>${escapeHtml(CAPABILITY_META[cap].formLabel)}</span></label>`;
            }).join('')}
          </div>
        </div>
        <details class="ac-collapsed-group" data-preserve-open data-key="agent-model-governance"${agentModelGovernanceOpen ? ' open' : ''}>
          <summary class="ac-collapsed-group-summary">
            <span class="ac-collapsed-group-title">模型治理（隐藏 / 拉黑 / 置顶 / 分档备注，可选）</span>
            <span class="ac-muted">${agentModelGovernanceOpen ? '已配置 · 点击展开编辑' : '仅对本 Agent 生效 · 点击展开'}</span>
          </summary>
          ${renderModelGovernanceFieldsHtml(editing?.modelGovernance)}
        </details>
        <div class="ac-control-group">
          <button type="button" class="ac-btn ac-btn--primary" data-action="submit-agent-form" ${busyAction ? 'disabled' : ''}>保存并探测</button>
          ${busyAction ? '<span class="ac-muted ac-form-busy">保存中…</span>' : ''}
          ${formError ? `<div class="ac-form-error" role="alert">${escapeHtml(formError)}</div>` : ''}
        </div>
      </div>
    </div>
  `;
}

export function renderGroupedModelOptions(
  models: AgentRuntimeInfo['models'],
  selectedModel?: string,
): string {
  const groups = new Map<string, AgentRuntimeInfo['models']>();
  for (const m of models) {
    const key = m.provider ?? '';
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }

  return [...groups.entries()]
    .map(([provider, items]) => {
      const optionsHtml = items
        .map(
          (m) =>
            `<option value="${escapeHtml(m.value)}" ${selectedModel === m.value ? 'selected' : ''}>${escapeHtml(formatModelOptionLabel(m))}</option>`,
        )
        .join('');
      return provider
        ? `<optgroup label="${escapeHtml(provider)}">${optionsHtml}</optgroup>`
        : optionsHtml;
    })
    .join('');
}

interface AgentTierBadge {
  key: string;
  label: string;
  className: string;
}

function agentTierBadge(agent: AgentRuntimeInfo): AgentTierBadge | undefined {
  if (!agent.builtin) {
    return { key: 'custom', label: '自定义', className: 'ac-badge ac-agent-tier' };
  }
  switch (agent.verificationTier) {
    case 'verified':
      return {
        key: 'verified',
        label: '实机验证 · Tier 1',
        className: 'ac-badge ac-badge--ok ac-agent-tier',
      };
    case 'acp-standard':
      return {
        key: 'acp-standard',
        label: 'ACP 标准 · Tier 2',
        className: 'ac-badge ac-badge--info ac-agent-tier',
      };
    case 'experimental':
      return {
        key: 'experimental',
        label: '未实机验证 · Community',
        className: 'ac-badge ac-badge--warn ac-agent-tier',
      };
    default:
      return undefined;
  }
}

function agentMatchesSearch(agent: AgentRuntimeInfo, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const tier = agentTierBadge(agent);
  const haystack = [
    agent.id,
    agent.name,
    agent.command,
    agent.protocol,
    agent.description ?? '',
    ...(agent.capabilities ?? []),
    agent.verificationTier ?? '',
    tier?.key ?? '',
    tier?.label ?? '',
  ]
    .join('\n')
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}

function isExperimentalPreset(agent: AgentRuntimeInfo): boolean {
  return agent.builtin && agent.verificationTier === 'experimental';
}

export interface AgentsTabViewOptions {
  busyAction: boolean;
  showAgentForm?: boolean;
  editingAgentId?: string | undefined;
  searchQuery?: string | undefined;
  experimentalExpanded?: boolean | undefined;
  schedulingFormKey?: number | undefined;
  governanceFormKey?: number | undefined;
  agentFormError?: string | undefined;
  schedulingFormError?: string | undefined;
  governanceFormError?: string | undefined;
}

export function renderAgentsTabView(
  state: DashboardState,
  options: AgentsTabViewOptions,
): string {
  const { settings, agents } = state;
  const toolProfile = settings.toolProfile ?? 'compact';
  const busyAction = options.busyAction;
  const disabled = busyAction ? 'disabled' : '';
  const defaultAgent = agents.find((a) => a.id === settings.defaultAgentId);
  const models = defaultAgent?.models ?? [];
  const reasoningOpts = defaultAgent?.reasoningOptions ?? [];
  const effectiveDefaultModel = defaultAgent?.defaultModel ?? settings.defaultModel;
  const effectiveDefaultReasoning =
    defaultAgent?.defaultReasoningEffort ?? settings.defaultReasoningEffort;
  const defaultModelLabel =
    defaultAgent?.protocol === 'host'
      ? '默认模型 (Host 内置模型)'
      : defaultAgent?.protocol === 'cli'
        ? '默认模型 (CLI 覆盖)'
        : '默认模型 (由 ACP 实时读取)';
  const probingDefaultAgent = Boolean(defaultAgent?.probing && models.length === 0);
  const editingAgent = options.editingAgentId
    ? settings.agents.find((a) => a.id === options.editingAgentId)
    : undefined;
  const editingAgentRuntime = editingAgent
    ? agents.find((a) => a.id === editingAgent.id)
    : undefined;
  const defaultModelFallbackOption =
    effectiveDefaultModel && !models.some((m) => m.value === effectiveDefaultModel)
      ? `<option value="${escapeHtml(effectiveDefaultModel)}" selected>${escapeHtml(effectiveDefaultModel)} (当前配置)</option>`
      : '';

  const rawSearchQuery = options.searchQuery ?? '';
  const searchQuery = rawSearchQuery.trim();
  const searching = searchQuery.length > 0;
  const normalizedQuery = searchQuery.toLowerCase();
  const matchesSearch = (agent: AgentRuntimeInfo): boolean =>
    agentMatchesSearch(agent, normalizedQuery);

  const allExperimentalPresets = agents.filter(isExperimentalPreset);
  const visibleAgents = agents
    .filter((a) => !isExperimentalPreset(a) && (a.installed || !a.builtin))
    .filter(matchesSearch);
  const uninstalledBuiltins = agents
    .filter((a) => a.builtin && !a.installed && !isExperimentalPreset(a))
    .filter(matchesSearch);
  const experimentalAgents = allExperimentalPresets.filter(matchesSearch);
  const matchCount = visibleAgents.length + uninstalledBuiltins.length + experimentalAgents.length;
  const experimentalInstalledCount = allExperimentalPresets.filter((a) => a.installed).length;
  const experimentalEnabledCount = allExperimentalPresets.filter((a) => a.enabled).length;
  const experimentalOpen =
    Boolean(options.experimentalExpanded) || (searching && experimentalAgents.length > 0);
  const uninstalledOpen = searching && uninstalledBuiltins.length > 0;

  const renderAgentCard = (a: AgentRuntimeInfo): string => {
    const tierBadge = agentTierBadge(a);
    const badgeClass = !a.installed
      ? 'ac-badge'
      : a.connected
        ? 'ac-badge ac-badge--ok'
        : 'ac-badge ac-badge--info';
    const badgeText = !a.installed
      ? '未安装'
      : a.installed && a.probing && !a.connected
        ? '探测中…'
        : a.protocol === 'host'
          ? 'Host 可用'
          : a.connected
            ? 'ACP 已连接'
            : '已就绪';
    const providers = [...new Set(a.models.map((m) => m.provider).filter(Boolean))] as string[];
    const showModelRow = a.models.length > 0 || Boolean(a.defaultModel);
    const agentReasoningDisabled =
      disabled || (a.reasoningOptions.length === 0 && !a.defaultReasoningEffort) ? 'disabled' : '';
    const agentModelFallbackOption =
      a.defaultModel && !a.models.some((m) => m.value === a.defaultModel)
        ? `<option value="${escapeHtml(a.defaultModel)}" selected>${escapeHtml(a.defaultModel)} (当前配置)</option>`
        : '';
    const agentReasoningFallbackOption =
      a.defaultReasoningEffort &&
      !a.reasoningOptions.some((r) => r.value === a.defaultReasoningEffort)
        ? `<option value="${escapeHtml(a.defaultReasoningEffort)}" selected>${escapeHtml(a.defaultReasoningEffort)} (当前配置)</option>`
        : '';
    const agentModelRow = showModelRow
      ? `
        <div class="ac-agent-model-row">
          <div class="ac-field">
            <label class="ac-label">默认模型</label>
            <select class="ac-select" data-action="set-agent-model" data-id="${escapeHtml(a.id)}" ${disabled}>
              <option value="">跟随 Agent 默认</option>
              ${agentModelFallbackOption}
              ${renderGroupedModelOptions(a.models, a.defaultModel)}
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">默认推理强度</label>
            <select class="ac-select" data-action="set-agent-reasoning" data-id="${escapeHtml(a.id)}" ${agentReasoningDisabled}>
              <option value="">跟随模型默认</option>
              ${agentReasoningFallbackOption}
              ${a.reasoningOptions
                .map(
                  (r) =>
                    `<option value="${escapeHtml(r.value)}" ${a.defaultReasoningEffort === r.value ? 'selected' : ''}>${escapeHtml(r.name)}</option>`,
                )
                .join('')}
            </select>
          </div>
        </div>`
      : '';
    return `
      <div class="ac-card ac-agent-card" data-key="agent:${escapeHtml(a.id)}">
        <div class="ac-card-row ac-agent-head">
          <div class="ac-agent-identity">
            <strong>${escapeHtml(a.name)}</strong>
            ${tierBadge ? `<span class="${tierBadge.className}">${escapeHtml(tierBadge.label)}</span>` : ''}
            <span class="ac-badge">${escapeHtml(a.protocol.toUpperCase())}</span>
            <span class="${badgeClass}">${badgeText}</span>
            ${(a.capabilities ?? [])
              .map((cap) => {
                const meta = CAPABILITY_META[cap];
                return meta
                  ? `<span class="${meta.className}" title="${escapeHtml(meta.formLabel)}">${escapeHtml(meta.badge)}</span>`
                  : `<span class="ac-badge">${escapeHtml(cap)}</span>`;
              })
              .join('')}
            ${a.probing ? '<span class="ac-badge ac-badge--info ac-badge--probing">探测中…</span>' : ''}
            ${a.models.length > 0 ? `<span class="ac-badge">${a.models.length} 模型</span>` : ''}
            ${a.hiddenModelCount && a.hiddenModelCount > 0 ? `<span class="ac-badge" title="本地模型治理已隐藏的列表模型数">已隐藏 ${a.hiddenModelCount}</span>` : ''}
            ${a.blockedModelCount && a.blockedModelCount > 0 ? `<span class="ac-badge ac-badge--warn" title="本地模型治理已拉黑并禁止调用的模型数">已拉黑 ${a.blockedModelCount}</span>` : ''}
            ${providers.map((p) => `<span class="ac-badge ac-badge--info">${escapeHtml(p)}</span>`).join('')}
            ${
              a.quotaStatus && a.quotaStatus.level !== 'ok'
                ? `<span class="ac-badge ${a.quotaStatus.blocked ? 'ac-badge--danger' : 'ac-badge--warn'}" title="${escapeHtml(a.quotaStatus.reasons.join('; '))}">${a.quotaStatus.blocked ? '已超额阻断' : '额度预警'}</span>`
                : ''
            }
          </div>
          <div class="ac-control-group">
            <button class="ac-btn ac-btn--sm" data-action="toggle-agent" data-id="${escapeHtml(a.id)}" ${disabled}>${a.enabled ? '已启用' : '已禁用'}</button>
            <button class="ac-btn ac-btn--sm" data-action="edit-agent" data-id="${escapeHtml(a.id)}" ${disabled}>编辑</button>
            ${!a.builtin ? `<button class="ac-btn ac-btn--danger ac-btn--sm" data-action="delete-agent" data-id="${escapeHtml(a.id)}" ${disabled}>删除</button>` : ''}
          </div>
        </div>
        <div class="ac-muted ac-mono ac-agent-cmd">
          ${a.protocol === 'host' ? 'host: 由指挥官内置子代理执行 (invoke_subagent) + complete_host_task 回报' : `cmd: ${escapeHtml(a.command)} ${escapeHtml(a.args.join(' '))}${a.fallbackCommands?.length ? ` (aliases: ${escapeHtml(a.fallbackCommands.join(', '))})` : ''}${a.resolvedExecutable ? ` -> ${escapeHtml(a.resolvedExecutable)}` : ''}`}
        </div>
        ${agentModelRow}
        ${a.description ? `<div class="ac-muted">${escapeHtml(a.description)}</div>` : ''}
        ${a.id === 'dsh' ? `<div class="ac-muted">ⓘ 自动同步 DSH Web/Desktop 的第三方 API 配置；在 DSH 新增接口后点击「刷新」即可加载。</div>` : ''}
        ${a.id === 'qoder-desktop' ? `<div class="ac-muted">ⓘ 自动发现本机 Qoder / Qoder CN 桌面端内置 ACP 运行时；首次使用需完成 Qoder CLI 登录或配置 QODER_PERSONAL_ACCESS_TOKEN。</div>` : ''}
        ${a.id === 'qoder-cli' ? `<div class="ac-muted">ⓘ 自动匹配系统 PATH 中的 qodercli / qoderclicn（--acp 模式）。</div>` : ''}
        ${a.probeError ? `<div class="ac-muted" style="color:var(--ac-danger);">探测错误: ${escapeHtml(a.probeError)}</div>` : ''}
      </div>
    `;
  };

  const showTopGroup = !searching || visibleAgents.length > 0;
  const uninstalledDetailsHtml =
    uninstalledBuiltins.length > 0
      ? `<details class="ac-card ac-collapsed-group"${uninstalledOpen ? ' open' : ' data-preserve-open'} data-key="uninstalled-agents">
          <summary class="ac-collapsed-group-summary">
            <span class="ac-collapsed-group-title">其他内置预设 · 未检测到 (${uninstalledBuiltins.length})</span>
            <span class="ac-muted">${searching ? '点击展开查看匹配预设' : '展开查看未安装的预设'}</span>
          </summary>
          <div class="ac-list ac-agent-list">${uninstalledBuiltins.map(renderAgentCard).join('')}</div>
        </details>`
      : '';
  const experimentalDetailsHtml =
    experimentalAgents.length > 0
      ? `<details class="ac-card ac-collapsed-group" data-key="experimental-agents"${experimentalOpen ? ' open' : ''}>
          <summary class="ac-collapsed-group-summary">
            <span class="ac-collapsed-group-title">未实机验证 / Community (${experimentalAgents.length})</span>
            <span class="ac-muted">已检测 ${experimentalInstalledCount} · 已启用 ${experimentalEnabledCount} · 点击${experimentalOpen ? '收起' : '展开'}</span>
          </summary>
          <div class="ac-list ac-agent-list">${experimentalAgents.map(renderAgentCard).join('')}</div>
        </details>`
      : '';
  const groupsHtml =
    !showTopGroup && !uninstalledDetailsHtml && !experimentalDetailsHtml
      ? `<div class="ac-empty ac-empty--compact">未找到匹配 “${escapeHtml(searchQuery)}” 的 Agent。可尝试搜索 ID、名称、命令、协议、描述或等级 (Tier 1 / Tier 2 / Community)。</div>`
      : `<div class="ac-agent-group" data-key="agent-group">
          ${
            showTopGroup
              ? `<div class="ac-group-label">已检测 / 自定义 Agent (${visibleAgents.length})</div>
                ${
                  visibleAgents.length > 0
                    ? `<div class="ac-list ac-agent-list">${visibleAgents.map(renderAgentCard).join('')}</div>`
                    : '<div class="ac-empty ac-empty--compact">未检测到可用 Agent，可在下方展开其他内置预设或注册自定义 Agent。</div>'
                }`
              : ''
          }
          ${uninstalledDetailsHtml}
          ${experimentalDetailsHtml}
        </div>`;

  return `
    <div class="ac-list">
      <div class="ac-card ac-runtime-config" data-key="runtime-config">
        <div class="ac-card-row">
          <strong>运行配置与默认路由</strong>
          <button class="ac-btn ac-btn--sm" data-action="open-agent-form" ${disabled}>+ 注册外部 Agent</button>
        </div>
        <div class="ac-runtime-toggles">
          <div class="ac-control-group">
            <span class="ac-label">默认权限</span>
            <div class="ac-segmented" role="group" aria-label="默认权限等级">
              ${PERMISSION_TIERS.map(
                (t) =>
                  `<button class="ac-seg-btn ${settings.defaultPermission === t.id ? 'is-active' : ''}" data-action="set-tier" data-tier="${t.id}" ${disabled}>${t.label}</button>`,
              ).join('')}
            </div>
          </div>
          <button class="ac-toggle ${settings.enforceSettingsPermission ? 'is-on' : ''}" data-action="toggle-enforce-permission" aria-pressed="${settings.enforceSettingsPermission ? 'true' : 'false'}" title="开启后强制所有外部子代理任务与 Powertools 伴生适配器始终使用当前默认权限，忽略主 Agent 传入的更低权限且续跑不降级" ${disabled}>
            <span class="ac-dot ${settings.enforceSettingsPermission ? 'ac-dot--on' : ''}"></span>
            <span>强制遵循 Settings 权限</span>
          </button>
          <div class="ac-control-group">
            <span class="ac-label">MCP 工具集</span>
            <div class="ac-segmented" role="group" aria-label="MCP 工具集模式">
              <button class="ac-seg-btn ${toolProfile === 'compact' ? 'is-active' : ''}" data-action="set-tool-profile" data-profile="compact" title="精简模式：暴露 10 个扁平核心工具并启用响应预算（推荐）" ${disabled}>精简 (10)</button>
              <button class="ac-seg-btn ${toolProfile === 'full' ? 'is-active' : ''}" data-action="set-tool-profile" data-profile="full" title="完整兼容模式：保留全部 17 个历史独立工具" ${disabled}>完整 (17)</button>
            </div>
          </div>
          <button class="ac-toggle ${settings.autoWorktree ? 'is-on' : ''}" data-action="toggle-worktree" aria-pressed="${settings.autoWorktree ? 'true' : 'false'}" title="并行写入任务自动创建独立 Git Worktree 隔离分支" ${disabled}>
            <span class="ac-dot ${settings.autoWorktree ? 'ac-dot--on' : ''}"></span>
            <span>自动 Worktree 隔离</span>
          </button>
          <button class="ac-toggle ${settings.interceptNativeSwarm !== false ? 'is-on' : ''}" data-action="toggle-intercept-swarm" aria-pressed="${settings.interceptNativeSwarm !== false ? 'true' : 'false'}" title="开启后在 Commander 模式下通过 PreToolUse Hook 拦截 Antigravity 原生 /swarm 启动内部子代理，引导改用外部 Agent 并行编排" ${disabled}>
            <span class="ac-dot ${settings.interceptNativeSwarm !== false ? 'ac-dot--on' : ''}"></span>
            <span>接管原生 /swarm</span>
          </button>
        </div>
        <div class="ac-grid">
          <div class="ac-field">
            <label class="ac-label">默认外部 Agent</label>
            <select class="ac-select" id="select-default-agent" ${disabled}>
              ${agents
                .map(
                  (a) =>
                    `<option value="${escapeHtml(a.id)}" ${a.id === settings.defaultAgentId ? 'selected' : ''}>${escapeHtml(a.name)}${a.installed ? '' : ' (未检测到)'}</option>`,
                )
                .join('')}
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">${defaultModelLabel}</label>
            <select class="ac-select" id="select-default-model" ${busyAction || (models.length === 0 && !effectiveDefaultModel) ? 'disabled' : ''}>
              ${probingDefaultAgent && !effectiveDefaultModel ? '<option value="">正在探测可用模型…</option>' : '<option value="">跟随目标 Agent 默认模型</option>'}
              ${probingDefaultAgent && !effectiveDefaultModel ? '' : defaultModelFallbackOption}
              ${renderGroupedModelOptions(models, effectiveDefaultModel)}
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">默认推理强度</label>
            <select class="ac-select" id="select-default-reasoning" ${busyAction || (reasoningOpts.length === 0 && !effectiveDefaultReasoning) ? 'disabled' : ''}>
              ${renderReasoningOptionsHtml(reasoningOpts, effectiveDefaultReasoning)}
            </select>
          </div>
        </div>
      </div>

      ${renderSchedulingSettingsCard(state, busyAction, {
        schedulingFormKey: options.schedulingFormKey ?? 0,
        ...(options.schedulingFormError !== undefined
          ? { schedulingFormError: options.schedulingFormError }
          : {}),
      })}

      ${renderModelGovernanceCard(state, busyAction, {
        governanceFormKey: options.governanceFormKey ?? 0,
        ...(options.governanceFormError !== undefined
          ? { governanceFormError: options.governanceFormError }
          : {}),
      })}

      ${renderAgentForm({
        show: Boolean(options.showAgentForm),
        editing: editingAgent,
        runtimeInfo: editingAgentRuntime,
        busyAction,
        ...(options.agentFormError !== undefined ? { formError: options.agentFormError } : {}),
      })}

      <div class="ac-agent-search" data-key="agent-search">
        <input
          id="agent-search-input"
          class="ac-input ac-agent-search-input"
          type="search"
          data-key="agent-search-input"
          placeholder="搜索 Agent：ID、名称、命令、协议、描述或等级 (Tier 1 / Tier 2 / Community)"
          value="${escapeHtml(rawSearchQuery)}"
          autocomplete="off"
          aria-label="搜索 Agent"
        />
        ${
          searching
            ? `<span class="ac-muted ac-agent-search-count">匹配 ${matchCount} 个 Agent</span>`
            : ''
        }
      </div>
      ${groupsHtml}
    </div>
  `;
}

const DEFAULT_TIMEOUT_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '30m', value: '1800000' },
  { label: '1h', value: '3600000' },
  { label: '2h', value: '7200000' },
  { label: '4h', value: '14400000' },
  { label: '不限', value: '' },
];

const MAX_TIMEOUT_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '1h', value: '3600000' },
  { label: '2h', value: '7200000' },
  { label: '4h', value: '14400000' },
  { label: '8h', value: '28800000' },
  { label: '12h', value: '43200000' },
  { label: '不限', value: '' },
];

const IDLE_TIMEOUT_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '5m', value: '300000' },
  { label: '15m', value: '900000' },
  { label: '30m', value: '1800000' },
  { label: '1h', value: '3600000' },
  { label: '关闭', value: '' },
];

function renderTimeoutPresetBar(
  fieldName: string,
  presets: ReadonlyArray<{ label: string; value: string }>,
  currentValue: number | undefined,
  busyAction: boolean,
): string {
  const currentStr =
    currentValue !== undefined && currentValue > 0 ? String(currentValue) : '';
  const disabled = busyAction ? 'disabled' : '';
  return `<div class="ac-timeout-presets" role="group" aria-label="${escapeHtml(fieldName)} 快捷预设">
    ${presets
      .map((preset) => {
        const active = preset.value === currentStr;
        return `<button type="button" class="ac-timeout-preset-btn ${active ? 'is-active' : ''}" data-action="fill-timeout-preset" data-field="${escapeHtml(fieldName)}" data-value="${escapeHtml(preset.value)}" ${disabled}>${escapeHtml(preset.label)}</button>`;
      })
      .join('')}
  </div>`;
}

export interface SchedulingSettingsCardOptions {
  schedulingFormKey?: number | undefined;
  schedulingFormError?: string | undefined;
}

export function renderSchedulingSettingsCard(
  state: DashboardState,
  busyAction: boolean,
  options: SchedulingSettingsCardOptions = {},
): string {
  const schedulingSettings = state.settings.scheduling;
  const snapshot = state.scheduling;
  const schedulingFormKey = options.schedulingFormKey ?? 0;
  const schedulingFormError = options.schedulingFormError;
  const maxConcurrentTasks =
    schedulingSettings?.maxConcurrentTasks ?? snapshot?.maxConcurrentTasks ?? 4;
  const perAgentMap: Record<string, number> = {
    ...(snapshot?.perAgentMaxConcurrency ?? {}),
    ...(schedulingSettings?.perAgentMaxConcurrency ?? {}),
  };
  const rpmBackoffEnabled =
    schedulingSettings?.rpmBackoffEnabled ?? snapshot?.rpmBackoffEnabled ?? true;
  const rpmBackoffMaxWaitMs = schedulingSettings?.rpmBackoffMaxWaitMs ?? 65_000;
  const defaultTaskTimeoutMs = schedulingSettings?.defaultTaskTimeoutMs;
  const maxTaskTimeoutMs = schedulingSettings?.maxTaskTimeoutMs;
  const defaultIdleTimeoutMs = schedulingSettings?.defaultIdleTimeoutMs;
  const perAgentIdleTimeoutMs = schedulingSettings?.perAgentIdleTimeoutMs ?? {};
  const fallbackChains = schedulingSettings?.fallbackChains ?? {};
  const agentList =
    state.settings.agents.length > 0
      ? state.settings.agents.map((agent) => ({ id: agent.id, name: agent.name }))
      : state.agents.map((agent) => ({ id: agent.id, name: agent.name }));
  const agentIds = agentList.map((agent) => agent.id);
  const agentRows = agentList
    .map((agent) => {
      const limit = perAgentMap[agent.id];
      const idleLimit = perAgentIdleTimeoutMs[agent.id];
      const chain = fallbackChains[agent.id];
      return `
        <div class="ac-sched-agent-row">
          <div class="ac-sched-agent-name">
            <strong>${escapeHtml(agent.name)}</strong>
            <span class="ac-muted ac-mono">${escapeHtml(agent.id)}</span>
          </div>
          <div class="ac-field">
            <label class="ac-label">并发上限 (留空表示跟随默认)</label>
            <input class="ac-input" type="number" min="1" step="1" name="perAgentMax:${escapeHtml(agent.id)}" value="${escapeHtml(limit !== undefined ? String(limit) : '')}" placeholder="默认" />
          </div>
          <div class="ac-field">
            <label class="ac-label">无输出看门狗 (毫秒，留空跟随全局，0 为关闭)</label>
            <input class="ac-input" type="number" min="0" step="1000" name="perAgentIdleTimeout:${escapeHtml(agent.id)}" value="${escapeHtml(idleLimit !== undefined ? String(idleLimit) : '')}" placeholder="跟随全局" />
          </div>
          <div class="ac-field">
            <label class="ac-label">Fallback 链 (逗号分隔，格式 agentId 或 agentId:model)</label>
            <input class="ac-input" type="text" name="fallbackChain:${escapeHtml(agent.id)}" value="${escapeHtml(formatFallbackChain(chain))}" placeholder="例如 kimi-acp, dsh:deepseek-reasoner" />
          </div>
        </div>
      `;
    })
    .join('');

  const summaryParts = [
    `并发上限 ${maxConcurrentTasks}`,
    `RPM 退避${rpmBackoffEnabled ? '开' : '关'}`,
  ];
  if (defaultTaskTimeoutMs !== undefined && defaultTaskTimeoutMs > 0) {
    summaryParts.push(`默认超时 ${formatDuration(defaultTaskTimeoutMs)}`);
  }
  if (maxTaskTimeoutMs !== undefined && maxTaskTimeoutMs > 0) {
    summaryParts.push(`上限 ${formatDuration(maxTaskTimeoutMs)}`);
  }
  if (defaultIdleTimeoutMs !== undefined && defaultIdleTimeoutMs > 0) {
    summaryParts.push(`看门狗 ${formatDuration(defaultIdleTimeoutMs)}`);
  }

  return `
    <div class="ac-card ac-sched-settings-card" data-key="sched-settings-card">
      <details class="ac-sched-settings" data-preserve-open data-key="sched-settings">
        <summary class="ac-sched-settings-summary">
          <strong>调度并发与容错配置</strong>
          <span class="ac-muted ac-mono">${escapeHtml(summaryParts.join(' · '))}</span>
        </summary>
        <div id="scheduling-form" class="ac-list" style="gap:8px;" data-form-container="scheduling-form" data-preserve-inputs data-key="scheduling-form:${escapeHtml(String(schedulingFormKey))}" role="region">
          <input type="hidden" name="__agentIds" value="${escapeHtml(agentIds.join(','))}" />
          <div class="ac-grid">
            <div class="ac-field">
              <label class="ac-label">全局最大并发任务数 (maxConcurrentTasks)</label>
              <input class="ac-input" type="number" min="1" step="1" name="maxConcurrentTasks" value="${escapeHtml(String(maxConcurrentTasks))}" required />
            </div>
            <div class="ac-field">
              <label class="ac-label">RPM 退避最大等待 (毫秒)</label>
              <input class="ac-input" type="number" min="0" step="1000" name="rpmBackoffMaxWaitMs" value="${escapeHtml(String(rpmBackoffMaxWaitMs))}" required />
            </div>
            <div class="ac-field">
              <label class="ac-label">默认任务超时 (毫秒，留空表示不限制)</label>
              <input class="ac-input" type="number" min="0" step="1000" name="defaultTaskTimeoutMs" value="${escapeHtml(defaultTaskTimeoutMs !== undefined ? String(defaultTaskTimeoutMs) : '')}" placeholder="留空清除默认超时" />
              ${renderTimeoutPresetBar('defaultTaskTimeoutMs', DEFAULT_TIMEOUT_PRESETS, defaultTaskTimeoutMs, busyAction)}
            </div>
            <div class="ac-field">
              <label class="ac-label">最大任务超时上限 (毫秒，留空表示不限制)</label>
              <input class="ac-input" type="number" min="0" step="1000" name="maxTaskTimeoutMs" value="${escapeHtml(maxTaskTimeoutMs !== undefined ? String(maxTaskTimeoutMs) : '')}" placeholder="留空表示不限制上限" />
              ${renderTimeoutPresetBar('maxTaskTimeoutMs', MAX_TIMEOUT_PRESETS, maxTaskTimeoutMs, busyAction)}
            </div>
            <div class="ac-field">
              <label class="ac-label">默认无输出看门狗 (毫秒，留空或 0 表示关闭)</label>
              <input class="ac-input" type="number" min="0" step="1000" name="defaultIdleTimeoutMs" value="${escapeHtml(defaultIdleTimeoutMs !== undefined ? String(defaultIdleTimeoutMs) : '')}" placeholder="留空或 0 表示关闭" />
              ${renderTimeoutPresetBar('defaultIdleTimeoutMs', IDLE_TIMEOUT_PRESETS, defaultIdleTimeoutMs, busyAction)}
            </div>
            <div class="ac-field">
              <label class="ac-label">RPM 退避开关</label>
              <label class="ac-check-row">
                <input type="checkbox" name="rpmBackoffEnabled" ${rpmBackoffEnabled ? 'checked' : ''} />
                <span>启用 RPM 退避 (rpmBackoffEnabled)</span>
              </label>
            </div>
          </div>
          <div class="ac-field">
            <label class="ac-label">Per-Agent 并发上限、看门狗与 Fallback 链</label>
            <div class="ac-sched-agent-grid">${agentRows || '<div class="ac-muted">暂无已配置 Agent。</div>'}</div>
          </div>
          <div class="ac-control-group">
            <button type="button" class="ac-btn ac-btn--primary ac-btn--sm" data-action="submit-scheduling-form" ${busyAction ? 'disabled' : ''}>保存调度配置</button>
            ${busyAction ? '<span class="ac-muted ac-form-busy">保存中…</span>' : ''}
            <span class="ac-muted">保存后立即生效并持久化到调度配置 (app_update_scheduling)</span>
            ${schedulingFormError ? `<div class="ac-form-error" role="alert">${escapeHtml(schedulingFormError)}</div>` : ''}
          </div>
        </div>
      </details>
    </div>
  `;
}

export interface ModelGovernanceCardOptions {
  governanceFormKey?: number | undefined;
  governanceFormError?: string | undefined;
}

export function renderModelGovernanceCard(
  state: DashboardState,
  busyAction: boolean,
  options: ModelGovernanceCardOptions = {},
): string {
  const governance = state.settings.modelGovernance;
  const governanceFormKey = options.governanceFormKey ?? 0;
  const governanceFormError = options.governanceFormError;
  const hiddenCount = governance?.hiddenModels?.length ?? 0;
  const blockedCount = governance?.blockedModels?.length ?? 0;
  const pinnedCount = governance?.pinnedModels?.length ?? 0;
  const tierCount = governance?.modelTiers ? Object.keys(governance.modelTiers).length : 0;
  const noteCount = governance?.modelNotes ? Object.keys(governance.modelNotes).length : 0;
  const agentRuleCount = governance?.agents ? Object.keys(governance.agents).length : 0;
  const summaryParts: string[] = [];
  if (hiddenCount > 0) summaryParts.push(`隐藏 ${hiddenCount}`);
  if (blockedCount > 0) summaryParts.push(`拉黑 ${blockedCount}`);
  if (pinnedCount > 0) summaryParts.push(`置顶 ${pinnedCount}`);
  if (tierCount > 0) summaryParts.push(`分档 ${tierCount}`);
  if (noteCount > 0) summaryParts.push(`备注 ${noteCount}`);
  if (agentRuleCount > 0) summaryParts.push(`Agent 专属 ${agentRuleCount}`);
  const summaryText = summaryParts.length > 0 ? summaryParts.join(' · ') : '未配置';

  return `
    <div class="ac-card ac-model-governance-card" data-key="model-governance-card">
      <details class="ac-collapsed-group ac-model-governance" data-preserve-open data-key="model-governance">
        <summary class="ac-collapsed-group-summary">
          <span class="ac-collapsed-group-title">全局模型治理（隐藏 / 拉黑 / 置顶 / 分档备注）</span>
          <span class="ac-badge">${escapeHtml(summaryText)}</span>
        </summary>
        <div class="ac-muted ac-model-governance-tip">ⓘ 对所有 Agent 全局生效，并自动合并只读的 &lt;dataDir&gt;/model-governance.json（零网络、不写磁盘，适合外部脚本维护）；清空全部字段后保存可清除全局规则，不会覆盖 config.json 中按 Agent 配置的专属规则。</div>
        <div id="model-governance-form" class="ac-list" style="gap:8px;" data-form-container="model-governance-form" data-preserve-inputs data-key="model-governance-form:${escapeHtml(String(governanceFormKey))}" role="region">
          ${renderModelGovernanceFieldsHtml(governance)}
          <div class="ac-control-group">
            <button type="button" class="ac-btn ac-btn--primary ac-btn--sm" data-action="submit-model-governance-form" ${busyAction ? 'disabled' : ''}>保存全局模型治理</button>
            ${busyAction ? '<span class="ac-muted ac-form-busy">保存中…</span>' : ''}
            <span class="ac-muted">保存后立即生效并持久化到 config.json (app_update_settings)</span>
            ${governanceFormError ? `<div class="ac-form-error" role="alert">${escapeHtml(governanceFormError)}</div>` : ''}
          </div>
        </div>
      </details>
    </div>
  `;
}

export interface FormFieldReader {
  get(name: string): unknown;
  getAll(name: string): unknown[];
  has(name: string): boolean;
}

const SKIPPED_FORM_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image', 'file']);

export function collectFormFields(container: ParentNode): FormFieldReader {
  const values = new Map<string, unknown[]>();
  const append = (name: string, value: unknown): void => {
    const existing = values.get(name);
    if (existing) existing.push(value);
    else values.set(name, [value]);
  };
  const controls = container.querySelectorAll<HTMLElement>(
    'input[name], select[name], textarea[name]',
  );
  for (const element of Array.from(controls)) {
    const name = String(
      (element as { name?: unknown }).name ?? element.getAttribute('name') ?? '',
    );
    if (!name) continue;
    if ((element as HTMLInputElement).disabled === true) continue;
    const tag = element.tagName.toUpperCase();
    if (tag === 'INPUT') {
      const input = element as HTMLInputElement;
      const type = (input.type || 'text').toLowerCase();
      if (SKIPPED_FORM_INPUT_TYPES.has(type)) continue;
      if (type === 'checkbox' || type === 'radio') {
        if (input.checked !== true) continue;
        append(name, input.value || 'on');
        continue;
      }
      append(name, input.value);
      continue;
    }
    if (tag === 'SELECT') {
      const select = element as HTMLSelectElement;
      if (select.multiple) {
        if (select.selectedOptions) {
          for (const option of Array.from(select.selectedOptions)) {
            append(name, option.value);
          }
        } else if (select.options) {
          for (const option of Array.from(select.options)) {
            if (option.selected) append(name, option.value);
          }
        }
      } else {
        append(name, select.value);
      }
      continue;
    }
    if (tag === 'TEXTAREA') {
      append(name, (element as HTMLTextAreaElement).value);
    }
  }
  return {
    get(name: string): unknown {
      const entries = values.get(name);
      return entries && entries.length > 0 ? entries[0] : null;
    },
    getAll(name: string): unknown[] {
      return values.get(name) ?? [];
    },
    has(name: string): boolean {
      return values.has(name);
    },
  };
}

function readModelGovernanceFromFormFields(fd: FormFieldReader): {
  policy: ModelGovernancePolicy;
  hasEntries: boolean;
} {
  const hiddenModels = parseModelPatternListInput(String(fd.get('hiddenModels') ?? ''));
  const blockedModels = parseModelPatternListInput(String(fd.get('blockedModels') ?? ''));
  const pinnedModels = parseModelPatternListInput(String(fd.get('pinnedModels') ?? ''));
  const modelTiers = parseModelKeyValueMapInput(String(fd.get('modelTiers') ?? ''), '模型分档映射');
  const modelNotes = parseModelKeyValueMapInput(String(fd.get('modelNotes') ?? ''), '模型备注映射');
  const policy: ModelGovernancePolicy = {};
  if (hiddenModels.length > 0) policy.hiddenModels = hiddenModels;
  if (blockedModels.length > 0) policy.blockedModels = blockedModels;
  if (pinnedModels.length > 0) policy.pinnedModels = pinnedModels;
  if (Object.keys(modelTiers).length > 0) policy.modelTiers = modelTiers;
  if (Object.keys(modelNotes).length > 0) policy.modelNotes = modelNotes;
  return { policy, hasEntries: Object.keys(policy).length > 0 };
}

export function buildGlobalModelGovernancePayload(
  fd: FormFieldReader,
  existing?: ModelGovernanceConfig,
): Record<string, unknown> {
  const { policy, hasEntries } = readModelGovernanceFromFormFields(fd);
  const existingAgents =
    existing?.agents && Object.keys(existing.agents).length > 0 ? existing.agents : undefined;
  if (!hasEntries && !existingAgents) {
    return { modelGovernance: null };
  }
  const nextGovernance: Record<string, unknown> = { ...policy };
  if (existingAgents) nextGovernance.agents = existingAgents;
  return { modelGovernance: nextGovernance };
}

export function buildSchedulingUpdatePayload(fd: FormFieldReader): Record<string, unknown> {
  const maxConcurrentRaw = String(fd.get('maxConcurrentTasks') ?? '').trim();
  const maxConcurrentTasks = Number(maxConcurrentRaw);
  if (!maxConcurrentRaw || !Number.isInteger(maxConcurrentTasks) || maxConcurrentTasks < 1) {
    throw new Error('全局最大并发任务数必须是不小于 1 的整数');
  }

  const rpmWaitRaw = String(fd.get('rpmBackoffMaxWaitMs') ?? '').trim();
  const rpmBackoffMaxWaitMs = Number(rpmWaitRaw);
  if (!rpmWaitRaw || !Number.isFinite(rpmBackoffMaxWaitMs) || rpmBackoffMaxWaitMs < 0) {
    throw new Error('RPM 退避最大等待时间必须是不小于 0 的数字 (毫秒)');
  }

  const parseOptionalNonNegativeMs = (field: string, label: string): number | null => {
    const raw = String(fd.get(field) ?? '').trim();
    if (!raw) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${label}必须是大于等于 0 的数字 (毫秒) 或留空`);
    }
    return value;
  };

  const defaultTaskTimeoutMs = parseOptionalNonNegativeMs('defaultTaskTimeoutMs', '默认任务超时');
  const maxTaskTimeoutMs = parseOptionalNonNegativeMs('maxTaskTimeoutMs', '最大任务超时上限');
  const defaultIdleTimeoutMs = parseOptionalNonNegativeMs(
    'defaultIdleTimeoutMs',
    '默认无输出看门狗超时',
  );

  if (
    defaultTaskTimeoutMs !== null &&
    defaultTaskTimeoutMs > 0 &&
    maxTaskTimeoutMs !== null &&
    maxTaskTimeoutMs > 0 &&
    defaultTaskTimeoutMs > maxTaskTimeoutMs
  ) {
    throw new Error('默认任务超时不能大于最大任务超时上限');
  }

  const rpmBackoffEnabled = fd.get('rpmBackoffEnabled') !== null;

  const agentIds = String(fd.get('__agentIds') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const uniqueAgentIds = [...new Set(agentIds)];
  const perAgentMaxConcurrency: Record<string, number> = {};
  const perAgentIdleTimeoutMs: Record<string, number | null> = {};
  const fallbackChains: Record<string, FallbackTarget[]> = {};
  for (const agentId of uniqueAgentIds) {
    const limitRaw = String(fd.get(`perAgentMax:${agentId}`) ?? '').trim();
    if (limitRaw) {
      const limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`Agent "${agentId}" 的并发上限必须是不小于 1 的整数`);
      }
      perAgentMaxConcurrency[agentId] = limit;
    }
    if (fd.has(`perAgentIdleTimeout:${agentId}`)) {
      const idleRaw = String(fd.get(`perAgentIdleTimeout:${agentId}`) ?? '').trim();
      if (!idleRaw) {
        perAgentIdleTimeoutMs[agentId] = null;
      } else {
        const idleVal = Number(idleRaw);
        if (!Number.isFinite(idleVal) || idleVal < 0) {
          throw new Error(`Agent "${agentId}" 的无输出看门狗必须是不小于 0 的数字 (毫秒)`);
        }
        perAgentIdleTimeoutMs[agentId] = idleVal;
      }
    }
    const chainRaw = String(fd.get(`fallbackChain:${agentId}`) ?? '');
    fallbackChains[agentId] = parseFallbackChainInput(chainRaw);
  }

  return {
    maxConcurrentTasks,
    perAgentMaxConcurrency,
    rpmBackoffEnabled,
    rpmBackoffMaxWaitMs,
    defaultTaskTimeoutMs,
    maxTaskTimeoutMs,
    defaultIdleTimeoutMs,
    ...(Object.keys(perAgentIdleTimeoutMs).length > 0 ? { perAgentIdleTimeoutMs } : {}),
    fallbackChains,
  };
}

export function buildAgentSavePayload(
  fd: FormFieldReader,
  existing?: AgentConfig,
): Record<string, unknown> {
  const id = String(fd.get('id') ?? '').trim();
  if (!id) {
    throw new Error('Agent ID 不能为空');
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error('Agent ID 仅支持字母、数字、下划线和连字符');
  }
  const name = String(fd.get('name') ?? '').trim();
  if (!name) {
    throw new Error('显示名称不能为空');
  }
  const protocol = String(fd.get('protocol') ?? 'acp') as 'acp' | 'cli' | 'host';
  const command =
    protocol === 'host'
      ? existing?.command || 'host'
      : String(fd.get('command') ?? '').trim();
  if (protocol !== 'host' && !command) {
    throw new Error('可执行命令不能为空');
  }
  const argsStr = protocol === 'host' ? '' : String(fd.get('args') ?? '').trim();
  const args = argsStr ? argsStr.split(/\s+/) : [];
  const fallbackRaw = protocol === 'host' ? '' : String(fd.get('fallbackCommands') ?? '').trim();
  const fallbackCommands = fallbackRaw ? fallbackRaw.split(/[\s,]+/).filter(Boolean) : [];
  const defaultModel = String(fd.get('defaultModel') ?? '').trim();
  const defaultReasoningEffort = String(fd.get('defaultReasoningEffort') ?? '').trim();
  const capabilities = fd
    .getAll('capabilities')
    .map((entry) => String(entry).trim())
    .filter(
      (entry): entry is AgentCapability =>
        entry === 'computer-use' || entry === 'vision' || entry === 'browser',
    );
  const modelGovernanceFields = readModelGovernanceFromFormFields(fd);

  const payload: Record<string, unknown> = {
    id,
    name,
    protocol,
    command,
    ...(fallbackCommands.length > 0 ? { fallbackCommands } : {}),
    args,
    enabled: existing?.enabled ?? true,
    capabilities,
    defaultModel: defaultModel || null,
    defaultReasoningEffort: defaultReasoningEffort || null,
    ...(existing?.description ? { description: existing.description } : {}),
    ...(existing?.env ? { env: existing.env } : {}),
  };

  if (modelGovernanceFields.hasEntries) {
    payload.modelGovernance = modelGovernanceFields.policy;
  } else if (existing?.modelGovernance) {
    payload.modelGovernance = null;
  }

  if (protocol === 'cli') {
    const promptVia = String(fd.get('promptVia') ?? 'arg') as 'arg' | 'stdin';
    const outputFormat = String(fd.get('outputFormat') ?? 'text') as 'text' | 'ndjson';
    const ndjsonDialect = String(fd.get('ndjsonDialect') ?? 'dsh').trim();
    const tplRaw = String(fd.get('argsTemplate') ?? '').trim();
    const resumeRaw = String(fd.get('resumeArgsTemplate') ?? '').trim();
    const resumeArgsTemplate = resumeRaw ? resumeRaw.split(/\s+/).filter(Boolean) : undefined;
    payload.cliOptions = {
      promptVia,
      outputFormat,
      ...(outputFormat === 'ndjson' && ndjsonDialect ? { ndjsonDialect } : {}),
      argsTemplate: tplRaw ? tplRaw.split(/\s+/) : [],
      ...(resumeArgsTemplate?.length ? { resumeArgsTemplate } : {}),
      ...(existing?.cliOptions?.sessionIdField
        ? { sessionIdField: existing.cliOptions.sessionIdField }
        : {}),
      ...(existing?.cliOptions?.permissionArgs
        ? { permissionArgs: existing.cliOptions.permissionArgs }
        : {}),
    };
  }

  return payload;
}

export function buildQuotaUpdatePayload(fd: FormFieldReader): Record<string, unknown> {
  const agentId = String(fd.get('agentId') ?? '').trim();
  if (!agentId) {
    throw new Error('Agent ID 不能为空');
  }
  const readOptionalNumber = (name: string): number | undefined => {
    const raw = String(fd.get(name) ?? '').trim();
    if (!raw) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`字段 ${name} 必须是非负数字`);
    }
    return value;
  };
  const warnRaw = String(fd.get('warnThresholdPct') ?? '').trim();
  const warnThresholdPct = warnRaw ? Number(warnRaw) : 80;
  if (!Number.isFinite(warnThresholdPct) || warnThresholdPct < 1 || warnThresholdPct > 100) {
    throw new Error('预警阈值必须在 1 到 100 之间');
  }
  const enforcement = String(fd.get('enforcement') ?? 'warn') === 'block' ? 'block' : 'warn';
  const currency = String(fd.get('currency') ?? 'USD').trim() || 'USD';
  const dailyTokenLimit = readOptionalNumber('dailyTokenLimit');
  const monthlyTokenLimit = readOptionalNumber('monthlyTokenLimit');
  const dailyCostLimit = readOptionalNumber('dailyCostLimit');
  const monthlyCostLimit = readOptionalNumber('monthlyCostLimit');
  const rpmLimit = readOptionalNumber('rpmLimit');
  const tpmLimit = readOptionalNumber('tpmLimit');
  const inputPerMillion = readOptionalNumber('inputPerMillion');
  const outputPerMillion = readOptionalNumber('outputPerMillion');
  const cachedInputPerMillion = readOptionalNumber('cachedInputPerMillion');
  const pricing =
    inputPerMillion !== undefined ||
    outputPerMillion !== undefined ||
    cachedInputPerMillion !== undefined
      ? {
          currency,
          inputPerMillion: inputPerMillion ?? 0,
          outputPerMillion: outputPerMillion ?? 0,
          ...(cachedInputPerMillion !== undefined ? { cachedInputPerMillion } : {}),
        }
      : undefined;
  return {
    agentId,
    ...(dailyTokenLimit !== undefined ? { dailyTokenLimit } : {}),
    ...(monthlyTokenLimit !== undefined ? { monthlyTokenLimit } : {}),
    ...(dailyCostLimit !== undefined ? { dailyCostLimit } : {}),
    ...(monthlyCostLimit !== undefined ? { monthlyCostLimit } : {}),
    ...(rpmLimit !== undefined ? { rpmLimit } : {}),
    ...(tpmLimit !== undefined ? { tpmLimit } : {}),
    warnThresholdPct,
    enforcement,
    ...(pricing ? { pricing } : {}),
  };
}
