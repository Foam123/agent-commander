import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentConfigSchema,
  AgentQuotaConfigSchema,
  ConfigStore,
  DEFAULT_SCHEDULING_SETTINGS,
  FallbackTargetSchema,
  PricingConfigSchema,
  resolveAgentDefaultModel,
  SchedulingSettingsSchema,
} from '../src/server/config/store.js';
import { BUILTIN_AGENT_PRESETS } from '../src/server/config/presets.js';
import { AppSaveAgentInputSchema } from '../src/server/mcp/schemas.js';
import type { AgentConfig, AgentQuotaConfig } from '../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-config-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function quota(agentId: string, overrides: Partial<AgentQuotaConfig> = {}): AgentQuotaConfig {
  return {
    agentId,
    dailyTokenLimit: 100000,
    monthlyTokenLimit: 2000000,
    dailyCostLimit: 5,
    monthlyCostLimit: 50,
    rpmLimit: 60,
    tpmLimit: 50000,
    warnThresholdPct: 80,
    enforcement: 'warn',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      cachedInputPerMillion: 0.3,
    },
    ...overrides,
  };
}

describe('ConfigStore quotas', () => {
  it('persists quotas across saveAgentQuota, load, updateSettings, and saveAgent', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();

    const saved = await store.saveAgentQuota(quota('dsh', { enforcement: 'block' }));
    expect(saved.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    const onDisk = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')) as {
      quotas?: Record<string, AgentQuotaConfig>;
    };
    expect(onDisk.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    await reloaded.updateSettings({ defaultPermission: 'read-only' });
    const afterUpdate = reloaded.getSettings();
    expect(afterUpdate.defaultPermission).toBe('read-only');
    expect(afterUpdate.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    const customAgent: AgentConfig = {
      id: 'custom-agent',
      name: 'Custom Agent',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
    };
    await reloaded.saveAgent(customAgent);
    expect(reloaded.getSettings().quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));
    const reloadedAgain = new ConfigStore(dir);
    expect((await reloadedAgain.load()).quotas?.dsh).toEqual(
      quota('dsh', { enforcement: 'block' }),
    );
  });

  it('removes agent quotas on deleteAgent and deleteAgentQuota', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    await store.saveAgent({
      id: 'temp-agent',
      name: 'Temp Agent',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
    });
    await store.saveAgentQuota(quota('dsh'));
    await store.saveAgentQuota(quota('temp-agent'));

    const afterOneDelete = await store.deleteAgentQuota('dsh');
    expect(afterOneDelete.quotas?.dsh).toBeUndefined();
    expect(afterOneDelete.quotas?.['temp-agent']).toEqual(quota('temp-agent'));

    const afterDeleteAgent = await store.deleteAgent('temp-agent');
    expect(afterDeleteAgent.quotas).toBeUndefined();
    expect(afterDeleteAgent.agents.some((a) => a.id === 'temp-agent')).toBe(false);

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.quotas).toBeUndefined();
  });

  it('validates quota and pricing schemas before persisting', async () => {
    expect(
      PricingConfigSchema.parse({
        currency: ' USD ',
        inputPerMillion: 0,
        outputPerMillion: 2.5,
      }),
    ).toEqual({ currency: 'USD', inputPerMillion: 0, outputPerMillion: 2.5 });

    expect(() => AgentQuotaConfigSchema.parse(quota('dsh', { dailyTokenLimit: -1 }))).toThrow();
    expect(() =>
      AgentQuotaConfigSchema.parse(quota('dsh', { monthlyCostLimit: Number.POSITIVE_INFINITY })),
    ).toThrow();
    expect(() => AgentQuotaConfigSchema.parse(quota('dsh', { warnThresholdPct: 0 }))).toThrow();
    expect(() => AgentQuotaConfigSchema.parse(quota('dsh', { warnThresholdPct: 101 }))).toThrow();
    expect(() =>
      AgentQuotaConfigSchema.parse(quota('dsh', { enforcement: 'deny' as never })),
    ).toThrow();
    expect(() =>
      PricingConfigSchema.parse({ currency: '  ', inputPerMillion: 1, outputPerMillion: 1 }),
    ).toThrow();

    const parsed = AgentQuotaConfigSchema.parse(
      quota('dsh', { pricing: { currency: ' EUR ', inputPerMillion: 1, outputPerMillion: 2 } }),
    );
    expect(parsed.pricing).toEqual({ currency: 'EUR', inputPerMillion: 1, outputPerMillion: 2 });

    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    await expect(store.saveAgentQuota(quota('dsh', { rpmLimit: -5 }))).rejects.toThrow();
    expect(store.getSettings().quotas).toBeUndefined();
  });

  it('preserves quotas loaded from config.json', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        quotas: {
          dsh: quota('dsh', { enforcement: 'block' }),
        },
      }),
      'utf8',
    );
    const store = new ConfigStore(dir);
    const loaded = await store.load();
    expect(loaded.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));
  });
});

