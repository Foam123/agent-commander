import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { agent as createAcpAgentApp, methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/server/adapters/acp-adapter.js';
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
import { evaluateCompanionPermission, evaluatePermission } from '../src/server/permissions/policy.js';
import { SchedulerQueue } from '../src/server/tasks/scheduler.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import {
  isAutoInlineImageArtifact,
  isLocalImageReadTool,
  isScreenshotCaptureTool,
  shouldPersistTaskImageArtifact,
} from '../src/server/tasks/artifacts.js';
import {
  COMPUTER_USE_MIN_IDLE_TIMEOUT_MS,
  resolveEffectiveTaskTimeouts,
} from '../src/server/tasks/timeouts.js';
import type {
  AgentConfig,
  AgentRuntimeInfo,
  CommanderSettings,
  DashboardState,
  SchedulingSettings,
  TaskRecord,
} from '../src/shared/types.js';
import {
  renderAgentsTabView,
  renderBoardSchedulingChip,
  renderTaskCard,
} from '../src/ui/workflows-view.js';

// 1x1 valid PNG pixel
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2NAAAAAASUVORK5CYII=';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'ac-cu-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

class ImageEmittingAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;

  constructor(config: AgentConfig) {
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
    const sessionId = request.sessionId ?? `ses_img_${++this.counter}`;
    callbacks.onSessionCreated?.(sessionId);
    const toolName = request.prompt.includes('CUA_SCREENSHOT')
      ? 'cua_run_code'
      : request.prompt.includes('READ_FILE')
        ? 'read_file'
        : 'read_image';
    const callId = `call_img_${this.counter}`;
    callbacks.onToolCall?.({
      callId,
      title: toolName,
      status: 'in_progress',
      startedAt: Date.now(),
    });
    callbacks.onImage?.({
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
      source: 'tool_result',
      toolCallId: callId,
      toolName,
    });
    callbacks.onToolResult?.(callId, 'completed', 'image result');
    if (request.prompt.includes('FAIL_AFTER_IMAGE')) {
      throw new Error(`${toolName} failed`);
    }
    callbacks.onText?.(`handled ${toolName}`);
    return { sessionId, stopReason: 'end_turn', outputText: `handled ${toolName}` };
  }

  async cancel(): Promise<void> {
    // no-op
  }

  async closeSession(): Promise<void> {
    // no-op
  }

  async dispose(): Promise<void> {
    // no-op
  }
}

function extractMcpText(content: unknown): string {
  const blocks = content as Array<{ type: string; text?: string }>;
  return blocks.find((block) => block.type === 'text')?.text ?? '';
}

function hasMcpImage(content: unknown): boolean {
  return (content as Array<{ type: string }>).some((block) => block.type === 'image');
}

