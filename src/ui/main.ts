import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import type {
  AgentQuotaStatus,
  AgentUsageSummary,
  DashboardState,
  DiffSummary,
  ModelUsageSummary,
  PendingApproval,
  PermissionTier,
  TaskRecord,
  UsageDashboardSummary,
  UsageTimeRange,
  WorkflowMergeResult,
} from '../shared/types.js';
import { APP_VERSION } from '../shared/version.js';
import {
  buildAgentSavePayload,
  buildGlobalModelGovernancePayload,
  buildQuotaUpdatePayload,
  buildSchedulingUpdatePayload,
  collectFormFields,
  isAttentionTask,
  isAttentionWorkflow,
  isTerminalTaskStatus,
  isTerminalWorkflowStatus,
  renderAgentsTabView,
  renderBatchApprovalBar,
  renderBoardToolbar,
  renderHeaderView,
  renderHostReasoningSelectContent,
  renderTaskCard as renderTaskCardView,
  renderWorkflowCards,
  taskHasActiveWorktree,
  workflowHasUnmergedWorktrees,
} from './workflows-view.js';
import type { BoardFilter, WorkflowsViewOptions } from './workflows-view.js';
import { computePollDelayMs, patchElementHtml } from './dom-patch.js';

type WebBridgeInitialTab = 'workers' | 'agents' | 'usage';

interface WebBridgeConfig {
  token: string;
  hostPlatform?: string;
  initialTab?: WebBridgeInitialTab;
}

type ManagedFormId =
  | 'agent-form'
  | 'quota-form'
  | 'scheduling-form'
  | 'model-governance-form';

declare global {
  interface Window {
    __AC_WEB_BRIDGE__?: WebBridgeConfig;
  }
}

// Matches @modelcontextprotocol/sdk's zod-compat.js: a non-Zod-v4 schema only needs safeParse().
const passthroughErrorSchema = {
  safeParse(data: unknown) {
    const obj = data && typeof data === 'object' ? (data as { isError?: boolean }) : {};
    return { success: true as const, data: obj };
  },
} as unknown as Parameters<typeof app.request>[1];

// autoResize must stay off: Qoder only wants explicit size-changed notifications while inline.
const app = new App(
  { name: 'Agent Commander', version: APP_VERSION },
  { availableDisplayModes: ['inline', 'fullscreen'] },
  { autoResize: false },
);

let currentState: DashboardState | undefined;
let activeTab: 'workers' | 'agents' | 'usage' = 'workers';
let usageRange: UsageTimeRange = 'today';
let editingQuotaAgentId: string | undefined;
let exportModal: { format: 'json' | 'csv'; content: string } | undefined;
let confirmResetUsage = false;
let busyAction = false;
let inFlightPoll = false;
let pollTimer: number | undefined;
let toastTimer: number | undefined;
let toastMessage: { text: string; isError?: boolean } | undefined;
let diffModal: { taskId: string; diff: DiffSummary; worktreePath?: string } | undefined;
let artifactModal: { taskId: string; artifactId: string } | undefined;
let showAgentForm = false;
let editingAgentId: string | undefined;
let agentSearchQuery = '';
let experimentalAgentsExpanded = false;
let hostContext: McpUiHostContext | undefined;
let closed = false;
let selectedWorkflowNode: { workflowId: string; nodeId: string } | undefined;
let showAllWorkflowTasks = false;
let boardFilter: BoardFilter = 'all';
let historyVisibleLimit = 12;
let cleanupBarOpen = false;
let confirmDeleteTaskId: string | undefined;
let confirmDeleteWorkflowId: string | undefined;
const expandedTaskIds = new Set<string>();
const collapsedTaskIds = new Set<string>();
const expandedWorkflowIds = new Set<string>();
const collapsedWorkflowIds = new Set<string>();
export const MAX_TASK_DETAIL_CACHE_ENTRIES = 64;
const taskDetailCache = new Map<string, TaskRecord>();
const loadingTaskDetailIds = new Set<string>();
const artifactDataUrlCache = new Map<string, string>();
const loadingArtifactKeys = new Set<string>();
let serverTimeOffsetMs = 0;
let loadedUsageVersion: string | undefined;
let elapsedTimer: number | undefined;
let sizeReportRaf: number | undefined;
let resizeTimer: number | undefined;
let lastReportedHeight = 0;
let usageFetchInFlight = false;
let schedulingFormResetSeq = 0;
let governanceFormResetSeq = 0;
const formErrors: Partial<Record<ManagedFormId, string>> = {};
let standalonePreview = false;
let webBridge: WebBridgeConfig | undefined;
let webBridgeThemeCleanup: (() => void) | undefined;

interface ShellSlots {
  header: HTMLElement;
  toast: HTMLElement;
  approvals: HTMLElement;
  tabs: HTMLElement;
  main: HTMLElement;
  footer: HTMLElement;
  diffModal: HTMLElement;
  exportModal: HTMLElement;
  artifactModal: HTMLElement;
}

let shellSlots: ShellSlots | undefined;

const CONNECTING_HTML = `<div class="ac-shell"><div class="ac-empty">正在连接 Agent Commander 服务...</div></div>`;

const SHELL_SKELETON_HTML = `
  <div class="ac-shell">
    <div id="ac-header-slot" class="ac-slot"></div>
    <div id="ac-toast-slot" class="ac-slot"></div>
    <div id="ac-approvals-slot" class="ac-slot"></div>
    <div id="ac-tabs-slot" class="ac-slot"></div>
    <div id="ac-main-slot" class="ac-slot"></div>
    <div id="ac-footer-slot" class="ac-slot"></div>
  </div>
  <div id="ac-diff-modal-slot" class="ac-slot"></div>
  <div id="ac-export-modal-slot" class="ac-slot"></div>
  <div id="ac-artifact-modal-slot" class="ac-slot"></div>
`;

function toFileUri(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${normalized}`;
  }
  return `file://${normalized.startsWith('/') ? '' : '/'}${normalized}`;
}

function normalizeFsPath(filePath: string): string {
  return /^[a-zA-Z]:\\/.test(filePath) ? filePath.replace(/\\/g, '/') : filePath;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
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

function formatCostGrouped(costs: Record<string, number>): string {
  const entries = Object.entries(costs);
  if (entries.length === 0) return '--';
  return entries.map(([currency, amount]) => formatCostAmount(amount, currency)).join(' · ');
}

function formatAverageSpeed(
  avgOutputTokensPerSec: number | undefined,
  avgCharsPerSec: number | undefined,
): string {
  if (avgOutputTokensPerSec !== undefined) return `${avgOutputTokensPerSec.toFixed(1)} tok/s`;
  if (avgCharsPerSec !== undefined) return `${avgCharsPerSec.toFixed(1)} chars/s`;
  return '--';
}

function formatTtftSeconds(ttftMs: number | undefined): string {
  if (ttftMs === undefined || !Number.isFinite(ttftMs)) return '--';
  return `${(ttftMs / 1000).toFixed(1)}s`;
}

function formatPctText(pct: number): string {
  const rounded = Math.round(pct * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function quotaBadge(quota: AgentQuotaStatus): { label: string; className: string } {
  if (quota.blocked) return { label: '已阻断', className: 'ac-badge ac-badge--danger' };
  if (quota.level === 'exceeded') return { label: '超额', className: 'ac-badge ac-badge--danger' };
  if (quota.level === 'warning') return { label: '预警', className: 'ac-badge ac-badge--warn' };
  return { label: '正常', className: 'ac-badge ac-badge--ok' };
}

function enforcementText(enforcement: AgentQuotaStatus['enforcement']): string {
  return enforcement === 'block' ? '超额阻断' : '仅预警';
}

interface PricingPreset {
  key: string;
  label: string;
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion: number;
}

const PRICING_PRESETS: PricingPreset[] = [
  {
    key: 'deepseek',
    label: 'DeepSeek',
    currency: 'USD',
    inputPerMillion: 0.27,
    outputPerMillion: 1.1,
    cachedInputPerMillion: 0.07,
  },
  {
    key: 'claude-sonnet',
    label: 'Claude Sonnet',
    currency: 'USD',
    inputPerMillion: 3,
    outputPerMillion: 15,
    cachedInputPerMillion: 0.3,
  },
  {
    key: 'gpt-4o',
    label: 'GPT-4o',
    currency: 'USD',
    inputPerMillion: 2.5,
    outputPerMillion: 10,
    cachedInputPerMillion: 1.25,
  },
  {
    key: 'gemini-pro',
    label: 'Gemini Pro',
    currency: 'USD',
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    cachedInputPerMillion: 0.3125,
  },
];

function setToast(text: string, isError = false): void {
  if (closed) return;
  toastMessage = { text, isError };
  render();
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    toastTimer = undefined;
    if (toastMessage?.text === text) {
      toastMessage = undefined;
      render();
    }
  }, 4500);
}

function applyPayload(structured: unknown): void {
  if (closed) return;
  if (!structured || typeof structured !== 'object') return;
  const obj = structured as Record<string, unknown>;

  if (obj.unchanged === true) {
    const serverTime = typeof obj.serverTime === 'number' ? obj.serverTime : undefined;
    if (serverTime !== undefined) {
      serverTimeOffsetMs = serverTime - Date.now();
      if (currentState) currentState.serverTime = serverTime;
    }
    if (currentState && typeof obj.probingAgents === 'boolean') {
      currentState.probingAgents = obj.probingAgents;
    }
    if (currentState && typeof obj.stateVersion === 'string') {
      currentState.stateVersion = obj.stateVersion;
    }
    schedulePolling();
    return;
  }

  let nextState: DashboardState | undefined;
  if (obj.state && typeof obj.state === 'object') {
    nextState = obj.state as DashboardState;
  } else if (obj.settings && obj.agents && obj.tasks) {
    nextState = obj as unknown as DashboardState;
  }
  if (nextState) {
    if (typeof nextState.serverTime === 'number') {
      serverTimeOffsetMs = nextState.serverTime - Date.now();
    }
    if (nextState.usageSummary) {
      loadedUsageVersion = nextState.stateVersion;
    } else if (activeTab !== 'usage' && currentState?.usageSummary) {
      // Keep the last usage snapshot as a stale preview until the usage tab asks for fresh data.
      nextState.usageSummary = currentState.usageSummary;
    }
    currentState = nextState;
  }

  let switchedToUsage = false;
  if (obj.initialTab === 'usage') {
    activeTab = 'usage';
    switchedToUsage = true;
    const summary = currentState?.usageSummary;
    if (summary && ['today', '7d', '30d', 'all'].includes(summary.range)) {
      usageRange = summary.range;
    }
  } else if (obj.initialTab === 'workers' || obj.initialTab === 'agents') {
    activeTab = obj.initialTab;
  }
  schedulePolling();
  render();
  if (switchedToUsage && needsUsageFetch()) {
    void fetchUsageForCurrentTab();
  }
}

async function applyMutationState(sc: Record<string, unknown> | undefined): Promise<void> {
  if (!sc) return;
  applyPayload(sc);
  if (activeTab !== 'usage') return;
  const stateObj = (
    sc.state && typeof sc.state === 'object' ? sc.state : sc
  ) as { usageSummary?: UsageDashboardSummary };
  const summary = stateObj.usageSummary;
  if (summary?.range !== usageRange) {
    const fresh = await callServer('app_get_state', { usageRange, includeUsage: true });
    if (fresh) applyPayload(fresh);
  }
}

function usageQueryArgs(): { usageRange: UsageTimeRange; includeUsage: boolean } {
  return { usageRange, includeUsage: activeTab === 'usage' };
}

function needsUsageFetch(): boolean {
  if (!currentState) return true;
  if (!currentState.usageSummary) return true;
  if (currentState.usageSummary.range !== usageRange) return true;
  return loadedUsageVersion !== currentState.stateVersion;
}

async function fetchUsageForCurrentTab(): Promise<void> {
  if (closed || usageFetchInFlight) return;
  usageFetchInFlight = true;
  try {
    const sc = await callServer('app_get_state', { usageRange, includeUsage: true });
    if (sc) applyPayload(sc);
  } catch {
    // Background prefetch only; polling or a manual action will retry.
  } finally {
    usageFetchInFlight = false;
  }
}

function hasActiveWork(): boolean {
  if (!currentState) return false;
  const hasActiveTask = currentState.tasks.some(
    (t) => t.status === 'running' || t.status === 'waiting_approval',
  );
  const hasActiveWorkflow = currentState.workflows?.some(
    (w) =>
      w.status === 'running' ||
      w.status === 'waiting_approval' ||
      w.status === 'waiting_gate',
  );
  const hasQueuedTasks =
    (currentState.scheduling?.queuedCount ?? 0) > 0 ||
    currentState.tasks.some((t) => t.status === 'queued');
  return Boolean(hasActiveTask || hasActiveWorkflow || hasQueuedTasks);
}

function hasLiveTimedWork(): boolean {
  if (!currentState) return false;
  if (currentState.tasks.some((task) => task.completedAt === undefined)) return true;
  return Boolean(
    currentState.workflows?.some(
      (workflow) =>
        workflow.completedAt === undefined &&
        (workflow.status === 'running' ||
          workflow.status === 'waiting_approval' ||
          workflow.status === 'waiting_gate'),
    ),
  );
}

function updateElapsedTickers(): void {
  if (closed || document.hidden) return;
  const nodes = document.querySelectorAll<HTMLElement>('[data-elapsed-start]');
  if (nodes.length === 0) return;
  const now = Date.now() + serverTimeOffsetMs;
  for (const node of Array.from(nodes)) {
    const startRaw = node.getAttribute('data-elapsed-start');
    if (!startRaw) continue;
    const start = Number(startRaw);
    if (!Number.isFinite(start)) continue;
    const nextText = formatDuration(Math.max(0, now - start));
    const first = node.firstChild;
    if (first && first.nodeType === 3) {
      if (first.nodeValue !== nextText) first.nodeValue = nextText;
    } else if (node.textContent !== nextText) {
      node.textContent = nextText;
    }
  }
}

function stopElapsedTicker(): void {
  if (elapsedTimer !== undefined) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = undefined;
  }
}

