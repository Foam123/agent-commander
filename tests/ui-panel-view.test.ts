import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOST_MODELS } from '../src/shared/host-models.js';
import type {
  AgentConfig,
  AgentRuntimeInfo,
  CommanderSettings,
  DashboardState,
  SchedulingSnapshot,
  TaskRecord,
  WorkflowNode,
  WorkflowRecord,
} from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';
import {
  buildAgentSavePayload,
  buildGlobalModelGovernancePayload,
  buildQuotaUpdatePayload,
  buildSchedulingUpdatePayload,
  collectFormFields,
  formatModelKeyValueMapInput,
  formatModelPatternListInput,
  isAttentionTask,
  isAttentionWorkflow,
  parseModelKeyValueMapInput,
  parseModelPatternListInput,
  renderAgentForm,
  renderAgentsTabView,
  renderBoardToolbar,
  renderGroupedModelOptions,
  renderHeaderView,
  renderHostReasoningSelectContent,
  renderModelGovernanceCard,
  renderSchedulingSettingsCard,
  renderTaskCard,
  renderWorkflowsSection,
} from '../src/ui/workflows-view.js';

const NOW = 1_700_000_000_000;

function makeAgent(
  overrides: Partial<AgentRuntimeInfo> & { id: string; name: string },
): AgentRuntimeInfo {
  return {
    protocol: 'acp',
    enabled: true,
    builtin: true,
    command: overrides.id,
    args: [],
    installed: false,
    connected: false,
    models: [],
    reasoningOptions: [],
    ...overrides,
  };
}

function makeAgentConfig(overrides: Partial<AgentConfig> & { id: string; name: string }): AgentConfig {
  return {
    protocol: 'acp',
    command: overrides.id,
    args: [],
    enabled: true,
    builtin: true,
    ...overrides,
  };
}

function makeWorktree(taskId: string): NonNullable<TaskRecord['worktree']> {
  return {
    repoRoot: '/repo',
    worktreePath: `/repo/.worktrees/${taskId}`,
    branch: `ac/${taskId}`,
    baseSha: 'abc123',
    baseBranch: 'main',
    baseDirty: false,
  };
}

function makeTask(overrides: Partial<TaskRecord> & { taskId: string }): TaskRecord {
  return {
    agentId: 'dsh',
    agentName: 'DSH',
    permission: 'workspace-write',
    prompt: '实现一个测试任务',
    requestedCwd: '/repo',
    effectiveCwd: '/repo',
    isolation: 'none',
    status: 'completed',
    outputText: '',
    toolActivities: [],
    pendingApprovals: [],
    createdAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
    completedAt: NOW - 1_000,
    ...overrides,
  };
}

function makeNode(overrides: Partial<WorkflowNode> & { nodeId: string }): WorkflowNode {
  return {
    kind: 'task',
    dependsOn: [],
    workspaceMode: 'inherit',
    status: 'pending',
    attemptTaskIds: [],
    ...overrides,
  };
}

function makeWorkflow(overrides: Partial<WorkflowRecord> & { workflowId: string }): WorkflowRecord {
  return {
    name: overrides.workflowId,
    pattern: 'dag',
    cwd: '/repo',
    status: 'completed',
    onNodeError: 'continue_independent',
    nodes: [makeNode({ nodeId: 'n1', status: 'completed' })],
    createdAt: NOW - 180_000,
    updatedAt: NOW - 60_000,
    completedAt: NOW - 60_000,
    ...overrides,
  };
}

function makeScheduling(overrides: Partial<SchedulingSnapshot> = {}): SchedulingSnapshot {
  return {
    maxConcurrentTasks: 4,
    runningGlobal: 0,
    queuedCount: 0,
    runningByAgent: {},
    queuedByAgent: {},
    perAgentMaxConcurrency: {},
    rpmBackoffEnabled: false,
    queuedTasks: [],
    ...overrides,
  };
}

function makeState(
  overrides: Partial<Omit<DashboardState, 'settings'>> & { settings?: Partial<CommanderSettings> } = {},
): DashboardState {
  const { settings: settingsOverride, ...rest } = overrides;
  const defaultAgent = makeAgent({
    id: 'dsh',
    name: 'DSH',
    installed: true,
    connected: true,
  });
  const baseSettings: CommanderSettings = {
    commanderEnabled: true,
    defaultPermission: 'workspace-write',
    defaultAgentId: 'dsh',
    autoWorktree: false,
    defaultWaitMs: 30_000,
    agents: [makeAgentConfig({ id: 'dsh', name: 'DSH' })],
  };
  return {
    settings: { ...baseSettings, ...(settingsOverride ?? {}) },
    agents: [defaultAgent],
    tasks: [],
    pendingApprovals: [],
    serverTime: NOW,
    scheduling: makeScheduling(),
    workflows: [],
    ...rest,
  };
}

describe('compact header', () => {
  it('renders a single-row header without permission tier buttons and shows the settings summary link', () => {
    const state = makeState({
      settings: { defaultPermission: 'full-access', autoWorktree: true },
    });
    const html = renderHeaderView(state, false);
    expect(html).toContain('<header class="ac-header">');
    expect(html).toContain('data-action="open-settings-tab"');
    expect(html).toContain('完全权限 · Worktree 开');
    expect(html).toContain('data-action="toggle-commander"');
    expect(html).toContain('指挥中');
    expect(html).toContain('data-action="refresh"');
    expect(html).not.toContain('data-action="set-tier"');
    expect(html).not.toContain('data-tier=');
    expect(html).not.toContain('data-action="toggle-worktree"');
    expect(html).not.toContain('默认权限');
    expect(html).not.toContain('ac-header-top');
    expect(html).not.toContain('ac-controls');
  });

  it('shows the paused state and workspace-write summary', () => {
    const state = makeState({
      settings: {
        commanderEnabled: false,
        defaultPermission: 'workspace-write',
        autoWorktree: false,
      },
    });
    const html = renderHeaderView(state, false);
    expect(html).toContain('已暂停');
    expect(html).toContain('工作区写入 · Worktree 关');
    expect(html).not.toContain('data-action="set-tier"');
    expect(html).not.toContain('指挥中');
  });
});

describe('workflow progressive disclosure', () => {
  const activeWorkflow = makeWorkflow({
    workflowId: 'wf-active',
    name: '运行中的编排',
    status: 'running',
    completedAt: undefined,
    nodes: [makeNode({ nodeId: 'n1', status: 'running' })],
  });
  const historyWorkflow = makeWorkflow({
    workflowId: 'wf-history',
    name: '历史编排',
    status: 'completed',
    nodes: [
      makeNode({ nodeId: 'n1', status: 'completed' }),
      makeNode({ nodeId: 'n2', status: 'completed' }),
      makeNode({ nodeId: 'n3', status: 'skipped' }),
    ],
  });

  it('renders historical workflows collapsed by default while active workflows render the DAG', () => {
    const historyHtml = renderWorkflowsSection([historyWorkflow], [], NOW, { busyAction: false });
    expect(historyHtml).toContain('ac-wf-card--compact');
    expect(historyHtml).not.toContain('<svg');
    expect(historyHtml).toContain('data-action="toggle-wf-expand"');
    expect(historyHtml).toContain('data-wf-id="wf-history"');
    expect(historyHtml).toContain('DAG');
    expect(historyHtml).toContain('节点 2/3');

    const activeHtml = renderWorkflowsSection([activeWorkflow], [], NOW, { busyAction: false });
    expect(activeHtml).toContain('<svg');
    expect(activeHtml).not.toContain('ac-wf-card--compact');
    expect(activeHtml).toContain('cwd: /repo');
  });

  it('expands historical workflows via expandedWorkflowIds and collapses active ones via collapsedWorkflowIds', () => {
    const expandedHistory = renderWorkflowsSection([historyWorkflow], [], NOW, {
      busyAction: false,
      expandedWorkflowIds: new Set(['wf-history']),
    });
    expect(expandedHistory).toContain('<svg');
    expect(expandedHistory).not.toContain('ac-wf-card--compact');

    const collapsedActive = renderWorkflowsSection([activeWorkflow], [], NOW, {
      busyAction: false,
      collapsedWorkflowIds: new Set(['wf-active']),
    });
    expect(collapsedActive).not.toContain('<svg');
    expect(collapsedActive).toContain('ac-wf-card--compact');
  });

  it('classifies active/attention tasks and workflows including pending worktrees and paused status', () => {
    expect(isAttentionTask(makeTask({ taskId: 't-run', status: 'running', completedAt: undefined }))).toBe(true);
    expect(isAttentionTask(makeTask({ taskId: 't-queued', status: 'queued', completedAt: undefined }))).toBe(true);
    expect(
      isAttentionTask(
        makeTask({
          taskId: 't-wt',
          status: 'completed',
          worktree: makeWorktree('t-wt'),
          worktreeState: 'active',
        }),
      ),
    ).toBe(true);
    expect(
      isAttentionTask(
        makeTask({
          taskId: 't-merged',
          status: 'completed',
          worktree: makeWorktree('t-merged'),
          worktreeState: 'merged',
        }),
      ),
    ).toBe(false);

    expect(isAttentionWorkflow(activeWorkflow)).toBe(true);
    expect(isAttentionWorkflow(makeWorkflow({ workflowId: 'wf-paused', status: 'paused' }))).toBe(true);
    expect(
      isAttentionWorkflow(
        makeWorkflow({
          workflowId: 'wf-staging',
          status: 'completed',
          stagingWorktree: makeWorktree('stage'),
        }),
      ),
    ).toBe(true);
    expect(
      isAttentionWorkflow(
        makeWorkflow({
          workflowId: 'wf-node-wt',
          status: 'completed',
          nodes: [
            makeNode({
              nodeId: 'n1',
              status: 'completed',
              worktree: makeWorktree('n1'),
              worktreeState: 'conflict',
            }),
          ],
        }),
      ),
    ).toBe(true);
    expect(isAttentionWorkflow(historyWorkflow)).toBe(false);
  });
});

describe('scheduling settings card', () => {
  it('starts collapsed without the open attribute and summarizes key values', () => {
    const state = makeState({
      scheduling: makeScheduling({ maxConcurrentTasks: 4, rpmBackoffEnabled: true }),
    });
    const html = renderSchedulingSettingsCard(state, false);
    const match = html.match(/<details[^>]*class="ac-sched-settings"[^>]*>/);
    expect(match).not.toBeNull();
    const tag = match![0];
    expect(tag).toContain('data-preserve-open');
    expect(tag).toContain('data-key="sched-settings"');
    expect(/\sopen(?=[\s>])/.test(tag)).toBe(false);
    expect(html).toContain('并发上限 4 · RPM 退避开');
  });
});

