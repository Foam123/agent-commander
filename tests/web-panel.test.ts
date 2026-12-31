import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import type { HostPlatform } from '../src/server/config/host-platform.js';
import { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import {
  AppToolNotFoundError,
  AppToolRegistry,
  WebPanelServer,
  type WebPanelServerOptions,
} from '../src/server/mcp/web-panel.js';
import type { TaskManager } from '../src/server/tasks/manager.js';
import type { CommanderSettings, DashboardState } from '../src/shared/types.js';

interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

function httpCall(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResult> {
  return new Promise<HttpResult>((resolve, reject) => {
    const target = new URL(url);
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function jsonBody(result: HttpResult): Record<string, unknown> {
  return JSON.parse(result.text) as Record<string, unknown>;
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
    { name: 'web-panel-test-client', version: '0.1.0' },
    { capabilities: {} },
  );
  await client.connect(clientTransport);
  return { server, client };
}

const PANEL_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>Agent Commander</title></head><body><div id="app"></div></body></html>';

describe('WebPanelServer HTTP endpoints', () => {
  const panels: WebPanelServer[] = [];

  afterEach(async () => {
    while (panels.length > 0) {
      await panels.pop()?.close();
    }
  });

  function createPanel(overrides: Partial<WebPanelServerOptions> = {}): WebPanelServer {
    const panel = new WebPanelServer({
      getPanelHtml: async () => PANEL_HTML,
      invokeAppTool: async (name, args) => ({
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { name, args },
      }),
      hostPlatform: 'claude',
      openBrowser: false,
      ...overrides,
    });
    panels.push(panel);
    return panel;
  }

  it('lazily binds to 127.0.0.1:0 with a 32-byte hex token and exposes tab URLs', async () => {
    const panel = createPanel();
    const secondPanel = createPanel();
    expect(panel.token).toMatch(/^[0-9a-f]{64}$/);
    expect(panel.token).not.toBe(secondPanel.token);
    expect(() => panel.getPanelUrl()).toThrow(/not been started/i);

    await panel.ensureStarted();
    const base = panel.getPanelUrl();
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/);
    expect(panel.getPanelUrl('agents')).toBe(`${base}&tab=agents`);
    expect(panel.getPanelUrl('usage')).toBe(`${base}&tab=usage`);
    expect(panel.getPanelUrl('workers')).toBe(`${base}&tab=workers`);
    expect(panel.getPanelUrl('bogus')).toBe(base);

    const opened = await panel.openPanel('usage');
    expect(opened.url).toBe(panel.getPanelUrl('usage'));
    expect(opened.port).toBe(Number(new URL(base).port));
    expect(opened.browserOpened).toBe(false);

    await panel.close();
    await panel.close();
  });

  it('serves injected HTML only with a valid token', async () => {
    const panel = createPanel();
    await panel.ensureStarted();
    const base = panel.getPanelUrl('agents');

    const missingToken = await httpCall(base.split('&')[0]!.replace(/\?token=.*$/, ''));
    expect(missingToken.status).toBe(403);
    expect(missingToken.headers['content-type']).toContain('text/plain');

    const wrongToken = await httpCall(`http://127.0.0.1:${new URL(base).port}/?token=deadbeef`);
    expect(wrongToken.status).toBe(403);

    const ok = await httpCall(base);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toContain('text/html');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.text).toContain(
      `<script>window.__AC_WEB_BRIDGE__=${JSON.stringify({
        token: panel.token,
        hostPlatform: 'claude',
        initialTab: 'agents',
      })};</script>`,
    );
    expect(ok.text.indexOf('window.__AC_WEB_BRIDGE__')).toBeLessThan(ok.text.indexOf('</head>'));

    const noTab = await httpCall(panel.getPanelUrl());
    expect(noTab.status).toBe(200);
    expect(noTab.text).toContain(
      `<script>window.__AC_WEB_BRIDGE__=${JSON.stringify({
        token: panel.token,
        hostPlatform: 'claude',
      })};</script>`,
    );
  });

  it('rejects non-loopback Host headers to prevent DNS rebinding', async () => {
    const invoked: string[] = [];
    const panel = createPanel({
      invokeAppTool: async (name) => {
        invoked.push(name);
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { name } };
      },
    });
    await panel.ensureStarted();
    const base = panel.getPanelUrl();
    const port = new URL(base).port;
    const apiUrl = `http://127.0.0.1:${port}/api/tool`;
    const validHeaders = { 'Content-Type': 'application/json', 'X-AC-Token': panel.token };

    const evilGet = await httpCall(base, { headers: { Host: `evil.example:${port}` } });
    expect(evilGet.status).toBe(403);
    expect(evilGet.text).toBe('Forbidden: invalid host');
    expect(evilGet.headers['x-content-type-options']).toBe('nosniff');

    const evilPost = await httpCall(apiUrl, {
      method: 'POST',
      headers: { ...validHeaders, Host: `evil.example:${port}` },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(evilPost.status).toBe(403);
    expect(jsonBody(evilPost)).toEqual({ error: 'Forbidden: invalid host' });
    expect(invoked).toEqual([]);

    for (const host of [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `LOCALHOST:${port}`,
      `[::1]:${port}`,
    ]) {
      const res = await httpCall(base, { headers: { Host: host } });
      expect(res.status, host).toBe(200);
    }

    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      const res = await httpCall(apiUrl, {
        method: 'POST',
        headers: { ...validHeaders, Host: host },
        body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
      });
      expect(res.status, host).toBe(200);
    }
    expect(invoked).toHaveLength(3);
  });

  it('accepts IPv6 loopback Origin on POST /api/tool', async () => {
    const panel = createPanel();
    await panel.ensureStarted();
    const port = new URL(panel.getPanelUrl()).port;
    const apiUrl = `http://127.0.0.1:${port}/api/tool`;
    const headers = {
      'Content-Type': 'application/json',
      'X-AC-Token': panel.token,
    };

    const ipv6Origin = await httpCall(apiUrl, {
      method: 'POST',
      headers: { ...headers, Origin: `http://[::1]:${port}` },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(ipv6Origin.status).toBe(200);

    const badIpv6Origin = await httpCall(apiUrl, {
      method: 'POST',
      headers: { ...headers, Origin: `http://[::1]:${Number(port) + 1}` },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(badIpv6Origin.status).toBe(403);
    expect(jsonBody(badIpv6Origin).error).toMatch(/origin/i);
  });

  it('adds defensive security response headers to HTML, JSON, and text responses', async () => {
    const panel = createPanel();
    await panel.ensureStarted();
    const base = panel.getPanelUrl();
    const port = new URL(base).port;

    const html = await httpCall(base);
    expect(html.status).toBe(200);
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    expect(html.headers['referrer-policy']).toBe('no-referrer');
    expect(html.headers['x-frame-options']).toBe('DENY');

    const forbidden = await httpCall(`http://127.0.0.1:${port}/?token=wrong`);
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers['x-content-type-options']).toBe('nosniff');

    const api = await httpCall(`http://127.0.0.1:${port}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AC-Token': panel.token },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(api.status).toBe(200);
    expect(api.headers['x-content-type-options']).toBe('nosniff');
  });

  it('enforces token, Origin, app_* allowlist, route, and method checks on POST /api/tool', async () => {
    const invoked: Array<{ name: string; args: Record<string, unknown> }> = [];
    const panel = createPanel({
      invokeAppTool: async (name, args) => {
        invoked.push({ name, args });
        if (name === 'app_unknown') throw new AppToolNotFoundError(name);
        if (name === 'app_explode') throw new Error('boom');
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { name, args } };
      },
    });
    await panel.ensureStarted();
    const base = panel.getPanelUrl();
    const port = new URL(base).port;
    const apiUrl = `http://127.0.0.1:${port}/api/tool`;
    const validHeaders = { 'Content-Type': 'application/json', 'X-AC-Token': panel.token };

    const noToken = await httpCall(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(noToken.status).toBe(403);
    expect(noToken.headers['content-type']).toContain('application/json');
    expect(jsonBody(noToken).error).toBeTruthy();

    const wrongToken = await httpCall(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AC-Token': 'wrong' },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(wrongToken.status).toBe(403);

    const badOrigin = await httpCall(apiUrl, {
      method: 'POST',
      headers: { ...validHeaders, Origin: 'http://evil.example' },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(badOrigin.status).toBe(403);
    expect(jsonBody(badOrigin).error).toMatch(/origin/i);

    const goodOrigin = await httpCall(apiUrl, {
      method: 'POST',
      headers: { ...validHeaders, Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ name: 'app_get_state', arguments: { includeUsage: true } }),
    });
    expect(goodOrigin.status).toBe(200);
    expect(jsonBody(goodOrigin).structuredContent).toEqual({
      name: 'app_get_state',
      args: { includeUsage: true },
    });

    const localhostOrigin = await httpCall(apiUrl, {
      method: 'POST',
      headers: { ...validHeaders, Origin: `http://localhost:${port}` },
      body: JSON.stringify({ name: 'app_update_settings', arguments: { autoWorktree: false } }),
    });
    expect(localhostOrigin.status).toBe(200);

    const nonAppTool = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ name: 'list_agents', arguments: {} }),
    });
    expect(nonAppTool.status).toBe(403);
    expect(jsonBody(nonAppTool).error).toBeTruthy();

    const missingName = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ arguments: {} }),
    });
    expect(missingName.status).toBe(403);

    const invalidJson = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: '{not-json',
    });
    expect(invalidJson.status).toBe(400);
    expect(jsonBody(invalidJson).error).toBeTruthy();

    const unknownTool = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ name: 'app_unknown', arguments: {} }),
    });
    expect(unknownTool.status).toBe(404);

    const unexpectedError = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ name: 'app_explode', arguments: {} }),
    });
    expect(unexpectedError.status).toBe(500);
    expect(jsonBody(unexpectedError).error).toBe('boom');

    const omittedArgs = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ name: 'app_get_workflows' }),
    });
    expect(omittedArgs.status).toBe(200);
    expect(invoked.at(-1)).toEqual({ name: 'app_get_workflows', args: {} });

    const oversized = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({
        name: 'app_get_state',
        arguments: { padding: 'x'.repeat(2 * 1024 * 1024 + 16) },
      }),
    });
    expect(oversized.status).toBe(413);

    const getTool = await httpCall(apiUrl);
    expect(getTool.status).toBe(405);
    const postPanel = await httpCall(panel.getPanelUrl(), {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    expect(postPanel.status).toBe(405);
    const notFound = await httpCall(`http://127.0.0.1:${port}/nope`);
    expect(notFound.status).toBe(404);
  });
});

