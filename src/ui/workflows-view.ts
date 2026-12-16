import type {
  CostInfo,
  DashboardState,
  FallbackTarget,
  PendingApproval,
  SchedulingSnapshot,
  TaskRecord,
  WorkflowNode,
  WorkflowNodeStatus,
  WorkflowPattern,
  WorkflowRecord,
  WorkflowStatus,
} from '../shared/types.js';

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
};

export interface WorkflowsViewOptions {
  busyAction: boolean;
  selectedNode?: { workflowId: string; nodeId: string } | undefined;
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

export function renderSchedulingBar(
  scheduling: SchedulingSnapshot | undefined,
  busyAction: boolean,
  agents?: ReadonlyArray<{ id: string; name: string }>,
): string {
  if (!scheduling) return '';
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
      const limit = scheduling.perAgentMaxConcurrency[agentId];
      const runningText = limit !== undefined ? `运行 ${running}/${limit}` : `运行 ${running}`;
      const queuedText = queued > 0 ? ` · 排队 ${queued}` : '';
      return `<span class="ac-sched-agent-pill" title="${escapeHtml(`Agent ${name} (${agentId})`)}"><span class="ac-mono">${escapeHtml(name)}</span> ${escapeHtml(`${runningText}${queuedText}`)}</span>`;
    })
    .filter(Boolean)
    .join('');

  const queuedBadge =
    scheduling.queuedCount > 0
      ? ` <span class="ac-badge ac-badge--warn">${scheduling.queuedCount}</span>`
      : '';

  return `
    <section class="ac-sched-bar" aria-label="调度队列状态">
      <div class="ac-sched-stats">
        <span class="ac-badge ac-badge--info">调度池</span>
        <span class="ac-sched-chip">运行中 ${scheduling.runningGlobal} / ${scheduling.maxConcurrentTasks}</span>
        <span class="ac-sched-chip ${scheduling.queuedCount > 0 ? 'ac-sched-chip--warn' : ''}">排队中 ${scheduling.queuedCount}${queuedBadge}</span>
        <span class="ac-sched-chip ${scheduling.rpmBackoffEnabled ? 'ac-sched-chip--ok' : 'ac-sched-chip--muted'}">RPM 退避: ${scheduling.rpmBackoffEnabled ? '开' : '关'}</span>
        ${agentPills ? `<span class="ac-sched-agents">${agentPills}</span>` : ''}
      </div>
      <div class="ac-control-group">
        <button class="ac-btn ac-btn--sm" data-action="prune-orphan-worktrees" ${busyAction ? 'disabled' : ''}>清理孤儿 Worktree</button>
      </div>
    </section>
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
          ${attempts > 1 ? `<span class="ac-badge ac-badge--warn" style="margin-left:4px;">#${attempts}</span>` : ''}
          ${(task?.fallbackHistory?.length ?? 0) > 0 ? '<span class="ac-badge ac-badge--warn" style="margin-left:4px;">FB</span>' : ''}
        </div>
        <button class="ac-btn ac-btn--sm" data-action="select-wf-node" data-wf-id="${workflowId}" data-node-id="${nodeId}">收起</button>
      </div>
      <div class="ac-muted ac-mono">
        Agent: ${escapeHtml(node.agentId ?? '默认')}${node.model ? ` · 模型: ${escapeHtml(node.model)}` : ''}${node.reasoningEffort ? ` · 推理: ${escapeHtml(node.reasoningEffort)}` : ''} · 工作区: ${escapeHtml(node.workspaceMode)}${attempts > 0 ? ` · 尝试次数: ${attempts}` : ''}${durationMs !== undefined ? ` · 耗时: ${escapeHtml(formatDuration(durationMs))}` : ''}
      </div>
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

