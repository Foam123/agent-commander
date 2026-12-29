import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  agent as createAcpAgentApp,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type NewSessionResponse,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk';
import yaml from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AcpAdapter,
  PROBE_CACHE_TIMEOUT_TTL_MS,
} from '../src/server/adapters/acp-adapter.js';
import { AcpClientManager } from '../src/server/adapters/acp-client.js';
import { BUILTIN_AGENT_PRESETS } from '../src/server/config/presets.js';
import type { AgentConfig, UsageInfo } from '../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createMockDshLikeAgent() {
  const closedSessions: string[] = [];
  const configCalls: Array<{ sessionId: string; configId: string; value: unknown }> = [];
  const promptsReceived: Array<{ sessionId: string; text: string }> = [];
  const sessionState = new Map<
    string,
    {
      cwd: string;
      modelValue: string;
      effortValue: string;
      cancelled: boolean;
    }
  >();
  let counter = 0;

  const buildOptions = (modelValue: string, effortValue: string): SessionConfigOption[] => {
    const isPro = modelValue.includes('deepseek-v4-pro');
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: modelValue,
        options: [
          {
            group: 'deepseek-official',
            name: 'DeepSeek',
            options: [
              { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
              { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
            ],
          },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: effortValue,
        options: isPro
          ? [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ]
          : [{ value: 'medium', name: 'Medium' }],
      },
    ];
  };

  let clientCtx: Parameters<Parameters<ReturnType<typeof createAcpAgentApp>['onConnect']>[0]>[0]['client'] | undefined;

  const app = createAcpAgentApp({ name: 'mock-dsh-acp' })
    .onConnect((conn) => {
      clientCtx = conn.client;
    })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'mock-dsh', version: '0.1.0' },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {}, resume: {} },
      },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      counter += 1;
      const sessionId = `ses_${counter}`;
      const modelValue = '["deepseek-official","deepseek-flash"]';
      const effortValue = 'medium';
      sessionState.set(sessionId, { cwd: params.cwd, modelValue, effortValue, cancelled: false });
      return { sessionId, configOptions: buildOptions(modelValue, effortValue) };
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      const state = sessionState.get(params.sessionId) ?? {
        cwd: params.cwd,
        modelValue: '["deepseek-official","deepseek-flash"]',
        effortValue: 'medium',
        cancelled: false,
      };
      sessionState.set(params.sessionId, state);
      return { configOptions: buildOptions(state.modelValue, state.effortValue) };
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      const state = sessionState.get(params.sessionId);
      if (!state) throw new Error('unknown session');
      const value = 'value' in params ? params.value : '';
      configCalls.push({ sessionId: params.sessionId, configId: params.configId, value });
      if (params.configId === 'model' && typeof value === 'string') {
        state.modelValue = value;
      } else if (params.configId === 'reasoning_effort' && typeof value === 'string') {
        state.effortValue = value;
      }
      return { configOptions: buildOptions(state.modelValue, state.effortValue) };
    })
    .onRequest(methods.agent.session.close, async ({ params }) => {
      closedSessions.push(params.sessionId);
      return {};
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      const state = sessionState.get(params.sessionId);
      if (state) state.cancelled = true;
    })
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      const state = sessionState.get(params.sessionId);
      if (!state || !clientCtx) throw new Error('missing state');
      state.cancelled = false;
      const text = params.prompt
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');
      promptsReceived.push({ sessionId: params.sessionId, text });

      if (text.includes('WAIT_CANCEL')) {
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (state.cancelled) {
              clearInterval(timer);
              resolve();
            }
          }, 15);
        });
        return { stopReason: 'cancelled' };
      }

      const callId = `call_${counter}`;
      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          title: 'bash',
          kind: 'other',
          status: 'in_progress',
          rawInput: { command: text.includes('DANGEROUS') ? 'git push origin main' : 'npm test' },
        },
      });

      // DSH only passes toolCallId in session/request_permission
      const perm = await clientCtx.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: callId },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });

      const allowed =
        perm.outcome.outcome === 'selected' && perm.outcome.optionId === 'allow-once';

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: allowed ? 'completed' : 'failed',
          content: [{ type: 'content', content: { type: 'text', text: allowed ? 'ok' : 'denied' } }],
        },
      });

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Checking tests...' },
        },
      });

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: allowed ? `Done (${state.modelValue}/${state.effortValue})` : 'Permission denied',
          },
        },
      });

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: 1200,
          size: 64000,
        },
      });

      return { stopReason: 'end_turn' };
    });

  return { app, closedSessions, configCalls, promptsReceived };
}

function createMockLegacyQoderAgent(options?: { requireAuth?: boolean }) {
  const setModelCalls: Array<{ sessionId: string; modelId: string }> = [];
  const configOptionCalls: Array<{ sessionId: string; configId: string; value: unknown }> = [];
  const closedSessions: string[] = [];

  const app = createAcpAgentApp({ name: 'mock-qoder-legacy' })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'Qoder CLI CN', version: '1.1.86-hotfix.4' },
      agentCapabilities: {
        sessionCapabilities: { close: {}, resume: {} },
      },
      authMethods: options?.requireAuth
        ? [{ id: 'qoder-login', name: 'Qoder login', description: 'Log in to Qoder' }]
        : [],
    }))
    .onRequest(methods.agent.session.new, async () => {
      if (options?.requireAuth) {
        throw RequestError.authRequired();
      }
      return {
        sessionId: 'ses_legacy',
        models: {
          availableModels: [
            { modelId: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
            {
              modelId: 'qwen3-coder-flash',
              name: 'Qwen3 Coder Flash',
              description: 'Fast model',
            },
          ],
          currentModelId: 'qwen3-coder-plus',
        },
      } as unknown as NewSessionResponse;
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      configOptionCalls.push({
        sessionId: params.sessionId,
        configId: params.configId,
        value: 'value' in params ? params.value : undefined,
      });
      throw new Error('session/set_config_option is not supported by this mock');
    })
    .onRequest(
      'session/set_model',
      (params) => params as { sessionId: string; modelId: string },
      async ({ params }) => {
        setModelCalls.push(params);
        return {};
      },
    )
    .onRequest(methods.agent.session.close, async ({ params }) => {
      closedSessions.push(params.sessionId);
      return {};
    })
    .onRequest(methods.agent.session.prompt, async () => ({ stopReason: 'end_turn' }));

  return { app, setModelCalls, configOptionCalls, closedSessions };
}