describe('history delete actions', () => {
  it('renders delete buttons for terminal tasks and not for running or queued tasks', () => {
    const completedHtml = renderTaskCard(makeTask({ taskId: 't-completed', status: 'completed' }), NOW);
    expect(completedHtml).toContain('ac-task-card--compact');
    expect(completedHtml).toContain('data-action="delete-task"');
    expect(completedHtml).toContain('data-id="t-completed"');

    const failedHtml = renderTaskCard(makeTask({ taskId: 't-failed', status: 'failed' }), NOW);
    expect(failedHtml).toContain('data-action="delete-task"');
    expect(failedHtml).toContain('data-id="t-failed"');

    const runningHtml = renderTaskCard(
      makeTask({ taskId: 't-running', status: 'running', completedAt: undefined }),
      NOW,
    );
    expect(runningHtml).toContain('ac-task-card--expanded');
    expect(runningHtml).not.toContain('data-action="delete-task"');

    const queuedHtml = renderTaskCard(
      makeTask({ taskId: 't-queued', status: 'queued', completedAt: undefined }),
      NOW,
    );
    expect(queuedHtml).not.toContain('data-action="delete-task"');
  });

  it('asks for inline confirmation when a task still has an active worktree', () => {
    const task = makeTask({
      taskId: 't-worktree',
      status: 'completed',
      worktree: makeWorktree('t-worktree'),
      worktreeState: 'active',
    });
    const confirmHtml = renderTaskCard(task, NOW, { expanded: false, confirmDelete: true });
    expect(confirmHtml).toContain('data-action="confirm-delete-task"');
    expect(confirmHtml).toContain('data-id="t-worktree"');
    expect(confirmHtml).toContain('删除并丢弃 Worktree');
    expect(confirmHtml).toContain('data-action="cancel-delete-confirm"');
  });

  it('renders workflow delete buttons only for terminal workflows and supports inline confirmation', () => {
    const terminalWorkflow = makeWorkflow({ workflowId: 'wf-done', status: 'completed' });
    const terminalHtml = renderWorkflowsSection([terminalWorkflow], [], NOW, { busyAction: false });
    expect(terminalHtml).toContain('data-action="delete-workflow"');
    expect(terminalHtml).toContain('data-wf-id="wf-done"');

    const partialWorkflow = makeWorkflow({ workflowId: 'wf-partial', status: 'partial_failed' });
    expect(
      renderWorkflowsSection([partialWorkflow], [], NOW, { busyAction: false }),
    ).toContain('data-action="delete-workflow"');

    const runningWorkflow = makeWorkflow({
      workflowId: 'wf-running',
      status: 'running',
      completedAt: undefined,
    });
    const runningHtml = renderWorkflowsSection([runningWorkflow], [], NOW, { busyAction: false });
    expect(runningHtml).not.toContain('data-action="delete-workflow"');

    const confirmHtml = renderWorkflowsSection([terminalWorkflow], [], NOW, {
      busyAction: false,
      confirmDeleteWorkflowId: 'wf-done',
    });
    expect(confirmHtml).toContain('data-action="confirm-delete-workflow"');
    expect(confirmHtml).toContain('data-wf-id="wf-done"');
    expect(confirmHtml).toContain('删除并丢弃 Worktree');
    expect(confirmHtml).toContain('data-action="cancel-delete-confirm"');
  });
});

describe('board toolbar', () => {
  it('keeps cleanup actions inside the collapsible cleanup bar and shows compact scheduling state', () => {
    const baseOptions = {
      filter: 'all' as const,
      activeCount: 1,
      historyCount: 3,
      totalCount: 4,
      workflowTaskCount: 2,
      showAllWorkflowTasks: false,
      scheduling: makeScheduling({ maxConcurrentTasks: 4 }),
      agents: [{ id: 'dsh', name: 'DSH' }],
      busyAction: false,
    };
    const idleHtml = renderBoardToolbar({ ...baseOptions, cleanupBarOpen: false });
    expect(idleHtml).toContain('ac-board-toolbar');
    expect(idleHtml).toContain('调度池 空闲 0/4');
    expect(idleHtml).toContain('data-action="toggle-cleanup-bar"');
    expect(idleHtml).toContain('含子任务 (2)');
    expect(idleHtml).not.toContain('ac-cleanup-bar');
    expect(idleHtml).not.toContain('data-action="prune-orphan-worktrees"');

    const busyHtml = renderBoardToolbar({
      ...baseOptions,
      scheduling: makeScheduling({
        maxConcurrentTasks: 4,
        runningGlobal: 2,
        queuedCount: 1,
        runningByAgent: { dsh: 2 },
        queuedByAgent: { dsh: 1 },
        perAgentMaxConcurrency: { dsh: 2 },
      }),
      cleanupBarOpen: true,
    });
    expect(busyHtml).toContain('运行 2/4');
    expect(busyHtml).toContain('排队 1');
    expect(busyHtml).toContain('ac-cleanup-bar');
    expect(busyHtml).toContain('data-action="clear-history" data-scope="all"');
    expect(busyHtml).toContain('data-action="clear-history" data-scope="failed"');
    expect(busyHtml).toContain('data-action="prune-orphan-worktrees"');
  });
});