describe('ConfigStore scheduling', () => {
  it('returns default scheduling settings when none are saved', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    expect(store.getSchedulingSettings()).toEqual(DEFAULT_SCHEDULING_SETTINGS);
    expect(store.getSchedulingSettings()).not.toBe(DEFAULT_SCHEDULING_SETTINGS);
    expect(store.getSettings().scheduling).toBeUndefined();
  });

  it('persists and merges scheduling updates across reloads', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();

    const updated = await store.updateSchedulingSettings({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1 },
      fallbackChains: {
        dsh: [{ agentId: 'claude-acp', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });
    expect(updated.scheduling).toEqual({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1 },
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 65_000,
      fallbackChains: {
        dsh: [{ agentId: 'claude-acp', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });

    await store.updateSchedulingSettings({
      rpmBackoffMaxWaitMs: 5000,
      perAgentMaxConcurrency: { 'claude-acp': 2 },
      defaultTaskTimeoutMs: 90000,
    });
    await store.updateSettings({ defaultPermission: 'read-only' });

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.defaultPermission).toBe('read-only');
    expect(loaded.scheduling).toEqual({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1, 'claude-acp': 2 },
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 5000,
      defaultTaskTimeoutMs: 90000,
      fallbackChains: {
        dsh: [{ agentId: 'claude-acp', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });
    expect(reloaded.getSchedulingSettings()).toEqual(loaded.scheduling);
  });

  it('validates scheduling settings before applying updates', async () => {
    expect(
      FallbackTargetSchema.parse({ agentId: 'dsh', model: 'm', reasoningEffort: 'high' }),
    ).toEqual({ agentId: 'dsh', model: 'm', reasoningEffort: 'high' });
    expect(() => FallbackTargetSchema.parse({ agentId: '' })).toThrow();
    expect(() =>
      SchedulingSettingsSchema.parse({ maxConcurrentTasks: 0 }),
    ).toThrow();
    expect(() =>
      SchedulingSettingsSchema.parse({
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 0 },
      }),
    ).toThrow();
    expect(() =>
      SchedulingSettingsSchema.parse({ rpmBackoffMaxWaitMs: -1 }),
    ).toThrow();

    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    await expect(
      store.updateSettings({ scheduling: { maxConcurrentTasks: 0 } }),
    ).rejects.toThrow();
    expect(store.getSettings().scheduling).toBeUndefined();
    expect(store.getSchedulingSettings()).toEqual(DEFAULT_SCHEDULING_SETTINGS);
  });
});

describe('ConfigStore builtin preset merge', () => {
  it('merges all 43 builtin presets onto an older saved config, backfills claude-acp fallback alias, and validates opencode dialect', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        defaultPermission: 'workspace-write',
        defaultAgentId: 'claude-acp',
        autoWorktree: true,
        defaultWaitMs: 120000,
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude Code (ACP)',
            description: 'Claude Code ACP adapter if installed on PATH.',
            protocol: 'acp',
            command: 'claude-code-acp',
            args: [],
            enabled: false,
            builtin: true,
          },
          {
            id: 'custom-opencode',
            name: 'Custom OpenCode',
            protocol: 'cli',
            command: 'opencode',
            args: [],
            enabled: true,
            cliOptions: {
              promptVia: 'arg',
              argsTemplate: ['run', '--format', 'json', '{{prompt}}'],
              outputFormat: 'ndjson',
              ndjsonDialect: 'opencode',
              sessionIdField: 'sessionID',
            },
          },
        ],
      }),
      'utf8',
    );

    const store = new ConfigStore(dir);
    const loaded = await store.load();
    expect(BUILTIN_AGENT_PRESETS).toHaveLength(43);
    expect(new Set(BUILTIN_AGENT_PRESETS.map((p) => p.id)).size).toBe(43);
    expect(loaded.agents).toHaveLength(BUILTIN_AGENT_PRESETS.length + 1);

    for (const preset of BUILTIN_AGENT_PRESETS) {
      expect(loaded.agents.some((a) => a.id === preset.id), preset.id).toBe(true);
    }

    const claude = loaded.agents.find((a) => a.id === 'claude-acp');
    expect(claude?.builtin).toBe(true);
    expect(claude?.enabled).toBe(false);
    expect(claude?.fallbackCommands).toEqual(['claude-agent-acp']);

    const custom = loaded.agents.find((a) => a.id === 'custom-opencode');
    expect(custom?.builtin).toBe(false);
    expect(custom?.cliOptions?.ndjsonDialect).toBe('opencode');

    const opencodeCliPreset = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'opencode-cli');
    expect(opencodeCliPreset?.cliOptions?.ndjsonDialect).toBe('opencode');
    expect(opencodeCliPreset?.enabled).toBe(false);
    const parsedPreset = AgentConfigSchema.parse(structuredClone(opencodeCliPreset));
    expect(parsedPreset.cliOptions?.ndjsonDialect).toBe('opencode');

    expect(() =>
      AgentConfigSchema.parse({
        id: 'bad-dialect',
        name: 'Bad Dialect',
        protocol: 'cli',
        command: 'node',
        args: [],
        cliOptions: {
          promptVia: 'arg',
          argsTemplate: ['{{prompt}}'],
          outputFormat: 'ndjson',
          ndjsonDialect: 'bogus',
        },
      }),
    ).toThrow();
  });

  it('ships host subagent and Antigravity CLI presets and accepts protocol host in schemas', () => {
    const byId = new Map(BUILTIN_AGENT_PRESETS.map((preset) => [preset.id, preset]));

    const hostPreset = byId.get('antigravity-subagent');
    expect(hostPreset).toBeDefined();
    expect(hostPreset?.protocol).toBe('host');
    expect(hostPreset?.command).toBe('host');
    expect(hostPreset?.args).toEqual([]);
    expect(hostPreset?.enabled).toBe(true);
    expect(hostPreset?.builtin).toBe(true);
    expect(hostPreset?.description).toContain('invoke_subagent');
    expect(hostPreset?.description).toContain('complete_host_task');

    const agyAcp = byId.get('antigravity-acp');
    expect(agyAcp).toBeDefined();
    expect(agyAcp?.protocol).toBe('acp');
    expect(agyAcp?.command).toBe('agy');
    expect(agyAcp?.args).toEqual(['acp']);
    expect(agyAcp?.enabled).toBe(true);
    expect(agyAcp?.builtin).toBe(true);
    expect(agyAcp?.description?.toLowerCase()).toContain('sign-in');

    const agyCli = byId.get('antigravity-cli');
    expect(agyCli).toBeDefined();
    expect(agyCli?.protocol).toBe('cli');
    expect(agyCli?.command).toBe('agy');
    expect(agyCli?.enabled).toBe(false);
    expect(agyCli?.builtin).toBe(true);
    expect(agyCli?.cliOptions?.promptVia).toBe('arg');
    expect(agyCli?.cliOptions?.argsTemplate).toEqual([
      '-p',
      '{{prompt}}',
      '--model',
      '{{model}}',
      '--effort',
      '{{reasoningEffort}}',
      '{{permissionArgs}}',
    ]);
    expect(agyCli?.cliOptions?.outputFormat).toBe('text');
    expect(agyCli?.cliOptions?.resumeArgsTemplate).toBeUndefined();
    expect(agyCli?.cliOptions?.permissionArgs).toEqual({
      'read-only': ['--mode', 'plan'],
      'workspace-write': ['--mode', 'accept-edits'],
      'workspace-exec': ['--mode', 'accept-edits'],
      'full-access': ['--dangerously-skip-permissions'],
    });
    expect(AgentConfigSchema.parse(structuredClone(agyCli)).protocol).toBe('cli');
    expect(AgentConfigSchema.parse(structuredClone(hostPreset)).protocol).toBe('host');

    expect(() =>
      AgentConfigSchema.parse({
        id: 'bogus-protocol',
        name: 'Bogus',
        protocol: 'bogus',
        command: 'node',
        args: [],
      }),
    ).toThrow();

    const savedViaMcp = AppSaveAgentInputSchema.parse({
      id: 'custom-host',
      name: 'Custom Host',
      protocol: 'host',
      command: 'host',
      args: [],
      enabled: true,
    });
    expect(savedViaMcp.protocol).toBe('host');
    expect(() =>
      AppSaveAgentInputSchema.parse({
        id: 'bad-mcp-protocol',
        name: 'Bad',
        protocol: 'bogus',
      }),
    ).toThrow();
  });
});