function createMockUsageAgent(options: {
  usageUpdate?: {
    used: number;
    size: number;
    cost?: { amount: number; currency: string };
  };
  promptUsage?: {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens?: number | null;
    cachedReadTokens?: number | null;
    cachedWriteTokens?: number | null;
  };
}) {
  let clientCtx:
    | Parameters<Parameters<ReturnType<typeof createAcpAgentApp>['onConnect']>[0]>[0]['client']
    | undefined;

  const app = createAcpAgentApp({ name: 'mock-usage-acp' })
    .onConnect((conn) => {
      clientCtx = conn.client;
    })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'mock-usage', version: '1.0.0' },
      agentCapabilities: {},
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async () => ({ sessionId: 'ses_usage_1' }))
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      if (options.usageUpdate) {
        await clientCtx?.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: options.usageUpdate.used,
            size: options.usageUpdate.size,
            ...(options.usageUpdate.cost ? { cost: options.usageUpdate.cost } : {}),
          },
        });
      }
      await clientCtx?.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'usage ok' },
        },
      });
      return {
        stopReason: 'end_turn' as const,
        ...(options.promptUsage ? { usage: options.promptUsage } : {}),
      };
    });

  return app;
}

function createMockProtocolSyncAgent(options: {
  advertiseAdditionalDirectories: boolean;
  rejectAdditionalDirectories?: boolean;
  resumeSupported?: boolean;
  loadSupported?: boolean;
  configOptions?: SessionConfigOption[];
  modes?: SessionModeState;
  failModeCalls?: boolean;
}) {
  const newSessionParams: Array<Record<string, unknown>> = [];
  const resumeParams: Array<Record<string, unknown>> = [];
  const loadParams: Array<Record<string, unknown>> = [];
  const setModeCalls: Array<{ sessionId: string; modeId: string }> = [];
  const setConfigCalls: Array<{ sessionId: string; configId: string; value: unknown }> = [];
  let counter = 0;
  let clientCtx:
    | Parameters<Parameters<ReturnType<typeof createAcpAgentApp>['onConnect']>[0]>[0]['client']
    | undefined;

  const rejectIfUnsupported = (params: { additionalDirectories?: string[] }) => {
    if (
      options.rejectAdditionalDirectories &&
      Array.isArray(params.additionalDirectories) &&
      params.additionalDirectories.length > 0
    ) {
      throw RequestError.invalidParams('additionalDirectories is not supported');
    }
  };

  const app = createAcpAgentApp({ name: 'mock-protocol-sync' })
    .onConnect((conn) => {
      clientCtx = conn.client;
    })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'mock-protocol-sync', version: '0.4.0' },
      agentCapabilities: {
        ...(options.loadSupported ? { loadSession: true } : {}),
        sessionCapabilities: {
          close: {},
          ...(options.resumeSupported !== false ? { resume: {} } : {}),
          ...(options.advertiseAdditionalDirectories ? { additionalDirectories: {} } : {}),
        },
      },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      newSessionParams.push(params as unknown as Record<string, unknown>);
      rejectIfUnsupported(params);
      counter += 1;
      return {
        sessionId: `ses_sync_${counter}`,
        configOptions: options.configOptions ?? [],
        ...(options.modes ? { modes: options.modes } : {}),
      };
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      resumeParams.push(params as unknown as Record<string, unknown>);
      rejectIfUnsupported(params);
      return {
        configOptions: options.configOptions ?? [],
        ...(options.modes ? { modes: options.modes } : {}),
      };
    })
    .onRequest(methods.agent.session.load, async ({ params }) => {
      loadParams.push(params as unknown as Record<string, unknown>);
      rejectIfUnsupported(params);
      return {
        configOptions: options.configOptions ?? [],
        ...(options.modes ? { modes: options.modes } : {}),
      };
    })
    .onRequest(methods.agent.session.setMode, async ({ params }) => {
      setModeCalls.push(params);
      if (options.failModeCalls) {
        throw new Error('session/set_mode is not supported by this mock');
      }
      return {};
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      const value = 'value' in params ? params.value : undefined;
      setConfigCalls.push({
        sessionId: params.sessionId,
        configId: params.configId,
        value,
      });
      if (options.failModeCalls) {
        throw new Error('session/set_config_option is not supported by this mock');
      }
      return { configOptions: options.configOptions ?? [] };
    })
    .onRequest(methods.agent.session.close, async () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      await clientCtx?.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'sync ok' },
        },
      });
      return { stopReason: 'end_turn' as const };
    });

  return {
    app,
    newSessionParams,
    resumeParams,
    loadParams,
    setModeCalls,
    setConfigCalls,
  };
}

const SANDBOX_CONFIG_OPTIONS: SessionConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'flash',
    options: [
      { value: 'flash', name: 'Flash' },
      { value: 'pro', name: 'Pro' },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'medium',
    options: [
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    id: 'sandbox_mode',
    name: 'Sandbox mode',
    category: 'mode',
    type: 'select',
    currentValue: 'read-only',
    options: [
      { value: 'read-only', name: 'Read only' },
      { value: 'workspace-write', name: 'Workspace write' },
      { value: 'danger-full-access', name: 'Danger full access' },
    ],
  },
];

const PERMISSION_MODES: SessionModeState = {
  currentModeId: 'read-only',
  availableModes: [
    { id: 'read-only', name: 'Read only' },
    { id: 'workspace-write', name: 'Workspace write' },
    { id: 'danger-full-access', name: 'Full access' },
  ],
};