function syncElapsedTicker(): void {
  if (
    closed ||
    document.hidden ||
    !hasLiveTimedWork() ||
    !document.querySelector('[data-elapsed-start]')
  ) {
    stopElapsedTicker();
    return;
  }
  if (elapsedTimer !== undefined) return;
  updateElapsedTickers();
  elapsedTimer = window.setInterval(() => {
    if (
      closed ||
      document.hidden ||
      !hasLiveTimedWork() ||
      !document.querySelector('[data-elapsed-start]')
    ) {
      stopElapsedTicker();
      return;
    }
    updateElapsedTickers();
  }, 1000);
}

function schedulePolling(): void {
  if (closed || !currentState) return;
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  const probingAgents = Boolean(
    currentState.probingAgents || currentState.agents.some((agent) => agent.probing),
  );
  const delayMs = computePollDelayMs({
    hidden: document.hidden,
    probingAgents,
    hasActiveWork: hasActiveWork(),
  });
  if (delayMs === undefined) return;
  pollTimer = window.setTimeout(() => {
    pollTimer = undefined;
    void refreshState(false);
  }, delayMs);
}

function handleVisibilityChange(): void {
  if (closed || standalonePreview) return;
  if (document.hidden) {
    if (pollTimer !== undefined) {
      window.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    stopElapsedTicker();
    return;
  }
  syncElapsedTicker();
  if (currentState) {
    void refreshState(false);
  }
}

interface CallServerOptions {
  onError?: (message: string) => void;
}

async function callServer(
  name: string,
  args: Record<string, unknown>,
  options?: CallServerOptions,
): Promise<Record<string, unknown> | undefined> {
  if (closed) return undefined;
  const reportError = (message: string): undefined => {
    options?.onError?.(message);
    setToast(message, true);
    return undefined;
  };
  if (webBridge) {
    let response: Response;
    try {
      response = await fetch('/api/tool', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AC-Token': webBridge.token,
        },
        body: JSON.stringify({ name, arguments: args }),
      });
    } catch (err) {
      return reportError(errorMessage(err));
    }
    let payload:
      | {
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: unknown;
          isError?: boolean;
          error?: string;
        }
      | undefined;
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      const contentText = payload?.content
        ?.map((c) => (typeof c?.text === 'string' ? c.text : ''))
        .join(' ');
      return reportError(
        payload?.error || contentText || `请求失败 (HTTP ${response.status})`,
      );
    }
    if (!payload) {
      return reportError('服务端返回了无效响应。');
    }
    if (payload.isError) {
      const errText =
        payload.content
          ?.map((c) => (typeof c?.text === 'string' ? c.text : ''))
          .join(' ') || '操作失败';
      return reportError(errText);
    }
    return payload.structuredContent as Record<string, unknown> | undefined;
  }
  const caps = app.getHostCapabilities();
  if (!caps?.serverTools) {
    return reportError('当前视图不支持服务端工具调用。');
  }
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) {
    const errText =
      result.content
        ?.map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
        .join(' ') || '操作失败';
    return reportError(errText);
  }
  return result.structuredContent as Record<string, unknown> | undefined;
}

async function refreshState(forceProbe = false): Promise<void> {
  if (closed || inFlightPoll) return;
  if (
    !forceProbe &&
    (busyAction ||
      showAgentForm ||
      diffModal ||
      editingQuotaAgentId ||
      exportModal ||
      confirmResetUsage ||
      cleanupBarOpen ||
      confirmDeleteTaskId !== undefined ||
      confirmDeleteWorkflowId !== undefined)
  ) {
    schedulePolling();
    return;
  }
  inFlightPoll = true;
  try {
    if (forceProbe) {
      const sc = await callServer('app_refresh_agents', { ...usageQueryArgs() });
      if (sc) applyPayload(sc);
    } else {
      const args: Record<string, unknown> = {
        ...usageQueryArgs(),
        ...(currentState?.stateVersion ? { knownVersion: currentState.stateVersion } : {}),
      };
      const sc = await callServer('app_get_state', args);
      if (sc && !busyAction) applyPayload(sc);
    }
  } catch (err) {
    if (forceProbe) {
      setToast(err instanceof Error ? err.message : String(err), true);
    }
  } finally {
    inFlightPoll = false;
    if (!closed && pollTimer === undefined && currentState) {
      schedulePolling();
    }
  }
}

async function runAction(
  fn: () => Promise<void>,
  onError?: (message: string) => void,
): Promise<void> {
  if (closed || busyAction) return;
  busyAction = true;
  render();
  try {
    await fn();
  } catch (err) {
    const message = errorMessage(err);
    onError?.(message);
    setToast(message, true);
  } finally {
    busyAction = false;
    render();
  }
}

async function openFileInPane(absPath: string): Promise<void> {
  if (closed) return;

  if (webBridge) {
    const copied = await copyTextToClipboard(absPath);
    setToast(
      copied
        ? `已复制文件路径，请在编辑器中打开：${absPath}`
        : `Web 控制面板无法直接打开本地文件，请在编辑器中打开：${absPath}`,
    );
    return;
  }

  // Qoder exposes its local-file bridge through host capabilities.
  const caps = app.getHostCapabilities() as unknown as Record<string, unknown> | undefined;
  const exp = caps?.experimental as Record<string, unknown> | undefined;

  if (exp?.['qoder/files']) {
    try {
      const res = await app.request(
        {
          method: 'qoder/files/open',
          params: { path: normalizeFsPath(absPath) },
        } as unknown as Parameters<typeof app.request>[0],
        passthroughErrorSchema,
      );
      if (!res?.isError) return;
    } catch {
      // Older Qoder builds may not route the bridge yet; try Antigravity below.
    }
  }

  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: toFileUri(absPath) },
      } as unknown as Parameters<typeof app.request>[0],
      passthroughErrorSchema,
    );
    if (!res?.isError) return;
  } catch {
    // Global view or unsupported host returns -32601 / isError
  }

  const copied = await copyTextToClipboard(absPath);
  setToast(
    copied
      ? `当前宿主不支持直接打开本地文件，已复制文件路径：${absPath}`
      : `当前宿主不支持在本次会话中打开本地文件，请在编辑器中直接打开：${absPath}`,
  );
}

function renderPendingApprovals(approvals: PendingApproval[]): string {
  if (approvals.length === 0) return '';
  return `
    <section class="ac-approvals">
      ${renderBatchApprovalBar(approvals, busyAction)}
      ${approvals
        .map(
          (apr) => `
        <div class="ac-approval-card" data-key="apr:${escapeHtml(apr.approvalId)}">
          <div class="ac-approval-head">
            <div>
              <span class="ac-badge ac-badge--danger">待审批 · ${escapeHtml(apr.riskLevel.toUpperCase())}</span>
              <strong style="margin-left:6px;">${escapeHtml(apr.toolName)}</strong>
              <span class="ac-muted ac-mono" style="margin-left:6px;">${escapeHtml(apr.taskId)} / ${escapeHtml(apr.agentId)}</span>
            </div>
            <div class="ac-control-group">
              <button class="ac-btn ac-btn--success ac-btn--sm" data-action="approve" data-id="${escapeHtml(apr.approvalId)}" ${busyAction ? 'disabled' : ''}>允许一次</button>
              <button class="ac-btn ac-btn--danger ac-btn--sm" data-action="deny" data-id="${escapeHtml(apr.approvalId)}" ${busyAction ? 'disabled' : ''}>拒绝</button>
            </div>
          </div>
          <div class="ac-mono">${escapeHtml(apr.summary)}</div>
          <div class="ac-muted">${escapeHtml(apr.reason)}</div>
          ${
            apr.rawInput !== undefined
              ? `<details data-preserve-open data-key="apr-raw:${escapeHtml(apr.approvalId)}"><summary class="ac-muted" style="cursor:pointer;">查看原始参数</summary><pre class="ac-pre">${escapeHtml(JSON.stringify(apr.rawInput, null, 2))}</pre></details>`
              : ''
          }
        </div>
      `,
        )
        .join('')}
    </section>
  `;
}

function mergeTaskWithCachedDetail(task: TaskRecord): TaskRecord {
  if (task.detailLoaded !== false) return task;
  const cached = taskDetailCache.get(task.taskId);
  if (!cached) return task;
  taskDetailCache.delete(task.taskId);
  taskDetailCache.set(task.taskId, cached);
  return {
    ...cached,
    status: task.status,
    updatedAt: Math.max(cached.updatedAt, task.updatedAt),
    ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
    ...(task.worktree !== undefined ? { worktree: task.worktree } : {}),
    ...(task.worktreeState !== undefined ? { worktreeState: task.worktreeState } : {}),
    pendingApprovals: task.pendingApprovals,
    detailLoaded: true,
  };
}

async function loadTaskDetail(taskId: string): Promise<void> {
  if (closed || !taskId || loadingTaskDetailIds.has(taskId) || taskDetailCache.has(taskId)) {
    return;
  }
  loadingTaskDetailIds.add(taskId);
  render();
  try {
    const sc = await callServer('app_get_task_detail', { taskId });
    if (sc && sc.task && typeof sc.task === 'object') {
      taskDetailCache.set(taskId, sc.task as TaskRecord);
      while (taskDetailCache.size > MAX_TASK_DETAIL_CACHE_ENTRIES) {
        const oldestKey = taskDetailCache.keys().next().value;
        if (oldestKey === undefined) break;
        taskDetailCache.delete(oldestKey);
      }
    }
  } catch {
    // Non-fatal: summary fields remain visible and user can retry via button.
  } finally {
    loadingTaskDetailIds.delete(taskId);
    render();
  }
}

async function loadArtifactDataUrl(taskId: string, artifactId: string): Promise<void> {
  const key = `${taskId}:${artifactId}`;
  if (closed || !taskId || !artifactId || artifactDataUrlCache.has(key) || loadingArtifactKeys.has(key)) {
    return;
  }
  loadingArtifactKeys.add(key);
  try {
    const sc = await callServer('app_get_task_artifact', { taskId, artifactId });
    if (sc && typeof sc.dataUrl === 'string' && sc.dataUrl) {
      artifactDataUrlCache.set(key, sc.dataUrl);
      if (artifactDataUrlCache.size > 48) {
        const oldestKey = artifactDataUrlCache.keys().next().value;
        if (oldestKey) artifactDataUrlCache.delete(oldestKey);
      }
      render();
    }
  } catch {
    // Non-fatal: placeholder remains clickable to retry.
  } finally {
    loadingArtifactKeys.delete(key);
  }
}

function prefetchTaskArtifactThumbnails(task: TaskRecord): void {
  const artifacts = task.artifacts;
  if (!artifacts || artifacts.length === 0) return;
  for (const art of artifacts.slice(-4)) {
    const key = `${task.taskId}:${art.artifactId}`;
    if (!artifactDataUrlCache.has(key) && !loadingArtifactKeys.has(key)) {
      void loadArtifactDataUrl(task.taskId, art.artifactId);
    }
  }
}

