import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostAdapter } from '../src/server/adapters/host-adapter.js';
import { HostBridge } from '../src/server/adapters/host-bridge.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import { WorkflowEngine } from '../src/server/workflows/engine.js';
import type { AgentConfig } from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const managers: TaskManager[] = [];
const engines: WorkflowEngine[] = [];
const servers: McpServer[] = [];
const clients: Client[] = [];

const DEFAULT_TEST_USAGE = {
  used: 10,
  size: 1000,
  totalTokens: 10,
  inputTokens: 5,
  outputTokens: 5,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function initRepo(): Promise<string> {
  const dir = await makeTempDir('ac-host-mcp-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

interface SharedMcpState {
  requests: Array<{ agentId: string; prompt: string; cwd: string }>;
}

class MockMcpAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;

  constructor(
    config: AgentConfig,
    private readonly state: SharedMcpState,
  ) {
    this.config = config;
  }

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.counter += 1;
    const sessionId =
      request.sessionId ??
      `ses_${this.config.id}_${this.counter}_${this.state.requests.length + 1}`;
    callbacks.onSessionCreated?.(sessionId);
    this.state.requests.push({
      agentId: this.config.id,
      prompt: request.prompt,
      cwd: request.cwd,
    });
    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `external_done:${request.prompt}`,
      usage: { ...DEFAULT_TEST_USAGE },
    };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

interface ToolResponse {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
}

interface HostHandoffPayload {
  handoffId: string;
  taskId: string;
  agentId: string;
  state: string;
  prompt: string;
  cwd: string;
  suggestedSubagent: string;
  suggestedModel?: string;
  subagentConversationId?: string;
}

interface TaskPayload {
  taskId?: string;
  agentId?: string;
  status?: string;
  outputText?: string;
  error?: string;
  hostHandoff?: HostHandoffPayload;
}

interface WorkflowNodePayload {
  nodeId: string;
  status: string;
  taskId?: string;
  outputText?: string;
}

interface WorkflowPayload {
  workflowId: string;
  status: string;
  nodes: WorkflowNodePayload[];
}

describe('Host subagent MCP tools', () => {
  let store: ConfigStore;
  let manager: TaskManager;
  let engine: WorkflowEngine;
  let server: McpServer;
  let client: Client;
  let repoDir: string;
  let adapterState: SharedMcpState;

  function responseText(result: ToolResponse): string {
    const blocks = Array.isArray(result.content) ? result.content : [];
    return blocks
      .map((block) => {
        if (block && typeof block === 'object' && 'text' in block) {
          const text = (block as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      })
      .join('\n');
  }

  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResponse & { text: string; structured: Record<string, unknown> }> {
    const raw = (await client.callTool({ name, arguments: args })) as unknown as ToolResponse;
    expect(raw.isError, `${name} returned an error: ${responseText(raw)}`).not.toBe(true);
    return {
      ...raw,
      text: responseText(raw),
      structured: (raw.structuredContent ?? {}) as Record<string, unknown>,
    };
  }

  async function callToolRaw(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResponse & { text: string }> {
    const raw = (await client.callTool({ name, arguments: args })) as unknown as ToolResponse;
    return { ...raw, text: responseText(raw) };
  }

  beforeEach(async () => {
    const dataDir = await makeTempDir('ac-host-mcp-data-');
    repoDir = await initRepo();
    store = new ConfigStore(dataDir);
    await store.load();
    await store.updateSettings({
      autoWorktree: false,
      defaultPermission: 'workspace-write',
      defaultAgentId: 'dsh',
      scheduling: {
        maxConcurrentTasks: 8,
        perAgentMaxConcurrency: { dsh: 8, 'antigravity-subagent': 8 },
        rpmBackoffEnabled: false,
      },
    });
    adapterState = { requests: [] };
    const bridge = new HostBridge();
    const registry = new AdapterRegistry(
      store,
      (cfg) =>
        cfg.protocol === 'host'
          ? new HostAdapter(cfg, bridge)
          : new MockMcpAdapter(cfg, adapterState),
      { hostBridge: bridge },
    );
    manager = new TaskManager(store, registry, undefined, { hostBridge: bridge });
    await manager.load();
    engine = new WorkflowEngine(store, manager);
    await engine.load();
    managers.push(manager);
    engines.push(engine);

    server = createCommanderMcpServer({
      configStore: store,
      registry,
      taskManager: manager,
      workflowEngine: engine,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client(
      { name: 'host-mcp-test-client', version: '0.1.0' },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
    clients.push(client);
    servers.push(server);
  });

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()?.close().catch(() => undefined);
    }
    while (servers.length > 0) {
      await servers.pop()?.close().catch(() => undefined);
    }
    while (engines.length > 0) {
      engines.pop()?.dispose();
    }
    while (managers.length > 0) {
      managers.pop()?.dispose();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }).catch(() => undefined);
      }
    }
  });

  it('registers complete_host_task with the expected schema and updates tool descriptions', async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const completeTool = byName.get('complete_host_task');
    expect(completeTool).toBeDefined();
    expect(completeTool?.description).toBe(
      'Submit the result of a host handoff after running it with your own built-in subagent (invoke_subagent). Required to finish tasks routed to agentId="antigravity-subagent". Never fabricate outputText — pass the subagent\'s actual final report.',
    );
    const props = (
      completeTool?.inputSchema as unknown as {
        properties?: Record<string, unknown>;
      }
    ).properties;
    for (const key of [
      'taskId',
      'status',
      'outputText',
      'error',
      'subagentConversationId',
      'waitMs',
    ]) {
      expect(props?.[key], `complete_host_task missing property ${key}`).toBeDefined();
    }

    expect(byName.get('list_agents')?.description).toContain('antigravity-subagent');
    expect(byName.get('dispatch_task')?.description).toContain('antigravity-subagent');
    expect(byName.get('dispatch_workflow')?.description).toContain('Pending host handoffs');

    const agentsResult = await callTool('list_agents', {});
    expect(agentsResult.text).toContain(
      '- antigravity-subagent (host): installed=true enabled=true models=7',
    );
    const agents = agentsResult.structured.agents as Array<Record<string, unknown>>;
    const hostAgent = agents.find((agent) => agent.id === 'antigravity-subagent');
    expect(hostAgent).toBeDefined();
    expect(hostAgent?.protocol).toBe('host');
    expect(hostAgent?.installed).toBe(true);
    expect(hostAgent?.connected).toBe(true);
    expect(hostAgent?.enabled).toBe(true);
    const modelValues = (hostAgent?.models as Array<{ value: string }>).map(
      (model) => model.value,
    );
    expect(modelValues).toEqual([
      'inherit',
      'Gemini Neon',
      'Gemini Carbon',
      'Gemini Helium',
      'Gemini Hydrogen',
      'Orchestrator (Neon)',
      'Orchestrator (Carbon)',
    ]);
    expect(hostAgent?.reasoningOptions).toEqual([]);
  });

  it('dispatches a host task, returns the handoff block, waits early, and completes via complete_host_task', async () => {
    const dispatched = await callTool('dispatch_task', {
      prompt: 'MCP_HOST_WORK',
      cwd: repoDir,
      agentId: 'antigravity-subagent',
      waitMs: 5000,
    });
    const task1 = dispatched.structured as unknown as TaskPayload;
    expect(task1.status).toBe('running');
    expect(task1.hostHandoff?.state).toBe('pending');
    expect(task1.hostHandoff?.agentId).toBe('antigravity-subagent');
    expect(task1.hostHandoff?.taskId).toBe(task1.taskId);
    expect(task1.hostHandoff?.cwd).toBe(path.resolve(repoDir));
    expect(dispatched.text).toContain('HOST HANDOFF REQUIRED (hnd_');
    expect(dispatched.text).toContain('invoke_subagent:');
    expect(dispatched.text).toContain('TypeName: self');
    expect(dispatched.text).toContain(`cwd: ${path.resolve(repoDir)}`);
    expect(dispatched.text).toContain('----- subagent prompt -----');
    expect(dispatched.text).toContain('MCP_HOST_WORK');
    expect(dispatched.text).toContain('[Host Subagent Contract]');
    expect(dispatched.text).toContain(
      `complete_host_task(taskId="${task1.taskId}", status="completed"`,
    );
    expect(adapterState.requests).toHaveLength(0);

    const waited = await callTool('wait_task', {
      taskId: task1.taskId,
      waitMs: 5000,
    });
    expect(waited.text).toContain('HOST HANDOFF REQUIRED (hnd_');
    expect(waited.structured.status).toBe('running');
    expect((waited.structured.hostHandoff as HostHandoffPayload).state).toBe('pending');

    const emptyOutput = await callToolRaw('complete_host_task', {
      taskId: task1.taskId,
      status: 'completed',
      outputText: '   ',
    });
    expect(emptyOutput.isError).toBe(true);
    expect(emptyOutput.text).toContain('outputText is required');

    const completed = await callTool('complete_host_task', {
      taskId: task1.taskId,
      status: 'completed',
      outputText: 'MCP_HOST_REPORT',
      subagentConversationId: 'conv_mcp_1',
      waitMs: 5000,
    });
    const completedTask = completed.structured as unknown as TaskPayload;
    expect(completedTask.status).toBe('completed');
    expect(completedTask.outputText).toBe('MCP_HOST_REPORT');
    expect(completedTask.hostHandoff?.state).toBe('completed');
    expect(completedTask.hostHandoff?.subagentConversationId).toBe('conv_mcp_1');
    expect(completed.text).toContain('MCP_HOST_REPORT');

    const duplicate = await callToolRaw('complete_host_task', {
      taskId: task1.taskId,
      status: 'completed',
      outputText: 'again',
      waitMs: 5000,
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.text).toContain('already completed');
  });

  it('includes a HOST HANDOFF block for every pending host task in batch wait_task', async () => {
    const first = await callTool('dispatch_task', {
      prompt: 'BATCH_HOST_ONE',
      cwd: repoDir,
      agentId: 'antigravity-subagent',
      waitMs: 0,
    });
    const second = await callTool('dispatch_task', {
      prompt: 'BATCH_HOST_TWO',
      cwd: repoDir,
      agentId: 'antigravity-subagent',
      waitMs: 0,
    });
    const id1 = first.structured.taskId as string;
    const id2 = second.structured.taskId as string;

    await callTool('wait_task', { taskId: id1, waitMs: 5000 });
    await callTool('wait_task', { taskId: id2, waitMs: 5000 });

    const batch = await callTool('wait_task', {
      taskIds: [id1, id2],
      waitMode: 'all',
      waitMs: 5000,
    });
    expect(batch.text).toContain('Waited for 2 task(s) (waitMode=all):');
    expect(batch.text.match(/HOST HANDOFF REQUIRED/g)?.length).toBe(2);
    expect(batch.text).toContain('BATCH_HOST_ONE');
    expect(batch.text).toContain('BATCH_HOST_TWO');
    const tasks = batch.structured.tasks as unknown as TaskPayload[];
    expect(tasks).toHaveLength(2);
    expect(tasks.every((task) => task.hostHandoff?.state === 'pending')).toBe(true);

    const failed = await callTool('complete_host_task', {
      taskId: id1,
      status: 'failed',
      error: 'subagent crashed',
      waitMs: 5000,
    });
    const failedTask = failed.structured as unknown as TaskPayload;
    expect(failedTask.status).toBe('failed');
    expect(failedTask.error).toContain('subagent crashed');
    expect(failedTask.hostHandoff?.state).toBe('failed');

    const succeeded = await callTool('complete_host_task', {
      taskId: id2,
      status: 'completed',
      outputText: 'batch second done',
      waitMs: 5000,
    });
    expect(succeeded.structured.status).toBe('completed');
  });

  it('surfaces workflow host handoffs in dispatch_workflow, wait_workflow, and manage_workflow status', async () => {
    const dispatched = await callTool('dispatch_workflow', {
      pattern: 'dag',
      name: 'MCP Host Workflow',
      cwd: repoDir,
      waitMs: 5000,
      nodes: [
        {
          nodeId: 'host_a',
          agentId: 'antigravity-subagent',
          promptTemplate: 'MCP_HOST_A',
          workspaceMode: 'none',
        },
        {
          nodeId: 'ext_b',
          agentId: 'dsh',
          dependsOn: ['host_a'],
          promptTemplate: 'MCP_EXT_B {{deps.host_a.output}}',
          workspaceMode: 'none',
        },
      ],
    });
    expect(dispatched.text).toContain('Pending host handoffs (1):');
    expect(dispatched.text).toContain('node=host_a');
    expect(dispatched.text).toContain('HOST HANDOFF REQUIRED');
    expect(dispatched.text).toContain('complete_host_task(taskId="');
    const workflow1 = dispatched.structured as unknown as WorkflowPayload;
    const workflowId = workflow1.workflowId;
    expect(workflow1.status).toBe('running');

    const waited = await callTool('wait_workflow', {
      workflowId,
      mode: 'all_done',
      waitMs: 5000,
    });
    expect(waited.text).toContain('Pending host handoffs (1):');
    expect(waited.text).toContain('node=host_a');
    expect(adapterState.requests).toHaveLength(0);

    const status = await callTool('manage_workflow', {
      workflowId,
      action: 'status',
    });
    expect(status.text).toContain('Pending host handoffs (1):');
    expect(status.text).toContain('node=host_a');
    const pendingHandoffs = status.structured.pendingHostHandoffs as unknown as HostHandoffPayload[];
    expect(pendingHandoffs).toHaveLength(1);
    const handoff = pendingHandoffs[0]!;
    expect(handoff.agentId).toBe('antigravity-subagent');
    expect(handoff.taskId).toBeTruthy();
    const statusWorkflow = status.structured.workflow as unknown as WorkflowPayload;
    expect(statusWorkflow.nodes.find((node) => node.nodeId === 'host_a')?.taskId).toBe(
      handoff.taskId,
    );
    expect(statusWorkflow.nodes.find((node) => node.nodeId === 'ext_b')?.status).toBe('pending');

    const completed = await callTool('complete_host_task', {
      taskId: handoff.taskId,
      outputText: 'MCP_HOST_A_REPORT',
      waitMs: 5000,
    });
    expect(completed.structured.status).toBe('completed');
    expect(completed.structured.outputText).toBe('MCP_HOST_A_REPORT');

    const final = await callTool('wait_workflow', {
      workflowId,
      mode: 'all_done',
      waitMs: 10000,
    });
    expect(final.text).not.toContain('Pending host handoffs');
    const finalWorkflow = final.structured as unknown as WorkflowPayload;
    expect(finalWorkflow.status).toBe('completed');
    expect(finalWorkflow.nodes.find((node) => node.nodeId === 'host_a')?.outputText).toBe(
      'MCP_HOST_A_REPORT',
    );
    expect(finalWorkflow.nodes.find((node) => node.nodeId === 'ext_b')?.status).toBe('completed');
    await waitUntil(() =>
      adapterState.requests.some(
        (request) =>
          request.agentId === 'dsh' && request.prompt.includes('MCP_EXT_B MCP_HOST_A_REPORT'),
      ),
    );

    const finalStatus = await callTool('manage_workflow', {
      workflowId,
      action: 'status',
    });
    expect(finalStatus.text).not.toContain('Pending host handoffs');
    expect(finalStatus.structured.pendingHostHandoffs).toEqual([]);
  });

  it('applies per-agent host defaultModel and defaultReasoningEffort to list_agents and host handoffs', async () => {
    const hostCfg = store.getAgent('antigravity-subagent')!;
    await store.saveAgent({
      ...hostCfg,
      defaultModel: 'Gemini Helium',
      defaultReasoningEffort: 'XHigh',
    });

    const agentsResult = await callTool('list_agents', {});
    const agents = agentsResult.structured.agents as Array<Record<string, unknown>>;
    const hostAgent = agents.find((agent) => agent.id === 'antigravity-subagent');
    expect(hostAgent?.defaultModel).toBe('Gemini Helium');
    expect(hostAgent?.defaultReasoningEffort).toBe('XHigh');
    expect(
      (hostAgent?.reasoningOptions as Array<{ value: string }>).map((option) => option.value),
    ).toEqual(['Low', 'Medium', 'High', 'XHigh']);

    const dispatched = await callTool('dispatch_task', {
      prompt: 'HOST_DEFAULT_MODEL_WORK',
      cwd: repoDir,
      agentId: 'antigravity-subagent',
      waitMs: 5000,
    });
    const task = dispatched.structured as unknown as TaskPayload;
    expect(task.hostHandoff?.suggestedModel).toBe('Gemini Helium (XHigh)');
    expect(dispatched.text).toContain('Model: Gemini Helium (XHigh)');

    await callTool('complete_host_task', {
      taskId: task.taskId,
      status: 'completed',
      outputText: 'done with helium',
      waitMs: 5000,
    });
  });
});