describe('agents tab decluttering', () => {
  function makeAgentsState(): DashboardState {
    const agents = [
      makeAgent({ id: 'dsh', name: 'DSH', installed: true, connected: true, builtin: true }),
      makeAgent({
        id: 'my-custom',
        name: 'My Custom',
        builtin: false,
        installed: false,
        protocol: 'cli',
      }),
      makeAgent({ id: 'claude-code-acp', name: 'Claude Code ACP', builtin: true, installed: false }),
      makeAgent({ id: 'codex-acp', name: 'Codex ACP', builtin: true, installed: false }),
    ];
    return makeState({
      agents,
      settings: {
        defaultPermission: 'full-access',
        autoWorktree: true,
        agents: [
          makeAgentConfig({ id: 'dsh', name: 'DSH' }),
          makeAgentConfig({ id: 'my-custom', name: 'My Custom', builtin: false, protocol: 'cli' }),
          makeAgentConfig({ id: 'claude-code-acp', name: 'Claude Code ACP' }),
          makeAgentConfig({ id: 'codex-acp', name: 'Codex ACP' }),
        ],
      },
    });
  }

  it('groups uninstalled built-in agents into a collapsed details block while installed/custom agents stay visible', () => {
    const html = renderAgentsTabView(makeAgentsState(), { busyAction: false });
    const detailsStart = html.indexOf('<details class="ac-card ac-collapsed-group"');
    expect(detailsStart).toBeGreaterThan(-1);
    const detailsEnd = html.indexOf('</details>', detailsStart);
    expect(detailsEnd).toBeGreaterThan(detailsStart);
    const detailsHtml = html.slice(detailsStart, detailsEnd + '</details>'.length);
    const beforeDetails = html.slice(0, detailsStart);
    const openTag = detailsHtml.slice(0, detailsHtml.indexOf('>') + 1);

    expect(openTag).toContain('data-preserve-open');
    expect(openTag).toContain('data-key="uninstalled-agents"');
    expect(/\sopen(?=[\s>])/.test(openTag)).toBe(false);
    expect(detailsHtml).toContain('其他内置预设 · 未检测到 (2)');
    expect(detailsHtml).toContain('data-key="agent:claude-code-acp"');
    expect(detailsHtml).toContain('data-key="agent:codex-acp"');

    expect(beforeDetails).toContain('已检测 / 自定义 Agent (2)');
    expect(beforeDetails).toContain('data-key="agent:dsh"');
    expect(beforeDetails).toContain('data-key="agent:my-custom"');
    expect(beforeDetails).not.toContain('data-key="agent:claude-code-acp"');
  });

  it('combines default permission, worktree toggle and default routing in the top runtime config card', () => {
    const html = renderAgentsTabView(makeAgentsState(), { busyAction: false });
    expect(html).toContain('运行配置与默认路由');
    expect(html).toContain('data-action="set-tier"');
    expect(html).toContain('data-tier="read-only"');
    expect(html).toContain('data-tier="workspace-write"');
    expect(html).toContain('data-tier="full-access"');
    expect(html).toContain('data-action="toggle-worktree"');
    expect(html).toContain('自动 Worktree 隔离');
    expect(html).toContain('+ 注册外部 Agent');
  });

  it('renders per-agent model & reasoning controls on cards and in the edit agent form including Antigravity host models', () => {
    const hostRuntime = makeAgent({
      id: 'antigravity-subagent',
      name: 'Antigravity Subagent (Host)',
      protocol: 'host',
      command: 'host',
      installed: true,
      connected: true,
      builtin: true,
      models: HOST_MODELS,
      defaultModel: 'Gemini Neon',
      defaultReasoningEffort: 'XHigh',
      reasoningOptions: [
        { value: 'Low', name: 'Low' },
        { value: 'Medium', name: 'Medium' },
        { value: 'High', name: 'High' },
        { value: 'XHigh', name: 'XHigh' },
      ],
    });
    const dshRuntime = makeAgent({
      id: 'dsh',
      name: 'DSH',
      protocol: 'acp',
      installed: true,
      connected: true,
      builtin: true,
      models: [{ value: 'deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'DeepSeek' }],
      defaultModel: 'deepseek-reasoner',
      reasoningOptions: [
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
      defaultReasoningEffort: 'high',
    });
    const cliRuntime = makeAgent({
      id: 'custom-cli',
      name: 'Custom CLI',
      protocol: 'cli',
      command: 'my-cli',
      installed: true,
      connected: false,
      builtin: false,
      models: [],
      reasoningOptions: [],
    });

    const state = makeState({
      agents: [hostRuntime, dshRuntime, cliRuntime],
      settings: {
        defaultAgentId: 'antigravity-subagent',
        defaultModel: 'Gemini Neon',
        defaultReasoningEffort: 'XHigh',
        agents: [
          makeAgentConfig({
            id: 'antigravity-subagent',
            name: 'Antigravity Subagent (Host)',
            protocol: 'host',
            command: 'host',
            defaultModel: 'Gemini Neon',
            defaultReasoningEffort: 'XHigh',
          }),
          makeAgentConfig({
            id: 'dsh',
            name: 'DSH',
            protocol: 'acp',
            defaultModel: 'deepseek-reasoner',
            defaultReasoningEffort: 'high',
          }),
          makeAgentConfig({
            id: 'custom-cli',
            name: 'Custom CLI',
            protocol: 'cli',
            command: 'my-cli',
            builtin: false,
          }),
        ],
      },
    });

    const html = renderAgentsTabView(state, { busyAction: false });
    expect(html).toContain('默认模型 (Host 内置模型)');
    expect(html).toContain('ac-agent-model-row');
    expect(html).toContain('data-action="set-agent-model" data-id="antigravity-subagent"');
    expect(html).toContain('data-action="set-agent-reasoning" data-id="antigravity-subagent"');
    expect(html).toContain('data-action="set-agent-model" data-id="dsh"');
    expect(html).toContain('data-action="set-agent-reasoning" data-id="dsh"');
    // Unprobed CLI agent without defaultModel does not render an empty model row
    expect(html).not.toContain('data-action="set-agent-model" data-id="custom-cli"');

    for (const modelName of [
      'Gemini Neon',
      'Gemini Carbon',
      'Gemini Helium',
      'Gemini Hydrogen',
      'Orchestrator (Neon)',
      'Orchestrator (Carbon)',
    ]) {
      expect(html).toContain(modelName);
    }
    expect(html).toContain('<optgroup label="Gemini">');
    expect(html).toContain('<optgroup label="Orchestrator">');
    expect(html).toContain('<option value="XHigh" selected>XHigh</option>');

    // Edit form for host agent renders host model/reasoning selects and hides fallbackCommands
    const hostFormHtml = renderAgentsTabView(state, {
      busyAction: false,
      showAgentForm: true,
      editingAgentId: 'antigravity-subagent',
    });
    expect(hostFormHtml).toContain('编辑 Agent: antigravity-subagent');
    expect(hostFormHtml).toContain('默认模型 (可选)');
    expect(hostFormHtml).toContain('默认推理强度 (可选)');
    expect(hostFormHtml).toContain('<select class="ac-select" name="defaultModel" id="agent-form-default-model">');
    expect(hostFormHtml).toContain(
      '<select class="ac-select" name="defaultReasoningEffort" id="agent-form-default-reasoning"',
    );
    expect(hostFormHtml).toContain('id="agent-fallback-field" style="display:none;"');

    // Edit form for unprobed CLI agent renders free-text inputs for defaultModel and defaultReasoningEffort
    const cliFormHtml = renderAgentsTabView(state, {
      busyAction: false,
      showAgentForm: true,
      editingAgentId: 'custom-cli',
    });
    expect(cliFormHtml).toContain('<input class="ac-input" name="defaultModel" id="agent-form-default-model"');
    expect(cliFormHtml).toContain(
      '<input class="ac-input" name="defaultReasoningEffort" id="agent-form-default-reasoning"',
    );

    // Dynamic host reasoning helper enables 4 levels for Helium, 3 levels for Carbon, disables for Orchestrator/inherit
    const heliumReasoning = renderHostReasoningSelectContent('Gemini Helium', 'XHigh');
    expect(heliumReasoning.disabled).toBe(false);
    expect(heliumReasoning.optionsHtml).toContain('<option value="XHigh" selected>XHigh</option>');

    const carbonReasoning = renderHostReasoningSelectContent('Gemini Carbon', 'XHigh');
    expect(carbonReasoning.disabled).toBe(false);
    expect(carbonReasoning.optionsHtml).toContain('High');
    expect(carbonReasoning.optionsHtml).not.toContain('XHigh');

    const orchReasoning = renderHostReasoningSelectContent('Orchestrator (Neon)', 'High');
    expect(orchReasoning.disabled).toBe(true);
    expect(orchReasoning.optionsHtml).toBe('<option value="">跟随模型默认</option>');

    // Renders MCP toolProfile segmented toggle defaulting to compact and highlighting full when set
    expect(html).toContain('MCP 工具集');
    expect(html).toContain('data-action="set-tool-profile" data-profile="compact"');
    expect(html).toContain('data-action="set-tool-profile" data-profile="full"');
    expect(html).toMatch(/ac-seg-btn is-active[^>]*data-profile="compact"/);

    const fullProfileHtml = renderAgentsTabView(
      { ...state, settings: { ...state.settings, toolProfile: 'full' } },
      { busyAction: false, showAgentForm: false },
    );
    expect(fullProfileHtml).toMatch(/ac-seg-btn is-active[^>]*data-profile="full"/);
  });
});

describe('agent preset verification tiers, folding and search', () => {
  function makeTieredState(): DashboardState {
    const agents = [
      makeAgent({
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        description: 'Local DeepSeek Harness over persistent ACP JSON-RPC stdio.',
        installed: true,
        connected: true,
        builtin: true,
        verificationTier: 'verified',
        command: 'dsh',
      }),
      makeAgent({
        id: 'claude-acp',
        name: 'Claude Code (ACP)',
        description: 'Claude Code ACP adapter if installed on PATH.',
        builtin: true,
        installed: true,
        connected: true,
        verificationTier: 'acp-standard',
        command: 'claude-code-acp',
      }),
      makeAgent({
        id: 'aider-cli',
        name: 'Aider CLI',
        description: 'Aider one-shot headless CLI.',
        builtin: true,
        installed: true,
        enabled: true,
        verificationTier: 'experimental',
        command: 'aider',
        protocol: 'cli',
      }),
      makeAgent({
        id: 'claude-cli',
        name: 'Claude Code (CLI)',
        builtin: true,
        installed: false,
        enabled: false,
        verificationTier: 'experimental',
        command: 'claude',
        protocol: 'cli',
      }),
      makeAgent({
        id: 'codex-acp',
        name: 'Codex ACP',
        builtin: true,
        installed: false,
        verificationTier: 'acp-standard',
        command: 'codex-acp',
      }),
      makeAgent({
        id: 'my-custom',
        name: 'My Custom',
        builtin: false,
        installed: false,
        protocol: 'cli',
        command: 'my-custom',
      }),
    ];
    return makeState({
      agents,
      settings: {
        defaultAgentId: 'dsh',
        agents: agents.map((agent) =>
          makeAgentConfig({
            id: agent.id,
            name: agent.name,
            builtin: agent.builtin,
            protocol: agent.protocol,
            command: agent.command,
            verificationTier: agent.verificationTier,
          }),
        ),
      },
    });
  }

  it('renders verification tier badges for verified, acp-standard, experimental and custom agents', () => {
    const html = renderAgentsTabView(makeTieredState(), { busyAction: false });
    expect(html).toMatch(/class="ac-badge ac-badge--ok ac-agent-tier">实机验证 · Tier 1</);
    expect(html).toMatch(/class="ac-badge ac-badge--info ac-agent-tier">ACP 标准 · Tier 2</);
    expect(html).toMatch(/class="ac-badge ac-badge--warn ac-agent-tier">未实机验证 · Community</);

    const dshCardStart = html.indexOf('data-key="agent:dsh"');
    expect(dshCardStart).toBeGreaterThan(-1);
    const dshCard = html.slice(
      dshCardStart,
      html.indexOf('data-action="toggle-agent"', dshCardStart),
    );
    expect(dshCard).toContain('实机验证 · Tier 1');
    expect(dshCard).not.toContain('自定义');

    const customCardStart = html.indexOf('data-key="agent:my-custom"');
    expect(customCardStart).toBeGreaterThan(-1);
    const customCard = html.slice(
      customCardStart,
      html.indexOf('data-action="toggle-agent"', customCardStart),
    );
    expect(customCard).toMatch(/class="ac-badge ac-agent-tier">自定义</);
  });

  it('folds experimental presets by default while installed Tier 1/2 and custom agents stay visible', () => {
    const html = renderAgentsTabView(makeTieredState(), { busyAction: false });

    const expKeyIndex = html.indexOf('data-key="experimental-agents"');
    expect(expKeyIndex).toBeGreaterThan(-1);
    const expStart = html.lastIndexOf('<details', expKeyIndex);
    const expEnd = html.indexOf('</details>', expKeyIndex);
    const expHtml = html.slice(expStart, expEnd + '</details>'.length);
    const expOpenTag = expHtml.slice(0, expHtml.indexOf('>') + 1);
    expect(expOpenTag).toContain('data-key="experimental-agents"');
    expect(/\sopen(?=[\s>])/.test(expOpenTag)).toBe(false);
    expect(expHtml).toContain('未实机验证 / Community (2)');
    expect(expHtml).toContain('已检测 1 · 已启用 1');
    expect(expHtml).toContain('data-key="agent:aider-cli"');
    expect(expHtml).toContain('data-key="agent:claude-cli"');
    expect(expHtml).not.toContain('data-key="agent:dsh"');

    const unKeyIndex = html.indexOf('data-key="uninstalled-agents"');
    expect(unKeyIndex).toBeGreaterThan(-1);
    const unStart = html.lastIndexOf('<details', unKeyIndex);
    const unEnd = html.indexOf('</details>', unKeyIndex);
    const unHtml = html.slice(unStart, unEnd + '</details>'.length);
    expect(unHtml).toContain('其他内置预设 · 未检测到 (1)');
    expect(unHtml).toContain('data-key="agent:codex-acp"');
    expect(unHtml).not.toContain('data-key="agent:aider-cli"');
    expect(unHtml).not.toContain('data-key="agent:claude-cli"');

    const beforeUninstalled = html.slice(0, unStart);
    expect(beforeUninstalled).toContain('已检测 / 自定义 Agent (3)');
    expect(beforeUninstalled).toContain('data-key="agent:dsh"');
    expect(beforeUninstalled).toContain('data-key="agent:claude-acp"');
    expect(beforeUninstalled).toContain('data-key="agent:my-custom"');
    expect(beforeUninstalled).not.toContain('data-key="agent:aider-cli"');
    expect(beforeUninstalled).not.toContain('data-key="agent:claude-cli"');
    expect(beforeUninstalled).not.toContain('data-key="agent:codex-acp"');
  });

  it('opens experimental-agents when experimentalExpanded is true', () => {
    const html = renderAgentsTabView(makeTieredState(), {
      busyAction: false,
      experimentalExpanded: true,
    });
    const keyIndex = html.indexOf('data-key="experimental-agents"');
    expect(keyIndex).toBeGreaterThan(-1);
    const start = html.lastIndexOf('<details', keyIndex);
    const openTag = html.slice(start, html.indexOf('>', keyIndex) + 1);
    expect(/\sopen(?=[\s>])/.test(openTag)).toBe(true);
  });

  it('filters agents by searchQuery and auto-opens groups with matching toggle-agent buttons', () => {
    const state = makeTieredState();

    const aiderHtml = renderAgentsTabView(state, { busyAction: false, searchQuery: 'aider' });
    expect(aiderHtml).toContain('id="agent-search-input"');
    expect(aiderHtml).toContain('value="aider"');
    expect(aiderHtml).toContain('匹配 1 个 Agent');
    expect(aiderHtml).toContain('data-key="agent:aider-cli"');
    expect(aiderHtml).not.toContain('data-key="agent:dsh"');
    expect(aiderHtml).not.toContain('data-key="agent:claude-acp"');
    expect(aiderHtml).not.toContain('data-key="agent:my-custom"');
    expect(aiderHtml).not.toContain('data-key="uninstalled-agents"');

    const aiderExpKey = aiderHtml.indexOf('data-key="experimental-agents"');
    expect(aiderExpKey).toBeGreaterThan(-1);
    const aiderExpStart = aiderHtml.lastIndexOf('<details', aiderExpKey);
    const aiderExpEnd = aiderHtml.indexOf('</details>', aiderExpKey);
    const aiderExpHtml = aiderHtml.slice(aiderExpStart, aiderExpEnd + '</details>'.length);
    const aiderExpOpenTag = aiderExpHtml.slice(0, aiderExpHtml.indexOf('>') + 1);
    expect(/\sopen(?=[\s>])/.test(aiderExpOpenTag)).toBe(true);
    expect(aiderExpHtml).toContain('未实机验证 / Community (1)');
    expect(aiderExpHtml).toContain('data-action="toggle-agent" data-id="aider-cli"');
    expect(aiderExpHtml).not.toContain('data-key="agent:claude-cli"');

    // Case-insensitive tier label search matches both Tier 2 presets and auto-opens the uninstalled group.
    const tierHtml = renderAgentsTabView(state, { busyAction: false, searchQuery: 'TIER 2' });
    expect(tierHtml).toContain('匹配 2 个 Agent');
    expect(tierHtml).toContain('data-key="agent:claude-acp"');
    expect(tierHtml).not.toContain('data-key="agent:dsh"');
    expect(tierHtml).not.toContain('data-key="agent:my-custom"');
    expect(tierHtml).not.toContain('data-key="agent:aider-cli"');
    const tierUnKey = tierHtml.indexOf('data-key="uninstalled-agents"');
    expect(tierUnKey).toBeGreaterThan(-1);
    const tierUnStart = tierHtml.lastIndexOf('<details', tierUnKey);
    const tierUnEnd = tierHtml.indexOf('</details>', tierUnKey);
    const tierUnHtml = tierHtml.slice(tierUnStart, tierUnEnd + '</details>'.length);
    const tierUnOpenTag = tierUnHtml.slice(0, tierUnHtml.indexOf('>') + 1);
    expect(/\sopen(?=[\s>])/.test(tierUnOpenTag)).toBe(true);
    expect(tierUnHtml).toContain('其他内置预设 · 未检测到 (1)');
    expect(tierUnHtml).toContain('data-key="agent:codex-acp"');
    expect(tierUnHtml).toContain('data-action="toggle-agent" data-id="codex-acp"');

    // Searching by ID for an uninstalled experimental CLI preset also filters and auto-opens.
    const claudeCliHtml = renderAgentsTabView(state, {
      busyAction: false,
      searchQuery: 'claude-cli',
    });
    expect(claudeCliHtml).toContain('匹配 1 个 Agent');
    expect(claudeCliHtml).toContain('data-key="agent:claude-cli"');
    expect(claudeCliHtml).not.toContain('data-key="agent:claude-acp"');
    expect(claudeCliHtml).toContain('未实机验证 / Community (1)');

    // Search also matches descriptions.
    const descriptionHtml = renderAgentsTabView(state, {
      busyAction: false,
      searchQuery: 'adapter',
    });
    expect(descriptionHtml).toContain('匹配 1 个 Agent');
    expect(descriptionHtml).toContain('data-key="agent:claude-acp"');

    // Zero matches renders a clean empty state while keeping the search input available.
    const emptyHtml = renderAgentsTabView(state, {
      busyAction: false,
      searchQuery: 'zzz-no-such-agent',
    });
    expect(emptyHtml).toContain('id="agent-search-input"');
    expect(emptyHtml).toContain('未找到匹配');
    expect(emptyHtml).not.toContain('data-key="agent:');
    expect(emptyHtml).not.toContain('data-key="experimental-agents"');
    expect(emptyHtml).not.toContain('data-key="uninstalled-agents"');
  });
});

describe('enforceSettingsPermission and timeout presets UI', () => {
  it('renders enforceSettingsPermission toggle and locked header pill when enabled', () => {
    const offState = makeState({
      settings: { defaultPermission: 'full-access', enforceSettingsPermission: false },
    });
    expect(renderHeaderView(offState, false)).toContain('完全权限 · Worktree 关');
    const offTabHtml = renderAgentsTabView(offState, { busyAction: false });
    expect(offTabHtml).toContain('data-action="toggle-enforce-permission"');
    expect(offTabHtml).toContain('aria-pressed="false"');

    const onState = makeState({
      settings: { defaultPermission: 'full-access', enforceSettingsPermission: true },
    });
    expect(renderHeaderView(onState, false)).toContain('完全权限(强制) · Worktree 关');
    const onTabHtml = renderAgentsTabView(onState, { busyAction: false });
    expect(onTabHtml).toContain('data-action="toggle-enforce-permission"');
    expect(onTabHtml).toContain('aria-pressed="true"');
  });

  it('renders timeout ceiling, idle watchdog inputs, per-agent idle inputs, and quick preset buttons', () => {
    const state = makeState({
      settings: {
        scheduling: {
          maxConcurrentTasks: 4,
          perAgentMaxConcurrency: {},
          rpmBackoffEnabled: true,
          rpmBackoffMaxWaitMs: 65_000,
          defaultTaskTimeoutMs: 7_200_000,
          maxTaskTimeoutMs: 14_400_000,
          defaultIdleTimeoutMs: 900_000,
          perAgentIdleTimeoutMs: { dsh: 300_000 },
        },
      },
    });
    const html = renderSchedulingSettingsCard(state, false);
    expect(html).toContain('name="maxTaskTimeoutMs"');
    expect(html).toContain('name="defaultIdleTimeoutMs"');
    expect(html).toContain('name="perAgentIdleTimeout:dsh"');
    expect(html).toContain('data-action="fill-timeout-preset"');
    expect(html).toContain('data-field="defaultTaskTimeoutMs"');
    expect(html).toContain('data-field="maxTaskTimeoutMs"');
    expect(html).toContain('data-field="defaultIdleTimeoutMs"');
    expect(html).toContain('8h');
    expect(html).toContain('12h');
    expect(html).toContain('15m');

    const taskHtml = renderTaskCard(
      makeTask({
        taskId: 't-idle',
        status: 'running',
        completedAt: undefined,
        timeoutMs: 3_600_000,
        idleTimeoutMs: 900_000,
      }),
      NOW,
      { busyAction: false },
    );
    expect(taskHtml).toContain('超时');
    expect(taskHtml).toContain('看门狗');
  });

  it('parses and validates timeout ceiling and idle watchdog fields in buildSchedulingUpdatePayload', () => {
    const fd = new FormData();
    fd.set('maxConcurrentTasks', '4');
    fd.set('rpmBackoffMaxWaitMs', '65000');
    fd.set('defaultTaskTimeoutMs', '7200000');
    fd.set('maxTaskTimeoutMs', '14400000');
    fd.set('defaultIdleTimeoutMs', '900000');
    fd.set('rpmBackoffEnabled', 'on');
    fd.set('__agentIds', 'dsh,claude-cli');
    fd.set('perAgentIdleTimeout:dsh', '0');
    fd.set('perAgentIdleTimeout:claude-cli', '');

    const payload = buildSchedulingUpdatePayload(fd);
    expect(payload.defaultTaskTimeoutMs).toBe(7_200_000);
    expect(payload.maxTaskTimeoutMs).toBe(14_400_000);
    expect(payload.defaultIdleTimeoutMs).toBe(900_000);
    expect(payload.perAgentIdleTimeoutMs).toEqual({
      dsh: 0,
      'claude-cli': null,
    });

    const invalidFd = new FormData();
    invalidFd.set('maxConcurrentTasks', '4');
    invalidFd.set('rpmBackoffMaxWaitMs', '65000');
    invalidFd.set('defaultTaskTimeoutMs', '14400000');
    invalidFd.set('maxTaskTimeoutMs', '3600000');
    expect(() => buildSchedulingUpdatePayload(invalidFd)).toThrow(
      '默认任务超时不能大于最大任务超时上限',
    );
  });
});

describe('sandbox-safe form submission (Issue #3)', () => {
  it('renders div form containers with type=button action buttons and no native form elements', () => {
    const agentHtml = renderAgentsTabView(makeState(), {
      busyAction: false,
      showAgentForm: true,
    });
    expect(agentHtml).toMatch(
      /<button type="button" class="ac-btn ac-btn--primary" data-action="submit-agent-form"[^>]*>保存并探测<\/button>/,
    );
    expect(agentHtml).toContain(
      '<button type="button" class="ac-btn ac-btn--sm" data-action="close-agent-form">取消</button>',
    );
    expect(agentHtml).not.toContain('<form');
    expect(agentHtml).not.toContain('type="submit"');
    expect(agentHtml).toContain(
      '<div id="agent-form" class="ac-list" style="gap:8px;" data-form-container="agent-form" data-preserve-inputs data-key="agent-form:new" role="region">',
    );
    const agentFormStart = agentHtml.indexOf('<div id="agent-form"');
    const agentFormEnd = agentHtml.indexOf('id="agent-search-input"', agentFormStart);
    expect(agentFormStart).toBeGreaterThan(-1);
    expect(agentFormEnd).toBeGreaterThan(agentFormStart);
    const agentForm = agentHtml.slice(agentFormStart, agentFormEnd);
    expect(agentForm).not.toBe('');
    const agentButtons = agentForm.match(/<button\b[^>]*>/g) ?? [];
    expect(agentButtons.length).toBeGreaterThan(0);
    for (const tag of agentButtons) {
      expect(tag).toContain('type="button"');
    }

    const schedulingHtml = renderSchedulingSettingsCard(makeState(), false);
    expect(schedulingHtml).toMatch(
      /<button type="button" class="ac-btn ac-btn--primary ac-btn--sm" data-action="submit-scheduling-form"[^>]*>保存调度配置<\/button>/,
    );
    expect(schedulingHtml).not.toContain('<form');
    expect(schedulingHtml).not.toContain('type="submit"');
    expect(schedulingHtml).toContain(
      '<div id="scheduling-form" class="ac-list" style="gap:8px;" data-form-container="scheduling-form" data-preserve-inputs data-key="scheduling-form:0" role="region">',
    );
    const schedulingFormStart = schedulingHtml.indexOf('<div id="scheduling-form"');
    expect(schedulingFormStart).toBeGreaterThan(-1);
    const schedulingForm = schedulingHtml.slice(schedulingFormStart);
    expect(schedulingForm).not.toBe('');
    const schedulingButtons = schedulingForm.match(/<button\b[^>]*>/g) ?? [];
    expect(schedulingButtons.length).toBeGreaterThan(0);
    for (const tag of schedulingButtons) {
      expect(tag).toContain('type="button"');
    }

    const busyAgentHtml = renderAgentsTabView(makeState(), {
      busyAction: true,
      showAgentForm: true,
    });
    expect(busyAgentHtml).toMatch(/data-action="submit-agent-form" disabled>保存并探测<\/button>/);
    expect(busyAgentHtml).toContain('<span class="ac-muted ac-form-busy">保存中…</span>');
    const busySchedulingHtml = renderSchedulingSettingsCard(makeState(), true);
    expect(busySchedulingHtml).toMatch(
      /data-action="submit-scheduling-form" disabled>保存调度配置<\/button>/,
    );
    expect(busySchedulingHtml).toContain('<span class="ac-muted ac-form-busy">保存中…</span>');
  });

  it('keeps stable data-key anchors and supports scheduling form reset keys', () => {
    const html = renderAgentsTabView(makeState(), { busyAction: false });
    expect(html).toContain('data-key="runtime-config"');
    expect(html).toContain('data-key="sched-settings-card"');
    expect(html).toContain('data-key="agent-group"');
    expect(html).toContain('data-key="scheduling-form:0"');

    const resetHtml = renderAgentsTabView(makeState(), {
      busyAction: false,
      schedulingFormKey: 3,
    });
    expect(resetHtml).toContain('data-key="scheduling-form:3"');

    const editHtml = renderAgentsTabView(makeState(), {
      busyAction: false,
      showAgentForm: true,
      editingAgentId: 'dsh',
    });
    expect(editHtml).toContain('data-key="agent-form-card:dsh"');
    expect(editHtml).toContain('data-key="agent-form:dsh"');
  });

  it('eliminates form tags, submit buttons, and FormData from panel UI sources', () => {
    const mainSource = readFileSync(resolve('src/ui/main.ts'), 'utf8');
    const workflowsSource = readFileSync(resolve('src/ui/workflows-view.ts'), 'utf8');

    for (const source of [mainSource, workflowsSource]) {
      expect(source).not.toMatch(/<form\b/i);
      expect(source).not.toContain('</form>');
      expect(source).not.toMatch(/type\s*=\s*["']submit["']/i);
      expect(source).not.toMatch(/new\s+FormData\s*\(/);
    }

    expect(mainSource).toMatch(
      /<button type="button"[^>]*data-action="submit-quota-form"[^>]*>保存额度配置<\/button>/,
    );
    expect(mainSource).toContain('<div id="quota-form"');
    expect(mainSource).toContain('data-form-container="quota-form"');
    expect(mainSource).toContain('data-preserve-inputs');
    expect(mainSource).toContain('data-key="quota-form:${escapeHtml(item.agentId)}"');
    expect(mainSource).toContain('collectFormFields(container)');
    expect(mainSource).toContain('handleFormSubmit(submitFormId, container)');
    expect(mainSource).toContain('schedulingFormResetSeq += 1');
    expect(mainSource).toContain("document.addEventListener('keydown'");
    expect(mainSource).toContain("document.addEventListener('submit'");

    expect(workflowsSource).toContain('<div id="agent-form"');
    expect(workflowsSource).toContain('<div id="scheduling-form"');
  });

  it('prevents default on Enter keydown before the busy guard in managed forms', () => {
    const mainSource = readFileSync(resolve('src/ui/main.ts'), 'utf8');
    const keydownStart = mainSource.indexOf("document.addEventListener('keydown'");
    const keydownEnd = mainSource.indexOf("document.addEventListener('submit'", keydownStart);
    expect(keydownStart).toBeGreaterThanOrEqual(0);
    expect(keydownEnd).toBeGreaterThan(keydownStart);
    const keydownHandler = mainSource.slice(keydownStart, keydownEnd);
    expect(keydownHandler).toContain("closest<HTMLElement>('[data-form-container]')");
    expect(keydownHandler).toContain('container.dataset.formContainer || container.id');
    const preventDefaultIndex = keydownHandler.indexOf('event.preventDefault();');
    const busyGuardIndex = keydownHandler.indexOf('if (busyAction) return;');
    expect(preventDefaultIndex).toBeGreaterThanOrEqual(0);
    expect(busyGuardIndex).toBeGreaterThanOrEqual(0);
    expect(preventDefaultIndex).toBeLessThan(busyGuardIndex);
  });
});

describe('collectFormFields', () => {
  interface MockFormControl {
    tagName: string;
    name: string;
    type?: string;
    value?: string;
    checked?: boolean;
    disabled?: boolean;
    readOnly?: boolean;
    multiple?: boolean;
    selectedOptions?: ReadonlyArray<{ value: string }>;
  }

  function makeMockFormContainer(controls: MockFormControl[]): ParentNode {
    return {
      querySelectorAll: () => controls as unknown as NodeListOf<Element>,
    } as unknown as ParentNode;
  }

  it('reads inputs, readonly id, checkboxes/radios, single/multiple selects, and textareas', () => {
    const container = makeMockFormContainer([
      { tagName: 'INPUT', name: 'id', value: 'readonly-agent', readOnly: true },
      { tagName: 'INPUT', name: 'name', value: 'Readonly Agent' },
      { tagName: 'INPUT', name: 'disabledField', value: 'skip-me', disabled: true },
      {
        tagName: 'INPUT',
        name: 'capabilities',
        type: 'checkbox',
        value: 'computer-use',
        checked: true,
      },
      { tagName: 'INPUT', name: 'capabilities', type: 'checkbox', value: 'vision', checked: false },
      {
        tagName: 'INPUT',
        name: 'capabilities',
        type: 'checkbox',
        value: 'browser',
        checked: true,
      },
      { tagName: 'INPUT', name: 'fallbackFlag', type: 'checkbox', checked: true },
      { tagName: 'INPUT', name: 'mode', type: 'radio', value: 'first', checked: false },
      { tagName: 'INPUT', name: 'mode', type: 'radio', checked: true },
      { tagName: 'INPUT', name: 'ignoredSubmit', type: 'submit', value: 'go' },
      { tagName: 'INPUT', name: 'ignoredFile', type: 'file', value: 'x.txt' },
      { tagName: 'SELECT', name: 'enforcement', value: 'block' },
      {
        tagName: 'SELECT',
        name: 'multi',
        multiple: true,
        selectedOptions: [{ value: 'x' }, { value: 'z' }],
      },
      { tagName: 'TEXTAREA', name: 'notes', value: 'line1\nline2' },
    ]);
    const fields = collectFormFields(container);
    expect(fields.get('id')).toBe('readonly-agent');
    expect(fields.has('disabledField')).toBe(false);
    expect(fields.get('disabledField')).toBeNull();
    expect(fields.getAll('capabilities')).toEqual(['computer-use', 'browser']);
    expect(fields.getAll('fallbackFlag')).toEqual(['on']);
    expect(fields.getAll('mode')).toEqual(['on']);
    expect(fields.has('ignoredSubmit')).toBe(false);
    expect(fields.getAll('ignoredFile')).toEqual([]);
    expect(fields.get('enforcement')).toBe('block');
    expect(fields.getAll('multi')).toEqual(['x', 'z']);
    expect(fields.get('notes')).toBe('line1\nline2');
  });

  it('feeds collected fields directly into agent, quota, and scheduling payload builders', () => {
    const agentFields = collectFormFields(
      makeMockFormContainer([
        { tagName: 'INPUT', name: 'id', value: 'mock-acp' },
        { tagName: 'INPUT', name: 'name', value: 'Mock ACP' },
        { tagName: 'SELECT', name: 'protocol', value: 'acp' },
        { tagName: 'INPUT', name: 'command', value: 'mock-acp-bin' },
        { tagName: 'INPUT', name: 'args', value: '--profile acp --verbose' },
        {
          tagName: 'INPUT',
          name: 'capabilities',
          type: 'checkbox',
          value: 'vision',
          checked: true,
        },
        {
          tagName: 'INPUT',
          name: 'capabilities',
          type: 'checkbox',
          value: 'browser',
          checked: false,
        },
        { tagName: 'INPUT', name: 'defaultModel', value: 'deepseek-reasoner' },
        { tagName: 'INPUT', name: 'defaultReasoningEffort', value: 'high' },
      ]),
    );
    expect(buildAgentSavePayload(agentFields)).toEqual({
      id: 'mock-acp',
      name: 'Mock ACP',
      protocol: 'acp',
      command: 'mock-acp-bin',
      args: ['--profile', 'acp', '--verbose'],
      enabled: true,
      capabilities: ['vision'],
      defaultModel: 'deepseek-reasoner',
      defaultReasoningEffort: 'high',
    });

    const quotaFields = collectFormFields(
      makeMockFormContainer([
        { tagName: 'INPUT', name: 'agentId', type: 'hidden', value: 'dsh' },
        { tagName: 'INPUT', name: 'dailyTokenLimit', type: 'number', value: '2000000' },
        { tagName: 'INPUT', name: 'warnThresholdPct', type: 'number', value: '85' },
        { tagName: 'SELECT', name: 'enforcement', value: 'block' },
        { tagName: 'SELECT', name: 'currency', value: 'CNY' },
        { tagName: 'INPUT', name: 'inputPerMillion', type: 'number', value: '2' },
        { tagName: 'INPUT', name: 'outputPerMillion', type: 'number', value: '8' },
      ]),
    );
    expect(buildQuotaUpdatePayload(quotaFields)).toEqual({
      agentId: 'dsh',
      dailyTokenLimit: 2_000_000,
      warnThresholdPct: 85,
      enforcement: 'block',
      pricing: {
        currency: 'CNY',
        inputPerMillion: 2,
        outputPerMillion: 8,
      },
    });

    const schedulingFields = collectFormFields(
      makeMockFormContainer([
        { tagName: 'INPUT', name: '__agentIds', type: 'hidden', value: 'dsh,claude-cli' },
        { tagName: 'INPUT', name: 'maxConcurrentTasks', type: 'number', value: '4' },
        { tagName: 'INPUT', name: 'rpmBackoffMaxWaitMs', type: 'number', value: '65000' },
        { tagName: 'INPUT', name: 'rpmBackoffEnabled', type: 'checkbox', checked: true },
        { tagName: 'INPUT', name: 'defaultTaskTimeoutMs', type: 'number', value: '7200000' },
        { tagName: 'INPUT', name: 'maxTaskTimeoutMs', type: 'number', value: '14400000' },
        { tagName: 'INPUT', name: 'defaultIdleTimeoutMs', type: 'number', value: '900000' },
        { tagName: 'INPUT', name: 'perAgentIdleTimeout:dsh', type: 'number', value: '0' },
        { tagName: 'INPUT', name: 'perAgentIdleTimeout:claude-cli', type: 'number', value: '' },
        {
          tagName: 'INPUT',
          name: 'fallbackChain:dsh',
          type: 'text',
          value: 'kimi-acp, dsh:deepseek-reasoner',
        },
      ]),
    );
    expect(buildSchedulingUpdatePayload(schedulingFields)).toMatchObject({
      maxConcurrentTasks: 4,
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 65000,
      defaultTaskTimeoutMs: 7_200_000,
      maxTaskTimeoutMs: 14_400_000,
      defaultIdleTimeoutMs: 900_000,
      perAgentIdleTimeoutMs: { dsh: 0, 'claude-cli': null },
      fallbackChains: {
        dsh: [
          { agentId: 'kimi-acp' },
          { agentId: 'dsh', model: 'deepseek-reasoner' },
        ],
        'claude-cli': [],
      },
    });
  });
});

describe('inline form feedback', () => {
  it('renders inline form errors and busy indicators near submit controls', () => {
    const agentHtml = renderAgentsTabView(makeState(), {
      busyAction: false,
      showAgentForm: true,
      agentFormError: '显示名称不能为空',
    });
    expect(agentHtml).toContain('<div class="ac-form-error" role="alert">显示名称不能为空</div>');

    const schedulingHtml = renderSchedulingSettingsCard(makeState(), false, {
      schedulingFormError: '默认任务超时不能大于最大任务超时上限',
    });
    expect(schedulingHtml).toContain(
      '<div class="ac-form-error" role="alert">默认任务超时不能大于最大任务超时上限</div>',
    );

    const noErrorHtml = renderAgentsTabView(makeState(), {
      busyAction: false,
      showAgentForm: true,
    });
    expect(noErrorHtml).not.toContain('ac-form-error');
    expect(noErrorHtml).not.toContain('ac-form-busy');

    const busySchedulingHtml = renderSchedulingSettingsCard(makeState(), true);
    expect(busySchedulingHtml).toContain('<span class="ac-muted ac-form-busy">保存中…</span>');

    const mainSource = readFileSync(resolve('src/ui/main.ts'), 'utf8');
    expect(mainSource).toContain("const formError = formErrors['quota-form']");
    expect(mainSource).toContain('class="ac-form-error"');
    expect(mainSource).toContain('class="ac-muted ac-form-busy"');
  });
});

describe('panel version badge', () => {
  it('renders UI version badge and server version mismatch warning', () => {
    const html = renderHeaderView(makeState(), false);
    expect(html).toContain(`data-ui-version="${APP_VERSION}"`);
    expect(html).toContain(`>v${APP_VERSION}</span>`);
    expect(html).not.toContain('请刷新面板');

    const sameVersionHtml = renderHeaderView(makeState({ serverVersion: APP_VERSION }), false);
    expect(sameVersionHtml).not.toContain('请刷新面板');

    const staleVersion = `${APP_VERSION}-stale`;
    const mismatchHtml = renderHeaderView(makeState({ serverVersion: staleVersion }), false);
    expect(mismatchHtml).toContain(`服务端 v${staleVersion} · 请刷新面板`);
    expect(mismatchHtml).toContain('ac-version-badge--warn');

    const mainSource = readFileSync(resolve('src/ui/main.ts'), 'utf8');
    expect(mainSource).toContain('ac-panel-footer');
    expect(mainSource).toContain('version: APP_VERSION');
  });
});

describe('buildAgentSavePayload', () => {
  it('builds ACP payload and preserves existing metadata while dropping unknown capabilities', () => {
    const fd = new FormData();
    fd.set('id', 'my-acp-agent');
    fd.set('name', 'My ACP Agent');
    fd.set('protocol', 'acp');
    fd.set('command', 'my-acp');
    fd.set('args', '--profile acp  --verbose');
    fd.set('fallbackCommands', 'agent, alt-agent');
    fd.set('defaultModel', 'deepseek-reasoner');
    fd.set('defaultReasoningEffort', 'high');
    fd.append('capabilities', 'computer-use');
    fd.append('capabilities', 'vision');
    fd.append('capabilities', 'unknown');

    const payload = buildAgentSavePayload(
      fd,
      makeAgentConfig({
        id: 'my-acp-agent',
        name: 'Old Name',
        enabled: false,
        description: 'Custom ACP agent',
        env: { API_MODE: 'test' },
      }),
    );
    expect(payload).toEqual({
      id: 'my-acp-agent',
      name: 'My ACP Agent',
      protocol: 'acp',
      command: 'my-acp',
      fallbackCommands: ['agent', 'alt-agent'],
      args: ['--profile', 'acp', '--verbose'],
      enabled: false,
      capabilities: ['computer-use', 'vision'],
      defaultModel: 'deepseek-reasoner',
      defaultReasoningEffort: 'high',
      description: 'Custom ACP agent',
      env: { API_MODE: 'test' },
    });
    expect(payload).not.toHaveProperty('cliOptions');

    const minimalFd = new FormData();
    minimalFd.set('id', 'fresh-agent');
    minimalFd.set('name', 'Fresh Agent');
    minimalFd.set('protocol', 'acp');
    minimalFd.set('command', 'fresh');
    const minimal = buildAgentSavePayload(minimalFd);
    expect(minimal).toEqual({
      id: 'fresh-agent',
      name: 'Fresh Agent',
      protocol: 'acp',
      command: 'fresh',
      args: [],
      enabled: true,
      capabilities: [],
      defaultModel: null,
      defaultReasoningEffort: null,
    });
  });

  it('builds CLI payload with cliOptions and preserves existing sessionIdField and permissionArgs', () => {
    const fd = new FormData();
    fd.set('id', 'claude-cli');
    fd.set('name', 'Claude CLI');
    fd.set('protocol', 'cli');
    fd.set('command', 'claude');
    fd.set('promptVia', 'stdin');
    fd.set('outputFormat', 'ndjson');
    fd.set('ndjsonDialect', 'claude');
    fd.set('argsTemplate', '-p --output-format stream-json');
    fd.set('resumeArgsTemplate', '-p --resume {{sessionId}} --output-format stream-json');

    const existing = makeAgentConfig({
      id: 'claude-cli',
      name: 'Claude CLI',
      protocol: 'cli',
      command: 'claude',
      cliOptions: {
        promptVia: 'arg',
        argsTemplate: ['-p', '{{prompt}}'],
        outputFormat: 'ndjson',
        ndjsonDialect: 'claude',
        sessionIdField: 'session_id',
        permissionArgs: { 'read-only': ['--permission-mode', 'plan'] },
      },
    });
    const payload = buildAgentSavePayload(fd, existing);
    expect(payload.cliOptions).toEqual({
      promptVia: 'stdin',
      outputFormat: 'ndjson',
      ndjsonDialect: 'claude',
      argsTemplate: ['-p', '--output-format', 'stream-json'],
      resumeArgsTemplate: ['-p', '--resume', '{{sessionId}}', '--output-format', 'stream-json'],
      sessionIdField: 'session_id',
      permissionArgs: { 'read-only': ['--permission-mode', 'plan'] },
    });

    const textFd = new FormData();
    textFd.set('id', 'plain-cli');
    textFd.set('name', 'Plain CLI');
    textFd.set('protocol', 'cli');
    textFd.set('command', 'plain');
    textFd.set('outputFormat', 'text');
    textFd.set('ndjsonDialect', 'claude');
    textFd.set('argsTemplate', '');
    const textPayload = buildAgentSavePayload(textFd);
    expect(textPayload.cliOptions).toEqual({
      promptVia: 'arg',
      outputFormat: 'text',
      argsTemplate: [],
    });
  });

  it('builds host payload with empty command fallback and ignores args and fallback commands', () => {
    const fd = new FormData();
    fd.set('id', 'antigravity-subagent');
    fd.set('name', 'Antigravity Subagent');
    fd.set('protocol', 'host');
    fd.set('args', 'ignored args');
    fd.set('fallbackCommands', 'ignored, aliases');

    const fresh = buildAgentSavePayload(fd);
    expect(fresh).toEqual({
      id: 'antigravity-subagent',
      name: 'Antigravity Subagent',
      protocol: 'host',
      command: 'host',
      args: [],
      enabled: true,
      capabilities: [],
      defaultModel: null,
      defaultReasoningEffort: null,
    });

    const existing = makeAgentConfig({
      id: 'antigravity-subagent',
      name: 'Antigravity Subagent',
      protocol: 'host',
      command: 'custom-host-bin',
      args: ['old-arg'],
    });
    const preserved = buildAgentSavePayload(fd, existing);
    expect(preserved.command).toBe('custom-host-bin');
    expect(preserved.args).toEqual([]);
    expect(preserved).not.toHaveProperty('fallbackCommands');
    expect(preserved).not.toHaveProperty('cliOptions');
  });

  it('rejects empty id, invalid id characters, empty name, and empty non-host command', () => {
    const makeFd = (overrides: Record<string, string>): FormData => {
      const fd = new FormData();
      fd.set('id', 'valid-agent_1');
      fd.set('name', 'Valid Agent');
      fd.set('protocol', 'acp');
      fd.set('command', 'valid-cmd');
      for (const [key, value] of Object.entries(overrides)) {
        fd.set(key, value);
      }
      return fd;
    };

    expect(() => buildAgentSavePayload(makeFd({ id: '   ' }))).toThrow('Agent ID 不能为空');
    expect(() => buildAgentSavePayload(makeFd({ id: 'bad id' }))).toThrow(
      'Agent ID 仅支持字母、数字、下划线和连字符',
    );
    expect(() => buildAgentSavePayload(makeFd({ id: 'bad.id' }))).toThrow(
      'Agent ID 仅支持字母、数字、下划线和连字符',
    );
    expect(() => buildAgentSavePayload(makeFd({ name: '   ' }))).toThrow('显示名称不能为空');
    expect(() => buildAgentSavePayload(makeFd({ command: '   ' }))).toThrow('可执行命令不能为空');
    expect(() => buildAgentSavePayload(makeFd({ protocol: 'cli', command: '' }))).toThrow(
      '可执行命令不能为空',
    );
    expect(() => buildAgentSavePayload(makeFd({ protocol: 'host', command: '' }))).not.toThrow();
  });
});

describe('buildQuotaUpdatePayload', () => {
  it('builds a full quota payload including pricing fields', () => {
    const fd = new FormData();
    fd.set('agentId', 'dsh');
    fd.set('dailyTokenLimit', '2000000');
    fd.set('monthlyTokenLimit', '30000000');
    fd.set('dailyCostLimit', '5.5');
    fd.set('monthlyCostLimit', '100');
    fd.set('rpmLimit', '60');
    fd.set('tpmLimit', '50000');
    fd.set('warnThresholdPct', '85');
    fd.set('enforcement', 'block');
    fd.set('currency', 'CNY');
    fd.set('inputPerMillion', '2');
    fd.set('outputPerMillion', '8');
    fd.set('cachedInputPerMillion', '0.5');

    expect(buildQuotaUpdatePayload(fd)).toEqual({
      agentId: 'dsh',
      dailyTokenLimit: 2_000_000,
      monthlyTokenLimit: 30_000_000,
      dailyCostLimit: 5.5,
      monthlyCostLimit: 100,
      rpmLimit: 60,
      tpmLimit: 50_000,
      warnThresholdPct: 85,
      enforcement: 'block',
      pricing: {
        currency: 'CNY',
        inputPerMillion: 2,
        outputPerMillion: 8,
        cachedInputPerMillion: 0.5,
      },
    });
  });

  it('applies defaults and omits empty optional fields', () => {
    const fd = new FormData();
    fd.set('agentId', 'dsh');
    fd.set('dailyTokenLimit', '');
    fd.set('monthlyTokenLimit', ' ');
    fd.set('dailyCostLimit', '');
    fd.set('monthlyCostLimit', '');
    fd.set('rpmLimit', '');
    fd.set('tpmLimit', '');
    fd.set('warnThresholdPct', '');
    fd.set('enforcement', '');
    fd.set('currency', '');
    fd.set('inputPerMillion', '');
    fd.set('outputPerMillion', '');
    fd.set('cachedInputPerMillion', '');

    expect(buildQuotaUpdatePayload(fd)).toEqual({
      agentId: 'dsh',
      warnThresholdPct: 80,
      enforcement: 'warn',
    });

    const pricingFd = new FormData();
    pricingFd.set('agentId', 'dsh');
    pricingFd.set('inputPerMillion', '1.5');
    expect(buildQuotaUpdatePayload(pricingFd)).toEqual({
      agentId: 'dsh',
      warnThresholdPct: 80,
      enforcement: 'warn',
      pricing: {
        currency: 'USD',
        inputPerMillion: 1.5,
        outputPerMillion: 0,
      },
    });
  });

  it('rejects negative or non-numeric quota numbers and invalid warnThresholdPct', () => {
    const negativeFd = new FormData();
    negativeFd.set('agentId', 'dsh');
    negativeFd.set('dailyTokenLimit', '-1');
    expect(() => buildQuotaUpdatePayload(negativeFd)).toThrow('字段 dailyTokenLimit 必须是非负数字');

    const negativePricingFd = new FormData();
    negativePricingFd.set('agentId', 'dsh');
    negativePricingFd.set('inputPerMillion', '-0.1');
    expect(() => buildQuotaUpdatePayload(negativePricingFd)).toThrow(
      '字段 inputPerMillion 必须是非负数字',
    );

    for (const badWarn of ['0', '101', 'abc']) {
      const fd = new FormData();
      fd.set('agentId', 'dsh');
      fd.set('warnThresholdPct', badWarn);
      expect(() => buildQuotaUpdatePayload(fd)).toThrow('预警阈值必须在 1 到 100 之间');
    }

    expect(() => buildQuotaUpdatePayload(new FormData())).toThrow('Agent ID 不能为空');
  });
});

describe('local model governance UI', () => {
  it('renders pinned, tier, and clipped note labels while keeping plain model names exact', () => {
    const models: AgentRuntimeInfo['models'] = [
      { value: 'plain-1', name: 'Plain Model', provider: 'P1' },
      { value: 'pinned-1', name: 'Pinned Model', provider: 'P1', pinned: true },
      { value: 'tier-1', name: 'Tier Model', provider: 'P1', tier: 'high' },
      { value: 'bracket-1', name: 'Bracket Model', provider: 'P1', tier: '[premium]' },
      {
        value: 'note-1',
        name: 'Note Model',
        provider: 'P1',
        pinned: true,
        tier: 'fast',
        note: 'AA:44 性价比主力',
      },
      {
        value: 'clip-1',
        name: 'Clip Model',
        provider: 'P1',
        note: '很长的备注'.repeat(15),
      },
    ];
    const html = renderGroupedModelOptions(models, 'tier-1');
    expect(html).toContain('<option value="plain-1" >Plain Model</option>');
    expect(html).toContain('<option value="pinned-1" >★ Pinned Model</option>');
    expect(html).toContain('<option value="tier-1" selected>[high] Tier Model</option>');
    expect(html).toContain('<option value="bracket-1" >[premium] Bracket Model</option>');
    expect(html).not.toContain('[[premium]]');
    expect(html).toContain(
      '<option value="note-1" >★ [fast] Note Model — AA:44 性价比主力</option>',
    );
    const clipMatch = html.match(/<option value="clip-1"[^>]*>([^<]*)<\/option>/);
    expect(clipMatch).not.toBeNull();
    const clipLabel = clipMatch![1]!;
    expect(clipLabel.startsWith('Clip Model — ')).toBe(true);
    const clippedNote = clipLabel.slice('Clip Model — '.length);
    expect(clippedNote.length).toBeLessThanOrEqual(48);
    expect(clippedNote.endsWith('…')).toBe(true);
  });

  it('renders hidden and blocked governance badges on agent cards only when counts are positive', () => {
    const state = makeState({
      agents: [
        makeAgent({
          id: 'dsh',
          name: 'DSH',
          installed: true,
          connected: true,
          models: [
            { value: 'm1', name: 'M1', pinned: true, tier: 'high', note: 'AA:44 主力' },
            { value: 'm2', name: 'M2' },
          ],
          hiddenModelCount: 2,
          blockedModelCount: 1,
        }),
        makeAgent({
          id: 'clean-agent',
          name: 'Clean Agent',
          installed: true,
          connected: true,
        }),
      ],
      settings: {
        agents: [
          makeAgentConfig({ id: 'dsh', name: 'DSH' }),
          makeAgentConfig({ id: 'clean-agent', name: 'Clean Agent', builtin: false }),
        ],
      },
    });
    const html = renderAgentsTabView(state, { busyAction: false });
    expect(html).toContain(
      '<span class="ac-badge" title="本地模型治理已隐藏的列表模型数">已隐藏 2</span>',
    );
    expect(html).toContain(
      '<span class="ac-badge ac-badge--warn" title="本地模型治理已拉黑并禁止调用的模型数">已拉黑 1</span>',
    );
    expect(html).not.toContain('已隐藏 0');
    expect(html).not.toContain('已拉黑 0');
    expect(html).toContain('>★ [high] M1 — AA:44 主力</option>');
    expect(html).toContain('>M2</option>');
  });

  it('formats and parses governance pattern lists and key-value maps', () => {
    expect(formatModelPatternListInput([' *-paid ', 'claude-opus-4-6', ''])).toBe(
      '*-paid\nclaude-opus-4-6',
    );
    expect(formatModelPatternListInput()).toBe('');
    expect(parseModelPatternListInput(' *-paid, claude-opus-4-6\n*-paid ,, \n')).toEqual([
      '*-paid',
      'claude-opus-4-6',
    ]);
    expect(parseModelPatternListInput('')).toEqual([]);

    expect(
      formatModelKeyValueMapInput({
        'claude-opus-4-6': 'high',
        'deepseek-reasoner': 'AA:44 性价比主力',
      }),
    ).toBe('claude-opus-4-6=high\ndeepseek-reasoner=AA:44 性价比主力');
    expect(formatModelKeyValueMapInput()).toBe('');
    expect(
      parseModelKeyValueMapInput(
        'claude-opus-4-6=high\n\n deepseek-reasoner = AA:44 性价比主力 \nopaque=a=b',
        '模型备注映射',
      ),
    ).toEqual({
      'claude-opus-4-6': 'high',
      'deepseek-reasoner': 'AA:44 性价比主力',
      opaque: 'a=b',
    });
    expect(parseModelKeyValueMapInput('', '模型分档映射')).toEqual({});
    expect(() => parseModelKeyValueMapInput('claude-opus-4-6', '模型分档映射')).toThrow(
      '模型分档映射第 1 行格式无效',
    );
    expect(() => parseModelKeyValueMapInput('=high', '模型分档映射')).toThrow(
      '模型分档映射第 1 行缺少模型名',
    );
    expect(() => parseModelKeyValueMapInput('claude-opus-4-6=  ', '模型分档映射')).toThrow(
      '模型分档映射第 1 行缺少值',
    );
    expect(() => parseModelKeyValueMapInput('ok=1\nbad-line', '模型备注映射')).toThrow(
      '模型备注映射第 2 行格式无效',
    );
  });

  it('renders the collapsible per-agent model governance section and auto-opens it when configured', () => {
    const editing = makeAgentConfig({
      id: 'dsh',
      name: 'DSH',
      modelGovernance: {
        hiddenModels: ['*-paid'],
        blockedModels: ['blocked-model'],
        pinnedModels: ['pinned-model'],
        modelTiers: { 'pinned-model': 'high' },
        modelNotes: { 'pinned-model': 'AA:44 性价比主力' },
      },
    });
    const html = renderAgentForm({ show: true, editing, busyAction: false });
    const detailsTag = html.match(/<details[^>]*data-key="agent-model-governance"[^>]*>/);
    expect(detailsTag).not.toBeNull();
    expect(detailsTag![0]).toContain('class="ac-collapsed-group"');
    expect(detailsTag![0]).toContain('data-preserve-open');
    expect(/\sopen(?=[\s>])/.test(detailsTag![0])).toBe(true);
    expect(html).toContain('模型治理（隐藏 / 拉黑 / 置顶 / 分档备注，可选）');
    for (const name of [
      'hiddenModels',
      'blockedModels',
      'pinnedModels',
      'modelTiers',
      'modelNotes',
    ]) {
      expect(html).toMatch(new RegExp(`<textarea class="ac-textarea" name="${name}" rows="2"`));
    }
    expect(html).toContain('>*-paid</textarea>');
    expect(html).toContain('>blocked-model</textarea>');
    expect(html).toContain('>pinned-model</textarea>');
    expect(html).toContain('>pinned-model=high</textarea>');
    expect(html).toContain('>pinned-model=AA:44 性价比主力</textarea>');

    const collapsedHtml = renderAgentForm({
      show: true,
      editing: makeAgentConfig({ id: 'dsh', name: 'DSH' }),
      busyAction: false,
    });
    const collapsedTag = collapsedHtml.match(
      /<details[^>]*data-key="agent-model-governance"[^>]*>/,
    );
    expect(collapsedTag).not.toBeNull();
    expect(/\sopen(?=[\s>])/.test(collapsedTag![0])).toBe(false);
    expect(renderAgentForm({ show: false, busyAction: false })).toBe('');
  });

  it('parses, validates, and clears per-agent modelGovernance in buildAgentSavePayload', () => {
    const fd = new FormData();
    fd.set('id', 'dsh');
    fd.set('name', 'DSH');
    fd.set('protocol', 'acp');
    fd.set('command', 'dsh');
    fd.set('hiddenModels', '*-paid\n  claude-opus-4-6 , *-paid\n');
    fd.set('blockedModels', 'blocked-model, *-preview');
    fd.set('pinnedModels', 'pinned-model\nsecond-model');
    fd.set('modelTiers', 'claude-opus-4-6=high\npinned-model=[premium]');
    fd.set('modelNotes', 'claude-opus-4-6=AA:44 性价比主力\npinned-model=note:with:colons');

    const payload = buildAgentSavePayload(fd);
    expect(payload.modelGovernance).toEqual({
      hiddenModels: ['*-paid', 'claude-opus-4-6'],
      blockedModels: ['blocked-model', '*-preview'],
      pinnedModels: ['pinned-model', 'second-model'],
      modelTiers: { 'claude-opus-4-6': 'high', 'pinned-model': '[premium]' },
      modelNotes: {
        'claude-opus-4-6': 'AA:44 性价比主力',
        'pinned-model': 'note:with:colons',
      },
    });

    const partialFd = new FormData();
    partialFd.set('id', 'dsh');
    partialFd.set('name', 'DSH');
    partialFd.set('protocol', 'acp');
    partialFd.set('command', 'dsh');
    partialFd.set('pinnedModels', 'only-pin');
    expect(buildAgentSavePayload(partialFd).modelGovernance).toEqual({
      pinnedModels: ['only-pin'],
    });

    const emptyFd = new FormData();
    emptyFd.set('id', 'dsh');
    emptyFd.set('name', 'DSH');
    emptyFd.set('protocol', 'acp');
    emptyFd.set('command', 'dsh');
    expect(buildAgentSavePayload(emptyFd)).not.toHaveProperty('modelGovernance');
    const cleared = buildAgentSavePayload(
      emptyFd,
      makeAgentConfig({
        id: 'dsh',
        name: 'DSH',
        modelGovernance: { hiddenModels: ['old'] },
      }),
    );
    expect(cleared.modelGovernance).toBeNull();

    const badFd = new FormData();
    badFd.set('id', 'dsh');
    badFd.set('name', 'DSH');
    badFd.set('protocol', 'acp');
    badFd.set('command', 'dsh');
    badFd.set('modelTiers', 'missing-separator');
    expect(() => buildAgentSavePayload(badFd)).toThrow('模型分档映射第 1 行格式无效');

    const badNotesFd = new FormData();
    badNotesFd.set('id', 'dsh');
    badNotesFd.set('name', 'DSH');
    badNotesFd.set('protocol', 'acp');
    badNotesFd.set('command', 'dsh');
    badNotesFd.set('modelNotes', 'model=');
    expect(() => buildAgentSavePayload(badNotesFd)).toThrow('模型备注映射第 1 行缺少值');
  });

  it('renders the global model governance card, summary counts, fields, errors, and reset keys', () => {
    const state = makeState({
      settings: {
        modelGovernance: {
          hiddenModels: ['*-paid'],
          blockedModels: ['blocked-model'],
          pinnedModels: ['pinned-model'],
          modelTiers: { 'pinned-model': 'high' },
          modelNotes: { 'pinned-model': 'AA:44 性价比主力' },
          agents: { dsh: { hiddenModels: ['dsh-only-paid'] } },
        },
      },
    });
    const html = renderModelGovernanceCard(state, false);
    const detailsTag = html.match(/<details[^>]*data-key="model-governance"[^>]*>/);
    expect(detailsTag).not.toBeNull();
    expect(detailsTag![0]).toContain('data-preserve-open');
    expect(html).toContain('全局模型治理（隐藏 / 拉黑 / 置顶 / 分档备注）');
    expect(html).toContain('隐藏 1 · 拉黑 1 · 置顶 1 · 分档 1 · 备注 1 · Agent 专属 1');
    expect(html).toContain('&lt;dataDir&gt;/model-governance.json');
    expect(html).toContain('零网络');
    expect(html).toContain(
      '<div id="model-governance-form" class="ac-list" style="gap:8px;" data-form-container="model-governance-form" data-preserve-inputs data-key="model-governance-form:0" role="region">',
    );
    expect(html).toMatch(
      /<button type="button" class="ac-btn ac-btn--primary ac-btn--sm" data-action="submit-model-governance-form"[^>]*>保存全局模型治理<\/button>/,
    );
    expect(html).toContain('>*-paid</textarea>');
    expect(html).toContain('>blocked-model</textarea>');
    expect(html).toContain('>pinned-model</textarea>');
    expect(html).toContain('>pinned-model=high</textarea>');
    expect(html).toContain('>pinned-model=AA:44 性价比主力</textarea>');

    const configured = renderModelGovernanceCard(state, false, {
      governanceFormKey: 4,
      governanceFormError: '模型分档映射第 1 行格式无效',
    });
    expect(configured).toContain('data-key="model-governance-form:4"');
    expect(configured).toContain(
      '<div class="ac-form-error" role="alert">模型分档映射第 1 行格式无效</div>',
    );

    const busyHtml = renderModelGovernanceCard(makeState(), true);
    expect(busyHtml).toContain('未配置');
    expect(busyHtml).toMatch(
      /data-action="submit-model-governance-form" disabled>保存全局模型治理<\/button>/,
    );
    expect(busyHtml).toContain('<span class="ac-muted ac-form-busy">保存中…</span>');

    const tabHtml = renderAgentsTabView(state, {
      busyAction: false,
      governanceFormKey: 7,
      governanceFormError: '全局错误',
    });
    expect(tabHtml.indexOf('data-key="sched-settings-card"')).toBeGreaterThan(-1);
    expect(tabHtml.indexOf('data-key="model-governance-card"')).toBeGreaterThan(
      tabHtml.indexOf('data-key="sched-settings-card"'),
    );
    expect(tabHtml).toContain('data-key="model-governance-form:7"');
    expect(tabHtml).toContain('<div class="ac-form-error" role="alert">全局错误</div>');

    const mainSource = readFileSync(resolve('src/ui/main.ts'), 'utf8');
    expect(mainSource).toContain("'submit-model-governance-form': 'model-governance-form'");
    expect(mainSource).toContain('buildGlobalModelGovernancePayload(');
    expect(mainSource).toContain('governanceFormResetSeq += 1');
  });

  it('builds global modelGovernance payloads while preserving existing agents and clearing when empty', () => {
    const existingAgents = {
      dsh: { hiddenModels: ['dsh-hidden'], modelTiers: { fast: 'low' } },
    };
    const fd = new FormData();
    fd.set('hiddenModels', '*-paid, claude-opus-4-6');
    fd.set('blockedModels', 'blocked-model');
    fd.set('pinnedModels', 'pinned-model');
    fd.set('modelTiers', 'pinned-model=high');
    fd.set('modelNotes', 'pinned-model=AA:44 性价比主力');

    expect(
      buildGlobalModelGovernancePayload(fd, {
        hiddenModels: ['old-hidden'],
        agents: existingAgents,
      }),
    ).toEqual({
      modelGovernance: {
        hiddenModels: ['*-paid', 'claude-opus-4-6'],
        blockedModels: ['blocked-model'],
        pinnedModels: ['pinned-model'],
        modelTiers: { 'pinned-model': 'high' },
        modelNotes: { 'pinned-model': 'AA:44 性价比主力' },
        agents: existingAgents,
      },
    });

    const emptyFd = new FormData();
    expect(buildGlobalModelGovernancePayload(emptyFd)).toEqual({ modelGovernance: null });
    expect(buildGlobalModelGovernancePayload(emptyFd, { hiddenModels: ['old'] })).toEqual({
      modelGovernance: null,
    });
    expect(
      buildGlobalModelGovernancePayload(emptyFd, {
        hiddenModels: ['old'],
        agents: existingAgents,
      }),
    ).toEqual({ modelGovernance: { agents: existingAgents } });
    expect(buildGlobalModelGovernancePayload(emptyFd, { agents: {} })).toEqual({
      modelGovernance: null,
    });

    const onlyNotesFd = new FormData();
    onlyNotesFd.set('modelNotes', 'model-a=note:with:colons');
    expect(buildGlobalModelGovernancePayload(onlyNotesFd)).toEqual({
      modelGovernance: { modelNotes: { 'model-a': 'note:with:colons' } },
    });

    const badTierFd = new FormData();
    badTierFd.set('modelTiers', 'model-a');
    expect(() => buildGlobalModelGovernancePayload(badTierFd)).toThrow('模型分档映射第 1 行格式无效');

    const badNoteFd = new FormData();
    badNoteFd.set('modelNotes', '=value');
    expect(() => buildGlobalModelGovernancePayload(badNoteFd)).toThrow('模型备注映射第 1 行缺少模型名');
  });
});

describe('sandboxed panel UX and cache safeguards in main.ts', () => {
  const mainSource = readFileSync(resolve('src/ui/main.ts'), 'utf8');

  it('uses the shared clipboard fallback in openFileInPane for web and host fallback paths', () => {
    const start = mainSource.indexOf('async function openFileInPane(');
    const end = mainSource.indexOf('function renderPendingApprovals(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const source = mainSource.slice(start, end);
    expect(source).not.toContain('navigator.clipboard');
    expect(source.match(/const copied = await copyTextToClipboard\(absPath\);/g)).toHaveLength(2);
    expect(source).toContain('当前宿主不支持直接打开本地文件，已复制文件路径：${absPath}');
    expect(source).toContain('当前宿主不支持在本次会话中打开本地文件，请在编辑器中直接打开：${absPath}');
  });

  it('dismisses modals and inline confirmations on Escape in priority order', () => {
    const keydownStart = mainSource.indexOf("document.addEventListener('keydown'");
    const keydownEnd = mainSource.indexOf("document.addEventListener('submit'", keydownStart);
    expect(keydownStart).toBeGreaterThanOrEqual(0);
    expect(keydownEnd).toBeGreaterThan(keydownStart);
    const keydownHandler = mainSource.slice(keydownStart, keydownEnd);
    const escapeStart = keydownHandler.indexOf("event.key === 'Escape'");
    const enterStart = keydownHandler.indexOf("event.key !== 'Enter'");
    expect(escapeStart).toBeGreaterThanOrEqual(0);
    expect(enterStart).toBeGreaterThan(escapeStart);
    const escapeBlock = keydownHandler.slice(escapeStart, enterStart);
    expect(escapeBlock).toContain('!event.isComposing');
    expect(escapeBlock).toContain('!busyAction');
    expect(escapeBlock).toContain('event.preventDefault()');
    expect(escapeBlock).toContain('render()');

    const dismissOrder = [
      'artifactModal',
      'diffModal',
      'exportModal',
      'confirmDeleteTaskId',
      'confirmDeleteWorkflowId',
      'confirmResetUsage',
    ];
    const positions = dismissOrder.map((name) => escapeBlock.indexOf(name));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('bounds taskDetailCache to 64 entries and refreshes LRU order on cache hits', () => {
    expect(mainSource).toContain('MAX_TASK_DETAIL_CACHE_ENTRIES = 64');

    const mergeStart = mainSource.indexOf('function mergeTaskWithCachedDetail(');
    const mergeEnd = mainSource.indexOf('async function loadTaskDetail(', mergeStart);
    expect(mergeStart).toBeGreaterThanOrEqual(0);
    expect(mergeEnd).toBeGreaterThan(mergeStart);
    const mergeSource = mainSource.slice(mergeStart, mergeEnd);
    expect(mergeSource).toContain('taskDetailCache.delete(task.taskId);');
    expect(mergeSource).toContain('taskDetailCache.set(task.taskId, cached);');
    expect(mergeSource.indexOf('taskDetailCache.delete(task.taskId);')).toBeLessThan(
      mergeSource.indexOf('taskDetailCache.set(task.taskId, cached);'),
    );

    const loadStart = mergeEnd;
    const loadEnd = mainSource.indexOf('async function loadArtifactDataUrl(', loadStart);
    expect(loadEnd).toBeGreaterThan(loadStart);
    const loadSource = mainSource.slice(loadStart, loadEnd);
    expect(loadSource).toContain('taskDetailCache.set(taskId, sc.task as TaskRecord);');
    expect(loadSource).toContain('while (taskDetailCache.size > MAX_TASK_DETAIL_CACHE_ENTRIES)');
    expect(loadSource).toContain('taskDetailCache.delete(oldestKey);');
  });
});
