import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { HostAdapter } from '../src/server/adapters/host-adapter.js';
import { HostBridge } from '../src/server/adapters/host-bridge.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import {
  detectHostPlatform,
  normalizeHostHint,
  prefersWebPanelFallback,
  supportsAntigravityHostSubagent,
  type HostPlatform,
} from '../src/server/config/host-platform.js';
import { resolveDefaultDataDir, type ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import type { TaskManager } from '../src/server/tasks/manager.js';
import type { AgentConfig, CommanderSettings, DashboardState } from '../src/shared/types.js';

const FIXED_HOME = path.join(os.tmpdir(), 'ac-multi-host-home-fixture');
const PLAIN_MODULE_DIR = path.join(FIXED_HOME, 'dist', 'server');

function makeHostConfig(): AgentConfig {
  return {
    id: 'antigravity-subagent',
    name: 'Antigravity Subagent (Host)',
    protocol: 'host',
    command: 'host',
    args: [],
    enabled: true,
    builtin: true,
  };
}

function makeSettings(overrides: Partial<CommanderSettings> = {}): CommanderSettings {
  return {
    commanderEnabled: true,
    defaultPermission: 'workspace-write',
    enforceSettingsPermission: false,
    defaultAgentId: 'dsh',
    autoWorktree: false,
    defaultWaitMs: 120000,
    toolProfile: 'compact',
    agents: [],
    ...overrides,
  };
}

function makeMockConfigStore(settings: CommanderSettings): ConfigStore {
  return {
    dataDir: path.join(FIXED_HOME, 'data'),
    getSettings: () => settings,
  } as unknown as ConfigStore;
}

function responseText(result: unknown): string {
  const content = result && typeof result === 'object'
    ? (result as { content?: unknown }).content
    : undefined;
  const blocks = Array.isArray(content) ? content : [];
  return blocks
    .map((block) =>
      block && typeof block === 'object' && 'text' in block &&
      typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : '',
    )
    .join('\n');
}

async function connectServer(deps: Parameters<typeof createCommanderMcpServer>[0]): Promise<{
  server: McpServer;
  client: Client;
}> {
  const server = createCommanderMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client(
    { name: 'multi-host-test-client', version: '0.1.0' },
    { capabilities: {} },
  );
  await client.connect(clientTransport);
  return { server, client };
}

describe('host-platform helpers', () => {
  it('normalizes all supported host hint aliases', () => {
    expect(normalizeHostHint('antigravity')).toBe('antigravity');
    expect(normalizeHostHint(' AGY ')).toBe('antigravity');
    expect(normalizeHostHint('qoder')).toBe('qoder');
    expect(normalizeHostHint('qoder-cn')).toBe('qoder');
    expect(normalizeHostHint('QoderCN')).toBe('qoder');
    expect(normalizeHostHint('claude')).toBe('claude');
    expect(normalizeHostHint('claude-code')).toBe('claude');
    expect(normalizeHostHint('ClaudeCode')).toBe('claude');
    expect(normalizeHostHint('cc')).toBe('claude');
    expect(normalizeHostHint('codex')).toBe('codex');
    expect(normalizeHostHint('codex-cli')).toBe('codex');
    expect(normalizeHostHint('openai-codex')).toBe('codex');
    expect(normalizeHostHint('opencode')).toBe('opencode');
    expect(normalizeHostHint('open-code')).toBe('opencode');
    expect(normalizeHostHint('oc')).toBe('opencode');
    expect(normalizeHostHint('')).toBeUndefined();
    expect(normalizeHostHint(undefined)).toBeUndefined();
    expect(normalizeHostHint('unknown-host')).toBeUndefined();
    expect(normalizeHostHint('${AGENT_COMMANDER_HOST}')).toBeUndefined();
  });

  it('detects hosts from explicit hints, env hints, host env vars, and module paths', () => {
    expect(
      detectHostPlatform({
        hostHint: 'claude-code',
        env: { AGENT_COMMANDER_HOST: 'codex' },
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe('claude');
    expect(detectHostPlatform({ env: { AGENT_COMMANDER_HOST: 'open-code' } })).toBe('opencode');
    expect(
      detectHostPlatform({
        env: { AGENT_COMMANDER_HOST: '${AGENT_COMMANDER_HOST}', QODER_HOME: '/tmp/qoder' },
      }),
    ).toBe('qoder');

    expect(detectHostPlatform({ env: { QODER_CONFIG_DIR: '/q' } })).toBe('qoder');
    expect(detectHostPlatform({ env: { QODERCN_CONFIG_DIR: '/q' } })).toBe('qoder');
    expect(detectHostPlatform({ env: { QODER_HOME: '/q' } })).toBe('qoder');
    expect(detectHostPlatform({ env: { QODER_PLUGIN_ROOT: '/q' } })).toBe('qoder');
    expect(detectHostPlatform({ env: { QODER_PLUGIN_DATA: '/q' } })).toBe('qoder');
    expect(detectHostPlatform({ env: { CLAUDE_PLUGIN_ROOT: '/c' } })).toBe('claude');
    expect(detectHostPlatform({ env: { CLAUDE_PLUGIN_DATA: '/c' } })).toBe('claude');
    expect(detectHostPlatform({ env: { CLAUDE_CONFIG_DIR: '/c' } })).toBe('claude');
    expect(detectHostPlatform({ env: { CODEX_PLUGIN_ROOT: '/x' } })).toBe('codex');
    expect(detectHostPlatform({ env: { CODEX_HOME: '/x' } })).toBe('codex');
    expect(detectHostPlatform({ env: { OPENCODE_CONFIG_DIR: '/o' } })).toBe('opencode');

    expect(
      detectHostPlatform({
        env: {},
        moduleDir: path.join(FIXED_HOME, '.qoder-cn', 'plugins', 'cache', 'local', 'ac', '1.0', 'dist'),
      }),
    ).toBe('qoder');
    expect(
      detectHostPlatform({
        env: {},
        moduleDir: path.join(FIXED_HOME, '.claude', 'plugins', 'cache', 'ac', 'dist'),
      }),
    ).toBe('claude');
    expect(
      detectHostPlatform({
        env: {},
        moduleDir: path.join(FIXED_HOME, '.codex', 'plugins', 'cache', 'ac', 'dist'),
      }),
    ).toBe('codex');
    expect(
      detectHostPlatform({
        env: {},
        moduleDir: path.join(FIXED_HOME, '.config', 'opencode', 'plugins', 'ac', 'dist'),
      }),
    ).toBe('opencode');
    expect(detectHostPlatform({ env: {}, moduleDir: PLAIN_MODULE_DIR })).toBe('antigravity');
  });

  it('prefers host plugin install paths and runtime env vars over unrelated global env vars', () => {
    const noisyGlobalEnv = {
      CODEX_HOME: 'D:\\CodexHome',
      CLAUDE_CONFIG_DIR: 'D:\\ClaudeConfig',
      QODER_HOME: 'D:\\QoderHome',
      OPENCODE_CONFIG_DIR: 'D:\\OpenCodeConfig',
    };

    expect(
      detectHostPlatform({
        env: noisyGlobalEnv,
        moduleDir: path.join(FIXED_HOME, '.gemini', 'config', 'plugins', 'agent-commander', 'dist', 'server'),
      }),
    ).toBe('antigravity');
    expect(
      detectHostPlatform({
        env: { ...noisyGlobalEnv, ANTIGRAVITY_APP_DATA_DIR: path.join(FIXED_HOME, '.gemini', 'antigravity') },
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe('antigravity');
    expect(
      detectHostPlatform({
        env: noisyGlobalEnv,
        moduleDir: path.join(FIXED_HOME, '.qoder-cn', 'plugins', 'cache', 'local', 'ac', '1.0', 'dist'),
      }),
    ).toBe('qoder');
    expect(
      detectHostPlatform({
        env: noisyGlobalEnv,
        moduleDir: path.join(FIXED_HOME, '.claude', 'plugins', 'ac', 'dist'),
      }),
    ).toBe('claude');
    expect(
      detectHostPlatform({
        env: noisyGlobalEnv,
        moduleDir: path.join(FIXED_HOME, '.codex', 'plugins', 'ac', 'dist'),
      }),
    ).toBe('codex');
    expect(
      detectHostPlatform({
        env: noisyGlobalEnv,
        moduleDir: path.join(FIXED_HOME, '.config', 'opencode', 'plugins', 'ac', 'dist'),
      }),
    ).toBe('opencode');

    const antigravityMcpConfig = JSON.parse(
      readFileSync(path.resolve('plugin/mcp_config.json'), 'utf8'),
    ) as { mcpServers?: { commander?: { args?: string[] } } };
    expect(antigravityMcpConfig.mcpServers?.commander?.args).toContain('--host=antigravity');
  });

  it('ignores unexpanded ${VAR} templates when detecting hosts', () => {
    expect(
      detectHostPlatform({
        env: {
          QODER_CONFIG_DIR: '${QODER_CONFIG_DIR}',
          CLAUDE_PLUGIN_ROOT: '${CLAUDE_PLUGIN_ROOT}',
          CODEX_HOME: '${CODEX_HOME}',
          OPENCODE_CONFIG_DIR: '${OPENCODE_CONFIG_DIR}',
        },
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe('antigravity');
  });

  it('reports antigravity subagent support and Web UI fallback preferences', () => {
    expect(supportsAntigravityHostSubagent('antigravity')).toBe(true);
    expect(supportsAntigravityHostSubagent('qoder')).toBe(false);
    expect(supportsAntigravityHostSubagent('claude')).toBe(false);
    expect(supportsAntigravityHostSubagent('codex')).toBe(false);
    expect(supportsAntigravityHostSubagent('opencode')).toBe(false);

    for (const host of ['claude', 'codex', 'opencode'] as HostPlatform[]) {
      expect(prefersWebPanelFallback(host, {})).toBe(true);
      expect(prefersWebPanelFallback(host, { AGENT_COMMANDER_WEB_UI: '0' })).toBe(false);
      expect(prefersWebPanelFallback(host, { AGENT_COMMANDER_WEB_UI: 'false' })).toBe(false);
    }
    for (const host of ['antigravity', 'qoder'] as HostPlatform[]) {
      expect(prefersWebPanelFallback(host, {})).toBe(false);
      expect(prefersWebPanelFallback(host, { AGENT_COMMANDER_WEB_UI: '1' })).toBe(true);
      expect(prefersWebPanelFallback(host, { AGENT_COMMANDER_WEB_UI: 'true' })).toBe(true);
    }
  });
});

describe('resolveDefaultDataDir for multi-host platforms', () => {
  it('resolves Claude Code, Codex, and OpenCode default data dirs', () => {
    const claudeConfigDir = path.join(os.tmpdir(), 'ac-claude-config');
    expect(
      resolveDefaultDataDir({
        hostHint: 'claude',
        env: { CLAUDE_CONFIG_DIR: claudeConfigDir },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(claudeConfigDir, 'plugins', 'data', 'agent-commander'));
    expect(
      resolveDefaultDataDir({
        env: { CLAUDE_PLUGIN_ROOT: path.join(FIXED_HOME, '.claude', 'plugins', 'x') },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(FIXED_HOME, '.claude', 'plugins', 'data', 'agent-commander'));

    const claudePluginData = path.join(os.tmpdir(), 'ac-claude-plugin-data');
    expect(
      resolveDefaultDataDir({
        env: { CLAUDE_PLUGIN_DATA: claudePluginData },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.resolve(claudePluginData));
    expect(
      resolveDefaultDataDir({
        hostHint: 'claude',
        env: { CLAUDE_PLUGIN_DATA: '${CLAUDE_PLUGIN_DATA}' },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(FIXED_HOME, '.claude', 'plugins', 'data', 'agent-commander'));

    const codexHome = path.join(os.tmpdir(), 'ac-codex-home');
    expect(
      resolveDefaultDataDir({
        hostHint: 'codex',
        env: { CODEX_HOME: codexHome },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(codexHome, 'plugins', 'data', 'agent-commander'));
    expect(
      resolveDefaultDataDir({
        hostHint: 'codex',
        env: {},
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(FIXED_HOME, '.codex', 'plugins', 'data', 'agent-commander'));

    const openCodeConfigDir = path.join(os.tmpdir(), 'ac-opencode-config');
    expect(
      resolveDefaultDataDir({
        hostHint: 'opencode',
        env: { OPENCODE_CONFIG_DIR: openCodeConfigDir },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(openCodeConfigDir, 'plugin-data', 'agent-commander'));
    const xdgConfigHome = path.join(os.tmpdir(), 'ac-xdg-config');
    expect(
      resolveDefaultDataDir({
        hostHint: 'opencode',
        env: { XDG_CONFIG_HOME: xdgConfigHome },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(xdgConfigHome, 'opencode', 'plugin-data', 'agent-commander'));
    expect(
      resolveDefaultDataDir({
        hostHint: 'opencode',
        env: {},
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(FIXED_HOME, '.config', 'opencode', 'plugin-data', 'agent-commander'));
  });

  it('keeps Qoder and Antigravity default data dirs unchanged', () => {
    const qoderHome = path.join(os.tmpdir(), 'ac-qoder-home');
    expect(
      resolveDefaultDataDir({
        env: { QODER_HOME: qoderHome },
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(qoderHome, 'plugins', 'data', 'agent-commander'));
    expect(
      resolveDefaultDataDir({
        hostHint: 'qoder',
        env: {},
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(FIXED_HOME, '.qoder', 'plugins', 'data', 'agent-commander'));
    expect(
      resolveDefaultDataDir({
        hostHint: 'antigravity',
        env: {},
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(FIXED_HOME, '.gemini', 'config', 'plugin-data', 'agent-commander'));
    expect(
      resolveDefaultDataDir({
        env: {},
        homeDir: FIXED_HOME,
        moduleDir: PLAIN_MODULE_DIR,
      }),
    ).toBe(path.join(FIXED_HOME, '.gemini', 'config', 'plugin-data', 'agent-commander'));
  });
});

describe('antigravity-subagent visibility across hosts', () => {
  it('reports antigravity-subagent unavailable on non-Antigravity HostAdapter instances', async () => {
    for (const host of ['claude', 'codex', 'opencode', 'qoder'] as HostPlatform[]) {
      const adapter = new HostAdapter(makeHostConfig(), new HostBridge(), host);
      expect(adapter.isConnected(), host).toBe(false);
      const probe = await adapter.probe();
      expect(probe.installed, host).toBe(false);
      expect(probe.connected, host).toBe(false);
      expect(probe.models, host).toEqual([]);
      expect(probe.reasoningOptions, host).toEqual([]);
      expect(probe.error, host).toBe(
        'antigravity-subagent is only available inside the Antigravity host.',
      );
      expect(typeof probe.probedAt, host).toBe('number');
    }

    const antigravityAdapter = new HostAdapter(makeHostConfig(), new HostBridge(), 'antigravity');
    expect(antigravityAdapter.isConnected()).toBe(true);
    const probe = await antigravityAdapter.probe();
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.error).toBeUndefined();
  });

  it('passes hostPlatform from AdapterRegistry to the default HostAdapter factory', async () => {
    const hostConfig = makeHostConfig();
    const claudeRegistry = new AdapterRegistry(
      makeMockConfigStore(makeSettings({ agents: [hostConfig], defaultAgentId: hostConfig.id })),
      undefined,
      { hostPlatform: 'claude' },
    );
    try {
      const infos = await claudeRegistry.listRuntimeInfo();
      const hostInfo = infos.find((info) => info.id === 'antigravity-subagent');
      expect(hostInfo?.installed).toBe(false);
      expect(hostInfo?.connected).toBe(false);
      expect(hostInfo?.probeError).toBe(
        'antigravity-subagent is only available inside the Antigravity host.',
      );
    } finally {
      await claudeRegistry.dispose();
    }

    const antigravityRegistry = new AdapterRegistry(
      makeMockConfigStore(makeSettings({ agents: [hostConfig], defaultAgentId: hostConfig.id })),
    );
    try {
      const infos = await antigravityRegistry.listRuntimeInfo();
      const hostInfo = infos.find((info) => info.id === 'antigravity-subagent');
      expect(hostInfo?.installed).toBe(true);
      expect(hostInfo?.connected).toBe(true);
    } finally {
      await antigravityRegistry.dispose();
    }
  });

  it('hides antigravity-subagent from default list_agents on Claude/Codex/OpenCode', async () => {
    const hostConfig = makeHostConfig();
    for (const host of ['claude', 'codex', 'opencode'] as HostPlatform[]) {
      const settings = makeSettings({
        agents: [hostConfig],
        defaultAgentId: hostConfig.id,
      });
      const configStore = makeMockConfigStore(settings);
      const registry = new AdapterRegistry(configStore, undefined, { hostPlatform: host });
      const state: DashboardState = {
        settings,
        agents: [],
        tasks: [],
        pendingApprovals: [],
        serverTime: 0,
      };
      const taskManager = {
        getDashboardState: async () => state,
        listTasks: () => [],
        listPendingApprovals: () => [],
      } as unknown as TaskManager;
      const { server, client } = await connectServer({
        configStore,
        registry,
        taskManager,
        hostPlatform: host,
      });
      try {
        const result = await client.callTool({ name: 'list_agents', arguments: {} });
        expect(result.isError).not.toBe(true);
        const structured = result.structuredContent as {
          agents?: Array<{ id: string }>;
        };
        expect(structured.agents?.some((agent) => agent.id === 'antigravity-subagent')).toBe(false);
        expect(responseText(result)).not.toContain('- antigravity-subagent');
      } finally {
        await client.close().catch(() => undefined);
        await server.close().catch(() => undefined);
        await registry.dispose().catch(() => undefined);
      }
    }
  });
});

describe('host-aware MCP tool descriptions', () => {
  async function listToolDescriptions(
    hostPlatform: HostPlatform,
    toolProfile: 'compact' | 'full' = 'compact',
  ): Promise<Map<string, string>> {
    const settings = makeSettings({ toolProfile });
    const configStore = makeMockConfigStore(settings);
    const registry = {
      listRuntimeInfo: async () => [],
      syncFromConfig: async () => undefined,
    } as unknown as AdapterRegistry;
    const state: DashboardState = {
      settings,
      agents: [],
      tasks: [],
      pendingApprovals: [],
      serverTime: 0,
    };
    const taskManager = {
      getDashboardState: async () => state,
      listTasks: () => [],
      listPendingApprovals: () => [],
    } as unknown as TaskManager;
    const { server, client } = await connectServer({
      configStore,
      registry,
      taskManager,
      hostPlatform,
    });
    try {
      const { tools } = await client.listTools();
      return new Map(tools.map((tool) => [tool.name, tool.description ?? '']));
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  }

  it('omits Antigravity host subagent hints on Claude, Codex, and OpenCode', async () => {
    for (const host of ['claude', 'codex', 'opencode'] as HostPlatform[]) {
      const descriptions = await listToolDescriptions(host);
      for (const toolName of ['list_agents', 'dispatch_task', 'manage_task', 'dispatch_workflow']) {
        expect(descriptions.has(toolName), `${host}:${toolName}`).toBe(true);
        const description = descriptions.get(toolName) ?? '';
        expect(description, `${host}:${toolName}`).not.toContain('antigravity-subagent');
        expect(description, `${host}:${toolName}`).not.toContain('invoke_subagent');
        expect(description, `${host}:${toolName}`).not.toContain('complete_host');
      }
    }
  });

  it('keeps Antigravity host subagent hints on the Antigravity host', async () => {
    const descriptions = await listToolDescriptions('antigravity');
    expect(descriptions.get('list_agents')).toContain('antigravity-subagent');
    expect(descriptions.get('dispatch_task')).toContain('invoke_subagent');
    expect(descriptions.get('manage_task')).toContain('complete_host');
    expect(descriptions.get('dispatch_workflow')).toContain('Pending host handoffs');
  });

  it('also omits Antigravity hints from full-profile complete_host_task on non-Antigravity hosts', async () => {
    for (const host of ['claude', 'codex', 'opencode'] as HostPlatform[]) {
      const descriptions = await listToolDescriptions(host, 'full');
      const description = descriptions.get('complete_host_task') ?? '';
      expect(descriptions.has('complete_host_task'), host).toBe(true);
      expect(description, host).not.toContain('antigravity-subagent');
      expect(description, host).not.toContain('invoke_subagent');
    }
  });
});