describe('MCP Web Panel integration', () => {
  const cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanup.length > 0) {
      await cleanup.pop()?.();
    }
  });

  function makeFakeTaskManager(
    store: ConfigStore,
    onGetState?: (options: Record<string, unknown>) => void,
  ): TaskManager {
    const getState = async (options?: Record<string, unknown>): Promise<DashboardState> => {
      if (options) onGetState?.(options);
      return {
        settings: store.getSettings(),
        agents: [],
        tasks: [],
        pendingApprovals: [],
        serverTime: Date.now(),
      };
    };
    return {
      getDashboardState: getState,
      getDashboardStateOrUnchanged: getState,
      listTasks: () => [],
      listPendingApprovals: () => [],
      getAgentQuotaStatus: () => undefined,
    } as unknown as TaskManager;
  }

  it('invokes app_get_state and app_update_settings through POST /api/tool with Zod validation', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ac-web-panel-'));
    cleanup.push(async () => {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    });
    const store = new ConfigStore(dataDir);
    await store.load();
    const stateOptions: Array<Record<string, unknown>> = [];
    const taskManager = makeFakeTaskManager(store, (options) => stateOptions.push(options));
    const syncSpy = vi.fn(async () => undefined);
    const registry = {
      listRuntimeInfo: async () => [],
      syncFromConfig: syncSpy,
    } as unknown as AdapterRegistry;
    const appToolRegistry = new AppToolRegistry();

    const { server, client } = await connectServer({
      configStore: store,
      registry,
      taskManager,
      hostPlatform: 'claude',
      openBrowser: false,
      appToolRegistry,
    });
    cleanup.push(async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    });

    expect(appToolRegistry.names()).toEqual(
      expect.arrayContaining([
        'app_get_state',
        'app_update_settings',
        'app_save_agent',
        'app_delete_agent',
        'app_refresh_agents',
        'app_resolve_approval',
        'app_cancel_task',
        'app_merge_task',
        'app_discard_task',
        'app_delete_task',
        'app_clear_task_history',
        'app_get_task_detail',
        'app_get_task_diff',
        'app_save_agent_quota',
        'app_delete_agent_quota',
        'app_reset_usage_ledger',
        'app_export_usage_ledger',
        'app_manage_worktree',
        'app_get_workflows',
        'app_manage_workflow',
        'app_merge_workflow',
        'app_delete_workflow',
        'app_clear_workflow_history',
        'app_resolve_approvals_batch',
        'app_update_scheduling',
        'app_commander_settings',
      ]),
    );

    const panelResult = await client.callTool({
      name: 'open_commander_panel',
      arguments: { tab: 'agents' },
    });
    expect(panelResult.isError).not.toBe(true);
    const panelStructured = panelResult.structuredContent as Record<string, unknown>;
    const panelUrl = panelStructured.panelUrl;
    expect(typeof panelUrl).toBe('string');
    expect(panelUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}&tab=agents$/);
    expect(panelStructured.hostPlatform).toBe('claude');
    expect(panelStructured.initialTab).toBe('agents');
    expect(panelStructured.settings).toBeTruthy();
    expect(responseText(panelResult)).toContain(`Web Control Panel: ${String(panelUrl)}`);

    const parsedUrl = new URL(String(panelUrl));
    const token = parsedUrl.searchParams.get('token') ?? '';
    const page = await httpCall(String(panelUrl));
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.text).toContain('window.__AC_WEB_BRIDGE__=');
    expect(page.text).toContain(`"token":"${token}"`);
    expect(page.text).toContain('"hostPlatform":"claude"');
    expect(page.text).toContain('"initialTab":"agents"');

    const apiUrl = `${parsedUrl.origin}/api/tool`;
    const headers = {
      'Content-Type': 'application/json',
      'X-AC-Token': token,
      Origin: parsedUrl.origin,
    };

    const getState = await httpCall(apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'app_get_state',
        arguments: { usageRange: '7d', includeUsage: false },
      }),
    });
    expect(getState.status).toBe(200);
    const getStateBody = jsonBody(getState);
    const getStateStructured = getStateBody.structuredContent as Record<string, unknown>;
    expect(getStateStructured.settings).toBeTruthy();
    expect(stateOptions.at(-1)).toMatchObject({
      usageRange: '7d',
      includeUsage: false,
      backgroundProbe: true,
    });

    const updateSettings = await httpCall(apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'app_update_settings',
        arguments: { defaultPermission: 'read-only', autoWorktree: false },
      }),
    });
    expect(updateSettings.status).toBe(200);
    expect(store.getSettings().defaultPermission).toBe('read-only');
    expect(store.getSettings().autoWorktree).toBe(false);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    const updateBody = jsonBody(updateSettings);
    expect(updateBody.structuredContent).toBeTruthy();

    const invalidSettings = await httpCall(apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'app_update_settings',
        arguments: { defaultPermission: 'not-a-permission' },
      }),
    });
    expect(invalidSettings.status).toBe(400);
    expect(jsonBody(invalidSettings).error).toBeTruthy();
    expect(store.getSettings().defaultPermission).toBe('read-only');

    const nonAppName = await httpCall(apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'dispatch_task', arguments: {} }),
    });
    expect(nonAppName.status).toBe(403);
  });

  it('returns panelUrl and hostPlatform from open_commander_panel on Web fallback hosts', async () => {
    for (const hostPlatform of ['claude', 'codex', 'opencode'] as HostPlatform[]) {
      const settings = makeSettings();
      const configStore = {
        getSettings: () => settings,
      } as unknown as ConfigStore;
      const registry = {
        listRuntimeInfo: async () => [],
        syncFromConfig: async () => undefined,
      } as unknown as AdapterRegistry;
      const state: DashboardState = {
        settings,
        agents: [],
        tasks: [],
        pendingApprovals: [],
        serverTime: Date.now(),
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
        openBrowser: false,
      });
      try {
        const result = await client.callTool({
          name: 'open_commander_panel',
          arguments: { tab: 'usage' },
        });
        expect(result.isError).not.toBe(true);
        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured.hostPlatform).toBe(hostPlatform);
        expect(structured.initialTab).toBe('usage');
        expect(structured.panelUrl).toMatch(
          /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}&tab=usage$/,
        );
        expect(responseText(result)).toContain(
          `Web Control Panel: ${String(structured.panelUrl)}`,
        );
      } finally {
        await client.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    }
  });

  it('preserves Antigravity/Qoder panel behavior and honors enableWebPanel overrides', async () => {
    for (const hostPlatform of ['antigravity', 'qoder'] as HostPlatform[]) {
      const settings = makeSettings();
      const configStore = {
        getSettings: () => settings,
      } as unknown as ConfigStore;
      const registry = {
        listRuntimeInfo: async () => [],
        syncFromConfig: async () => undefined,
      } as unknown as AdapterRegistry;
      const state: DashboardState = {
        settings,
        agents: [],
        tasks: [],
        pendingApprovals: [],
        serverTime: Date.now(),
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
        openBrowser: false,
      });
      try {
        const result = await client.callTool({ name: 'open_commander_panel', arguments: {} });
        expect(result.isError).not.toBe(true);
        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured.initialTab).toBe('workers');
        expect(structured.panelUrl).toBeUndefined();
        expect(structured.hostPlatform).toBeUndefined();
        expect(responseText(result)).not.toContain('Web Control Panel');
      } finally {
        await client.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    }

    const settings = makeSettings();
    const configStore = { getSettings: () => settings } as unknown as ConfigStore;
    const registry = {
      listRuntimeInfo: async () => [],
      syncFromConfig: async () => undefined,
    } as unknown as AdapterRegistry;
    const state: DashboardState = {
      settings,
      agents: [],
      tasks: [],
      pendingApprovals: [],
      serverTime: Date.now(),
    };
    const taskManager = {
      getDashboardState: async () => state,
      listTasks: () => [],
      listPendingApprovals: () => [],
    } as unknown as TaskManager;

    const disabled = await connectServer({
      configStore,
      registry,
      taskManager,
      hostPlatform: 'claude',
      enableWebPanel: false,
    });
    try {
      const result = await disabled.client.callTool({
        name: 'open_commander_panel',
        arguments: {},
      });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.panelUrl).toBeUndefined();
    } finally {
      await disabled.client.close().catch(() => undefined);
      await disabled.server.close().catch(() => undefined);
    }

    const forced = await connectServer({
      configStore,
      registry,
      taskManager,
      hostPlatform: 'antigravity',
      enableWebPanel: true,
      openBrowser: false,
    });
    try {
      const result = await forced.client.callTool({
        name: 'open_commander_panel',
        arguments: {},
      });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.panelUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
      expect(structured.hostPlatform).toBe('antigravity');
    } finally {
      await forced.client.close().catch(() => undefined);
      await forced.server.close().catch(() => undefined);
    }
  });
});
