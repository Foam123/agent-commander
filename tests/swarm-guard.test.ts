import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateSwarmGuard,
  resolveGuardConfigCandidates,
  type PreToolUseHookDecision,
} from '../src/hooks/swarm-guard.js';
import { ConfigStore } from '../src/server/config/store.js';
import { renderAgentsTabView } from '../src/ui/workflows-view.js';
import type { DashboardState } from '../src/shared/types.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runHookProcess(
  scriptPath: string,
  stdinPayload: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: rootDir,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdinPayload, 'utf8');
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('swarm-guard PreToolUse hook', () => {
  it('blocks native swarm creation and worker spawning by default', async () => {
    const homeDir = await makeTempDir('ac-swarm-home-');
    const dataDir = path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agent-commander');
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        defaultAgentId: 'dsh',
        agents: [
          { id: 'dsh', protocol: 'acp', enabled: true },
          { id: 'qoder-cli', protocol: 'acp', enabled: true },
          { id: 'antigravity-subagent', protocol: 'host', enabled: false },
        ],
      }),
      'utf8',
    );

    for (const action of ['add', 'title', 'models', 'model', 'channel', undefined]) {
      const result = evaluateSwarmGuard(
        {
          hookEventName: 'PreToolUse',
          toolCall: {
            id: 'tc_1',
            name: 'swarm',
            args: action ? { action } : {},
          },
        },
        { homeDir, env: {} },
      );
      expect(result.decision).toBe('deny');
      expect(result.reason).toContain('commander-swarm');
      expect(result.reason).toContain('dispatch_workflow');
      expect(result.reason).toContain('dispatch_task');
      expect(result.reason).toContain('open_commander_panel');
      expect(result.reason).toContain('dsh');
    }
  });

  it('allows status and kill actions on native swarm as well as unrelated tools', async () => {
    const homeDir = await makeTempDir('ac-swarm-allow-');
    expect(
      evaluateSwarmGuard(
        { toolCall: { name: 'swarm', args: { action: 'status' } } },
        { homeDir, env: {} },
      ),
    ).toEqual({ decision: 'allow' });

    expect(
      evaluateSwarmGuard(
        { toolCall: { name: 'swarm', args: { action: 'kill', name: 'worker-1' } } },
        { homeDir, env: {} },
      ),
    ).toEqual({ decision: 'allow' });

    for (const toolName of ['swarm_wait', 'read_board', 'post_message', 'run_command', 'dispatch_workflow']) {
      expect(
        evaluateSwarmGuard(
          { toolCall: { name: toolName, args: { action: 'add' } } },
          { homeDir, env: {} },
        ),
      ).toEqual({ decision: 'allow' });
    }
  });

  it('respects commanderEnabled=false, interceptNativeSwarm=false, and disabled external agents', async () => {
    const dataDir = await makeTempDir('ac-swarm-cfg-');
    const configPath = path.join(dataDir, 'config.json');

    await writeFile(
      configPath,
      JSON.stringify({ commanderEnabled: false, interceptNativeSwarm: true }),
      'utf8',
    );
    expect(
      evaluateSwarmGuard(
        { toolCall: { name: 'swarm', args: { action: 'add' } } },
        { configPath },
      ),
    ).toEqual({ decision: 'allow' });

    await writeFile(
      configPath,
      JSON.stringify({ commanderEnabled: true, interceptNativeSwarm: false }),
      'utf8',
    );
    expect(
      evaluateSwarmGuard(
        { toolCall: { name: 'swarm', args: { action: 'add' } } },
        { configPath },
      ),
    ).toEqual({ decision: 'allow' });

    await writeFile(
      configPath,
      JSON.stringify({
        commanderEnabled: true,
        interceptNativeSwarm: true,
        agents: [
          { id: 'dsh', protocol: 'acp', enabled: false },
          { id: 'antigravity-subagent', protocol: 'host', enabled: true },
        ],
      }),
      'utf8',
    );
    expect(
      evaluateSwarmGuard(
        { toolCall: { name: 'swarm', args: { action: 'add' } } },
        { configPath },
      ),
    ).toEqual({ decision: 'allow' });
  });

  it('ignores unexpanded ${PLUGIN_DATA} templates and resolves Antigravity data dirs in order', () => {
    const homeDir = path.join(os.tmpdir(), 'ac-swarm-paths-fixture');
    const candidates = resolveGuardConfigCandidates({
      homeDir,
      env: { PLUGIN_DATA: '${PLUGIN_DATA}' },
    });
    expect(candidates).toEqual([
      path.resolve(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agent-commander', 'config.json'),
      path.resolve(homeDir, '.gemini', 'config', 'plugin-data', 'agent-commander', 'config.json'),
    ]);

    const explicitCandidates = resolveGuardConfigCandidates({
      homeDir,
      env: { PLUGIN_DATA: path.join(homeDir, 'custom-data') },
    });
    expect(explicitCandidates[0]).toBe(path.resolve(homeDir, 'custom-data', 'config.json'));
  });

  it('persists interceptNativeSwarm in ConfigStore and renders the UI toggle', async () => {
    const dataDir = await makeTempDir('ac-swarm-store-');
    const store = new ConfigStore(dataDir, { companionSignalPath: null });
    const loaded = await store.load();
    expect(loaded.interceptNativeSwarm).toBe(true);

    const updated = await store.updateSettings({ interceptNativeSwarm: false });
    expect(updated.interceptNativeSwarm).toBe(false);

    const reloadedStore = new ConfigStore(dataDir, { companionSignalPath: null });
    const reloaded = await reloadedStore.load();
    expect(reloaded.interceptNativeSwarm).toBe(false);

    const html = renderAgentsTabView(
      {
        settings: loaded,
        agents: [],
        tasks: [],
        pendingApprovals: [],
        workflows: [],
        stateVersion: '1',
        serverTime: Date.now(),
        probingAgents: false,
      } as unknown as DashboardState,
      { busyAction: false },
    );
    expect(html).toContain('data-action="toggle-intercept-swarm"');
    expect(html).toContain('接管原生 /swarm');
  });

  it('validates plugin/hooks.json and commander-swarm skill packaging metadata', async () => {
    const hooksRaw = await readFile(path.join(rootDir, 'plugin', 'hooks.json'), 'utf8');
    const hooks = JSON.parse(hooksRaw) as Record<
      string,
      { enabled?: boolean; PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> }
    >;
    const guard = hooks['agent-commander/swarm-guard'];
    expect(guard?.enabled).toBe(true);
    expect(guard?.PreToolUse?.[0]?.matcher).toBe('swarm');
    expect(guard?.PreToolUse?.[0]?.hooks?.[0]?.command).toBe('node dist/hooks/swarm-guard.mjs');

    const skillRaw = await readFile(
      path.join(rootDir, 'plugin', 'skills', 'commander-swarm', 'SKILL.md'),
      'utf8',
    );
    expect(skillRaw).toContain('name: commander-swarm');
    expect(skillRaw).toContain('dispatch_workflow');

    const rulesRaw = await readFile(path.join(rootDir, 'plugin', 'rules', 'AGENTS.md'), 'utf8');
    expect(rulesRaw).toContain('interceptNativeSwarm');
    expect(rulesRaw).toContain('commander-swarm');
  });

  it('executes the bundled dist/hooks/swarm-guard.mjs CLI with strict protojson output', async () => {
    const bundlePath = path.join(rootDir, 'dist', 'hooks', 'swarm-guard.mjs');
    if (!existsSync(bundlePath)) return;

    const dataDir = await makeTempDir('ac-swarm-cli-');
    await writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        interceptNativeSwarm: true,
        defaultAgentId: 'dsh',
        agents: [{ id: 'dsh', protocol: 'acp', enabled: true }],
      }),
      'utf8',
    );

    const denied = await runHookProcess(
      bundlePath,
      JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 'toolu_1', name: 'swarm', args: { action: 'add', name: 'worker' } },
      }),
      { AGENT_COMMANDER_DATA_DIR: dataDir },
    );
    expect(denied.code).toBe(0);
    expect(denied.stderr).toBe('');
    const deniedJson = JSON.parse(denied.stdout.trim()) as PreToolUseHookDecision;
    expect(deniedJson.decision).toBe('deny');
    expect(typeof deniedJson.reason).toBe('string');
    expect(Object.keys(deniedJson).sort()).toEqual(['decision', 'reason']);

    const allowed = await runHookProcess(
      bundlePath,
      JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 'toolu_2', name: 'swarm', args: { action: 'status' } },
      }),
      { AGENT_COMMANDER_DATA_DIR: dataDir },
    );
    expect(allowed.code).toBe(0);
    expect(JSON.parse(allowed.stdout.trim())).toEqual({ decision: 'allow' });

    const malformed = await runHookProcess(bundlePath, '{not-json', {
      AGENT_COMMANDER_DATA_DIR: dataDir,
    });
    expect(malformed.code).toBe(0);
    expect(JSON.parse(malformed.stdout.trim())).toEqual({ decision: 'allow' });
  });
});