describe('ConfigStore per-agent default model & reasoning', () => {
  it('persists per-agent defaultModel/defaultReasoningEffort, syncs with defaultAgentId, and preserves across switches', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();

    // Update top-level defaultModel/defaultReasoningEffort while defaultAgentId is dsh
    const afterDshUpdate = await store.updateSettings({
      defaultModel: 'deepseek-reasoner',
      defaultReasoningEffort: 'high',
    });
    expect(afterDshUpdate.defaultAgentId).toBe('dsh');
    expect(afterDshUpdate.defaultModel).toBe('deepseek-reasoner');
    expect(afterDshUpdate.defaultReasoningEffort).toBe('high');
    expect(afterDshUpdate.agents.find((a) => a.id === 'dsh')?.defaultModel).toBe(
      'deepseek-reasoner',
    );
    expect(afterDshUpdate.agents.find((a) => a.id === 'dsh')?.defaultReasoningEffort).toBe('high');

    // Configure antigravity-subagent's own defaults via saveAgent without altering dsh
    const hostCfg = store.getAgent('antigravity-subagent')!;
    const afterHostSave = await store.saveAgent({
      ...hostCfg,
      defaultModel: 'Gemini Neon',
      defaultReasoningEffort: 'XHigh',
    });
    expect(afterHostSave.defaultAgentId).toBe('dsh');
    expect(afterHostSave.defaultModel).toBe('deepseek-reasoner');
    expect(afterHostSave.defaultReasoningEffort).toBe('high');
    expect(afterHostSave.agents.find((a) => a.id === 'antigravity-subagent')?.defaultModel).toBe(
      'Gemini Neon',
    );
    expect(
      afterHostSave.agents.find((a) => a.id === 'antigravity-subagent')?.defaultReasoningEffort,
    ).toBe('XHigh');

    // Switch defaultAgentId to antigravity-subagent -> top-level mirrors host defaults, dsh keeps its own
    const switchedToHost = await store.updateSettings({
      defaultAgentId: 'antigravity-subagent',
    });
    expect(switchedToHost.defaultAgentId).toBe('antigravity-subagent');
    expect(switchedToHost.defaultModel).toBe('Gemini Neon');
    expect(switchedToHost.defaultReasoningEffort).toBe('XHigh');
    expect(switchedToHost.agents.find((a) => a.id === 'dsh')?.defaultModel).toBe(
      'deepseek-reasoner',
    );
    expect(switchedToHost.agents.find((a) => a.id === 'dsh')?.defaultReasoningEffort).toBe('high');

    // Switch to an unconfigured agent (qoder-cli) -> top-level clears, neither dsh nor host loses theirs
    const switchedToQoder = await store.updateSettings({
      defaultAgentId: 'qoder-cli',
    });
    expect(switchedToQoder.defaultModel).toBeUndefined();
    expect(switchedToQoder.defaultReasoningEffort).toBeUndefined();
    expect(resolveAgentDefaultModel(switchedToQoder, 'qoder-cli')).toEqual({});
    expect(resolveAgentDefaultModel(switchedToQoder, 'dsh')).toEqual({
      defaultModel: 'deepseek-reasoner',
      defaultReasoningEffort: 'high',
    });
    expect(resolveAgentDefaultModel(switchedToQoder, 'antigravity-subagent')).toEqual({
      defaultModel: 'Gemini Neon',
      defaultReasoningEffort: 'XHigh',
    });

    // Switch back to dsh -> restores dsh's defaults cleanly
    const switchedBackToDsh = await store.updateSettings({ defaultAgentId: 'dsh' });
    expect(switchedBackToDsh.defaultModel).toBe('deepseek-reasoner');
    expect(switchedBackToDsh.defaultReasoningEffort).toBe('high');

    // Reload from disk and confirm everything persisted
    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.defaultAgentId).toBe('dsh');
    expect(loaded.defaultModel).toBe('deepseek-reasoner');
    expect(loaded.defaultReasoningEffort).toBe('high');
    expect(loaded.agents.find((a) => a.id === 'antigravity-subagent')?.defaultModel).toBe(
      'Gemini Neon',
    );
    expect(
      loaded.agents.find((a) => a.id === 'antigravity-subagent')?.defaultReasoningEffort,
    ).toBe('XHigh');

    // Updating the active default agent via saveAgent syncs top-level defaultModel/defaultReasoningEffort
    const dshCfg = reloaded.getAgent('dsh')!;
    const afterClearDsh = await reloaded.saveAgent({
      ...dshCfg,
      defaultModel: undefined,
      defaultReasoningEffort: undefined,
    });
    expect(afterClearDsh.defaultModel).toBeUndefined();
    expect(afterClearDsh.defaultReasoningEffort).toBeUndefined();
    expect(afterClearDsh.agents.find((a) => a.id === 'dsh')?.defaultModel).toBeUndefined();
  });

  it('migrates legacy top-level defaultModel onto the default agent on load without leaking to others', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        defaultPermission: 'workspace-write',
        defaultAgentId: 'dsh',
        defaultModel: 'legacy-model',
        defaultReasoningEffort: 'medium',
        autoWorktree: true,
        defaultWaitMs: 120000,
        agents: [],
      }),
      'utf8',
    );
    const store = new ConfigStore(dir);
    const loaded = await store.load();
    expect(loaded.defaultModel).toBe('legacy-model');
    expect(loaded.defaultReasoningEffort).toBe('medium');
    expect(loaded.agents.find((a) => a.id === 'dsh')?.defaultModel).toBe('legacy-model');
    expect(loaded.agents.find((a) => a.id === 'dsh')?.defaultReasoningEffort).toBe('medium');
    expect(resolveAgentDefaultModel(loaded, 'antigravity-subagent')).toEqual({});
  });
});
