import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentQuotaConfigSchema,
  ConfigStore,
  PricingConfigSchema,
} from '../src/server/config/store.js';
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