function buildFakeDshScript(): string {
  const sdkUrl = pathToFileURL(
    path.resolve('node_modules/@agentclientprotocol/sdk/dist/acp.js'),
  ).href;
  return `import { Writable, Readable } from 'node:stream';
import fs from 'node:fs';
import { agent as createAcpAgentApp, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkUrl)};

const launch = {
  pid: process.pid,
  mode: process.env.DSH_PERMISSION_MODE ?? null,
  argv: process.argv.slice(2),
};
if (process.env.FAKE_DSH_LOG) {
  fs.appendFileSync(process.env.FAKE_DSH_LOG, JSON.stringify(launch) + '\\n');
}

let counter = 0;
const app = createAcpAgentApp({ name: 'fake-dsh-acp' })
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'fake-dsh', version: '0.4.0-test' },
    agentCapabilities: {
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { close: {}, resume: {} },
    },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, async () => ({
    sessionId: 'ses_fake_' + (++counter),
    configOptions: [],
  }))
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(launch) },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .onRequest(methods.agent.session.close, async () => ({}));

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
app.connect(stream);
`;
}

const MOCK_CFG: AgentConfig = {
  id: 'dsh',
  name: 'Mock DSH',
  protocol: 'acp',
  command: 'dsh',
  args: ['--profile', 'acp'],
  enabled: true,
  builtin: true,
};

const QODER_CFG: AgentConfig = {
  id: 'qoder-cli',
  name: 'Qoder CLI (ACP)',
  protocol: 'acp',
  command: 'qodercli',
  args: ['--acp'],
  enabled: true,
  builtin: true,
};