function renderWorkersTab(state: DashboardState): string {
  const workflows = state.workflows ?? [];
  const workflowTasks = state.tasks.filter((task) => Boolean(task.workflowId));
  const visibleTasks = showAllWorkflowTasks
    ? state.tasks
    : state.tasks.filter((task) => !task.workflowId);
  const activeWorkflows = workflows.filter(isAttentionWorkflow);
  const historyWorkflows = workflows.filter((workflow) => !isAttentionWorkflow(workflow));
  const activeTasks = visibleTasks.filter(isAttentionTask);
  const historyTasks = visibleTasks.filter((task) => !isAttentionTask(task));
  const activeCount = activeWorkflows.length + activeTasks.length;
  const historyCount = historyWorkflows.length + historyTasks.length;
  const totalCount = activeCount + historyCount;

  const workflowOptions: WorkflowsViewOptions = {
    busyAction,
    selectedNode: selectedWorkflowNode,
    expandedWorkflowIds,
    collapsedWorkflowIds,
    confirmDeleteWorkflowId,
  };

  const renderTaskItem = (task: TaskRecord): string => {
    const attention = isAttentionTask(task);
    const expanded = attention
      ? !collapsedTaskIds.has(task.taskId)
      : expandedTaskIds.has(task.taskId);
    const viewTask = expanded ? mergeTaskWithCachedDetail(task) : task;
    if (expanded && viewTask.artifacts?.length) {
      prefetchTaskArtifactThumbnails(viewTask);
    }
    return renderTaskCardView(viewTask, state.serverTime, {
      busyAction,
      expanded,
      confirmDelete: confirmDeleteTaskId === task.taskId,
      detailLoading: loadingTaskDetailIds.has(task.taskId),
      artifactDataUrls: artifactDataUrlCache,
    });
  };

  const sectionHeader = (label: string, count: number): string =>
    `<div class="ac-section-divider"><span class="ac-section-title">${escapeHtml(label)} (${count})</span><span class="ac-section-line" aria-hidden="true"></span></div>`;

  const renderActiveSection = (): string => {
    const cards: string[] = [];
    const workflowsHtml = renderWorkflowCards(
      activeWorkflows,
      state.tasks,
      state.serverTime,
      workflowOptions,
    );
    if (workflowsHtml) cards.push(workflowsHtml);
    for (const task of activeTasks) cards.push(renderTaskItem(task));
    return `
      <section class="ac-board-section ac-board-section--active" data-key="board-active">
        ${sectionHeader('进行中 / 待处理', activeCount)}
        <div class="ac-list ac-board-cards">${cards.join('')}</div>
      </section>
    `;
  };

  const renderHistorySection = (): string => {
    const visibleHistoryTasks = historyTasks.slice(0, historyVisibleLimit);
    const remaining = historyTasks.length - visibleHistoryTasks.length;
    const cards: string[] = [];
    const workflowsHtml = renderWorkflowCards(
      historyWorkflows,
      state.tasks,
      state.serverTime,
      workflowOptions,
    );
    if (workflowsHtml) cards.push(workflowsHtml);
    for (const task of visibleHistoryTasks) cards.push(renderTaskItem(task));
    const moreHtml =
      remaining > 0
        ? `<div class="ac-history-more"><button class="ac-btn ac-btn--sm" data-action="show-more-history" ${busyAction ? 'disabled' : ''}>显示更多历史 (剩余 ${remaining} 条)</button></div>`
        : '';
    return `
      <section class="ac-board-section ac-board-section--history" data-key="board-history">
        ${sectionHeader('历史记录', historyCount)}
        <div class="ac-list ac-board-cards">${cards.join('')}</div>
        ${moreHtml}
      </section>
    `;
  };

  const parts: string[] = [
    renderBoardToolbar({
      filter: boardFilter,
      activeCount,
      historyCount,
      totalCount,
      workflowTaskCount: workflowTasks.length,
      showAllWorkflowTasks,
      scheduling: state.scheduling,
      agents: state.agents,
      busyAction,
      cleanupBarOpen,
    }),
  ];

  if (boardFilter !== 'history' && activeCount > 0) parts.push(renderActiveSection());
  if (boardFilter !== 'active' && historyCount > 0) parts.push(renderHistorySection());

  if (activeCount === 0 && historyCount === 0) {
    const emptyText =
      workflowTasks.length > 0 && !showAllWorkflowTasks
        ? '当前仅有工作流子任务，点击上方「含子任务」可显示全部任务。'
        : '暂无外部派发任务。在主对话中提出编码、重构或测试需求后，外部 Worker 的运行状态、工具流与 Diff 将在此处实时展示。';
    parts.push(`<div class="ac-empty">${emptyText}</div>`);
  } else if (boardFilter === 'active' && activeCount === 0) {
    parts.push('<div class="ac-empty">当前没有进行中的任务或工作流。</div>');
  } else if (boardFilter === 'history' && historyCount === 0) {
    parts.push('<div class="ac-empty">暂无历史记录。</div>');
  }

  return `<div class="ac-list">${parts.join('')}</div>`;
}

function renderAgentsTab(state: DashboardState): string {
  return renderAgentsTabView(state, {
    busyAction,
    showAgentForm,
    editingAgentId,
    searchQuery: agentSearchQuery,
    experimentalExpanded: experimentalAgentsExpanded,
    schedulingFormKey: schedulingFormResetSeq,
    governanceFormKey: governanceFormResetSeq,
    ...(formErrors['agent-form'] !== undefined
      ? { agentFormError: formErrors['agent-form'] }
      : {}),
    ...(formErrors['scheduling-form'] !== undefined
      ? { schedulingFormError: formErrors['scheduling-form'] }
      : {}),
    ...(formErrors['model-governance-form'] !== undefined
      ? { governanceFormError: formErrors['model-governance-form'] }
      : {}),
  });
}

function renderQuotaForm(item: AgentUsageSummary, state: DashboardState): string {
  const quota = state.settings.quotas?.[item.agentId];
  const pricing = quota?.pricing;
  const status = item.quotaStatus;
  const formError = formErrors['quota-form'];
  const currency = pricing?.currency ?? status.currency ?? 'USD';
  const currencyOptions = ['USD', 'CNY'];
  if (!currencyOptions.includes(currency)) currencyOptions.push(currency);
  const enforcement = quota?.enforcement ?? status.enforcement ?? 'warn';
  const inputValue = (value: number | undefined): string =>
    value !== undefined && Number.isFinite(value) ? String(value) : '';
  const warnThresholdPct =
    quota?.warnThresholdPct !== undefined ? String(quota.warnThresholdPct) : '80';

  return `
    <div id="quota-form" class="ac-quota-form" data-agent-id="${escapeHtml(item.agentId)}" data-form-container="quota-form" data-preserve-inputs data-key="quota-form:${escapeHtml(item.agentId)}" role="region">
      <input type="hidden" name="agentId" value="${escapeHtml(item.agentId)}" />
      <div class="ac-card-row">
        <strong>额度与单价配置 · ${escapeHtml(item.agentName)}</strong>
        <span class="ac-muted">数值留空表示不限制 / 不启用该项</span>
      </div>
      <div class="ac-grid">
        <div class="ac-field">
          <label class="ac-label">每日 Token 上限</label>
          <input class="ac-input" type="number" min="0" step="any" name="dailyTokenLimit" value="${escapeHtml(inputValue(quota?.dailyTokenLimit))}" placeholder="例如 2000000" />
        </div>
        <div class="ac-field">
          <label class="ac-label">每月 Token 上限</label>
          <input class="ac-input" type="number" min="0" step="any" name="monthlyTokenLimit" value="${escapeHtml(inputValue(quota?.monthlyTokenLimit))}" placeholder="例如 30000000" />
        </div>
        <div class="ac-field">
          <label class="ac-label">每日费用上限</label>
          <input class="ac-input" type="number" min="0" step="any" name="dailyCostLimit" value="${escapeHtml(inputValue(quota?.dailyCostLimit))}" placeholder="例如 5" />
        </div>
        <div class="ac-field">
          <label class="ac-label">每月费用上限</label>
          <input class="ac-input" type="number" min="0" step="any" name="monthlyCostLimit" value="${escapeHtml(inputValue(quota?.monthlyCostLimit))}" placeholder="例如 100" />
        </div>
        <div class="ac-field">
          <label class="ac-label">每分钟请求上限 (RPM)</label>
          <input class="ac-input" type="number" min="0" step="any" name="rpmLimit" value="${escapeHtml(inputValue(quota?.rpmLimit))}" placeholder="例如 60" />
        </div>
        <div class="ac-field">
          <label class="ac-label">每分钟 Token 上限 (TPM)</label>
          <input class="ac-input" type="number" min="0" step="any" name="tpmLimit" value="${escapeHtml(inputValue(quota?.tpmLimit))}" placeholder="例如 50000" />
        </div>
        <div class="ac-field">
          <label class="ac-label">预警阈值 (%)</label>
          <input class="ac-input" type="number" min="1" max="100" step="1" name="warnThresholdPct" value="${escapeHtml(warnThresholdPct)}" />
        </div>
        <div class="ac-field">
          <label class="ac-label">执行策略</label>
          <select class="ac-select" name="enforcement">
            <option value="warn" ${enforcement === 'warn' ? 'selected' : ''}>仅预警 (warn)</option>
            <option value="block" ${enforcement === 'block' ? 'selected' : ''}>超额阻断 (block)</option>
          </select>
        </div>
        <div class="ac-field">
          <label class="ac-label">计价币种</label>
          <select class="ac-select" name="currency">
            ${currencyOptions
              .map(
                (code) =>
                  `<option value="${escapeHtml(code)}" ${currency === code ? 'selected' : ''}>${escapeHtml(code)}</option>`,
              )
              .join('')}
          </select>
        </div>
        <div class="ac-field">
          <label class="ac-label">输入单价 (每百万 Token)</label>
          <input class="ac-input" type="number" min="0" step="any" name="inputPerMillion" value="${escapeHtml(inputValue(pricing?.inputPerMillion))}" placeholder="例如 2" />
        </div>
        <div class="ac-field">
          <label class="ac-label">输出单价 (每百万 Token)</label>
          <input class="ac-input" type="number" min="0" step="any" name="outputPerMillion" value="${escapeHtml(inputValue(pricing?.outputPerMillion))}" placeholder="例如 8" />
        </div>
        <div class="ac-field">
          <label class="ac-label">缓存输入单价 (每百万 Token，可选)</label>
          <input class="ac-input" type="number" min="0" step="any" name="cachedInputPerMillion" value="${escapeHtml(inputValue(pricing?.cachedInputPerMillion))}" placeholder="例如 0.5" />
        </div>
        <div class="ac-field" style="grid-column: 1 / -1;">
          <label class="ac-label">参考价预设（仅作参考，可手动修改，不会自动提交）</label>
          <div class="ac-preset-bar">
            ${PRICING_PRESETS.map(
              (preset) =>
                `<button type="button" class="ac-btn ac-btn--sm" data-action="apply-pricing-preset" data-preset="${escapeHtml(preset.key)}">${escapeHtml(preset.label)}</button>`,
            ).join('')}
          </div>
        </div>
      </div>
      <div class="ac-control-group">
        <button type="button" class="ac-btn ac-btn--primary ac-btn--sm" data-action="submit-quota-form" ${busyAction ? 'disabled' : ''}>保存额度配置</button>
        ${busyAction ? '<span class="ac-muted ac-form-busy">保存中…</span>' : ''}
        <button type="button" class="ac-btn ac-btn--danger ac-btn--sm" data-action="delete-quota" data-id="${escapeHtml(item.agentId)}" ${busyAction ? 'disabled' : ''}>清除配置</button>
        <button type="button" class="ac-btn ac-btn--sm" data-action="cancel-quota-form" ${busyAction ? 'disabled' : ''}>取消</button>
        ${formError ? `<div class="ac-form-error" role="alert">${escapeHtml(formError)}</div>` : ''}
      </div>
    </div>
  `;
}

