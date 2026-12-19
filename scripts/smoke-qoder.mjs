#!/usr/bin/env node
/**
 * Qoder protocol smoke test.
 *
 * Launches the packaged MCP server over stdio exactly the way Qoder does
 * (`node <plugin>/dist/server/index.mjs --host=qoder --data-dir=<temp>`), then
 * verifies the MCP Apps surface Qoder depends on: panel tool metadata, the settings
 * entrypoint, the UI resource payload, and the dashboard tool calls.
 *
 * Requires `npm run build && npm run build:qoder` first.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(rootDir, 'dist', 'qoder-plugin', 'dist', 'server', 'index.mjs');

const PANEL_URI = 'ui://agent-commander/panel.html';
const UI_MIME_TYPE = 'text/html;profile=mcp-app';
const PROTOCOL_VERSION = '2025-06-18';
const REQUEST_TIMEOUT_MS = 90_000;

const MODEL_TOOLS = [
  'list_agents',
  'dispatch_task',
  'wait_task',
  'get_task_status',
  'cancel_task',
  'complete_host_task',
  'resolve_approval',
  'inspect_task_diff',
  'merge_task',
  'discard_task',
  'open_commander_panel',
];

function log(message) {
  console.log(`[smoke:qoder] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function assertTrue(condition, label, detail) {
  if (!condition) {
    fail(`${label}${detail ? ` (${detail})` : ''}`);
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    fail(`${label}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
  }
}

function assertJsonEqual(actual, expected, label) {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    fail(`${label}: expected ${expectedJson}, received ${actualJson}`);
  }
}

class StdioRpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.exitError = undefined;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.handleStdout(chunk));
    // A dead child turns writes into EPIPE; swallow it so shutdown stays quiet.
    child.stdin.on('error', () => undefined);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-20_000);
    });
    child.on('error', (error) => this.failAll(error));
    child.on('exit', (code, signal) => {
      this.failAll(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})`));
    });
  }

  failAll(error) {
    this.exitError ??= error;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  handleStdout(chunk) {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');
      if (line) {
        this.handleLine(line);
      }
    }
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // Anything that is not JSON-RPC on stdout is not protocol traffic.
      return;
    }
    if (!message || typeof message !== 'object') {
      return;
    }

    if (typeof message.method === 'string' && message.id !== undefined) {
      // Server-initiated request: answer so the server never waits on us.
      this.send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Unsupported client method: ${message.method}` },
      });
      return;
    }

    if (message.id === undefined) {
      return;
    }

    const entry = this.pending.get(message.id);
    if (!entry) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(`${entry.method} failed: ${message.error.message} (code ${message.error.code})`));
    } else {
      entry.resolve(message.result);
    }
  }

  send(payload) {
    if (this.exitError) {
      throw this.exitError;
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    child.stdin.end();
  } catch {
    // stdin may already be closed
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }, 3_000);
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 6_000))]);
  clearTimeout(killTimer);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

async function main() {
  if (!existsSync(serverPath)) {
    fail(
      `Packaged server not found: ${serverPath}\n` +
        'Run `npm run build` and `npm run build:qoder` first.',
    );
  }

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ac-qoder-smoke-'));
  let child;
  let client;

  try {
    log(`Launching ${path.relative(rootDir, serverPath)} --host=qoder --data-dir=${dataDir}`);
    child = spawn(process.execPath, [serverPath, '--host=qoder', `--data-dir=${dataDir}`], {
      cwd: rootDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, NODE_USE_ENV_PROXY: '0' },
    });
    client = new StdioRpcClient(child);

    const initialize = await client.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: [UI_MIME_TYPE] },
        },
      },
      clientInfo: { name: 'agent-commander-qoder-smoke', version: '0.1.0' },
    });
    assertTrue(typeof initialize?.protocolVersion === 'string', 'initialize returns a protocolVersion');
    assertEqual(initialize?.serverInfo?.name, 'agent-commander', 'initialize serverInfo.name');
    client.notify('notifications/initialized');
    log(`  [ok] initialize (protocol ${initialize.protocolVersion})`);

    const toolsResult = await client.request('tools/list', {});
    const tools = Array.isArray(toolsResult?.tools) ? toolsResult.tools : [];
    const toolsByName = new Map(tools.map((tool) => [tool?.name, tool]));

    for (const toolName of MODEL_TOOLS) {
      assertTrue(toolsByName.has(toolName), `tools/list exposes ${toolName}`);
    }
    log(`  [ok] tools/list exposes ${MODEL_TOOLS.length} model tools`);

    const openPanel = toolsByName.get('open_commander_panel');
    const openPanelMeta = openPanel?._meta ?? {};
    assertEqual(openPanelMeta?.ui?.resourceUri, PANEL_URI, 'open_commander_panel _meta.ui.resourceUri');
    const qoderEntrypointTypes = (openPanelMeta?.['qoder/ui']?.entrypoints ?? []).map(
      (entry) => entry?.type,
    );
    assertTrue(
      qoderEntrypointTypes.includes('global') && qoderEntrypointTypes.includes('thread'),
      'open_commander_panel _meta["qoder/ui"].entrypoints has global and thread',
      JSON.stringify(qoderEntrypointTypes),
    );
    assertEqual(
      openPanel?.annotations?.readOnlyHint,
      true,
      'open_commander_panel annotations.readOnlyHint',
    );
    log('  [ok] open_commander_panel metadata (ui resourceUri, global/thread entrypoints, read-only)');

    const settingsTool = toolsByName.get('app_commander_settings');
    assertTrue(Boolean(settingsTool), 'tools/list exposes app_commander_settings');
    const settingsMeta = settingsTool?._meta ?? {};
    assertJsonEqual(settingsMeta?.ui?.visibility, ['app'], 'app_commander_settings _meta.ui.visibility');
    assertJsonEqual(
      settingsMeta?.['qoder/ui']?.entrypoints,
      [{ type: 'settings' }],
      'app_commander_settings _meta["qoder/ui"].entrypoints',
    );
    log('  [ok] app_commander_settings metadata (app-only, settings entrypoint)');

    const resourceResult = await client.request('resources/read', { uri: PANEL_URI });
    const contents = Array.isArray(resourceResult?.contents) ? resourceResult.contents : [];
    const panelContent = contents.find((entry) => entry?.uri === PANEL_URI) ?? contents[0];
    assertTrue(Boolean(panelContent), 'resources/read returns the panel content');
    assertEqual(panelContent?.mimeType, UI_MIME_TYPE, 'panel resource mimeType');
    assertEqual(
      panelContent?._meta?.['qoder/ui']?.preferredDisplayMode,
      'fullscreen',
      'panel resource _meta["qoder/ui"].preferredDisplayMode',
    );
    const html = typeof panelContent?.text === 'string' ? panelContent.text : '';
    assertTrue(html.length > 0, 'panel resource carries inline HTML');
    assertTrue(/<style[\s>]/i.test(html), 'panel HTML has an inline <style> block');
    assertTrue(
      /<script\b[^>]*\btype\s*=\s*["']module["']/i.test(html),
      'panel HTML has an inline <script type="module"> block',
    );
    assertTrue(!/<script\b[^>]*\bsrc\s*=/i.test(html), 'panel HTML has no external <script src=...>');
    assertTrue(
      !/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html),
      'panel HTML has no external stylesheet <link>',
    );
    const htmlKib = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
    log(`  [ok] resources/read panel HTML (${htmlKib} KiB, self-contained)`);

    const panelCall = await client.request('tools/call', {
      name: 'open_commander_panel',
      arguments: {},
    });
    assertTrue(
      !panelCall?.isError,
      'open_commander_panel call succeeds',
      JSON.stringify(panelCall?.content ?? null).slice(0, 300),
    );
    const panelState = panelCall?.structuredContent ?? {};
    assertTrue(Boolean(panelState.settings), 'open_commander_panel returns dashboard settings');
    assertTrue(Array.isArray(panelState.tasks), 'open_commander_panel returns the task list');
    assertEqual(panelState.initialTab, 'workers', 'open_commander_panel default initialTab');
    log('  [ok] tools/call open_commander_panel');

    const settingsCall = await client.request('tools/call', {
      name: 'app_commander_settings',
      arguments: {},
    });
    assertTrue(!settingsCall?.isError, 'app_commander_settings call succeeds');
    assertEqual(
      settingsCall?.structuredContent?.initialTab,
      'agents',
      'app_commander_settings structuredContent.initialTab',
    );
    log('  [ok] tools/call app_commander_settings (initialTab=agents)');

    const listAgentsCall = await client.request('tools/call', {
      name: 'list_agents',
      arguments: {},
    });
    assertTrue(!listAgentsCall?.isError, 'list_agents call succeeds');
    const agents = listAgentsCall?.structuredContent?.agents;
    assertTrue(Array.isArray(agents), 'list_agents returns an agents array');
    const agentIds = agents.map((agent) => agent?.id);
    for (const expectedId of ['qoder-desktop', 'qoder-cli']) {
      assertTrue(
        agentIds.includes(expectedId),
        `list_agents includes the ${expectedId} preset`,
        JSON.stringify(agentIds),
      );
    }
    log(
      `  [ok] tools/call list_agents (${agentIds.length} agents, includes qoder-desktop and qoder-cli)`,
    );

    log('SMOKE TEST PASSED');
  } catch (error) {
    const stderr = client?.stderr?.trim();
    if (stderr) {
      console.error(`[smoke:qoder] server stderr:\n${stderr}`);
    }
    throw error;
  } finally {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[smoke:qoder] SMOKE TEST FAILED: ${message}`);
  process.exit(1);
});