describe('AcpAdapter', () => {
  it('passes additionalDirectories only when advertised and syncs permission via config option and session mode', async () => {
    const advertised = createMockProtocolSyncAgent({
      advertiseAdditionalDirectories: true,
      configOptions: SANDBOX_CONFIG_OPTIONS,
      modes: PERMISSION_MODES,
    });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: advertised.app }));
    const extraDir = path.resolve('.');

    const writeRes = await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'sync workspace-write',
        permission: 'workspace-write',
        additionalDirectories: [extraDir],
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(advertised.newSessionParams[0]?.additionalDirectories).toEqual([extraDir]);
    expect(advertised.setConfigCalls).toEqual([
      {
        sessionId: writeRes.sessionId,
        configId: 'sandbox_mode',
        value: 'workspace-write',
      },
    ]);
    expect(advertised.setModeCalls).toEqual([
      { sessionId: writeRes.sessionId, modeId: 'workspace-write' },
    ]);
    expect(writeRes.outputText).toBe('sync ok');

    const fullRes = await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'sync full-access',
        permission: 'full-access',
        additionalDirectories: [extraDir],
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(advertised.newSessionParams[1]?.additionalDirectories).toEqual([extraDir]);
    expect(advertised.setConfigCalls[1]).toEqual({
      sessionId: fullRes.sessionId,
      configId: 'sandbox_mode',
      value: 'danger-full-access',
    });
    expect(advertised.setModeCalls[1]).toEqual({
      sessionId: fullRes.sessionId,
      modeId: 'danger-full-access',
    });

    // read-only matches the current option/mode value and does not make redundant calls.
    await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'sync read-only',
        permission: 'read-only',
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(advertised.setConfigCalls).toHaveLength(2);
    expect(advertised.setModeCalls).toHaveLength(2);

    await adapter.dispose();
  });

  it('omits additionalDirectories on session/new when agent does not advertise support (DSH 0.4.0 behavior)', async () => {
    const mock = createMockProtocolSyncAgent({
      advertiseAdditionalDirectories: false,
      rejectAdditionalDirectories: true,
    });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));
    const res = await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'no additional directories',
        permission: 'read-only',
        additionalDirectories: [path.resolve('.')],
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res.sessionId).toBeTruthy();
    expect(mock.newSessionParams[0]).not.toHaveProperty('additionalDirectories');
    expect(mock.setConfigCalls).toEqual([]);
    expect(mock.setModeCalls).toEqual([]);
    await adapter.dispose();
  });

  it('passes additionalDirectories on session/resume and session/load only when advertised and ignores mode sync failures', async () => {
    const extraDir = path.resolve('.');
    const resumeMock = createMockProtocolSyncAgent({
      advertiseAdditionalDirectories: true,
      configOptions: SANDBOX_CONFIG_OPTIONS,
      modes: PERMISSION_MODES,
      failModeCalls: true,
    });
    const resumeAdapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: resumeMock.app }));
    const resumed = await resumeAdapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'resume with dirs',
        sessionId: 'ses_existing_1',
        permission: 'workspace-write',
        additionalDirectories: [extraDir],
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(resumed.sessionId).toBe('ses_existing_1');
    expect(resumed.outputText).toBe('sync ok');
    expect(resumeMock.resumeParams[0]?.additionalDirectories).toEqual([extraDir]);
    expect(resumeMock.setConfigCalls).toHaveLength(1);
    expect(resumeMock.setModeCalls).toHaveLength(1);
    await resumeAdapter.dispose();

    const loadMock = createMockProtocolSyncAgent({
      advertiseAdditionalDirectories: true,
      resumeSupported: false,
      loadSupported: true,
    });
    const loadAdapter = new AcpAdapter(
      { id: 'copilot-acp', name: 'Load Agent', protocol: 'acp', command: 'copilot', args: ['--acp'], enabled: true },
      async () => ({ agentApp: loadMock.app }),
    );
    const loaded = await loadAdapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'load with dirs',
        sessionId: 'ses_existing_2',
        permission: 'read-only',
        additionalDirectories: [extraDir],
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(loaded.sessionId).toBe('ses_existing_2');
    expect(loadMock.loadParams[0]?.additionalDirectories).toEqual([extraDir]);
    await loadAdapter.dispose();

    const noAdvertiseMock = createMockProtocolSyncAgent({
      advertiseAdditionalDirectories: false,
      rejectAdditionalDirectories: true,
    });
    const noAdvertiseAdapter = new AcpAdapter(
      MOCK_CFG,
      async () => ({ agentApp: noAdvertiseMock.app }),
    );
    await noAdvertiseAdapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'resume without advertised dirs',
        sessionId: 'ses_existing_3',
        additionalDirectories: [extraDir],
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(noAdvertiseMock.resumeParams[0]).not.toHaveProperty('additionalDirectories');
    await noAdvertiseAdapter.dispose();
  });

  it('isolates real DSH profile clients by sandbox mode and attaches a sandbox-policy --patch overlay', async () => {
    const root = await makeTempDir('ac-dsh-pool-');
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const extraDir = path.join(root, 'extra');
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(extraDir, { recursive: true });
    const userPatchPath = path.join(root, 'user.patch.yml');
    await writeFile(userPatchPath, '[]\n', 'utf8');
    const scriptPath = path.join(root, 'fake-dsh.mjs');
    await writeFile(scriptPath, buildFakeDshScript(), 'utf8');
    const logPath = path.join(root, 'launch.log');
    const cfg: AgentConfig = {
      id: 'dsh',
      name: 'Fake DSH',
      protocol: 'acp',
      command: scriptPath,
      args: ['--patch', userPatchPath],
      enabled: true,
      builtin: true,
      env: { FAKE_DSH_LOG: logPath },
    };
    const adapter = new AcpAdapter(cfg, undefined, dataDir);
    try {
      const fullRes = await adapter.runTurn(
        {
          cwd: workspaceDir,
          prompt: 'full access turn',
          permission: 'full-access',
          additionalDirectories: [extraDir],
        },
        { onPermissionRequest: async () => 'allow' },
      );
      const fullLaunch = JSON.parse(fullRes.outputText.trim()) as {
        pid: number;
        mode: string;
        argv: string[];
      };
      expect(fullLaunch.mode).toBe('danger-full-access');
      // Full-access must not attach a sandbox overlay patch.
      expect(fullLaunch.argv.some((arg) => arg.includes('dsh-sandbox-overlay-'))).toBe(false);

      const writeRes = await adapter.runTurn(
        {
          cwd: workspaceDir,
          prompt: 'workspace write turn',
          permission: 'workspace-write',
          additionalDirectories: [extraDir],
        },
        { onPermissionRequest: async () => 'allow' },
      );
      const writeLaunch = JSON.parse(writeRes.outputText.trim()) as {
        pid: number;
        mode: string;
        argv: string[];
      };
      expect(writeLaunch.mode).toBe('workspace-write');
      // A danger-full-access process must never be reused for workspace-write.
      expect(writeLaunch.pid).not.toBe(fullLaunch.pid);
      const patchArgs: string[] = [];
      for (let i = 0; i < writeLaunch.argv.length; i += 1) {
        if (writeLaunch.argv[i] === '--patch' && writeLaunch.argv[i + 1]) {
          patchArgs.push(writeLaunch.argv[i + 1]!);
        }
      }
      expect(patchArgs).toContain(userPatchPath);
      expect(patchArgs).toHaveLength(2);
      const overlayPath = patchArgs.find((p) => path.basename(p).startsWith('dsh-sandbox-overlay-'));
      expect(overlayPath).toBeTruthy();
      expect(existsSync(overlayPath!)).toBe(true);
      const overlay = yaml.load(await readFile(overlayPath!, 'utf8')) as Array<{
        id: string;
        name: string;
        config: {
          mode: string;
          workspaceRoot: string;
          additionalWritableRoots: string[];
        };
      }>;
      expect(overlay).toEqual([
        {
          id: 'sandbox-policy',
          name: '@deepseek-ai/dsh-sandbox-policy',
          config: {
            mode: 'workspace-write',
            workspaceRoot: path.resolve(workspaceDir),
            additionalWritableRoots: [realpathSync.native(extraDir)],
          },
        },
      ]);

      // Same profile reuses the same pooled process.
      const writeAgainRes = await adapter.runTurn(
        {
          cwd: workspaceDir,
          prompt: 'workspace write turn 2',
          permission: 'workspace-write',
          additionalDirectories: [extraDir],
        },
        { onPermissionRequest: async () => 'allow' },
      );
      const writeAgainLaunch = JSON.parse(writeAgainRes.outputText.trim()) as { pid: number };
      expect(writeAgainLaunch.pid).toBe(writeLaunch.pid);

      // read-only gets a distinct process with read-only sandbox env.
      const readRes = await adapter.runTurn(
        {
          cwd: workspaceDir,
          prompt: 'read only turn',
          permission: 'read-only',
        },
        { onPermissionRequest: async () => 'allow' },
      );
      const readLaunch = JSON.parse(readRes.outputText.trim()) as { pid: number; mode: string };
      expect(readLaunch.mode).toBe('read-only');
      expect(readLaunch.pid).not.toBe(fullLaunch.pid);
      expect(readLaunch.pid).not.toBe(writeLaunch.pid);
    } finally {
      await adapter.dispose();
    }
  });

  it('keeps explicit config.env.DSH_PERMISSION_MODE over the launch profile mode', async () => {
    const root = await makeTempDir('ac-dsh-env-');
    const workspaceDir = path.join(root, 'workspace');
    await mkdir(workspaceDir, { recursive: true });
    const userPatchPath = path.join(root, 'user.patch.yml');
    await writeFile(userPatchPath, '[]\n', 'utf8');
    const scriptPath = path.join(root, 'fake-dsh.mjs');
    await writeFile(scriptPath, buildFakeDshScript(), 'utf8');
    const cfg: AgentConfig = {
      id: 'dsh',
      name: 'Fake DSH explicit env',
      protocol: 'acp',
      command: scriptPath,
      args: ['--patch', userPatchPath],
      enabled: true,
      builtin: true,
      env: { DSH_PERMISSION_MODE: 'read-only' },
    };
    const adapter = new AcpAdapter(cfg, undefined, path.join(root, 'data'));
    try {
      const res = await adapter.runTurn(
        { cwd: workspaceDir, prompt: 'full access turn', permission: 'full-access' },
        { onPermissionRequest: async () => 'allow' },
      );
      const launch = JSON.parse(res.outputText.trim()) as { mode: string };
      expect(launch.mode).toBe('read-only');
    } finally {
      await adapter.dispose();
    }
  });

  it('probes models and reasoning options, then closes probe session', async () => {
    const mock = createMockDshLikeAgent();
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));

    const probe = await adapter.probe(path.resolve('.'));
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.models).toHaveLength(2);
    expect(probe.models[1]?.value).toBe('["deepseek-official","deepseek-v4-pro"]');
    expect(mock.closedSessions).toEqual(['ses_1']);

    await adapter.dispose();
  });

  it('invalidates a cached error probe after the DSH overlay changes while disconnected', async () => {
    const root = await makeTempDir('ac-dsh-overlay-invalidate-');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, 'dsh-home');
    const webProfileDir = path.join(dshHome, 'profiles', 'web');
    await mkdir(webProfileDir, { recursive: true });
    const patchPath = path.join(webProfileDir, 'cordis.patch.yml');
    const writeOverlayModel = async (modelId: string): Promise<void> => {
      await writeFile(
        patchPath,
        `- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      qiyuan:
        apiKeyEnv: QIYUAN_API_KEY
        api: openai-completions
        baseURL: https://api.qiyuanapi.cc/v1
        models:
          - id: ${modelId}
            name: ${modelId}
`,
        'utf8',
      );
    };
    await writeOverlayModel('deepseek-v4.1');

    const logPath = path.join(root, 'launch.log');
    const scriptPath = path.join(root, 'failing-dsh.mjs');
    await writeFile(
      scriptPath,
      `import fs from 'node:fs';
if (process.env.FAKE_DSH_FAIL_LOG) {
  fs.appendFileSync(process.env.FAKE_DSH_FAIL_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
}
process.exit(1);
`,
      'utf8',
    );
    const readLaunchCount = async (): Promise<number> => {
      if (!existsSync(logPath)) return 0;
      const content = await readFile(logPath, 'utf8');
      return content.split(/\r?\n/).filter(Boolean).length;
    };
    const cfg: AgentConfig = {
      id: 'dsh',
      name: 'Failing DSH',
      protocol: 'acp',
      command: process.execPath,
      args: [scriptPath, '--profile', 'acp'],
      enabled: true,
      builtin: true,
      env: { FAKE_DSH_FAIL_LOG: logPath },
    };

    const previousDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = dshHome;
    const adapter = new AcpAdapter(cfg, undefined, dataDir);
    try {
      const first = await adapter.probe(path.resolve('.'));
      expect(first.installed).toBe(true);
      expect(first.connected).toBe(false);
      expect(first.error).toBeTruthy();
      expect(await readLaunchCount()).toBe(1);
      expect(adapter.hasFreshProbeCache(undefined, first.probedAt + 1)).toBe(true);

      // Unchanged overlay still serves the fresh cached error without re-spawning.
      const cached = await adapter.probe(path.resolve('.'));
      expect(cached.probedAt).toBe(first.probedAt);
      expect(await readLaunchCount()).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 5));
      await writeOverlayModel('deepseek-v4.2');

      const invalidated = await adapter.probe(path.resolve('.'));
      expect(invalidated.installed).toBe(true);
      expect(invalidated.error).toBeTruthy();
      expect(invalidated.probedAt).toBeGreaterThan(first.probedAt);
      expect(await readLaunchCount()).toBe(2);
    } finally {
      await adapter.dispose().catch(() => undefined);
      if (previousDshHome === undefined) {
        delete process.env.DSH_HOME;
      } else {
        process.env.DSH_HOME = previousDshHome;
      }
    }
  });

  it('switches model and reasoning, joins toolCallId permission requests, and streams output', async () => {
    const mock = createMockDshLikeAgent();
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));

    const seenPermNames: string[] = [];
    const seenInputs: unknown[] = [];
    const res = await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'DANGEROUS task',
        model: 'deepseek-official/deepseek-v4-pro',
        reasoningEffort: 'high',
      },
      {
        onPermissionRequest: async (req) => {
          seenPermNames.push(req.toolName);
          seenInputs.push(req.rawInput);
          return 'allow';
        },
      },
    );

    expect(mock.configCalls).toEqual([
      {
        sessionId: 'ses_1',
        configId: 'model',
        value: '["deepseek-official","deepseek-v4-pro"]',
      },
      {
        sessionId: 'ses_1',
        configId: 'reasoning_effort',
        value: 'high',
      },
    ]);
    expect(seenPermNames).toEqual(['bash']);
    expect(seenInputs).toEqual([{ command: 'git push origin main' }]);
    expect(res.outputText).toContain('deepseek-v4-pro');
    expect(res.outputText).toContain('high');
    expect(res.usage).toEqual({ used: 1200, size: 64000 });

    await adapter.dispose();
  });

  it('supports cancellation and session resume across fresh connection', async () => {
    const mock = createMockDshLikeAgent();
    const adapter1 = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));

    let createdId = '';
    const turnPromise = adapter1.runTurn(
      { cwd: path.resolve('.'), prompt: 'WAIT_CANCEL' },
      {
        onSessionCreated: (id) => {
          createdId = id;
        },
        onPermissionRequest: async () => 'allow',
      },
    );

    // Wait until session is created, then cancel
    await new Promise((r) => setTimeout(r, 40));
    await adapter1.cancel(createdId);
    const cancelledRes = await turnPromise;
    expect(cancelledRes.stopReason).toBe('cancelled');
    await adapter1.dispose();

    // New adapter resumes the session id via session/resume
    const adapter2 = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));
    const resumedRes = await adapter2.runTurn(
      { cwd: path.resolve('.'), prompt: 'follow up', sessionId: createdId },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(resumedRes.sessionId).toBe(createdId);
    expect(resumedRes.outputText).toContain('Done');
    await adapter2.dispose();
  });

  it('parses legacy models and falls back to session/set_model when config options are unsupported', async () => {
    const mock = createMockLegacyQoderAgent();
    const adapter = new AcpAdapter(QODER_CFG, async () => ({ agentApp: mock.app }));

    const probe = await adapter.probe(path.resolve('.'), true);
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.models).toEqual([
      { value: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
      {
        value: 'qwen3-coder-flash',
        name: 'Qwen3 Coder Flash',
        description: 'Fast model',
      },
    ]);
    expect(probe.currentModel).toBe('qwen3-coder-plus');

    const result = await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'switch model',
        model: 'qwen3-coder-flash',
      },
      { onPermissionRequest: async () => 'allow' },
    );

    expect(mock.configOptionCalls).toEqual([
      { sessionId: 'ses_legacy', configId: 'model', value: 'qwen3-coder-flash' },
    ]);
    expect(mock.setModelCalls).toEqual([
      { sessionId: 'ses_legacy', modelId: 'qwen3-coder-flash' },
    ]);
    expect(result.currentModel).toBe('qwen3-coder-flash');
    expect(result.models).toHaveLength(2);

    await adapter.dispose();
  });

  it('returns a friendly authentication probe error while keeping the connection state', async () => {
    const mock = createMockLegacyQoderAgent({ requireAuth: true });
    const adapter = new AcpAdapter(QODER_CFG, async () => ({ agentApp: mock.app }));

    const probe = await adapter.probe(path.resolve('.'), true);
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.models).toEqual([]);
    expect(probe.error).toContain('Authentication required');
    expect(probe.error).toContain('Qoder CLI CN 1.1.86-hotfix.4');
    expect(probe.error).toContain('qodercli login');
    expect(probe.error).toContain('QODER_PERSONAL_ACCESS_TOKEN');

    await adapter.dispose();
  });

  it('registers all newly added ACP and CLI built-in presets with verified specs', () => {
    const byId = new Map(BUILTIN_AGENT_PRESETS.map((p) => [p.id, p]));

    expect(byId.get('gemini-acp')).toMatchObject({ protocol: 'acp', command: 'gemini', args: ['--acp'], enabled: true });
    expect(byId.get('codebuddy-acp')).toMatchObject({ protocol: 'acp', command: 'codebuddy', args: ['--acp'], enabled: true });
    expect(byId.get('qwen-acp')).toMatchObject({ protocol: 'acp', command: 'qwen', args: ['--acp'], enabled: true });
    expect(byId.get('kimi-acp')).toMatchObject({ protocol: 'acp', command: 'kimi', args: ['acp'], enabled: true });
    expect(byId.get('cursor-acp')).toMatchObject({
      protocol: 'acp',
      command: 'cursor-agent',
      fallbackCommands: ['agent'],
      args: ['acp'],
      enabled: true,
    });
    expect(byId.get('copilot-acp')).toMatchObject({
      protocol: 'acp',
      command: 'copilot',
      args: ['--acp', '--stdio'],
      enabled: true,
    });
    expect(byId.get('claude-cli')).toMatchObject({ protocol: 'cli', command: 'claude', enabled: true });
    expect(byId.get('codex-cli')).toMatchObject({ protocol: 'cli', command: 'codex', enabled: true });
    expect(byId.get('gemini-cli')).toMatchObject({ protocol: 'cli', command: 'gemini', enabled: true });
  });

  it('registers all 10 new ACP presets and claude-acp fallback alias with expected commands and args', () => {
    const byId = new Map(BUILTIN_AGENT_PRESETS.map((p) => [p.id, p]));
    expect(BUILTIN_AGENT_PRESETS).toHaveLength(43);
    expect(byId.size).toBe(43);

    const expectedAcpPresets: Record<string, { command: string; args: string[] }> = {
      'kiro-acp': { command: 'kiro-cli', args: ['acp'] },
      'junie-acp': { command: 'junie', args: ['--acp', 'true'] },
      'goose-acp': { command: 'goose', args: ['acp'] },
      'auggie-acp': { command: 'auggie', args: ['--acp'] },
      'vibe-acp': { command: 'vibe-acp', args: [] },
      'cline-acp': { command: 'cline', args: ['--acp'] },
      'droid-acp': { command: 'droid', args: ['exec', '--output-format', 'acp'] },
      'amp-acp': { command: 'amp-acp', args: [] },
      'devin-acp': { command: 'devin', args: ['acp'] },
      'openhands-acp': { command: 'openhands', args: ['acp'] },
    };

    for (const [id, spec] of Object.entries(expectedAcpPresets)) {
      const preset = byId.get(id);
      expect(preset, id).toBeDefined();
      expect(preset, id).toMatchObject({
        protocol: 'acp',
        command: spec.command,
        args: spec.args,
        enabled: true,
        builtin: true,
      });
      expect(preset?.description, id).toBeTruthy();
    }

    expect(byId.get('claude-acp')).toMatchObject({
      command: 'claude-code-acp',
      fallbackCommands: ['claude-agent-acp'],
      args: [],
      enabled: true,
    });
  });

  it('falls back to session/load when ACP agent advertises loadSession without sessionCapabilities.resume', async () => {
    let loadedSessions: string[] = [];
    let clientCtx:
      | Parameters<Parameters<ReturnType<typeof createAcpAgentApp>['onConnect']>[0]>[0]['client']
      | undefined;

    const app = createAcpAgentApp({ name: 'mock-load-only-acp' })
      .onConnect((conn) => {
        clientCtx = conn.client;
      })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'mock-copilot-like', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
        },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, async () => ({
        sessionId: 'ses_load_1',
      }))
      .onRequest(methods.agent.session.load, async ({ params }) => {
        loadedSessions.push(params.sessionId);
        // Simulate standard ACP session/load history replay notification
        await clientCtx?.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'HISTORICAL_MESSAGE_SHOULD_NOT_LEAK' },
          },
        });
        return {};
      })
      .onRequest(methods.agent.session.prompt, async ({ params }) => {
        await clientCtx?.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Fresh reply on loaded session' },
          },
        });
        return { stopReason: 'end_turn' };
      });

    const adapter1 = new AcpAdapter(
      { id: 'copilot-acp', name: 'Copilot', protocol: 'acp', command: 'copilot', args: ['--acp', '--stdio'], enabled: true },
      async () => ({ agentApp: app }),
    );
    const turn1 = await adapter1.runTurn(
      { cwd: path.resolve('.'), prompt: 'turn 1' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(turn1.sessionId).toBe('ses_load_1');
    await adapter1.dispose();

    const adapter2 = new AcpAdapter(
      { id: 'copilot-acp', name: 'Copilot', protocol: 'acp', command: 'copilot', args: ['--acp', '--stdio'], enabled: true },
      async () => ({ agentApp: app }),
    );
    const turn2 = await adapter2.runTurn(
      { cwd: path.resolve('.'), prompt: 'turn 2', sessionId: 'ses_load_1' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(loadedSessions).toEqual(['ses_load_1']);
    expect(turn2.outputText).toBe('Fresh reply on loaded session');
    await adapter2.dispose();

    // Agent with neither resume nor loadSession must still reject with session/resume unsupported
    const noResumeApp = createAcpAgentApp({ name: 'mock-no-resume' })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'no-resume', version: '1.0.0' },
        agentCapabilities: {},
        authMethods: [],
      }));
    const noResumeAdapter = new AcpAdapter(
      { id: 'no-resume', name: 'NoResume', protocol: 'acp', command: 'none', args: [], enabled: true },
      async () => ({ agentApp: noResumeApp }),
    );
    await expect(
      noResumeAdapter.runTurn(
        { cwd: path.resolve('.'), prompt: 'resume', sessionId: 'ses_x' },
        { onPermissionRequest: async () => 'allow' },
      ),
    ).rejects.toThrow('does not support session/resume');
    await noResumeAdapter.dispose();
  });

  it('forwards usage_update cost and merges prompt usage with latest context usage', async () => {
    const app = createMockUsageAgent({
      usageUpdate: { used: 1200, size: 64000, cost: { amount: 0.42, currency: ' USD ' } },
      promptUsage: {
        totalTokens: 1500,
        inputTokens: 1000,
        outputTokens: 200,
        thoughtTokens: 100,
        cachedReadTokens: 300,
        cachedWriteTokens: 50,
      },
    });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: app }));
    const usageEvents: UsageInfo[] = [];
    const res = await adapter.runTurn(
      { cwd: path.resolve('.'), prompt: 'usage check' },
      {
        onUsage: (u) => usageEvents.push(u),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(usageEvents).toEqual([
      { used: 1200, size: 64000, cost: { amount: 0.42, currency: 'USD' } },
      {
        used: 1200,
        size: 64000,
        cost: { amount: 0.42, currency: 'USD' },
        totalTokens: 1500,
        inputTokens: 1000,
        outputTokens: 200,
        thoughtTokens: 100,
        cachedInputTokens: 300,
        cachedWriteTokens: 50,
      },
    ]);
    expect(res.usage).toEqual(usageEvents[1]);
    await adapter.dispose();
  });

  it('uses prompt usage as base usage when no usage_update arrives', async () => {
    const app = createMockUsageAgent({
      promptUsage: {
        totalTokens: 500,
        inputTokens: 300,
        outputTokens: 120,
        cachedReadTokens: 80,
      },
    });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: app }));
    const usageEvents: UsageInfo[] = [];
    const res = await adapter.runTurn(
      { cwd: path.resolve('.'), prompt: 'usage only' },
      {
        onUsage: (u) => usageEvents.push(u),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(usageEvents).toEqual([
      {
        used: 500,
        size: 0,
        totalTokens: 500,
        inputTokens: 300,
        outputTokens: 120,
        cachedInputTokens: 80,
      },
    ]);
    expect(res.usage).toEqual(usageEvents[0]);
    await adapter.dispose();
  });

  it('aborts a hung ACP initialize, tears down the connection, and keeps later probes healthy', async () => {
    let markInitializeStarted!: () => void;
    const initializeStarted = new Promise<void>((resolve) => {
      markInitializeStarted = resolve;
    });
    let markFirstClosed!: () => void;
    const firstClosed = new Promise<void>((resolve) => {
      markFirstClosed = resolve;
    });
    const hungApp = createAcpAgentApp({ name: 'mock-hung-init' })
      .onConnect((conn) => {
        void conn.closed.then(() => markFirstClosed());
      })
      .onRequest(methods.agent.initialize, async () => {
        markInitializeStarted();
        return await new Promise<never>(() => {});
      });
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const adapter = new AcpAdapter(MOCK_CFG, async () => {
      transportCalls += 1;
      return { agentApp: transportCalls === 1 ? hungApp : healthy.app };
    });

    try {
      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      await initializeStarted;
      controller.abort();

      const result = await probePromise;
      expect(result.installed).toBe(true);
      expect(result.connected).toBe(false);
      expect(result.error).toMatch(/aborted/i);
      expect(adapter.isConnected()).toBe(false);
      await firstClosed;
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS - 1),
      ).toBe(true);
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS),
      ).toBe(false);

      const second = await adapter.probe(path.resolve('.'), true);
      expect(second.installed).toBe(true);
      expect(second.connected).toBe(true);
      expect(second.error).toBeUndefined();
      expect(second.models).toHaveLength(2);
      expect(transportCalls).toBe(2);
    } finally {
      await adapter.dispose();
    }
  });

  it('ensureConnected rejects with AbortError and allows an immediate reconnect after aborting a hung initialize', async () => {
    let markInitializeStarted!: () => void;
    const initializeStarted = new Promise<void>((resolve) => {
      markInitializeStarted = resolve;
    });
    const hungApp = createAcpAgentApp({ name: 'mock-hung-client-init' }).onRequest(
      methods.agent.initialize,
      async () => {
        markInitializeStarted();
        return await new Promise<never>(() => {});
      },
    );
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const client = new AcpClientManager(MOCK_CFG, async () => {
      transportCalls += 1;
      return { agentApp: transportCalls === 1 ? hungApp : healthy.app };
    });

    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(client.ensureConnected(preAborted.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(transportCalls).toBe(0);

      const controller = new AbortController();
      const first = client.ensureConnected(controller.signal);
      await initializeStarted;
      controller.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      expect(client.isConnected()).toBe(false);

      const ctx = await client.ensureConnected();
      expect(ctx).toBeDefined();
      expect(client.isConnected()).toBe(true);
      expect(transportCalls).toBe(2);
    } finally {
      await client.dispose();
    }
  });

  it('races callers awaiting an existing connection attempt against their AbortSignal', async () => {
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => {
      releaseFactory = resolve;
    });
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const client = new AcpClientManager(MOCK_CFG, async () => {
      transportCalls += 1;
      if (transportCalls === 1) {
        await factoryGate;
      }
      return { agentApp: healthy.app };
    });

    try {
      const owner = client.ensureConnected();
      const controller = new AbortController();
      const joiner = client.ensureConnected(controller.signal);
      controller.abort();
      await expect(joiner).rejects.toMatchObject({ name: 'AbortError' });
      expect(transportCalls).toBe(1);

      releaseFactory();
      const ctx = await owner;
      expect(ctx).toBeDefined();
      expect(client.isConnected()).toBe(true);
      expect(transportCalls).toBe(1);
    } finally {
      await client.dispose();
    }
  });

  it('aborts a hung ACP session/new, resets the probe connection, and recovers on later probes', async () => {
    let markSessionNewStarted!: () => void;
    const sessionNewStarted = new Promise<void>((resolve) => {
      markSessionNewStarted = resolve;
    });
    let markFirstClosed!: () => void;
    const firstClosed = new Promise<void>((resolve) => {
      markFirstClosed = resolve;
    });
    const hungSessionApp = createAcpAgentApp({ name: 'mock-hung-session' })
      .onConnect((conn) => {
        void conn.closed.then(() => markFirstClosed());
      })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'hung-session', version: '1.0.0' },
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, async () => {
        markSessionNewStarted();
        return await new Promise<never>(() => {});
      });
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const adapter = new AcpAdapter(MOCK_CFG, async () => {
      transportCalls += 1;
      return { agentApp: transportCalls === 1 ? hungSessionApp : healthy.app };
    });

    try {
      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      await sessionNewStarted;
      controller.abort();

      const result = await probePromise;
      expect(result.installed).toBe(true);
      expect(result.connected).toBe(false);
      expect(result.error).toMatch(/aborted/i);
      expect(adapter.isConnected()).toBe(false);
      await firstClosed;

      const second = await adapter.probe(path.resolve('.'), true);
      expect(second.installed).toBe(true);
      expect(second.connected).toBe(true);
      expect(second.error).toBeUndefined();
      expect(second.models).toHaveLength(2);
      expect(transportCalls).toBe(2);
    } finally {
      await adapter.dispose();
    }
  });

  it('does not reset the shared ACP connection when a probe aborts during an active task session', async () => {
    let markPromptStarted!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      markPromptStarted = resolve;
    });
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    let markProbeSessionStarted!: () => void;
    const probeSessionStarted = new Promise<void>((resolve) => {
      markProbeSessionStarted = resolve;
    });
    let sessionCounter = 0;
    const app = createAcpAgentApp({ name: 'mock-active-session' })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'active-session', version: '1.0.0' },
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, async () => {
        sessionCounter += 1;
        if (sessionCounter === 1) {
          return { sessionId: 'ses_active_task' };
        }
        markProbeSessionStarted();
        return await new Promise<never>(() => {});
      })
      .onRequest(methods.agent.session.close, async () => ({}))
      .onRequest(methods.agent.session.prompt, async () => {
        markPromptStarted();
        await promptGate;
        return { stopReason: 'end_turn' as const };
      });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: app }));

    try {
      const turnPromise = adapter.runTurn(
        { cwd: path.resolve('.'), prompt: 'keep running' },
        { onPermissionRequest: async () => 'allow' },
      );
      await promptStarted;

      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      await probeSessionStarted;
      controller.abort();

      const probeResult = await probePromise;
      expect(probeResult.installed).toBe(true);
      expect(probeResult.error).toMatch(/aborted/i);
      expect(adapter.isConnected()).toBe(true);

      releasePrompt();
      const turnResult = await turnPromise;
      expect(turnResult.stopReason).toBe('end_turn');
      expect(turnResult.sessionId).toBe('ses_active_task');
      expect(adapter.isConnected()).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it('keeps detected executable info and uses the short timeout TTL when a probe is aborted', async () => {
    const adapter = new AcpAdapter({
      id: 'node-hung-acp',
      name: 'Node Hung ACP',
      protocol: 'acp',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      enabled: true,
    });

    try {
      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      setTimeout(() => controller.abort(), 150);
      const result = await probePromise;
      expect(result.installed).toBe(true);
      expect(result.resolvedExecutable).toBeTruthy();
      expect(result.error).toMatch(/aborted/i);
      expect(adapter.getKnownInstallInfo()).toEqual({
        installed: true,
        resolvedExecutable: result.resolvedExecutable,
      });
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS - 1),
      ).toBe(true);
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS),
      ).toBe(false);
    } finally {
      await adapter.dispose();
    }
  });
});