function renderAgentQuotaCard(item: AgentUsageSummary, state: DashboardState): string {
  const quota = item.quotaStatus;
  const status = quotaBadge(quota);
  const avgSpeed = formatAverageSpeed(item.avgOutputTokensPerSec, item.avgCharsPerSec);
  const warnThresholdPct = state.settings.quotas?.[item.agentId]?.warnThresholdPct ?? 80;
  const progressItems: Array<{ label: string; pct: number | undefined }> = [
    { label: '日 Token', pct: quota.dailyTokenPct },
    { label: '月 Token', pct: quota.monthlyTokenPct },
    { label: '日费用', pct: quota.dailyCostPct },
    { label: '月费用', pct: quota.monthlyCostPct },
    { label: 'RPM', pct: quota.rpmPct },
    { label: 'TPM', pct: quota.tpmPct },
  ];
  const configuredProgress = progressItems.filter(
    (entry): entry is { label: string; pct: number } => entry.pct !== undefined,
  );
  const progressHtml =
    configuredProgress.length > 0
      ? configuredProgress
          .map((entry) => {
            const width = Math.max(0, Math.min(100, entry.pct));
            const fillClass =
              entry.pct >= 100
                ? 'ac-progress-fill ac-progress-fill--danger'
                : entry.pct >= warnThresholdPct
                  ? 'ac-progress-fill ac-progress-fill--warn'
                  : 'ac-progress-fill';
            return `
              <div class="ac-progress-row">
                <div class="ac-progress-head"><span>${escapeHtml(entry.label)}</span><span>${escapeHtml(formatPctText(entry.pct))}</span></div>
                <div class="ac-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(width)}">
                  <div class="${fillClass}" style="width:${width}%"></div>
                </div>
              </div>
            `;
          })
          .join('')
      : `<div class="ac-muted">未配置额度上限（仅统计消耗）</div>`;
  const reasonsHtml =
    quota.reasons.length > 0
      ? `<ul class="ac-reasons">${quota.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join('')}</ul>`
      : '';

  return `
    <div class="ac-card ac-quota-card" data-key="quota:${escapeHtml(item.agentId)}">
      <div class="ac-card-row">
        <div>
          <strong>${escapeHtml(item.agentName)}</strong>
          <span class="ac-muted ac-mono" style="margin-left:5px;">${escapeHtml(item.agentId)}</span>
          <span class="${status.className}" style="margin-left:5px;" title="${escapeHtml(quota.reasons.join('; '))}">${status.label}</span>
          <span class="ac-badge ${quota.enforcement === 'block' ? 'ac-badge--danger' : 'ac-badge--info'}" style="margin-left:4px;">${escapeHtml(enforcementText(quota.enforcement))}</span>
        </div>
        <button class="ac-btn ac-btn--sm" data-action="edit-quota" data-id="${escapeHtml(item.agentId)}" ${busyAction ? 'disabled' : ''}>配置额度与单价</button>
      </div>
      <div class="ac-muted ac-mono">
        RPM ${quota.rpm}/min · TPM ${escapeHtml(formatCompactNumber(quota.tpm))}/min · 平均速率 ${escapeHtml(avgSpeed)} · 任务 ${item.totalTasks}（活跃 ${item.activeTasks}）
      </div>
      <div class="ac-muted ac-mono">
        今日 ${escapeHtml(formatCompactNumber(quota.todayTokens))} tok · ${escapeHtml(formatCostAmount(quota.todayCost, quota.currency))} · 本月 ${escapeHtml(formatCompactNumber(quota.monthTokens))} tok · ${escapeHtml(formatCostAmount(quota.monthCost, quota.currency))}
      </div>
      ${progressHtml}
      ${reasonsHtml}
      ${editingQuotaAgentId === item.agentId ? renderQuotaForm(item, state) : ''}
    </div>
  `;
}

function renderDailyChart(series: UsageDashboardSummary['dailySeries']): string {
  const maxTokens = Math.max(1, ...series.map((point) => point.totalTokens));
  const cols = series
    .map((point) => {
      const heightPct =
        point.totalTokens > 0 ? Math.max(4, Math.round((point.totalTokens / maxTokens) * 100)) : 0;
      const costText = formatCostGrouped(point.costByCurrency);
      const tooltip = `${point.date} · ${formatCompactNumber(point.totalTokens)} tokens · ${point.tasks} 任务 · ${costText}`;
      const barClass = point.totalTokens > 0 ? 'ac-chart-bar' : 'ac-chart-bar is-empty';
      return `
        <div class="ac-chart-col" title="${escapeHtml(tooltip)}">
          <div class="ac-chart-bar-area">
            <div class="${barClass}" style="height:${heightPct}%"></div>
          </div>
          <div class="ac-chart-label">${escapeHtml(point.date.slice(5))}</div>
        </div>
      `;
    })
    .join('');
  return `<div class="ac-chart" role="img" aria-label="近 14 天用量趋势">${cols}</div>`;
}

function renderModelTable(byModel: ModelUsageSummary[]): string {
  if (byModel.length === 0) {
    return `<div class="ac-empty">当前时间范围内暂无模型用量数据。</div>`;
  }
  const rows = byModel
    .map(
      (item) => `
        <tr>
          <td>${escapeHtml(item.agentName)}<span class="ac-muted ac-mono" style="margin-left:4px;">${escapeHtml(item.agentId)}</span></td>
          <td>${escapeHtml(item.model)}</td>
          <td class="ac-num">${item.totalTasks}</td>
          <td class="ac-num">${escapeHtml(formatCompactNumber(item.inputTokens))}</td>
          <td class="ac-num">${escapeHtml(formatCompactNumber(item.outputTokens))}</td>
          <td class="ac-num">${escapeHtml(formatCompactNumber(item.cachedInputTokens))}</td>
          <td class="ac-num">${escapeHtml(formatAverageSpeed(item.avgOutputTokensPerSec, item.avgCharsPerSec))}</td>
          <td class="ac-num">${escapeHtml(formatTtftSeconds(item.avgTtftMs))}</td>
          <td class="ac-num">${escapeHtml(formatCostGrouped(item.totalCostByCurrency))}</td>
        </tr>
      `,
    )
    .join('');
  return `
    <div class="ac-table-wrap">
      <table class="ac-table">
        <thead>
          <tr>
            <th>Agent</th>
            <th>模型</th>
            <th class="ac-num">任务数</th>
            <th class="ac-num">Input</th>
            <th class="ac-num">Output</th>
            <th class="ac-num">Cache</th>
            <th class="ac-num">平均速率</th>
            <th class="ac-num">TTFT</th>
            <th class="ac-num">费用</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderUsageTab(state: DashboardState): string {
  const summary = state.usageSummary;
  const ranges: Array<{ value: UsageTimeRange; label: string }> = [
    { value: 'today', label: '今日' },
    { value: '7d', label: '近 7 天' },
    { value: '30d', label: '近 30 天' },
    { value: 'all', label: '全部' },
  ];
  const toolbar = `
    <div class="ac-card">
      <div class="ac-usage-toolbar">
        <div class="ac-control-group">
          <span class="ac-label">统计范围</span>
          <div class="ac-segmented" role="group" aria-label="用量统计时间范围">
            ${ranges
              .map(
                (range) =>
                  `<button class="ac-seg-btn ${usageRange === range.value ? 'is-active' : ''}" data-action="set-usage-range" data-range="${range.value}" ${busyAction ? 'disabled' : ''}>${range.label}</button>`,
              )
              .join('')}
          </div>
        </div>
        <div class="ac-control-group">
          <button class="ac-btn ac-btn--sm" data-action="export-usage" data-format="json" ${busyAction ? 'disabled' : ''}>导出 JSON</button>
          <button class="ac-btn ac-btn--sm" data-action="export-usage" data-format="csv" ${busyAction ? 'disabled' : ''}>导出 CSV</button>
          ${
            confirmResetUsage
              ? `<button class="ac-btn ac-btn--danger ac-btn--sm" data-action="confirm-reset-usage" ${busyAction ? 'disabled' : ''}>确认清空全部记录</button>
                 <button class="ac-btn ac-btn--sm" data-action="cancel-reset-usage" ${busyAction ? 'disabled' : ''}>取消</button>`
              : `<button class="ac-btn ac-btn--sm" data-action="ask-reset-usage" ${busyAction ? 'disabled' : ''}>清空账本</button>`
          }
        </div>
      </div>
    </div>
  `;

  if (!summary) {
    return `<div class="ac-list">${toolbar}<div class="ac-empty">正在加载用量统计...</div></div>`;
  }

  const totals = summary.totals;
  const successRate =
    totals.totalTasks > 0
      ? `${Math.round((totals.succeededTasks / totals.totalTasks) * 100)}%`
      : '--';
  const tokenSub = `in ${formatCompactNumber(totals.inputTokens)} / out ${formatCompactNumber(totals.outputTokens)} / cache ${formatCompactNumber(totals.cachedInputTokens)}${totals.cachedWriteTokens > 0 ? ` / write ${formatCompactNumber(totals.cachedWriteTokens)}` : ''}${totals.thoughtTokens > 0 ? ` / thought ${formatCompactNumber(totals.thoughtTokens)}` : ''}`;

  return `
    <div class="ac-list">
      ${toolbar}
      <div class="ac-kpi-grid">
        <div class="ac-kpi-card">
          <div class="ac-kpi-label">总 Token 消耗</div>
          <div class="ac-kpi-value">${escapeHtml(formatCompactNumber(totals.totalTokens))}</div>
          <div class="ac-kpi-sub">${escapeHtml(tokenSub)}</div>
        </div>
        <div class="ac-kpi-card">
          <div class="ac-kpi-label">累计费用</div>
          <div class="ac-kpi-value">${escapeHtml(formatCostGrouped(totals.totalCostByCurrency))}</div>
          <div class="ac-kpi-sub">按币种汇总 · ${summary.ledgerCount} 条记录</div>
        </div>
        <div class="ac-kpi-card">
          <div class="ac-kpi-label">平均速率 & 首字延迟</div>
          <div class="ac-kpi-value">${escapeHtml(formatAverageSpeed(totals.avgOutputTokensPerSec, totals.avgCharsPerSec))}</div>
          <div class="ac-kpi-sub">平均 TTFT ${escapeHtml(formatTtftSeconds(totals.avgTtftMs))}</div>
        </div>
        <div class="ac-kpi-card">
          <div class="ac-kpi-label">任务统计与实时频率</div>
          <div class="ac-kpi-value">${totals.totalTasks} 任务</div>
          <div class="ac-kpi-sub">成功率 ${successRate} · RPM ${totals.currentRpm} · TPM ${escapeHtml(formatCompactNumber(totals.currentTpm))}</div>
        </div>
      </div>

      <div class="ac-card">
        <div class="ac-card-row">
          <strong>近 14 天用量趋势</strong>
          <span class="ac-muted">Token 消耗 · 任务数 · 费用（悬停查看明细）</span>
        </div>
        ${renderDailyChart(summary.dailySeries)}
      </div>

      <div class="ac-card">
        <div class="ac-card-row">
          <strong>Agent 额度与速率监控</strong>
          <span class="ac-muted">${summary.byAgent.length} 个 Agent</span>
        </div>
        ${
          summary.byAgent.length > 0
            ? `<div class="ac-list">${summary.byAgent.map((item) => renderAgentQuotaCard(item, state)).join('')}</div>`
            : `<div class="ac-empty">暂无 Agent 用量数据。</div>`
        }
      </div>

      <div class="ac-card">
        <div class="ac-card-row">
          <strong>模型用量明细</strong>
          <span class="ac-muted">${summary.byModel.length} 个模型</span>
        </div>
        ${renderModelTable(summary.byModel)}
      </div>
    </div>
  `;
}

function renderExportModal(): string {
  if (!exportModal) return '';
  return `
    <div class="ac-modal-backdrop" id="export-backdrop">
      <div class="ac-modal">
        <div class="ac-card-row">
          <strong>导出用量账本 (${escapeHtml(exportModal.format.toUpperCase())})</strong>
          <div class="ac-control-group">
            <button class="ac-btn ac-btn--primary ac-btn--sm" data-action="copy-export">复制</button>
            <button class="ac-btn ac-btn--sm" data-action="close-export">关闭</button>
          </div>
        </div>
        <div class="ac-modal-body">
          <pre class="ac-pre" style="max-height:none;">${escapeHtml(exportModal.content || '(无记录)')}</pre>
        </div>
      </div>
    </div>
  `;
}

function renderDiffModal(): string {
  if (!diffModal) return '';
  return `
    <div class="ac-modal-backdrop" id="diff-backdrop">
      <div class="ac-modal">
        <div class="ac-card-row">
          <div>
            <strong>变更 Diff 审查 · ${escapeHtml(diffModal.taskId)}</strong>
            ${diffModal.worktreePath ? `<div class="ac-muted ac-mono">${escapeHtml(diffModal.worktreePath)}</div>` : ''}
          </div>
          <button class="ac-btn ac-btn--sm" data-action="close-diff">关闭</button>
        </div>
        <div class="ac-muted ac-mono">${escapeHtml(diffModal.diff.statText)}</div>
        <div class="ac-modal-body">
          <pre class="ac-pre" style="max-height:none;">${escapeHtml(diffModal.diff.diffPreview || '(无文本差异)')}</pre>
        </div>
      </div>
    </div>
  `;
}

function renderArtifactModal(): string {
  if (!artifactModal || !currentState) return '';
  const baseTask = currentState.tasks.find((t) => t.taskId === artifactModal!.taskId);
  const task = baseTask ? mergeTaskWithCachedDetail(baseTask) : taskDetailCache.get(artifactModal.taskId);
  const artifacts = task?.artifacts ?? [];
  const currentIndex = artifacts.findIndex((a) => a.artifactId === artifactModal!.artifactId);
  const current = currentIndex >= 0 ? artifacts[currentIndex] : undefined;
  const prev = currentIndex > 0 ? artifacts[currentIndex - 1] : undefined;
  const next =
    currentIndex >= 0 && currentIndex + 1 < artifacts.length
      ? artifacts[currentIndex + 1]
      : undefined;
  const key = `${artifactModal.taskId}:${artifactModal.artifactId}`;
  const dataUrl = artifactDataUrlCache.get(key);
  if (!dataUrl && !loadingArtifactKeys.has(key)) {
    void loadArtifactDataUrl(artifactModal.taskId, artifactModal.artifactId);
  }
  const titleMeta = current
    ? `#${currentIndex + 1}/${artifacts.length}${current.toolName ? ` · ${current.toolName}` : ''}`
    : artifactModal.artifactId;
  return `
    <div class="ac-modal-backdrop" id="artifact-backdrop">
      <div class="ac-modal ac-artifact-modal">
        <div class="ac-card-row">
          <div>
            <strong>视觉截图预览 · ${escapeHtml(artifactModal.taskId)} (${escapeHtml(titleMeta)})</strong>
            ${current?.filePath ? `<div class="ac-muted ac-mono">${escapeHtml(current.filePath)}</div>` : ''}
          </div>
          <div class="ac-control-group">
            ${prev ? `<button class="ac-btn ac-btn--sm" data-action="open-artifact" data-task-id="${escapeHtml(artifactModal.taskId)}" data-artifact-id="${escapeHtml(prev.artifactId)}">上一张</button>` : ''}
            ${next ? `<button class="ac-btn ac-btn--sm" data-action="open-artifact" data-task-id="${escapeHtml(artifactModal.taskId)}" data-artifact-id="${escapeHtml(next.artifactId)}">下一张</button>` : ''}
            ${current?.filePath ? `<button class="ac-btn ac-btn--sm" data-action="open-file" data-path="${escapeHtml(current.filePath)}">打开文件</button>` : ''}
            <button class="ac-btn ac-btn--sm" data-action="close-artifact">关闭</button>
          </div>
        </div>
        <div class="ac-modal-body ac-artifact-preview-wrap">
          ${
            dataUrl
              ? `<img class="ac-artifact-preview" src="${escapeHtml(dataUrl)}" alt="${escapeHtml(titleMeta)}" />`
              : `<div class="ac-empty">正在加载截图...</div>`
          }
        </div>
      </div>
    </div>
  `;
}