function renderWorkflowCard(
  workflow: WorkflowRecord,
  taskById: ReadonlyMap<string, TaskRecord>,
  now: number,
  options: WorkflowsViewOptions,
): string {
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
    ? `<span class="ac-badge ac-badge--warn" style="margin-left:4px;" title="${escapeHtml(workflow.budgetExceededReason)}">预算超限: ${escapeHtml(truncateVisual(workflow.budgetExceededReason, 30))}</span>`
    : '';

  return `
    <article class="ac-card ac-wf-card" data-key="wf:${escapeHtml(workflow.workflowId)}" data-wf-id="${escapeHtml(workflow.workflowId)}">
      <div class="ac-card-row">
        <div>
          <span class="ac-badge ac-badge--info">${escapeHtml(patternLabel)}</span>
          <span class="${workflowStatusBadgeClass(workflow.status)}" style="margin-left:4px;">${escapeHtml(statusLabel)}</span>
          <strong class="ac-card-title" style="margin-left:6px;">${escapeHtml(workflow.name || workflow.workflowId)}</strong>
          <span class="ac-muted ac-mono" style="margin-left:6px;">${escapeHtml(workflow.workflowId)}</span>
          ${budgetWarning}
        </div>
        <div class="ac-muted ac-mono">
          节点 ${completedNodes} / ${totalNodes} · 耗时 ${elapsedHtml}
        </div>
      </div>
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

export function renderWorkflowsSection(
  workflows: WorkflowRecord[],
  tasks: TaskRecord[],
  now: number,
  options: WorkflowsViewOptions,
): string {
  if (workflows.length === 0) return '';
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  const cards = workflows
    .map((workflow) => renderWorkflowCard(workflow, taskById, now, options))
    .join('');
  return `
    <section class="ac-wf-section">
      <div class="ac-card-row">
        <div>
          <strong>多任务编排工作流</strong>
          <span class="ac-muted" style="margin-left:6px;">${workflows.length} 个</span>
        </div>
        <span class="ac-muted">点击 DAG 节点可查看详情、重试或处理门禁</span>
      </div>
      <div class="ac-list">${cards}</div>
    </section>
  `;
}

export function renderTaskBadges(task: TaskRecord): string {
  const badges: string[] = [];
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

  const retryParts: string[] = [];
  if (task.timeoutMs !== undefined) {
    retryParts.push(`超时 ${formatDuration(task.timeoutMs)}`);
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

export function renderTaskFilterToggle(input: {
  workflowCount: number;
  workflowTaskCount: number;
  visibleTaskCount: number;
  totalTaskCount: number;
  showAllTasks: boolean;
  busyAction: boolean;
}): string {
  if (input.workflowCount === 0 && input.workflowTaskCount === 0) return '';
  const label = input.showAllTasks
    ? `仅看独立任务（隐藏 ${input.workflowTaskCount} 个工作流子任务）`
    : `显示全部任务（含 ${input.workflowTaskCount} 个工作流子任务）`;
  return `
    <div class="ac-task-filter-bar">
      <div class="ac-control-group">
        <span class="ac-label">外部任务</span>
        <button class="ac-btn ac-btn--sm" data-action="toggle-workflow-tasks" ${input.busyAction ? 'disabled' : ''}>${label}</button>
      </div>
      <span class="ac-muted">显示 ${input.visibleTaskCount} / ${input.totalTaskCount}</span>
    </div>
  `;
}

export function renderSchedulingSettingsCard(
  state: DashboardState,
  busyAction: boolean,
): string {
  const schedulingSettings = state.settings.scheduling;
  const snapshot = state.scheduling;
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
  const fallbackChains = schedulingSettings?.fallbackChains ?? {};
  const agentList =
    state.settings.agents.length > 0
      ? state.settings.agents.map((agent) => ({ id: agent.id, name: agent.name }))
      : state.agents.map((agent) => ({ id: agent.id, name: agent.name }));
  const agentIds = agentList.map((agent) => agent.id);
  const agentRows = agentList
    .map((agent) => {
      const limit = perAgentMap[agent.id];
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
            <label class="ac-label">Fallback 链 (逗号分隔，格式 agentId 或 agentId:model)</label>
            <input class="ac-input" type="text" name="fallbackChain:${escapeHtml(agent.id)}" value="${escapeHtml(formatFallbackChain(chain))}" placeholder="例如 kimi-acp, dsh:deepseek-reasoner" />
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <div class="ac-card ac-sched-settings-card">
      <details class="ac-sched-settings" open data-preserve-open data-key="sched-settings">
        <summary class="ac-sched-settings-summary">
          <strong>调度并发与容错配置</strong>
          <span class="ac-muted">全局并发 · Per-Agent 并发上限 · RPM 退避 · 默认超时 · Fallback 链</span>
        </summary>
        <form id="scheduling-form" class="ac-list" style="gap:8px;">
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
            <label class="ac-label">Per-Agent 并发上限与 Fallback 链</label>
            <div class="ac-sched-agent-grid">${agentRows || '<div class="ac-muted">暂无已配置 Agent。</div>'}</div>
          </div>
          <div class="ac-control-group">
            <button type="submit" class="ac-btn ac-btn--primary ac-btn--sm" ${busyAction ? 'disabled' : ''}>保存调度配置</button>
            <span class="ac-muted">保存后立即生效并持久化到调度配置 (app_update_scheduling)</span>
          </div>
        </form>
      </details>
    </div>
  `;
}

export function buildSchedulingUpdatePayload(fd: FormData): Record<string, unknown> {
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

  const timeoutRaw = String(fd.get('defaultTaskTimeoutMs') ?? '').trim();
  let defaultTaskTimeoutMs: number | null;
  if (!timeoutRaw) {
    defaultTaskTimeoutMs = null;
  } else {
    const timeoutValue = Number(timeoutRaw);
    if (!Number.isFinite(timeoutValue) || timeoutValue < 0) {
      throw new Error('默认任务超时必须是大于等于 0 的数字 (毫秒) 或留空');
    }
    defaultTaskTimeoutMs = timeoutValue;
  }

  const rpmBackoffEnabled = fd.get('rpmBackoffEnabled') !== null;

  const agentIds = String(fd.get('__agentIds') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const uniqueAgentIds = [...new Set(agentIds)];
  const perAgentMaxConcurrency: Record<string, number> = {};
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
    const chainRaw = String(fd.get(`fallbackChain:${agentId}`) ?? '');
    fallbackChains[agentId] = parseFallbackChainInput(chainRaw);
  }

  return {
    maxConcurrentTasks,
    perAgentMaxConcurrency,
    rpmBackoffEnabled,
    rpmBackoffMaxWaitMs,
    defaultTaskTimeoutMs,
    fallbackChains,
  };
}