async function createImageHarness(options?: { toolProfile?: 'compact' | 'full' }) {
  const dataDir = await makeTempDir('ac-img-data-');
  const workspaceDir = await makeTempDir('ac-img-ws-');
  const configStore = new ConfigStore(dataDir, { companionSignalPath: null });
  await configStore.load();
  await configStore.updateSettings({
    defaultAgentId: 'dsh',
    defaultPermission: 'full-access',
    autoWorktree: false,
    ...(options?.toolProfile ? { toolProfile: options.toolProfile } : {}),
  });
  const dshConfig = configStore.getAgent('dsh')!;
  const adapter = new ImageEmittingAdapter(dshConfig);
  const registry = {
    getAdapter: (id: string) => {
      if (id !== 'dsh') throw new Error(`Unknown adapter: ${id}`);
      return adapter;
    },
    listRuntimeInfo: async () => [],
    getProbeRevision: () => 0,
  } as unknown as AdapterRegistry;
  const taskManager = new TaskManager(configStore, registry);
  await taskManager.load();
  const server = createCommanderMcpServer({
    configStore,
    registry,
    taskManager,
    hostPlatform: 'antigravity',
    enableWebPanel: false,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'image-harness-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    dataDir,
    workspaceDir,
    configStore,
    adapter,
    registry,
    taskManager,
    server,
    client,
  };
}

describe('Computer Use optimization', () => {
  describe('Agent capabilities & preset migration', () => {
    it('marks dsh with computer-use and vision capabilities and backfills legacy config.json', async () => {
      const dataDir = await makeTempDir();
      // Simulate a legacy saved config.json without capabilities on dsh
      await writeFile(
        path.join(dataDir, 'config.json'),
        JSON.stringify({
          commanderEnabled: true,
          defaultPermission: 'workspace-write',
          defaultAgentId: 'dsh',
          autoWorktree: true,
          defaultWaitMs: 120000,
          agents: [
            {
              id: 'dsh',
              name: 'DeepSeek Harness (DSH)',
              protocol: 'acp',
              command: 'dsh',
              args: ['--profile', 'acp'],
              enabled: true,
              builtin: true,
            },
          ],
        }),
        'utf8',
      );

      const store = new ConfigStore(dataDir, { companionSignalPath: null });
      const settings = await store.load();
      const dsh = settings.agents.find((a) => a.id === 'dsh');
      const host = settings.agents.find((a) => a.id === 'antigravity-subagent');

      expect(dsh?.capabilities).toEqual(['computer-use', 'vision']);
      expect(host?.capabilities).toEqual(['browser']);

      // Explicit user override via saveAgent persists cleanly
      await store.saveAgent({
        ...dsh!,
        capabilities: ['vision'],
      });
      const reloaded = new ConfigStore(dataDir, { companionSignalPath: null });
      const reloadedSettings = await reloaded.load();
      expect(reloadedSettings.agents.find((a) => a.id === 'dsh')?.capabilities).toEqual(['vision']);
    });
  });

  describe('Desktop exclusive resource mutex in SchedulerQueue', () => {
    it('serializes desktop-exclusive tasks while allowing regular coding tasks in parallel', async () => {
      const scheduling: SchedulingSettings = {
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 3 },
        rpmBackoffEnabled: false,
        rpmBackoffMaxWaitMs: 60_000,
      };
      const queue = new SchedulerQueue({ getSettings: () => scheduling });

      const events: string[] = [];
      let releaseDesktop1!: () => void;
      let releaseCode!: () => void;
      let releaseDesktop2!: () => void;

      const desktop1 = queue.enqueue({
        taskId: 'tsk_desk_1',
        agentId: 'dsh',
        exclusiveResources: ['desktop'],
        onStart: () => events.push('start:desk1'),
        run: () =>
          new Promise<string>((resolve) => {
            releaseDesktop1 = () => resolve('desk1');
          }),
      });

      const desktop2 = queue.enqueue({
        taskId: 'tsk_desk_2',
        agentId: 'dsh',
        exclusiveResources: ['desktop'],
        onStart: () => events.push('start:desk2'),
        run: () =>
          new Promise<string>((resolve) => {
            releaseDesktop2 = () => resolve('desk2');
          }),
      });

      const codeTask = queue.enqueue({
        taskId: 'tsk_code_1',
        agentId: 'dsh',
        onStart: () => events.push('start:code1'),
        run: () =>
          new Promise<string>((resolve) => {
            releaseCode = () => resolve('code1');
          }),
      });

      // desktop1 and codeTask run concurrently; desktop2 waits on resource_busy without blocking codeTask!
      expect(events).toEqual(['start:desk1', 'start:code1']);
      const snap = queue.getSnapshot();
      expect(snap.activeResources).toEqual({ desktop: 'tsk_desk_1' });
      expect(snap.queuedTasks).toHaveLength(1);
      expect(snap.queuedTasks[0]).toMatchObject({
        taskId: 'tsk_desk_2',
        reason: 'resource_busy',
        waitingForResources: ['desktop'],
      });

      releaseDesktop1();
      expect(await desktop1).toBe('desk1');
      // desktop2 should immediately acquire the desktop lock
      expect(events).toEqual(['start:desk1', 'start:code1', 'start:desk2']);
      expect(queue.getSnapshot().activeResources).toEqual({ desktop: 'tsk_desk_2' });

      releaseCode();
      releaseDesktop2();
      expect(await codeTask).toBe('code1');
      expect(await desktop2).toBe('desk2');
      expect(queue.getSnapshot().activeResources).toBeUndefined();
      queue.dispose();
    });
  });

  describe('Computer Use permission classification (DSH + generic CUA)', () => {
    const workspaceRoot = os.tmpdir();

    it('auto-allows read-only CUA observation tools under read-only and workspace-write', () => {
      for (const tier of ['read-only', 'workspace-write'] as const) {
        expect(
          evaluatePermission({
            tier,
            workspaceRoot,
            toolName: 'cua_get_api_reference',
            toolKind: 'other',
          }),
        ).toMatchObject({ action: 'allow', riskLevel: 'low' });

        expect(
          evaluatePermission({
            tier,
            workspaceRoot,
            toolName: 'cua_run_code',
            toolKind: 'other',
            rawInput: { code: 'const apps = await cua.listApps(); await cua.screenshot();' },
          }),
        ).toMatchObject({ action: 'allow', riskLevel: 'low' });

        expect(
          evaluatePermission({
            tier,
            workspaceRoot,
            toolName: 'computer',
            rawInput: { action: 'screenshot' },
          }),
        ).toMatchObject({ action: 'allow', riskLevel: 'low' });
      }
    });

    it('asks for interactive CUA actions under workspace-write and escalates high-risk actions', () => {
      const normalClick = evaluatePermission({
        tier: 'workspace-write',
        workspaceRoot,
        toolName: 'cua_run_code',
        toolKind: 'other',
        rawInput: { code: 'await cua.click(320, 240);' },
      });
      expect(normalClick.action).toBe('ask');
      expect(normalClick.riskLevel).toBe('medium');
      expect(normalClick.summary).toContain('cua_run_code');
      expect(normalClick.summary).toContain('cua.click(320, 240)');

      const highRiskAction = evaluatePermission({
        tier: 'workspace-write',
        workspaceRoot,
        toolName: 'cua_run_code',
        toolKind: 'other',
        rawInput: { code: 'await cua.openApp("1Password"); await cua.hotkey("Ctrl+Alt+Del");' },
      });
      expect(highRiskAction.action).toBe('ask');
      expect(highRiskAction.riskLevel).toBe('high');

      const resetInWrite = evaluatePermission({
        tier: 'workspace-write',
        workspaceRoot,
        toolName: 'cua_reset',
      });
      expect(resetInWrite).toMatchObject({ action: 'allow', riskLevel: 'low' });

      const resetInReadOnly = evaluatePermission({
        tier: 'read-only',
        workspaceRoot,
        toolName: 'cua_reset',
      });
      expect(resetInReadOnly).toMatchObject({ action: 'ask', riskLevel: 'medium' });

      const fullAccessClick = evaluatePermission({
        tier: 'full-access',
        workspaceRoot,
        toolName: 'cua_run_code',
        rawInput: { code: 'await cua.click(10, 20);' },
      });
      expect(fullAccessClick.action).toBe('allow');
      expect(fullAccessClick.summary).toContain('cua.click(10, 20)');

      expect(
        evaluateCompanionPermission({
          tier: 'read-only',
          workspaceRoot,
          toolName: 'cua_run_code',
          toolKind: 'other',
          rawInput: { code: 'await cua.screenshot();' },
        }),
      ).toMatchObject({ action: 'allow', riskLevel: 'low' });
      expect(
        evaluateCompanionPermission({
          tier: 'workspace-write',
          workspaceRoot,
          toolName: 'cua_run_code',
          toolKind: 'other',
          rawInput: { code: 'await cua.click(100, 100);' },
        }),
      ).toMatchObject({ action: 'ask', riskLevel: 'medium' });
      expect(
        evaluateCompanionPermission({
          tier: 'full-access',
          workspaceRoot,
          toolName: 'cua_run_code',
          toolKind: 'other',
          rawInput: { code: 'await cua.click(100, 100);' },
        }),
      ).toMatchObject({ action: 'allow' });
    });
  });

  describe('Computer Use timeout floor', () => {
    it('enforces minimum idle watchdog floor for computer-use tasks unless explicitly overridden', () => {
      const raised = resolveEffectiveTaskTimeouts({
        agentId: 'dsh',
        mode: 'computer-use',
        scheduling: {
          maxConcurrentTasks: 4,
          perAgentMaxConcurrency: {},
          rpmBackoffEnabled: true,
          rpmBackoffMaxWaitMs: 65_000,
          defaultIdleTimeoutMs: 30_000,
        },
      });
      expect(raised.idleTimeoutMs).toBe(COMPUTER_USE_MIN_IDLE_TIMEOUT_MS);

      const explicitOverride = resolveEffectiveTaskTimeouts({
        agentId: 'dsh',
        mode: 'computer-use',
        requestedIdleTimeoutMs: 45_000,
        scheduling: {
          maxConcurrentTasks: 4,
          perAgentMaxConcurrency: {},
          rpmBackoffEnabled: true,
          rpmBackoffMaxWaitMs: 65_000,
          defaultIdleTimeoutMs: 30_000,
        },
      });
      expect(explicitOverride.idleTimeoutMs).toBe(45_000);
    });
  });

  describe('End-to-end DSH ACP screenshot capture, MCP inline image return & cleanup', () => {
    it('captures ACP tool_call_update & assistant images, skips worktree, returns inline MCP image, and cleans up on delete', async () => {
      const dataDir = await makeTempDir('ac-cu-e2e-');
      const workspaceDir = await makeTempDir('ac-cu-ws-');

      const configStore = new ConfigStore(dataDir, { companionSignalPath: null });
      await configStore.load();
      await configStore.updateSettings({
        defaultAgentId: 'dsh',
        defaultPermission: 'full-access',
        autoWorktree: true,
      });

      const dshConfig: AgentConfig = {
        ...configStore.getAgent('dsh')!,
        enabled: true,
      };

      const receivedPrompts: string[] = [];

      const createMockDshApp = () =>
        createAcpAgentApp({ name: 'mock-dsh-cua' })
          .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentInfo: { name: 'deepseek-harness-acp', version: '0.3.0-test' },
            agentCapabilities: {
              promptCapabilities: { image: true },
              sessionCapabilities: { close: {}, resume: {} },
            },
          }))
          .onRequest(methods.agent.session.new, async () => ({
            sessionId: 'ses-dsh-cua-1',
            configOptions: [],
          }))
          .onRequest(methods.agent.session.close, async () => ({}))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const promptText = params.prompt
              .map((b) => (b.type === 'text' ? b.text : ''))
              .join('\n');
            receivedPrompts.push(promptText);

            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call_cua_1',
                title: 'cua_run_code',
                kind: 'other',
                status: 'in_progress',
                rawInput: { code: 'await cua.screenshot();' },
              },
            });
            // Exact DSH ACP toolResultUpdate payload shape (wrapped content -> image)
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call_cua_1',
                status: 'completed',
                content: [
                  { type: 'content', content: { type: 'text', text: 'Captured desktop.' } },
                  {
                    type: 'content',
                    content: {
                      type: 'image',
                      data: TINY_PNG_BASE64,
                      mimeType: 'image/png',
                    },
                  },
                ],
              },
            });
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done verifying desktop window.' },
              },
            });
            return { stopReason: 'end_turn' };
          });

      const registry = new AdapterRegistry(configStore, (cfg) => {
        if (cfg.id === 'dsh') {
          return new AcpAdapter(cfg, async () => ({ agentApp: createMockDshApp() }), dataDir);
        }
        const noop: ExternalAgentAdapter = {
          config: cfg,
          isConnected: () => false,
          probe: async (): Promise<AdapterProbeResult> => ({
            installed: false,
            connected: false,
            models: [],
            reasoningOptions: [],
            probedAt: Date.now(),
          }),
          runTurn: async (_req: AdapterTurnRequest, _cb: AdapterTurnCallbacks): Promise<AdapterTurnResult> => {
            throw new Error('unused');
          },
          cancel: async () => undefined,
          closeSession: async () => undefined,
          dispose: async () => undefined,
        };
        return noop;
      });

      const taskManager = new TaskManager(configStore, registry);
      await taskManager.load();

      const server = createCommanderMcpServer({
        configStore,
        registry,
        taskManager,
        hostPlatform: 'antigravity',
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
      await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

      try {
        // 1. list_agents surfaces dsh capabilities
        const listRes = await mcpClient.callTool({ name: 'list_agents', arguments: { cwd: workspaceDir } });
        const listText = (listRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
        expect(listText).toContain('capabilities=[computer-use,vision]');

        // 2. dispatch_task with mode="computer-use"
        const dispatchRes = await mcpClient.callTool({
          name: 'dispatch_task',
          arguments: {
            prompt: 'Open Calculator and verify display',
            cwd: workspaceDir,
            agentId: 'dsh',
            mode: 'computer-use',
          },
        });
        const contentBlocks = dispatchRes.content as Array<{
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
        }>;
        const textBlock = contentBlocks.find((b) => b.type === 'text');
        const imageBlock = contentBlocks.find((b) => b.type === 'image');
        expect(textBlock?.text).toContain('mode=computer-use');
        expect(textBlock?.text).toContain('Screenshots captured (1)');
        expect(imageBlock).toEqual({
          type: 'image',
          data: TINY_PNG_BASE64,
          mimeType: 'image/png',
        });

        // Verify prompt included Computer Use exclusive context and skipped worktree
        expect(receivedPrompts[0]).toContain('[Agent Commander Computer Use Context]');
        const sc = dispatchRes.structuredContent as Record<string, unknown>;
        expect(sc.mode).toBe('computer-use');
        expect(sc.exclusiveResources).toEqual(['desktop']);
        expect(sc.isolation).toBe('none');
        expect(sc.worktree).toBeUndefined();
        const taskId = String(sc.taskId);
        const artifacts = sc.artifacts as Array<{ artifactId: string; filePath: string; toolName?: string }>;
        expect(artifacts).toHaveLength(1);
        expect(artifacts[0]?.toolName).toBe('cua_run_code');
        expect(existsSync(artifacts[0]!.filePath)).toBe(true);

        // 3. includeImages: false suppresses inline MCP image block
        const noImgRes = await mcpClient.callTool({
          name: 'wait_task',
          arguments: { taskId, includeImages: false },
        });
        expect((noImgRes.content as Array<{ type: string }>).some((b) => b.type === 'image')).toBe(
          false,
        );

        // 4. app_get_task_artifact serves dataUrl for panel preview
        const artRes = await mcpClient.callTool({
          name: 'app_get_task_artifact',
          arguments: { taskId, artifactId: artifacts[0]!.artifactId },
        });
        const artSc = artRes.structuredContent as { dataUrl: string };
        expect(artSc.dataUrl).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`);

        // 5. Deleting task cleans up persisted screenshot files on disk
        await taskManager.deleteTask(taskId);
        expect(existsSync(artifacts[0]!.filePath)).toBe(false);
      } finally {
        await mcpClient.close();
        await server.close();
        await registry.dispose();
        taskManager.dispose();
      }
    });
  });

  describe('Local image read artifact classification and MCP filtering', () => {
    it('classifies local read tools, screenshot/CUA tools, persistence, and auto-inline eligibility', () => {
      for (const toolName of [
        'read_image',
        'view_image',
        'load_image',
        'open_image',
        'inspect_image',
        'read_file',
        'read',
        'READ_IMAGE',
        'mcp__fs__read_image',
      ]) {
        expect(isLocalImageReadTool(toolName), toolName).toBe(true);
      }
      expect(isLocalImageReadTool('cua_run_code')).toBe(false);
      expect(isLocalImageReadTool(undefined)).toBe(false);

      for (const toolName of [
        'cua_run_code',
        'cua_reset',
        'cua_get_api_reference',
        'computer',
        'computer_use',
        'take_screenshot',
        'screen_capture',
        'ScreenCapture',
        'mcp__desktop__cua_run_code',
      ]) {
        expect(isScreenshotCaptureTool(toolName), toolName).toBe(true);
      }
      expect(isScreenshotCaptureTool('read_image')).toBe(false);
      expect(isScreenshotCaptureTool(undefined)).toBe(false);

      expect(
        shouldPersistTaskImageArtifact(undefined, {
          source: 'tool_result',
          toolName: 'read_image',
        }),
      ).toBe(false);
      expect(
        shouldPersistTaskImageArtifact('default', {
          source: 'tool_result',
          toolName: 'read_file',
        }),
      ).toBe(false);
      expect(
        shouldPersistTaskImageArtifact('computer-use', {
          source: 'tool_result',
          toolName: 'read_image',
        }),
      ).toBe(true);
      expect(
        shouldPersistTaskImageArtifact(undefined, { source: 'assistant_message' }),
      ).toBe(true);
      expect(
        shouldPersistTaskImageArtifact(undefined, {
          source: 'tool_result',
          toolName: 'cua_run_code',
        }),
      ).toBe(true);

      expect(
        isAutoInlineImageArtifact(undefined, {
          source: 'tool_result',
          toolName: 'read_image',
        }),
      ).toBe(false);
      // Protection applies to legacy computer-use tasks persisted on disk too.
      expect(
        isAutoInlineImageArtifact('computer-use', {
          source: 'tool_result',
          toolName: 'read_image',
        }),
      ).toBe(false);
      expect(
        isAutoInlineImageArtifact('computer-use', {
          source: 'tool_result',
          toolName: 'cua_run_code',
        }),
      ).toBe(true);
      expect(
        isAutoInlineImageArtifact('default', {
          source: 'tool_result',
          toolName: 'cua_run_code',
        }),
      ).toBe(true);
      expect(
        isAutoInlineImageArtifact('default', {
          source: 'tool_result',
          toolName: 'take_screenshot',
        }),
      ).toBe(true);
      expect(
        isAutoInlineImageArtifact('default', { source: 'assistant_message' }),
      ).toBe(true);
      expect(
        isAutoInlineImageArtifact('default', {
          source: 'tool_result',
          toolName: 'some_other_tool',
        }),
      ).toBe(false);
    });

    it('does not persist or inline local read_image tool results for mode="default" tasks (completed and failed)', async () => {
      const harness = await createImageHarness();
      try {
        const completedRes = await harness.client.callTool({
          name: 'dispatch_task',
          arguments: {
            prompt: 'READ_IMAGE completed',
            cwd: harness.workspaceDir,
            agentId: 'dsh',
            mode: 'default',
            waitMs: 5000,
          },
        });
        const completedText = extractMcpText(completedRes.content);
        const completedSc = completedRes.structuredContent as Record<string, unknown>;
        const completedTaskId = String(completedSc.taskId);
        expect(completedSc.status).toBe('completed');
        expect(completedSc.artifacts).toBeUndefined();
        expect(completedSc.artifactCount).toBeUndefined();
        expect(hasMcpImage(completedRes.content)).toBe(false);
        expect(completedText).not.toContain('Screenshots captured');
        expect(
          existsSync(path.join(harness.dataDir, 'tasks', 'artifacts', completedTaskId)),
        ).toBe(false);
        expect(harness.taskManager.getTask(completedTaskId)?.artifacts ?? []).toEqual([]);

        const failedRes = await harness.client.callTool({
          name: 'dispatch_task',
          arguments: {
            prompt: 'READ_IMAGE FAIL_AFTER_IMAGE',
            cwd: harness.workspaceDir,
            agentId: 'dsh',
            mode: 'default',
            waitMs: 5000,
          },
        });
        const failedText = extractMcpText(failedRes.content);
        const failedSc = failedRes.structuredContent as Record<string, unknown>;
        const failedTaskId = String(failedSc.taskId);
        expect(failedSc.status).toBe('failed');
        expect(failedText).toContain('Failed: read_image failed');
        expect(failedText).not.toContain('Screenshots captured');
        expect(typeof failedSc.resumeHint).toBe('string');
        expect(hasMcpImage(failedRes.content)).toBe(false);
        expect(failedSc.artifacts).toBeUndefined();
        expect(
          existsSync(path.join(harness.dataDir, 'tasks', 'artifacts', failedTaskId)),
        ).toBe(false);

        const statusRes = await harness.client.callTool({
          name: 'manage_task',
          arguments: { action: 'status', taskId: failedTaskId },
        });
        expect(hasMcpImage(statusRes.content)).toBe(false);
        expect(extractMcpText(statusRes.content)).not.toContain('Screenshots captured');

        const waitRes = await harness.client.callTool({
          name: 'wait_task',
          arguments: { taskId: completedTaskId },
        });
        expect(hasMcpImage(waitRes.content)).toBe(false);
      } finally {
        await harness.client.close();
        await harness.server.close();
        harness.taskManager.dispose();
      }
    });

    it('never auto-inlines legacy read_image artifacts unless includeImages is explicitly true', async () => {
      const harness = await createImageHarness({ toolProfile: 'full' });
      const legacyManager = new TaskManager(harness.configStore, harness.registry);
      let legacyServer: ReturnType<typeof createCommanderMcpServer> | undefined;
      let legacyClient: Client | undefined;
      try {
        const dispatchRes = await harness.client.callTool({
          name: 'dispatch_task',
          arguments: {
            prompt: 'READ_IMAGE legacy seed',
            cwd: harness.workspaceDir,
            agentId: 'dsh',
            mode: 'computer-use',
            waitMs: 5000,
          },
        });
        const dispatchSc = dispatchRes.structuredContent as {
          taskId: string;
          artifacts?: Array<{ artifactId: string; toolName?: string; filePath: string }>;
        };
        const taskId = dispatchSc.taskId;
        // Even in computer-use mode a local read_image tool result is persisted but not auto-inlined.
        expect(dispatchSc.artifacts).toHaveLength(1);
        expect(dispatchSc.artifacts?.[0]?.toolName).toBe('read_image');
        expect(hasMcpImage(dispatchRes.content)).toBe(false);
        expect(extractMcpText(dispatchRes.content)).not.toContain('Screenshots captured');

        // Rewrite the persisted detail as a legacy default-mode task that still owns the read_image artifact.
        const detail = await harness.taskManager.taskStore.loadTaskDetail(taskId);
        expect(detail?.artifacts).toHaveLength(1);
        delete detail!.mode;
        await harness.taskManager.taskStore.writeTaskDetail(detail!);
        harness.taskManager.dispose();

        await legacyManager.load();
        legacyServer = createCommanderMcpServer({
          configStore: harness.configStore,
          registry: harness.registry,
          taskManager: legacyManager,
          hostPlatform: 'antigravity',
          enableWebPanel: false,
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        legacyClient = new Client({ name: 'legacy-image-client', version: '1.0.0' });
        await Promise.all([
          legacyServer.connect(serverTransport),
          legacyClient.connect(clientTransport),
        ]);

        // get_task_status always uses auto-inline-only mode.
        const statusRes = await legacyClient.callTool({
          name: 'get_task_status',
          arguments: { taskId },
        });
        expect(hasMcpImage(statusRes.content)).toBe(false);
        expect(extractMcpText(statusRes.content)).not.toContain('Screenshots captured');
        expect((statusRes.structuredContent as Record<string, unknown>).artifacts).toBeDefined();

        // wait_task with omitted includeImages also skips the local read_image artifact.
        const waitDefaultRes = await legacyClient.callTool({
          name: 'wait_task',
          arguments: { taskId },
        });
        expect(hasMcpImage(waitDefaultRes.content)).toBe(false);
        expect(extractMcpText(waitDefaultRes.content)).not.toContain('Screenshots captured');

        // Explicit includeImages=true opts in to the latest saved image artifact.
        const waitExplicitRes = await legacyClient.callTool({
          name: 'wait_task',
          arguments: { taskId, includeImages: true },
        });
        const explicitImage = (
          waitExplicitRes.content as Array<{ type: string; data?: string; mimeType?: string }>
        ).find((block) => block.type === 'image');
        expect(explicitImage).toEqual({
          type: 'image',
          data: TINY_PNG_BASE64,
          mimeType: 'image/png',
        });

        // Explicit includeImages=false suppresses images entirely.
        const waitFalseRes = await legacyClient.callTool({
          name: 'wait_task',
          arguments: { taskId, includeImages: false },
        });
        expect(hasMcpImage(waitFalseRes.content)).toBe(false);
      } finally {
        if (legacyClient) await legacyClient.close().catch(() => undefined);
        if (legacyServer) await legacyServer.close().catch(() => undefined);
        legacyManager.dispose();
        await harness.client.close().catch(() => undefined);
        await harness.server.close().catch(() => undefined);
      }
    });

    it('still persists and auto-inlines CUA screenshot tool results in mode="default"', async () => {
      const harness = await createImageHarness();
      try {
        const res = await harness.client.callTool({
          name: 'dispatch_task',
          arguments: {
            prompt: 'CUA_SCREENSHOT capture',
            cwd: harness.workspaceDir,
            agentId: 'dsh',
            mode: 'default',
            waitMs: 5000,
          },
        });
        const sc = res.structuredContent as { artifacts?: Array<{ toolName?: string }> };
        expect(sc.artifacts).toHaveLength(1);
        expect(sc.artifacts?.[0]?.toolName).toBe('cua_run_code');
        expect(extractMcpText(res.content)).toContain('Screenshots captured (1)');
        expect(hasMcpImage(res.content)).toBe(true);
      } finally {
        await harness.client.close();
        await harness.server.close();
        harness.taskManager.dispose();
      }
    });

    it('includes the Screenshots captured line and inline image for failed computer-use tasks', async () => {
      const harness = await createImageHarness();
      try {
        const res = await harness.client.callTool({
          name: 'dispatch_task',
          arguments: {
            prompt: 'CUA_SCREENSHOT FAIL_AFTER_IMAGE',
            cwd: harness.workspaceDir,
            agentId: 'dsh',
            mode: 'computer-use',
            waitMs: 5000,
          },
        });
        const text = extractMcpText(res.content);
        const sc = res.structuredContent as {
          status: string;
          taskId: string;
          artifacts?: Array<{ toolName?: string }>;
        };
        expect(sc.status).toBe('failed');
        expect(sc.artifacts).toHaveLength(1);
        expect(sc.artifacts?.[0]?.toolName).toBe('cua_run_code');
        expect(text).toContain('Failed: cua_run_code failed');
        expect(text).toContain('Screenshots captured (1)');
        expect(hasMcpImage(res.content)).toBe(true);

        const statusRes = await harness.client.callTool({
          name: 'manage_task',
          arguments: { action: 'status', taskId: sc.taskId },
        });
        expect(extractMcpText(statusRes.content)).toContain('Screenshots captured (1)');
        expect(hasMcpImage(statusRes.content)).toBe(true);
      } finally {
        await harness.client.close();
        await harness.server.close();
        harness.taskManager.dispose();
      }
    });
  });

  describe('UI Panel Computer Use views', () => {
    it('renders desktop mutex pill, Computer Use badges, emergency stop label, screenshot timeline, and agent capability tags', () => {
      const chipHtml = renderBoardSchedulingChip({
        maxConcurrentTasks: 4,
        runningGlobal: 1,
        queuedCount: 1,
        runningByAgent: { dsh: 1 },
        queuedByAgent: { dsh: 1 },
        perAgentMaxConcurrency: {},
        rpmBackoffEnabled: true,
        activeResources: { desktop: 'tsk_cu_1' },
        queuedTasks: [],
      });
      expect(chipHtml).toContain('桌面独占 · tsk_cu_1');

      const task: TaskRecord = {
        taskId: 'tsk_cu_1',
        agentId: 'dsh',
        agentName: 'DeepSeek Harness (DSH)',
        permission: 'full-access',
        mode: 'computer-use',
        exclusiveResources: ['desktop'],
        prompt: 'Verify desktop app',
        requestedCwd: '/tmp',
        effectiveCwd: '/tmp',
        isolation: 'none',
        status: 'running',
        outputText: '',
        toolActivities: [],
        artifacts: [
          {
            artifactId: 'art_1',
            kind: 'image',
            mimeType: 'image/png',
            filePath: '/tmp/art_1.png',
            fileName: '001-art_1.png',
            bytes: 1024,
            source: 'tool_result',
            toolName: 'cua_run_code',
            createdAt: Date.now(),
          },
        ],
        artifactCount: 1,
        pendingApprovals: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const cache = new Map([['tsk_cu_1:art_1', `data:image/png;base64,${TINY_PNG_BASE64}`]]);
      const cardHtml = renderTaskCard(task, Date.now(), {
        expanded: true,
        artifactDataUrls: cache,
      });
      expect(cardHtml).toContain('Computer Use');
      expect(cardHtml).toContain('紧急停止桌面操作');
      expect(cardHtml).toContain('视觉截图时间线 (1)');
      expect(cardHtml).toContain('cua_run_code');
      expect(cardHtml).toContain('data-action="open-artifact"');

      const dshRuntime: AgentRuntimeInfo = {
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        protocol: 'acp',
        enabled: true,
        builtin: true,
        command: 'dsh',
        args: ['--profile', 'acp'],
        installed: true,
        connected: true,
        models: [],
        reasoningOptions: [],
        verificationTier: 'verified',
        capabilities: ['computer-use', 'vision'],
      };
      const settings: CommanderSettings = {
        commanderEnabled: true,
        defaultPermission: 'full-access',
        defaultAgentId: 'dsh',
        autoWorktree: true,
        defaultWaitMs: 120000,
        agents: [
          {
            id: 'dsh',
            name: 'DeepSeek Harness (DSH)',
            protocol: 'acp',
            command: 'dsh',
            args: ['--profile', 'acp'],
            enabled: true,
            builtin: true,
            capabilities: ['computer-use', 'vision'],
          },
        ],
      };
      const state: DashboardState = {
        settings,
        agents: [dshRuntime],
        tasks: [],
        pendingApprovals: [],
        serverTime: Date.now(),
      };
      const agentsHtml = renderAgentsTabView(state, {
        busyAction: false,
        showAgentForm: true,
        editingAgentId: 'dsh',
      });
      expect(agentsHtml).toContain('🖥 Computer Use');
      expect(agentsHtml).toContain('👁 Vision');
      expect(agentsHtml).toContain('name="capabilities" value="computer-use" checked');
    });
  });
});