function measureContentHeight(): number {
  const root = document.getElementById('app');
  const target = root?.firstElementChild ?? root;
  if (!target) return 0;
  return Math.ceil(target.getBoundingClientRect().height);
}

function reportInlineSize(): void {
  // Hosts only accept inline height notifications; fullscreen/independent views
  // own their viewport and must never be resized from inside the app.
  if (closed || hostContext?.displayMode !== 'inline') return;
  if (sizeReportRaf !== undefined) return;
  sizeReportRaf = window.requestAnimationFrame(() => {
    sizeReportRaf = undefined;
    if (closed || hostContext?.displayMode !== 'inline') return;
    const height = measureContentHeight();
    if (height <= 0 || height === lastReportedHeight) return;
    lastReportedHeight = height;
    void app.sendSizeChanged({ height }).catch(() => undefined);
  });
}

function renderHeaderSlot(state: DashboardState): string {
  return renderHeaderView(state, busyAction);
}

function renderPanelFooter(state: DashboardState): string {
  const uiVersion = APP_VERSION;
  const serverVersion = state.serverVersion;
  const mismatch = Boolean(serverVersion && serverVersion !== uiVersion);
  return `<footer class="ac-panel-footer"><span data-ui-version="${escapeHtml(uiVersion)}">UI v${escapeHtml(uiVersion)}</span>${mismatch ? `<span class="ac-panel-footer-warn" data-server-version="${escapeHtml(serverVersion ?? '')}">Server v${escapeHtml(serverVersion ?? '')}</span>` : ''}</footer>`;
}

function renderToastSlot(): string {
  if (!toastMessage) return '';
  return `<div class="ac-toast ${toastMessage.isError ? 'ac-toast--error' : ''}"><span>${escapeHtml(toastMessage.text)}</span><button class="ac-btn ac-btn--sm" data-action="dismiss-toast">×</button></div>`;
}

function renderTabsSlot(state: DashboardState): string {
  const { tasks, agents, workflows = [] } = state;
  const hasQuotaDanger = agents.some(
    (agent) => agent.quotaStatus?.level === 'exceeded',
  );
  const hasQuotaWarning = agents.some(
    (agent) => agent.quotaStatus?.level === 'warning',
  );
  const quotaTabDot = hasQuotaDanger
    ? '<span class="ac-tab-dot ac-tab-dot--danger" title="存在超额或已阻断 Agent"></span>'
    : hasQuotaWarning
      ? '<span class="ac-tab-dot ac-tab-dot--warn" title="存在额度预警 Agent"></span>'
      : '';
  const visibleAgentCount = agents.filter((agent) => agent.installed || !agent.builtin).length;
  const activeItemCount =
    workflows.filter(isAttentionWorkflow).length +
    tasks.filter((task) => !task.workflowId && isAttentionTask(task)).length;
  const workersLabel =
    activeItemCount > 0
      ? `运行看板 (${activeItemCount} 活跃 / ${tasks.length})`
      : `运行看板 (${tasks.length})`;

  return `
    <nav class="ac-tabs">
      <button class="ac-tab ${activeTab === 'workers' ? 'is-active' : ''}" data-action="tab" data-tab="workers">${workersLabel}</button>
      <button class="ac-tab ${activeTab === 'agents' ? 'is-active' : ''}" data-action="tab" data-tab="agents">Agent 与模型 (${visibleAgentCount}/${agents.length})</button>
      <button class="ac-tab ${activeTab === 'usage' ? 'is-active' : ''}" data-action="tab" data-tab="usage">用量与额度${quotaTabDot}</button>
    </nav>
  `;
}

function renderMainSlot(state: DashboardState): string {
  const content =
    activeTab === 'workers'
      ? renderWorkersTab(state)
      : activeTab === 'agents'
        ? renderAgentsTab(state)
        : renderUsageTab(state);
  return `<main>${content}</main>`;
}

function ensureShell(root: HTMLElement): ShellSlots {
  if (shellSlots && root.contains(shellSlots.main)) {
    return shellSlots;
  }
  root.innerHTML = SHELL_SKELETON_HTML;
  const getSlot = (id: string): HTMLElement => {
    const element = root.querySelector<HTMLElement>(`#${id}`);
    if (!element) throw new Error(`Missing control panel slot #${id}`);
    return element;
  };
  shellSlots = {
    header: getSlot('ac-header-slot'),
    toast: getSlot('ac-toast-slot'),
    approvals: getSlot('ac-approvals-slot'),
    tabs: getSlot('ac-tabs-slot'),
    main: getSlot('ac-main-slot'),
    footer: getSlot('ac-footer-slot'),
    diffModal: getSlot('ac-diff-modal-slot'),
    exportModal: getSlot('ac-export-modal-slot'),
    artifactModal: getSlot('ac-artifact-modal-slot'),
  };
  return shellSlots;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  if (!currentState) {
    shellSlots = undefined;
    root.innerHTML = CONNECTING_HTML;
    reportInlineSize();
    return;
  }

  const slots = ensureShell(root);
  const state = currentState;
  patchElementHtml(slots.header, renderHeaderSlot(state));
  patchElementHtml(slots.toast, renderToastSlot());
  patchElementHtml(slots.approvals, renderPendingApprovals(state.pendingApprovals));
  patchElementHtml(slots.tabs, renderTabsSlot(state));
  patchElementHtml(slots.main, renderMainSlot(state));
  patchElementHtml(slots.footer, renderPanelFooter(state));
  patchElementHtml(slots.diffModal, renderDiffModal());
  patchElementHtml(slots.exportModal, renderExportModal());
  patchElementHtml(slots.artifactModal, renderArtifactModal());
  syncElapsedTicker();
  reportInlineSize();
}

function applyPricingPreset(presetKey: string): void {
  const preset = PRICING_PRESETS.find((item) => item.key === presetKey);
  const container = document.getElementById('quota-form');
  if (!preset || !container) return;
  const setValue = (name: string, value: string): void => {
    const field = container.querySelector<HTMLInputElement | HTMLSelectElement>(
      `[name="${CSS.escape(name)}"]`,
    );
    if (field) field.value = value;
  };
  setValue('currency', preset.currency);
  setValue('inputPerMillion', String(preset.inputPerMillion));
  setValue('outputPerMillion', String(preset.outputPerMillion));
  setValue('cachedInputPerMillion', String(preset.cachedInputPerMillion));
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy textarea copying path below.
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}

function pruneDeletedState(removedTaskIds?: unknown, removedWorkflowIds?: unknown): void {
  if (Array.isArray(removedTaskIds)) {
    for (const entry of removedTaskIds) {
      if (typeof entry !== 'string') continue;
      expandedTaskIds.delete(entry);
      collapsedTaskIds.delete(entry);
      taskDetailCache.delete(entry);
      loadingTaskDetailIds.delete(entry);
      for (const key of [...artifactDataUrlCache.keys()]) {
        if (key.startsWith(`${entry}:`)) artifactDataUrlCache.delete(key);
      }
      if (artifactModal?.taskId === entry) artifactModal = undefined;
      if (confirmDeleteTaskId === entry) confirmDeleteTaskId = undefined;
    }
  }
  if (Array.isArray(removedWorkflowIds)) {
    for (const entry of removedWorkflowIds) {
      if (typeof entry !== 'string') continue;
      expandedWorkflowIds.delete(entry);
      collapsedWorkflowIds.delete(entry);
      if (confirmDeleteWorkflowId === entry) confirmDeleteWorkflowId = undefined;
      if (selectedWorkflowNode?.workflowId === entry) selectedWorkflowNode = undefined;
    }
  }
}

async function deleteTaskRecord(taskId: string, discardWorktree: boolean): Promise<void> {
  confirmDeleteTaskId = undefined;
  await runAction(async () => {
    const sc = await callServer('app_delete_task', {
      taskId,
      ...(discardWorktree ? { discardWorktree: true } : {}),
      ...usageQueryArgs(),
    });
    if (!sc) return;
    expandedTaskIds.delete(taskId);
    collapsedTaskIds.delete(taskId);
    taskDetailCache.delete(taskId);
    loadingTaskDetailIds.delete(taskId);
    await applyMutationState(sc);
    const deleted = sc.deleted !== false;
    setToast(deleted ? '已删除任务记录' : `任务 ${taskId} 未被删除`, !deleted);
  });
}

async function deleteWorkflowRecord(
  workflowId: string,
  discardWorktrees: boolean,
): Promise<void> {
  confirmDeleteWorkflowId = undefined;
  await runAction(async () => {
    const sc = await callServer('app_delete_workflow', {
      workflowId,
      ...(discardWorktrees ? { discardWorktrees: true } : {}),
      deleteTasks: true,
      ...usageQueryArgs(),
    });
    if (!sc) return;
    pruneDeletedState(sc.removedTaskIds, [workflowId]);
    await applyMutationState(sc);
    const deleted = sc.deleted !== false;
    setToast(deleted ? '已删除工作流记录' : `工作流 ${workflowId} 未被删除`, !deleted);
  });
}

async function clearHistory(scope: 'all' | 'failed'): Promise<void> {
  const taskStatuses = scope === 'failed' ? ['failed', 'cancelled'] : undefined;
  const workflowStatuses =
    scope === 'failed' ? ['failed', 'cancelled', 'partial_failed'] : undefined;
  const hasTerminalWorkflows = (currentState?.workflows ?? []).some((workflow) =>
    scope === 'failed'
      ? workflow.status === 'failed' ||
        workflow.status === 'cancelled' ||
        workflow.status === 'partial_failed'
      : isTerminalWorkflowStatus(workflow.status),
  );
  await runAction(async () => {
    let removed = 0;
    let skipped = 0;
    let failed = false;
    const removedTaskIds: unknown[] = [];
    const removedWorkflowIds: unknown[] = [];
    let lastState: Record<string, unknown> | undefined;
    if (hasTerminalWorkflows) {
      const wfSc = await callServer('app_clear_workflow_history', {
        ...(workflowStatuses ? { statuses: workflowStatuses } : {}),
        discardWorktrees: false,
        deleteTasks: true,
        ...usageQueryArgs(),
      });
      if (!wfSc) return;
      removed += typeof wfSc.removed === 'number' ? wfSc.removed : 0;
      skipped += typeof wfSc.skipped === 'number' ? wfSc.skipped : 0;
      if (Array.isArray(wfSc.removedTaskIds)) removedTaskIds.push(...wfSc.removedTaskIds);
      if (Array.isArray(wfSc.removedWorkflowIds)) {
        removedWorkflowIds.push(...wfSc.removedWorkflowIds);
      }
      lastState = wfSc;
    }
    const taskSc = await callServer('app_clear_task_history', {
      ...(taskStatuses ? { statuses: taskStatuses } : {}),
      discardWorktrees: false,
      ...usageQueryArgs(),
    });
    if (taskSc) {
      removed += typeof taskSc.removed === 'number' ? taskSc.removed : 0;
      skipped += typeof taskSc.skipped === 'number' ? taskSc.skipped : 0;
      if (Array.isArray(taskSc.removedTaskIds)) removedTaskIds.push(...taskSc.removedTaskIds);
      lastState = taskSc;
    } else {
      failed = true;
    }
    if (!lastState) return;
    pruneDeletedState(removedTaskIds, removedWorkflowIds);
    await applyMutationState(lastState);
    cleanupBarOpen = false;
    if (failed) {
      render();
      return;
    }
    if (removed === 0 && skipped === 0) {
      setToast('没有可清理的历史记录');
    } else {
      const skippedSuffix = skipped > 0 ? `，跳过 ${skipped} 项（含未合并 Worktree）` : '';
      setToast(`已清理 ${removed} 项历史记录${skippedSuffix}`);
    }
  });
}

const MANAGED_FORM_IDS = new Set<string>([
  'agent-form',
  'quota-form',
  'scheduling-form',
  'model-governance-form',
]);
const SUBMIT_ACTION_FORM_IDS: Record<string, ManagedFormId> = {
  'submit-agent-form': 'agent-form',
  'submit-quota-form': 'quota-form',
  'submit-scheduling-form': 'scheduling-form',
  'submit-model-governance-form': 'model-governance-form',
};
const NON_SUBMITTING_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'file',
]);

function isManagedFormId(value: string): value is ManagedFormId {
  return MANAGED_FORM_IDS.has(value);
}

function setFormError(formId: ManagedFormId, message: string): void {
  formErrors[formId] = message;
  setToast(message, true);
}

function clearFormErrorFromEventTarget(target: EventTarget | null): void {
  const element = target as HTMLElement | null;
  if (!element || typeof element.closest !== 'function') return;
  const container = element.closest<HTMLElement>('[data-form-container]');
  if (!container) return;
  const formId = container.dataset.formContainer || container.id;
  if (!isManagedFormId(formId)) return;
  if (formErrors[formId] === undefined) return;
  delete formErrors[formId];
  render();
}

async function callFormServer(
  formId: ManagedFormId,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  let serverError: string | undefined;
  const sc = await callServer(name, args, {
    onError: (message) => {
      serverError = message;
      formErrors[formId] = message;
    },
  });
  if (!sc && !serverError && !closed) {
    setFormError(formId, '服务端未返回保存结果，请重试');
  }
  return sc;
}

function handleFormSubmit(formId: string, container: HTMLElement): void {
  if (!isManagedFormId(formId)) return;
  const managedFormId = formId;
  try {
    if (busyAction) return;
    delete formErrors[managedFormId];
    const fields = collectFormFields(container);

    if (managedFormId === 'quota-form') {
      const payload = buildQuotaUpdatePayload(fields);
      const agentId = String(payload.agentId ?? '');
      void runAction(
        async () => {
          const sc = await callFormServer(managedFormId, 'app_save_agent_quota', {
            ...payload,
            ...usageQueryArgs(),
          });
          if (!sc) return;
          delete formErrors[managedFormId];
          editingQuotaAgentId = undefined;
          await applyMutationState(sc);
          setToast(`已保存 ${agentId} 的额度配置`);
        },
        (message) => {
          formErrors[managedFormId] = message;
        },
      );
      return;
    }

    if (managedFormId === 'scheduling-form') {
      const payload = buildSchedulingUpdatePayload(fields);
      void runAction(
        async () => {
          const sc = await callFormServer(managedFormId, 'app_update_scheduling', {
            ...payload,
            ...usageQueryArgs(),
          });
          if (!sc) return;
          delete formErrors[managedFormId];
          schedulingFormResetSeq += 1;
          await applyMutationState(sc);
          setToast('已保存调度并发与容错配置');
        },
        (message) => {
          formErrors[managedFormId] = message;
        },
      );
      return;
    }

    if (managedFormId === 'model-governance-form') {
      const payload = buildGlobalModelGovernancePayload(
        fields,
        currentState?.settings.modelGovernance,
      );
      void runAction(
        async () => {
          const sc = await callFormServer(managedFormId, 'app_update_settings', {
            ...payload,
            ...usageQueryArgs(),
          });
          if (!sc) return;
          delete formErrors[managedFormId];
          governanceFormResetSeq += 1;
          await applyMutationState(sc);
          setToast(
            payload.modelGovernance === null
              ? '已清除全局模型治理配置'
              : '已保存全局模型治理配置',
          );
        },
        (message) => {
          formErrors[managedFormId] = message;
        },
      );
      return;
    }

    const id = String(fields.get('id') ?? '').trim();
    const existing = currentState?.settings.agents.find((a) => a.id === id);
    const payload = buildAgentSavePayload(fields, existing);
    const agentId = String(payload.id ?? '');
    void runAction(
      async () => {
        const sc = await callFormServer(managedFormId, 'app_save_agent', {
          ...payload,
          ...usageQueryArgs(),
        });
        if (!sc) return;
        delete formErrors[managedFormId];
        showAgentForm = false;
        editingAgentId = undefined;
        applyPayload(sc);
        setToast(`已保存 Agent: ${agentId}`);
      },
      (message) => {
        formErrors[managedFormId] = message;
      },
    );
  } catch (err) {
    setFormError(managedFormId, errorMessage(err));
  }
}

document.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]');
  if (!target) {
    const backdropId = (event.target as HTMLElement | null)?.id;
    if (backdropId === 'diff-backdrop') {
      diffModal = undefined;
      render();
    } else if (backdropId === 'export-backdrop') {
      exportModal = undefined;
      render();
    } else if (backdropId === 'artifact-backdrop') {
      artifactModal = undefined;
      render();
    }
    return;
  }

  const action = target.dataset.action;
  const id = target.dataset.id ?? '';

  if (action === 'open-artifact') {
    const taskId = target.dataset.taskId ?? '';
    const artifactId = target.dataset.artifactId ?? '';
    if (taskId && artifactId) {
      artifactModal = { taskId, artifactId };
      render();
      void loadArtifactDataUrl(taskId, artifactId);
    }
    return;
  }
  if (action === 'close-artifact') {
    artifactModal = undefined;
    render();
    return;
  }

  if (action === 'tab') {
    activeTab =
      target.dataset.tab === 'agents'
        ? 'agents'
        : target.dataset.tab === 'usage'
          ? 'usage'
          : 'workers';
    render();
    if (activeTab === 'usage' && needsUsageFetch()) {
      void fetchUsageForCurrentTab();
    }
    return;
  }
  if (action === 'open-settings-tab') {
    activeTab = 'agents';
    render();
    return;
  }
  if (action === 'set-board-filter') {
    const nextFilter = target.dataset.filter;
    if (nextFilter === 'all' || nextFilter === 'active' || nextFilter === 'history') {
      boardFilter = nextFilter;
      render();
    }
    return;
  }
  if (action === 'toggle-cleanup-bar') {
    cleanupBarOpen = !cleanupBarOpen;
    render();
    return;
  }
  if (action === 'clear-history') {
    const scope = target.dataset.scope === 'failed' ? 'failed' : 'all';
    void clearHistory(scope);
    return;
  }
  if (action === 'show-more-history') {
    historyVisibleLimit += 20;
    render();
    return;
  }
  if (action === 'toggle-task-expand') {
    const task = currentState?.tasks.find((item) => item.taskId === id);
    if (!task) return;
    let nowExpanded = false;
    if (isAttentionTask(task)) {
      if (collapsedTaskIds.has(id)) {
        collapsedTaskIds.delete(id);
        nowExpanded = true;
      } else {
        collapsedTaskIds.add(id);
      }
    } else if (expandedTaskIds.has(id)) {
      expandedTaskIds.delete(id);
    } else {
      expandedTaskIds.add(id);
      nowExpanded = true;
    }
    render();
    if (nowExpanded && task.detailLoaded === false && !taskDetailCache.has(id)) {
      void loadTaskDetail(id);
    }
    return;
  }
  if (action === 'load-task-detail') {
    if (id) void loadTaskDetail(id);
    return;
  }
  if (action === 'toggle-wf-expand') {
    const workflowId = target.dataset.wfId ?? '';
    const workflow = currentState?.workflows?.find((item) => item.workflowId === workflowId);
    if (!workflow) return;
    if (isAttentionWorkflow(workflow)) {
      if (collapsedWorkflowIds.has(workflowId)) collapsedWorkflowIds.delete(workflowId);
      else collapsedWorkflowIds.add(workflowId);
    } else if (expandedWorkflowIds.has(workflowId)) {
      expandedWorkflowIds.delete(workflowId);
    } else {
      expandedWorkflowIds.add(workflowId);
    }
    render();
    return;
  }
  if (action === 'delete-task' || action === 'confirm-delete-task') {
    const task = currentState?.tasks.find((item) => item.taskId === id);
    if (!task || !isTerminalTaskStatus(task.status)) return;
    if (action === 'confirm-delete-task') {
      void deleteTaskRecord(id, true);
      return;
    }
    if (taskHasActiveWorktree(task)) {
      confirmDeleteTaskId = confirmDeleteTaskId === id ? undefined : id;
      confirmDeleteWorkflowId = undefined;
      render();
      return;
    }
    void deleteTaskRecord(id, false);
    return;
  }
  if (action === 'delete-workflow' || action === 'confirm-delete-workflow') {
    const workflowId = target.dataset.wfId ?? '';
    const workflow = currentState?.workflows?.find((item) => item.workflowId === workflowId);
    if (!workflow || !isTerminalWorkflowStatus(workflow.status)) return;
    if (action === 'confirm-delete-workflow') {
      void deleteWorkflowRecord(workflowId, true);
      return;
    }
    if (workflowHasUnmergedWorktrees(workflow)) {
      confirmDeleteWorkflowId = confirmDeleteWorkflowId === workflowId ? undefined : workflowId;
      confirmDeleteTaskId = undefined;
      render();
      return;
    }
    void deleteWorkflowRecord(workflowId, false);
    return;
  }
  if (action === 'cancel-delete-confirm') {
    confirmDeleteTaskId = undefined;
    confirmDeleteWorkflowId = undefined;
    render();
    return;
  }
  if (action === 'dismiss-toast') {
    toastMessage = undefined;
    render();
    return;
  }
  if (action === 'close-diff') {
    diffModal = undefined;
    render();
    return;
  }
  if (action === 'close-export') {
    exportModal = undefined;
    render();
    return;
  }
  if (action === 'copy-export') {
    if (!exportModal) return;
    void copyTextToClipboard(exportModal.content).then((copied) => {
      setToast(copied ? '已复制导出内容' : '复制失败，请手动选择内容复制', !copied);
    });
    return;
  }
  if (action === 'set-usage-range') {
    const range = target.dataset.range as UsageTimeRange | undefined;
    if (!range || !['today', '7d', '30d', 'all'].includes(range)) return;
    usageRange = range;
    void runAction(async () => {
      const sc = await callServer('app_get_state', { usageRange, includeUsage: true });
      if (sc) applyPayload(sc);
    });
    return;
  }
  if (action === 'export-usage') {
    const format = target.dataset.format === 'csv' ? 'csv' : 'json';
    void runAction(async () => {
      const sc = await callServer('app_export_usage_ledger', {
        format,
        range: usageRange,
      });
      if (sc) {
        const content = typeof sc.content === 'string' ? sc.content : '';
        exportModal = { format, content };
        render();
      }
    });
    return;
  }
  if (action === 'ask-reset-usage') {
    confirmResetUsage = true;
    render();
    return;
  }
  if (action === 'cancel-reset-usage') {
    confirmResetUsage = false;
    render();
    return;
  }
  if (action === 'confirm-reset-usage') {
    confirmResetUsage = false;
    void runAction(async () => {
      const sc = await callServer('app_reset_usage_ledger', { ...usageQueryArgs() });
      if (sc) {
        await applyMutationState(sc);
        const removed = typeof sc.removed === 'number' ? sc.removed : 0;
        setToast(`已清空 ${removed} 条用量记录`);
      }
    });
    return;
  }
  if (action === 'edit-quota' || action === 'open-quota-form') {
    if (!id) return;
    delete formErrors['quota-form'];
    editingQuotaAgentId = id;
    render();
    return;
  }
  if (action === 'cancel-quota-form') {
    delete formErrors['quota-form'];
    editingQuotaAgentId = undefined;
    render();
    return;
  }
  if (action === 'apply-pricing-preset') {
    const preset = target.dataset.preset;
    if (preset) applyPricingPreset(preset);
    return;
  }
  if (action === 'delete-quota') {
    if (!id) return;
    void runAction(async () => {
      const sc = await callServer('app_delete_agent_quota', {
        agentId: id,
        ...usageQueryArgs(),
      });
      if (sc) {
        delete formErrors['quota-form'];
        editingQuotaAgentId = undefined;
        await applyMutationState(sc);
        setToast(`已清除 ${id} 的额度配置`);
      }
    });
    return;
  }
  const submitFormId = action ? SUBMIT_ACTION_FORM_IDS[action] : undefined;
  if (submitFormId) {
    if (busyAction) return;
    const container =
      target.closest<HTMLElement>('[data-form-container]') ??
      document.getElementById(submitFormId);
    if (!container) {
      const message = `未找到表单容器 (${submitFormId})`;
      formErrors[submitFormId] = message;
      setToast(message, true);
      return;
    }
    handleFormSubmit(submitFormId, container);
    return;
  }
  if (action === 'open-agent-form') {
    delete formErrors['agent-form'];
    editingAgentId = undefined;
    showAgentForm = true;
    render();
    return;
  }
  if (action === 'edit-agent') {
    delete formErrors['agent-form'];
    editingAgentId = id;
    showAgentForm = true;
    render();
    return;
  }
  if (action === 'close-agent-form') {
    delete formErrors['agent-form'];
    showAgentForm = false;
    editingAgentId = undefined;
    render();
    return;
  }
  if (action === 'open-file') {
    const filePath = target.dataset.path;
    if (filePath) void openFileInPane(filePath);
    return;
  }

  if (action === 'set-tier') {
    const tier = target.dataset.tier as PermissionTier | undefined;
    if (!tier) return;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        defaultPermission: tier,
        ...usageQueryArgs(),
      });
      if (sc) {
        applyPayload(sc);
        setToast(`默认权限已切换为 ${tier}`);
      }
    });
    return;
  }

  if (action === 'set-tool-profile') {
    const profile = target.dataset.profile;
    if (profile !== 'compact' && profile !== 'full') return;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        toolProfile: profile,
        ...usageQueryArgs(),
      });
      if (sc) {
        applyPayload(sc);
        setToast(
          profile === 'compact'
            ? 'MCP 工具集已切换为精简模式 (10 工具)'
            : 'MCP 工具集已切换为完整兼容模式 (17 工具)',
        );
      }
    });
    return;
  }

  if (action === 'toggle-commander') {
    if (!currentState) return;
    const nextVal = !currentState.settings.commanderEnabled;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        commanderEnabled: nextVal,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'toggle-enforce-permission') {
    if (!currentState) return;
    const nextVal = !currentState.settings.enforceSettingsPermission;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        enforceSettingsPermission: nextVal,
        ...usageQueryArgs(),
      });
      if (sc) {
        applyPayload(sc);
        setToast(
          nextVal
            ? `已开启「强制遵循 Settings 权限」：始终使用 ${currentState?.settings.defaultPermission ?? ''}`
            : '已关闭「强制遵循 Settings 权限」：恢复按任务参数覆盖',
        );
      }
    });
    return;
  }

  if (action === 'toggle-intercept-swarm') {
    if (!currentState) return;
    const nextVal = !(currentState.settings.interceptNativeSwarm !== false);
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        interceptNativeSwarm: nextVal,
        ...usageQueryArgs(),
      });
      if (sc) {
        applyPayload(sc);
        setToast(
          nextVal
            ? '已开启「接管原生 /swarm」：原生 swarm 派发将被重定向到外部 Agent 编排'
            : '已关闭「接管原生 /swarm」：允许使用 Antigravity 原生内部子代理 swarm',
        );
      }
    });
    return;
  }

  if (action === 'fill-timeout-preset') {
    const fieldName = target.dataset.field;
    const presetValue = target.dataset.value ?? '';
    if (!fieldName) return;
    const container =
      target.closest<HTMLElement>('[data-form-container]') ??
      document.getElementById('scheduling-form');
    if (!container) return;
    const input = container.querySelector<HTMLInputElement>(
      `input[name="${CSS.escape(fieldName)}"]`,
    );
    if (input) {
      input.value = presetValue;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const group = target.closest('.ac-timeout-presets');
    if (group) {
      group.querySelectorAll<HTMLButtonElement>('.ac-timeout-preset-btn').forEach((btn) => {
        btn.classList.toggle('is-active', (btn.dataset.value ?? '') === presetValue);
      });
    }
    return;
  }

  if (action === 'toggle-worktree') {
    if (!currentState) return;
    const nextVal = !currentState.settings.autoWorktree;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        autoWorktree: nextVal,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'refresh') {
    void runAction(async () => {
      await refreshState(true);
      setToast('已完成外部 Agent 实时探测');
    });
    return;
  }

  if (action === 'approve' || action === 'deny') {
    const decision = action === 'approve' ? 'allow' : 'deny';
    void runAction(async () => {
      const sc = await callServer('app_resolve_approval', {
        approvalId: id,
        decision,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'resolve-approvals-batch') {
    const decision: 'allow' | 'deny' = target.dataset.decision === 'deny' ? 'deny' : 'allow';
    const approvalIds = currentState?.pendingApprovals.map((apr) => apr.approvalId) ?? [];
    if (approvalIds.length === 0) return;
    void runAction(async () => {
      const sc = await callServer('app_resolve_approvals_batch', {
        approvalIds,
        decision,
        ...usageQueryArgs(),
      });
      if (sc) {
        await applyMutationState(sc);
        const resolvedCount = Array.isArray(sc.resolutions)
          ? sc.resolutions.length
          : approvalIds.length;
        setToast(`已批量${decision === 'allow' ? '允许' : '拒绝'} ${resolvedCount} 项审批`);
      }
    });
    return;
  }

  if (action === 'prune-orphan-worktrees') {
    void runAction(async () => {
      const sc = await callServer('app_manage_workflow', {
        action: 'prune_worktrees',
        ...usageQueryArgs(),
      });
      if (!sc) return;
      await applyMutationState(sc);
      const result = sc.result as
        | {
            pruned?: { removedDirs?: string[]; removedBranches?: string[]; errors?: string[] };
            removedDirs?: string[];
            removedBranches?: string[];
            errors?: string[];
          }
        | undefined;
      const removedDirs = result?.pruned?.removedDirs ?? result?.removedDirs ?? [];
      const removedBranches =
        result?.pruned?.removedBranches ?? result?.removedBranches ?? [];
      const errors = result?.pruned?.errors ?? result?.errors ?? [];
      const errorSuffix = errors.length > 0 ? `，${errors.length} 个错误` : '';
      setToast(
        `已清理孤儿 Worktree：移除 ${removedDirs.length} 个目录、${removedBranches.length} 个分支${errorSuffix}`,
        errors.length > 0 && removedDirs.length === 0 && removedBranches.length === 0,
      );
    });
    return;
  }

  if (action === 'cancel-task') {
    void runAction(async () => {
      const sc = await callServer('app_cancel_task', { taskId: id, ...usageQueryArgs() });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'view-diff') {
    void runAction(async () => {
      const sc = await callServer('app_get_task_diff', { taskId: id });
      if (sc && sc.diff) {
        const wt = sc.worktree as { worktreePath?: string } | undefined;
        diffModal = {
          taskId: id,
          diff: sc.diff as DiffSummary,
          worktreePath: wt?.worktreePath,
        };
        render();
      }
    });
    return;
  }

  if (action === 'merge-task') {
    void runAction(async () => {
      const sc = await callServer('app_merge_task', { taskId: id, ...usageQueryArgs() });
      if (sc) {
        applyPayload(sc);
        const mergeRes = sc.mergeResult as { merged?: boolean; note?: string; error?: string } | undefined;
        if (mergeRes?.merged) {
          setToast(mergeRes.note ?? '已合并到主工作区');
        } else {
          setToast(mergeRes?.error ?? '合并发生冲突，已保留 Worktree 现场', true);
        }
      }
    });
    return;
  }

  if (action === 'discard-task') {
    void runAction(async () => {
      const sc = await callServer('app_discard_task', { taskId: id, ...usageQueryArgs() });
      if (sc) {
        applyPayload(sc);
        setToast(`已清理任务 ${id} 的 Worktree`);
      }
    });
    return;
  }

  if (action === 'select-wf-node') {
    const workflowId = target.dataset.wfId ?? '';
    const nodeId = target.dataset.nodeId ?? '';
    if (!workflowId || !nodeId) return;
    if (
      selectedWorkflowNode !== undefined &&
      selectedWorkflowNode.workflowId === workflowId &&
      selectedWorkflowNode.nodeId === nodeId
    ) {
      selectedWorkflowNode = undefined;
    } else {
      selectedWorkflowNode = { workflowId, nodeId };
    }
    render();
    return;
  }

  if (action === 'toggle-workflow-tasks') {
    showAllWorkflowTasks = !showAllWorkflowTasks;
    render();
    return;
  }

  if (action === 'wf-pause' || action === 'wf-resume' || action === 'wf-cancel') {
    const workflowId = target.dataset.wfId ?? '';
    if (!workflowId) return;
    const workflowAction: 'pause' | 'resume' | 'cancel' =
      action === 'wf-pause' ? 'pause' : action === 'wf-resume' ? 'resume' : 'cancel';
    void runAction(async () => {
      const sc = await callServer('app_manage_workflow', {
        workflowId,
        action: workflowAction,
        ...usageQueryArgs(),
      });
      if (sc) {
        await applyMutationState(sc);
        const verb =
          workflowAction === 'pause'
            ? '已暂停'
            : workflowAction === 'resume'
              ? '已恢复'
              : '已取消';
        setToast(`${verb}工作流 ${workflowId}`);
      }
    });
    return;
  }

  if (action === 'wf-retry-node') {
    const workflowId = target.dataset.wfId ?? '';
    const nodeId = target.dataset.nodeId ?? '';
    if (!workflowId || !nodeId) return;
    void runAction(async () => {
      const sc = await callServer('app_manage_workflow', {
        workflowId,
        action: 'retry_node',
        nodeId,
        ...usageQueryArgs(),
      });
      if (sc) {
        await applyMutationState(sc);
        setToast(`已重试节点 ${nodeId}`);
      }
    });
    return;
  }

  if (action === 'wf-approve-gate') {
    const workflowId = target.dataset.wfId ?? '';
    const nodeId = target.dataset.nodeId ?? '';
    if (!workflowId || !nodeId) return;
    const decision: 'approve' | 'reject' =
      target.dataset.decision === 'reject' ? 'reject' : 'approve';
    void runAction(async () => {
      const sc = await callServer('app_manage_workflow', {
        workflowId,
        action: 'approve_gate',
        nodeId,
        decision,
        ...usageQueryArgs(),
      });
      if (sc) {
        await applyMutationState(sc);
        setToast(decision === 'approve' ? `已批准门禁 ${nodeId}` : `已拒绝门禁 ${nodeId}`);
      }
    });
    return;
  }

  if (action === 'wf-select-winner') {
    const workflowId = target.dataset.wfId ?? '';
    const winnerNodeId = target.dataset.nodeId ?? '';
    if (!workflowId || !winnerNodeId) return;
    void runAction(async () => {
      const sc = await callServer('app_manage_workflow', {
        workflowId,
        action: 'select_winner',
        winnerNodeId,
        autoMerge: true,
        ...usageQueryArgs(),
      });
      if (!sc) return;
      await applyMutationState(sc);
      const result = sc.result as
        | { mergeResult?: WorkflowMergeResult; merge?: WorkflowMergeResult }
        | undefined;
      const merge = result?.mergeResult ?? result?.merge;
      if (merge?.merged) {
        setToast(`已选定 ${winnerNodeId} 为胜出方案并完成合并`);
      } else if (merge?.conflict) {
        setToast(`已选定 ${winnerNodeId}，但自动合并发生冲突，请检查冲突文件`, true);
      } else if (merge && merge.ok === false) {
        setToast(merge.error ?? '已选定胜出节点，但自动合并失败', true);
      } else {
        setToast(`已选定 ${winnerNodeId} 为胜出方案`);
      }
    });
    return;
  }

  if (action === 'wf-dry-run-merge' || action === 'wf-merge') {
    const workflowId = target.dataset.wfId ?? '';
    if (!workflowId) return;
    const dryRun = action === 'wf-dry-run-merge';
    void runAction(async () => {
      const sc = await callServer('app_merge_workflow', {
        workflowId,
        dryRun,
        ...usageQueryArgs(),
      });
      if (!sc) return;
      await applyMutationState(sc);
      const merge = sc.mergeResult as WorkflowMergeResult | undefined;
      if (!merge) {
        setToast(dryRun ? '冲突预检已完成' : '合并操作已完成');
        return;
      }
      const changedCount = merge.changedFiles?.length ?? 0;
      const conflictFiles = merge.conflictMatrix?.conflictFiles ?? [];
      if (dryRun) {
        if (merge.conflict || merge.ok === false) {
          const conflictSuffix =
            conflictFiles.length > 0
              ? `：${conflictFiles.join(', ')}`
              : `：${merge.error ?? '请查看冲突详情'}`;
          setToast(`预检发现冲突${conflictSuffix}`, true);
        } else {
          setToast(`预检通过：${changedCount} 个变更文件，无冲突，可原子合并`);
        }
      } else if (merge.merged) {
        setToast(
          `原子集成合并完成：${changedCount} 个变更文件${merge.note ? `（${merge.note}）` : ''}`,
        );
      } else if (merge.conflict) {
        const conflictSuffix = conflictFiles.length > 0 ? `：${conflictFiles.join(', ')}` : '';
        setToast(`合并冲突${conflictSuffix}，已保留 Worktree 现场`, true);
      } else {
        setToast(merge.error ?? '合并失败', true);
      }
    });
    return;
  }

  if (action === 'wf-spawn-conflict-resolver') {
    const workflowId = target.dataset.wfId ?? '';
    if (!workflowId) return;
    void runAction(async () => {
      const sc = await callServer('app_manage_workflow', {
        workflowId,
        action: 'spawn_conflict_resolver',
        ...usageQueryArgs(),
      });
      if (!sc) return;
      await applyMutationState(sc);
      const result = sc.result as { nodeId?: string } | undefined;
      setToast(`已派发冲突消解节点${result?.nodeId ? ` ${result.nodeId}` : ''}`);
    });
    return;
  }

  if (action === 'toggle-agent') {
    const agent = currentState?.settings.agents.find((a) => a.id === id);
    if (!agent) return;
    void runAction(async () => {
      const sc = await callServer('app_save_agent', {
        ...agent,
        enabled: !agent.enabled,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'delete-agent') {
    void runAction(async () => {
      const sc = await callServer('app_delete_agent', { agentId: id, ...usageQueryArgs() });
      if (sc) {
        applyPayload(sc);
        setToast(`已删除自定义 Agent: ${id}`);
      }
    });
  }
});

document.addEventListener('input', (event) => {
  clearFormErrorFromEventTarget(event.target);
  const el = event.target as HTMLInputElement | null;
  if (!el || el.id !== 'agent-search-input') return;
  if (agentSearchQuery === el.value) return;
  agentSearchQuery = el.value;
  render();
});

document.addEventListener(
  'toggle',
  (event) => {
    const target = event.target as (HTMLElement & { open?: boolean }) | null;
    if (!target || target.tagName !== 'DETAILS') return;
    if (target.getAttribute('data-key') !== 'experimental-agents') return;
    // While searching, open state is derived from matches; only persist explicit user toggles.
    if (agentSearchQuery.trim()) return;
    const open = Boolean(target.open);
    if (experimentalAgentsExpanded === open) return;
    experimentalAgentsExpanded = open;
  },
  true,
);

document.addEventListener('change', (event) => {
  clearFormErrorFromEventTarget(event.target);
  const el = event.target as HTMLSelectElement | null;
  if (!el) return;

  if (el.id === 'agent-form-protocol') {
    const cliBox = document.getElementById('cli-extra-fields');
    if (cliBox) {
      cliBox.style.display = el.value === 'cli' ? '' : 'none';
    }
    const isHost = el.value === 'host';
    for (const fieldId of ['agent-command-field', 'agent-args-field', 'agent-fallback-field']) {
      const field = document.getElementById(fieldId);
      if (field) field.style.display = isHost ? 'none' : '';
    }
    const commandInput = document.querySelector<HTMLInputElement>('#agent-form input[name="command"]');
    if (commandInput) {
      commandInput.disabled = isHost;
      commandInput.required = !isHost;
    }
    const argsInput = document.querySelector<HTMLInputElement>('#agent-form input[name="args"]');
    if (argsInput) {
      argsInput.disabled = isHost;
    }
    const fallbackInput = document.querySelector<HTMLInputElement>(
      '#agent-form input[name="fallbackCommands"]',
    );
    if (fallbackInput) {
      fallbackInput.disabled = isHost;
    }
    return;
  }

  if (el.id === 'agent-form-default-model') {
    const protocolEl = document.getElementById('agent-form-protocol') as HTMLSelectElement | null;
    if (protocolEl?.value === 'host') {
      const reasoningEl = document.getElementById('agent-form-default-reasoning');
      if (reasoningEl instanceof HTMLSelectElement) {
        const content = renderHostReasoningSelectContent(el.value, reasoningEl.value);
        reasoningEl.innerHTML = content.optionsHtml;
        reasoningEl.disabled = content.disabled;
      }
    }
    return;
  }

  if (el.id === 'select-default-agent') {
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        defaultAgentId: el.value,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (el.dataset.action === 'set-agent-model' || el.dataset.action === 'set-agent-reasoning') {
    const agentId = el.dataset.id ?? '';
    const agent = currentState?.settings.agents.find((a) => a.id === agentId);
    if (!agent) return;
    const isModelChange = el.dataset.action === 'set-agent-model';
    const patch = isModelChange
      ? { defaultModel: el.value || null, defaultReasoningEffort: null }
      : { defaultReasoningEffort: el.value || null };
    void runAction(async () => {
      const sc = await callServer('app_save_agent', {
        ...agent,
        ...patch,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (el.id === 'select-default-model') {
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        defaultModel: el.value || null,
        defaultReasoningEffort: null,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (el.id === 'select-default-reasoning') {
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        defaultReasoningEffort: el.value || null,
        ...usageQueryArgs(),
      });
      if (sc) applyPayload(sc);
    });
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.isComposing && !busyAction) {
    if (
      artifactModal ||
      diffModal ||
      exportModal ||
      confirmDeleteTaskId !== undefined ||
      confirmDeleteWorkflowId !== undefined ||
      confirmResetUsage
    ) {
      if (artifactModal) {
        artifactModal = undefined;
      } else if (diffModal) {
        diffModal = undefined;
      } else if (exportModal) {
        exportModal = undefined;
      } else if (confirmDeleteTaskId !== undefined || confirmDeleteWorkflowId !== undefined) {
        confirmDeleteTaskId = undefined;
        confirmDeleteWorkflowId = undefined;
      } else {
        confirmResetUsage = false;
      }
      event.preventDefault();
      render();
    }
    return;
  }
  if (
    event.key !== 'Enter' ||
    event.isComposing ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey
  ) {
    return;
  }
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (NON_SUBMITTING_INPUT_TYPES.has(target.type)) return;
  const container = target.closest<HTMLElement>('[data-form-container]');
  if (!container) return;
  const formId = container.dataset.formContainer || container.id;
  if (!isManagedFormId(formId)) return;
  event.preventDefault();
  if (busyAction) return;
  handleFormSubmit(formId, container);
});

document.addEventListener('submit', (event) => {
  const target = event.target as HTMLElement | null;
  const container = target?.closest<HTMLElement>('[data-form-container]');
  if (!container) return;
  const formId = container.dataset.formContainer || container.id;
  if (!isManagedFormId(formId)) return;
  event.preventDefault();
});

function handleWindowResize(): void {
  if (closed || hostContext?.displayMode !== 'inline') return;
  if (resizeTimer !== undefined) {
    window.clearTimeout(resizeTimer);
  }
  resizeTimer = window.setTimeout(() => {
    resizeTimer = undefined;
    reportInlineSize();
  }, 100);
}

function dispose(): void {
  if (closed) return;
  closed = true;
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  if (resizeTimer !== undefined) {
    window.clearTimeout(resizeTimer);
    resizeTimer = undefined;
  }
  if (sizeReportRaf !== undefined) {
    window.cancelAnimationFrame(sizeReportRaf);
    sizeReportRaf = undefined;
  }
  stopElapsedTicker();
  if (webBridgeThemeCleanup) {
    webBridgeThemeCleanup();
    webBridgeThemeCleanup = undefined;
  }
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('resize', handleWindowResize);
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx || closed) return;
  hostContext = { ...hostContext, ...ctx };

  if (ctx.theme === 'light' || ctx.theme === 'dark') {
    // Qoder only sends hostContext.theme; set the attribute ourselves so the
    // [data-theme="dark"] token set applies even if applyDocumentTheme changes.
    document.documentElement.dataset.theme = ctx.theme;
    applyDocumentTheme(ctx.theme);
  }

  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }

  const dimensions = ctx.containerDimensions as unknown as
    | Record<string, number | undefined>
    | undefined;
  if (dimensions && 'maxHeight' in dimensions) {
    const maxHeight = dimensions['maxHeight'];
    if (typeof maxHeight === 'number' && maxHeight > 0) {
      document.documentElement.style.setProperty('--app-max-height', `${maxHeight}px`);
    }
  }

  const deepLink = (ctx as Record<string, unknown>)['qoder/deepLink'] as
    | { url?: string }
    | undefined;
  const deepLinkUrl = deepLink?.url;
  if (deepLinkUrl) {
    if (deepLinkUrl.startsWith('/agents') || deepLinkUrl.startsWith('/settings')) {
      activeTab = 'agents';
      render();
    } else if (deepLinkUrl.startsWith('/workers')) {
      activeTab = 'workers';
      render();
    } else if (deepLinkUrl.startsWith('/usage')) {
      activeTab = 'usage';
      render();
      if (currentState && needsUsageFetch()) {
        void fetchUsageForCurrentTab();
      }
    }
  }
}

function renderStandalonePreview(): void {
  standalonePreview = true;
  const root = document.getElementById('app');
  if (!root) return;
  root.innerHTML = `
    <div class="ac-shell">
      <div class="ac-empty">请在 Antigravity、Qoder、Claude Code、Codex 或 OpenCode 中通过 Agent Commander 插件打开此面板。</div>
    </div>
  `;
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  if (result.structuredContent) {
    applyPayload(result.structuredContent);
  }
};

app.ontoolcancelled = () => {
  setToast('工具调用已取消', true);
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

app.onteardown = async () => {
  dispose();
  return {};
};

window.addEventListener('resize', handleWindowResize);
window.addEventListener('pagehide', dispose);
document.addEventListener('visibilitychange', handleVisibilityChange);

async function boot(): Promise<void> {
  if (window.__AC_WEB_BRIDGE__) {
    await bootWebBridge(window.__AC_WEB_BRIDGE__);
    return;
  }
  // Standalone browser preview has no host transport: show guidance instead of
  // waiting forever for a ui/initialize handshake that will never arrive.
  if (window.parent === window) {
    renderStandalonePreview();
    return;
  }

  render();
  try {
    await app.connect();
  } catch (err) {
    setToast(err instanceof Error ? err.message : String(err), true);
    return;
  }

  applyHostContext(app.getHostContext());
  if (!currentState) {
    await refreshState(false);
  }
  render();
  reportInlineSize();
}

async function bootWebBridge(bridge: WebBridgeConfig): Promise<void> {
  webBridge = bridge;
  window.history.replaceState({}, '', window.location.pathname);

  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const applySystemTheme = (dark: boolean): void => {
    const theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    applyDocumentTheme(theme);
  };
  applySystemTheme(mediaQuery.matches);
  const onSystemThemeChange = (event: MediaQueryListEvent): void => {
    applySystemTheme(event.matches);
  };
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', onSystemThemeChange);
    webBridgeThemeCleanup = () => {
      mediaQuery.removeEventListener('change', onSystemThemeChange);
    };
  }

  if (
    bridge.initialTab === 'workers' ||
    bridge.initialTab === 'agents' ||
    bridge.initialTab === 'usage'
  ) {
    activeTab = bridge.initialTab;
  }

  render();
  await refreshState(false);
  render();
  if (!closed) {
    schedulePolling();
  }
}

void boot();
