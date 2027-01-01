import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import {
  applyModelGovernance,
  formatGovernanceDescription,
  getExternalModelGovernanceStamp,
  isModelBlockedByGovernance,
  loadExternalModelGovernance,
  MODEL_GOVERNANCE_FILE,
  ModelGovernanceConfigSchema,
  ModelGovernancePolicySchema,
  normalizeModelGovernanceConfig,
  normalizeModelGovernancePolicy,
  resolveEffectiveAgentGovernance,
} from '../src/server/config/model-governance.js';
import { ConfigStore } from '../src/server/config/store.js';
import {
  AppSaveAgentInputSchema,
  AppUpdateSettingsInputSchema,
  ListAgentsInputSchema,
  ModelGovernanceConfigInputSchema,
  ModelGovernancePolicyInputSchema,
} from '../src/server/mcp/schemas.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import type {
  AgentConfig,
  ModelGovernanceConfig,
  ModelGovernancePolicy,
  ModelOption,
} from '../src/shared/types.js';

const tempDirs: string[] = [];
const CONTROL_OR_MIDDLE_DOT_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u00b7\u2022\u2027\u30fb]/u;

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

class GovernanceStubAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  probeCount = 0;
  disposeCount = 0;
  readonly turnRequests: AdapterTurnRequest[] = [];
  private readonly rawModels: ModelOption[];
  private cachedProbe: AdapterProbeResult | undefined;

  constructor(
    config: AgentConfig,
    rawModels: ModelOption[],
    options?: { primeCachedProbe?: boolean },
  ) {
    this.config = config;
    this.rawModels = rawModels;
    if (options?.primeCachedProbe) {
      this.cachedProbe = this.makeProbeResult();
    }
  }

  private makeProbeResult(): AdapterProbeResult {
    return {
      installed: true,
      connected: true,
      models: this.rawModels.map((model) => ({ ...model })),
      currentModel: this.rawModels[0]?.value,
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  isConnected(): boolean {
    return true;
  }

  hasFreshProbeCache(): boolean {
    return Boolean(this.cachedProbe);
  }

  getCachedProbe(): AdapterProbeResult | undefined {
    return this.cachedProbe;
  }

  async probe(): Promise<AdapterProbeResult> {
    this.probeCount += 1;
    this.cachedProbe = this.makeProbeResult();
    return this.cachedProbe;
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.turnRequests.push(request);
    const sessionId = request.sessionId ?? 'raw-governance-session';
    callbacks.onSessionCreated?.(sessionId);
    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: 'governance turn ok',
    };
  }

  async cancel(): Promise<void> {}

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }
}

describe('model governance core', () => {
  it('matches exact, case-insensitive, simple glob, opaque JSON, provider route, and display-name patterns', () => {
    const rawModels: ModelOption[] = [
      { value: 'gpt-5', name: 'GPT-5', provider: 'openai' },
      { value: 'claude-paid', name: 'Claude Paid', provider: 'anthropic' },
      {
        value: '["deepseek-official","deepseek-flash"]',
        name: 'DeepSeek Flash',
        provider: 'deepseek-official',
      },
      { value: 'free-model', name: 'Free Model', provider: 'local' },
      { value: 'qwen-free', name: 'Qwen Free', provider: 'local' },
    ];

    const hidden = applyModelGovernance('dsh', rawModels, {
      hiddenModels: ['GPT-5', '*-paid', '["deepseek-official","deepseek-flash"]', 'Free Model'],
    });
    expect(hidden.models.map((model) => model.value)).toEqual(['qwen-free']);
    expect(hidden.hiddenCount).toBe(4);
    expect(hidden.blockedCount).toBe(0);

    expect(
      applyModelGovernance('dsh', rawModels, {
        hiddenModels: ['deepseek-official/deepseek-flash'],
      }).hiddenCount,
    ).toBe(1);
    expect(
      applyModelGovernance('dsh', rawModels, {
        hiddenModels: ['deepseek-official/*'],
      }).hiddenCount,
    ).toBe(1);
    expect(
      applyModelGovernance('dsh', rawModels, {
        hiddenModels: ['g?t-5'],
      }).hiddenCount,
    ).toBe(1);
    expect(
      applyModelGovernance('dsh', rawModels, {
        hiddenModels: ['*'.repeat(161)],
      }).hiddenCount,
    ).toBe(0);
    const pathologicalPattern = `${'*a'.repeat(60)}b`;
    expect(pathologicalPattern.length).toBeLessThanOrEqual(160);
    expect(
      applyModelGovernance(
        'dsh',
        [{ value: 'a'.repeat(150), name: 'Pathological Candidate' }],
        { hiddenModels: [pathologicalPattern] },
      ).hiddenCount,
    ).toBe(0);

    const crossAgentModels: ModelOption[] = [
      { value: 'claude-paid', name: 'Claude Paid', provider: 'anthropic' },
      { value: 'glm-free', name: 'GLM Free' },
    ];
    expect(
      applyModelGovernance('dsh', crossAgentModels, {
        hiddenModels: ['codebuddy-acp/*-paid'],
      }).models.map((model) => model.value),
    ).toEqual(['claude-paid', 'glm-free']);
    const codebuddyBlocked = applyModelGovernance('codebuddy-acp', crossAgentModels, {
      blockedModels: ['codebuddy-acp/*-paid'],
    });
    expect(codebuddyBlocked.models.map((model) => model.value)).toEqual(['glm-free']);
    expect(codebuddyBlocked.blockedCount).toBe(1);

    expect(
      applyModelGovernance('this-agent', [{ value: 'foo', name: 'Foo' }], {
        hiddenModels: ['other-agent/foo'],
      }).hiddenCount,
    ).toBe(0);
    expect(
      applyModelGovernance('this-agent', [{ value: 'foo', name: 'Foo' }], {
        hiddenModels: ['this-agent/foo'],
      }).hiddenCount,
    ).toBe(1);

    expect(
      isModelBlockedByGovernance(
        'dsh',
        'My Friendly',
        { blockedModels: ['raw-model'] },
        [{ value: 'raw-model', name: 'My Friendly' }],
      ),
    ).toEqual({ blocked: true, matchedPattern: 'raw-model' });
    expect(
      isModelBlockedByGovernance(
        'dsh',
        'deepseek-flash',
        { blockedModels: ['["deepseek-official","deepseek-flash"]'] },
        [
          {
            value: '["deepseek-official","deepseek-flash"]',
            name: 'DeepSeek Flash',
          },
        ],
      ),
    ).toEqual({
      blocked: true,
      matchedPattern: '["deepseek-official","deepseek-flash"]',
    });
    expect(
      isModelBlockedByGovernance('dsh', '["deepseek-official","deepseek-flash"]', {
        blockedModels: ['["deepseek-official","deepseek-flash"]'],
      }),
    ).toEqual({
      blocked: true,
      matchedPattern: '["deepseek-official","deepseek-flash"]',
    });
    expect(
      isModelBlockedByGovernance('dsh', 'dsh/claude-paid', { blockedModels: ['*-paid'] }),
    ).toEqual({ blocked: true, matchedPattern: '*-paid' });
    expect(
      isModelBlockedByGovernance('dsh', 'claude-paid', {
        blockedModels: ['codebuddy-acp/*-paid'],
      }),
    ).toEqual({ blocked: false });
    expect(
      isModelBlockedByGovernance('codebuddy-acp', 'claude-paid', {
        blockedModels: ['codebuddy-acp/*-paid'],
      }),
    ).toEqual({ blocked: true, matchedPattern: 'codebuddy-acp/*-paid' });
  });

  it('distinguishes hiddenModels from blockedModels and flags includeHidden entries', () => {
    const models: ModelOption[] = [
      { value: 'safe', name: 'Safe', provider: 'local', description: 'Safe desc' },
      { value: 'hidden-only', name: 'Hidden Only', provider: 'local' },
      { value: 'blocked-one', name: 'Blocked One', provider: 'local' },
      { value: 'both', name: 'Both', provider: 'local' },
    ];
    const snapshot = structuredClone(models);
    const policy: ModelGovernancePolicy = {
      hiddenModels: ['hidden-only', 'both'],
      blockedModels: ['blocked-one', 'b*'],
    };

    const defaultApplied = applyModelGovernance('dsh', models, policy);
    expect(defaultApplied.models.map((model) => model.value)).toEqual(['safe']);
    expect(defaultApplied.hiddenCount).toBe(1);
    expect(defaultApplied.blockedCount).toBe(2);
    expect(defaultApplied.hiddenCount + defaultApplied.blockedCount).toBe(3);
    expect(defaultApplied.models[0]?.hidden).toBeUndefined();
    expect(defaultApplied.models[0]?.blocked).toBeUndefined();

    const allApplied = applyModelGovernance('dsh', models, policy, { includeHidden: true });
    expect(allApplied.models).toHaveLength(4);
    const byValue = new Map(allApplied.models.map((model) => [model.value, model]));
    expect(byValue.get('safe')?.hidden).toBeUndefined();
    expect(byValue.get('safe')?.blocked).toBeUndefined();
    expect(byValue.get('hidden-only')?.hidden).toBe(true);
    expect(byValue.get('hidden-only')?.blocked).toBeUndefined();
    expect(byValue.get('blocked-one')?.hidden).toBe(true);
    expect(byValue.get('blocked-one')?.blocked).toBe(true);
    expect(byValue.get('both')?.hidden).toBe(true);
    expect(byValue.get('both')?.blocked).toBe(true);
    expect(allApplied.hiddenCount).toBe(1);
    expect(allApplied.blockedCount).toBe(2);
    expect(models).toEqual(snapshot);

    expect(isModelBlockedByGovernance('dsh', 'hidden-only', policy)).toEqual({ blocked: false });
    expect(isModelBlockedByGovernance('dsh', 'blocked-one', policy)).toEqual({
      blocked: true,
      matchedPattern: 'blocked-one',
    });
    expect(isModelBlockedByGovernance('dsh', 'both', policy)).toEqual({
      blocked: true,
      matchedPattern: 'b*',
    });
    expect(isModelBlockedByGovernance('dsh', '   ', policy)).toEqual({ blocked: false });
    expect(isModelBlockedByGovernance('dsh', undefined, policy)).toEqual({ blocked: false });
  });

  it('orders pinned models by lowest pinned pattern rank with stable ties', () => {
    const models: ModelOption[] = [
      { value: 'a-model', name: 'A' },
      { value: 'p-one', name: 'P1' },
      { value: 'b-model', name: 'B' },
      { value: 'p-two', name: 'P2' },
      { value: 'c-model', name: 'C' },
    ];
    const applied = applyModelGovernance('dsh', models, {
      pinnedModels: ['p-*', 'a-model', 'p-one'],
    });
    expect(applied.models.map((model) => model.value)).toEqual([
      'p-one',
      'p-two',
      'a-model',
      'b-model',
      'c-model',
    ]);
    expect(applied.models[0]?.pinned).toBe(true);
    expect(applied.models[1]?.pinned).toBe(true);
    expect(applied.models[2]?.pinned).toBe(true);
    expect(applied.models[3]?.pinned).toBeUndefined();
    expect(applied.models[4]?.pinned).toBeUndefined();
  });

  it('formats tier and note descriptions with sanitization, dedupe, and prefix-preserving truncation', () => {
    expect(formatGovernanceDescription('Base model', 'fast', 'cheap and stable')).toBe(
      '[fast] cheap and stable | Base model',
    );
    expect(formatGovernanceDescription('Base', '[fast]', '[FAST] cheap')).toBe(
      '[FAST] cheap | Base',
    );
    expect(formatGovernanceDescription('Base', 'fast', '[fast] cheap')).toBe(
      '[fast] cheap | Base',
    );
    expect(formatGovernanceDescription(undefined, undefined, undefined)).toBeUndefined();

    const sanitized = formatGovernanceDescription(
      'Base',
      '  fast\u0000\u00b7tier  ',
      'note\u2022with\u30fbdots',
    );
    expect(sanitized).toBe('[fast - tier] note - with - dots | Base');
    expect(sanitized).not.toMatch(CONTROL_OR_MIDDLE_DOT_RE);

    const longBase = 'B'.repeat(120);
    const truncated = formatGovernanceDescription(longBase, 'fast', 'cheap', 30);
    expect(truncated).toBeTruthy();
    expect(truncated!.length).toBeLessThanOrEqual(30);
    expect(truncated!.startsWith('[fast] cheap')).toBe(true);
    expect(truncated!.includes(' | ')).toBe(true);
    expect(truncated).not.toMatch(CONTROL_OR_MIDDLE_DOT_RE);

    const longNote = formatGovernanceDescription(longBase, 'fast', 'N'.repeat(60), 20);
    expect(longNote).toBeTruthy();
    expect(longNote!.length).toBeLessThanOrEqual(20);
    expect(longNote!.startsWith('[fast]')).toBe(true);
    expect(longNote).not.toMatch(CONTROL_OR_MIDDLE_DOT_RE);

    const applied = applyModelGovernance(
      'dsh',
      [
        {
          value: 'gpt-5',
          name: 'GPT-5',
          description: 'Base',
        },
      ],
      {
        modelTiers: { '*': 'generic', 'gpt-*': 'wild', 'gpt-5': 'exact' },
        modelNotes: { '*': 'generic note', 'gpt-*': 'wild note', 'gpt-5': 'exact note' },
      },
    );
    expect(applied.models[0]?.tier).toBe('exact');
    expect(applied.models[0]?.note).toBe('exact note');
    expect(applied.models[0]?.description).toBe('[exact] exact note | Base');

    const wildcardSpecificity = applyModelGovernance(
      'dsh',
      [{ value: 'gpt-5', name: 'GPT-5' }],
      { modelTiers: { '*': 'all', '*-5': 'suffix', 'gpt-*': 'gpt-tier' } },
    );
    expect(wildcardSpecificity.models[0]?.tier).toBe('gpt-tier');

    const sanitizedApplied = applyModelGovernance(
      'dsh',
      [{ value: 'gpt-5', name: 'GPT-5', description: 'Base\u00b7desc' }],
      {
        modelTiers: { 'gpt-5': ' fast\u0000\u00b7tier-value-that-is-too-long ' },
        modelNotes: { 'gpt-5': `note\u0000\u00b7${'x'.repeat(160)}` },
      },
    );
    const sanitizedModel = sanitizedApplied.models[0]!;
    expect(sanitizedModel.tier?.length ?? 0).toBeLessThanOrEqual(24);
    expect(sanitizedModel.note?.length ?? 0).toBeLessThanOrEqual(120);
    expect(sanitizedModel.description).not.toMatch(CONTROL_OR_MIDDLE_DOT_RE);
    expect(sanitizedModel.description).toContain(' | ');
    expect(sanitizedModel.description?.length ?? 0).toBeLessThanOrEqual(200);
  });

  it('normalizes governance inputs and resolves layered precedence', () => {
    expect(normalizeModelGovernancePolicy(undefined)).toBeUndefined();
    expect(
      normalizeModelGovernancePolicy({ hiddenModels: ['  ', ' a ', 'a', 'b'] }),
    ).toEqual({ hiddenModels: ['a', 'b'] });
    expect(normalizeModelGovernancePolicy({ priority: [' p2 ', 'p1', 'p2'] })).toEqual({
      pinnedModels: ['p2', 'p1'],
    });
    expect(
      normalizeModelGovernancePolicy({ pinnedModels: ['x'], priority: ['y'] }),
    ).toEqual({ pinnedModels: ['x'] });
    expect(
      normalizeModelGovernancePolicy({
        modelTiers: { ' gpt-5 ': ' fast\u0000\u00b7x ' },
        modelNotes: { ' gpt-5 ': ' note\u00b7text ' },
      }),
    ).toEqual({
      modelTiers: { 'gpt-5': 'fast - x' },
      modelNotes: { 'gpt-5': 'note - text' },
    });
    expect(ModelGovernancePolicySchema.parse({ priority: ['p'] })).toMatchObject({
      priority: ['p'],
    });
    expect(() => ModelGovernancePolicySchema.parse({ hiddenModels: 'bad' })).toThrow();
    expect(
      ModelGovernanceConfigSchema.safeParse({ agents: { dsh: { priority: ['p'] } } }).success,
    ).toBe(true);

    const normalizedConfig = normalizeModelGovernanceConfig({
      hiddenModels: [' g '],
      priority: [' top '],
      agents: {
        ' dsh ': { blockedModels: ['b'], priority: ['agent-pin'] },
        'empty-agent': { hiddenModels: [' '] },
      },
    });
    expect(normalizedConfig).toEqual({
      hiddenModels: ['g'],
      pinnedModels: ['top'],
      agents: { dsh: { blockedModels: ['b'], pinnedModels: ['agent-pin'] } },
    });
    expect(normalizeModelGovernanceConfig({})).toBeUndefined();

    const settingsGlobal: ModelGovernanceConfig = {
      hiddenModels: ['sg-h1', 'shared'],
      blockedModels: ['sg-b'],
      pinnedModels: ['sg-p1', 'shared-p'],
      modelTiers: {
        'shared-tier': 'settings-global',
        'sg-only': 'sg',
        'agent-tier': 'settings-global',
      },
      modelNotes: { 'shared-note': 'settings-global', 'sg-note': 'sg' },
      agents: {
        dsh: {
          hiddenModels: ['sga-h'],
          blockedModels: ['sga-b'],
          pinnedModels: ['sga-p', 'shared-p'],
          modelTiers: { 'shared-tier': 'settings-agent', 'agent-tier': 'settings-agent' },
          modelNotes: { 'shared-note': 'settings-agent' },
        },
      },
    };
    const external: ModelGovernanceConfig = {
      hiddenModels: ['eg-h', 'shared'],
      blockedModels: ['eg-b'],
      pinnedModels: ['eg-p'],
      modelTiers: {
        'shared-tier': 'external-global',
        'eg-only': 'eg',
        'agent-tier': 'external-global',
      },
      modelNotes: { 'shared-note': 'external-global' },
      agents: {
        dsh: {
          hiddenModels: ['ega-h'],
          blockedModels: ['ega-b'],
          pinnedModels: ['ega-p', 'sg-p1'],
          modelTiers: { 'shared-tier': 'external-agent', 'agent-tier': 'external-agent' },
          modelNotes: { 'shared-note': 'external-agent' },
        },
      },
    };
    const agentConfig: ModelGovernancePolicy = {
      hiddenModels: ['ac-h'],
      blockedModels: ['ac-b'],
      pinnedModels: ['ac-p', 'shared-p'],
      modelTiers: { 'agent-tier': 'agent-config' },
      modelNotes: { 'shared-note': 'agent-config' },
    };

    const resolved = resolveEffectiveAgentGovernance('dsh', {
      settingsGlobal,
      agentConfig,
      external,
    });
    expect(resolved.hiddenModels).toEqual([
      'ac-h',
      'sga-h',
      'ega-h',
      'sg-h1',
      'shared',
      'eg-h',
    ]);
    expect(resolved.blockedModels).toEqual(['ac-b', 'sga-b', 'ega-b', 'sg-b', 'eg-b']);
    expect(resolved.pinnedModels).toEqual([
      'ac-p',
      'shared-p',
      'sga-p',
      'ega-p',
      'sg-p1',
      'eg-p',
    ]);
    expect(resolved.modelTiers).toEqual({
      'shared-tier': 'settings-agent',
      'eg-only': 'eg',
      'agent-tier': 'agent-config',
      'sg-only': 'sg',
    });
    expect(resolved.modelNotes).toEqual({
      'shared-note': 'agent-config',
      'sg-note': 'sg',
    });
    expect(resolveEffectiveAgentGovernance('unknown', {})).toEqual({});
  });

  it('loads external model-governance.json read-only, supports priority alias, and warns on invalid input', async () => {
    const rootDir = await makeTempDir('ac-gov-missing-root-');
    const missingDir = path.join(rootDir, 'does-not-exist');
    expect(loadExternalModelGovernance(missingDir, { silent: true })).toBeUndefined();
    expect(getExternalModelGovernanceStamp(missingDir)).toBe('none');
    expect(existsSync(missingDir)).toBe(false);

    const dir = await makeTempDir('ac-gov-ext-');
    expect(loadExternalModelGovernance(dir, { silent: true })).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);

    const filePath = path.join(dir, MODEL_GOVERNANCE_FILE);
    await writeFile(
      filePath,
      JSON.stringify({
        priority: [' p1 ', 'p1', ''],
        hiddenModels: [' hidden ', 'hidden'],
        modelTiers: { ' gpt-5 ': ' fast\u0000\u00b7x ' },
        agents: { dsh: { blockedModels: ['bad'], priority: ['ap'] } },
      }),
      'utf8',
    );
    expect(loadExternalModelGovernance(dir, { silent: true })).toEqual({
      hiddenModels: ['hidden'],
      pinnedModels: ['p1'],
      modelTiers: { 'gpt-5': 'fast - x' },
      agents: { dsh: { blockedModels: ['bad'], pinnedModels: ['ap'] } },
    });
    const stamp1 = getExternalModelGovernanceStamp(dir);
    expect(stamp1).toMatch(/^\d+:\d+$/);
    expect(stamp1).not.toBe('none');

    await writeFile(filePath, JSON.stringify({ blockedModels: ['another-model'] }), 'utf8');
    const stamp2 = getExternalModelGovernanceStamp(dir);
    expect(stamp2).not.toBe(stamp1);
    expect(loadExternalModelGovernance(dir, { silent: true })).toEqual({
      blockedModels: ['another-model'],
    });

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((() => true) as typeof process.stderr.write);
    try {
      await writeFile(filePath, '{not json', 'utf8');
      expect(loadExternalModelGovernance(dir, { silent: true })).toBeUndefined();
      expect(stderrSpy).not.toHaveBeenCalled();
      expect(loadExternalModelGovernance(dir)).toBeUndefined();
      expect(stderrSpy).toHaveBeenCalled();
      expect(String(stderrSpy.mock.calls[0]?.[0] ?? '')).toContain(MODEL_GOVERNANCE_FILE);

      stderrSpy.mockClear();
      await writeFile(filePath, JSON.stringify({ hiddenModels: 'not-an-array' }), 'utf8');
      expect(loadExternalModelGovernance(dir, { silent: true })).toBeUndefined();
      expect(loadExternalModelGovernance(dir)).toBeUndefined();
      expect(stderrSpy).toHaveBeenCalled();
    } finally {
      stderrSpy.mockRestore();
    }
    expect(await readdir(dir)).toEqual([MODEL_GOVERNANCE_FILE]);
  });

  it('exposes governance fields in MCP input schemas', () => {
    expect(ModelGovernancePolicyInputSchema.shape.hiddenModels).toBeDefined();
    expect(ModelGovernancePolicyInputSchema.shape.blockedModels).toBeDefined();
    expect(ModelGovernancePolicyInputSchema.shape.pinnedModels).toBeDefined();
    expect(ModelGovernancePolicyInputSchema.shape.modelTiers).toBeDefined();
    expect(ModelGovernancePolicyInputSchema.shape.modelNotes).toBeDefined();
    expect(ModelGovernanceConfigInputSchema.shape.agents).toBeDefined();
    expect(ListAgentsInputSchema.parse({ includeHiddenModels: true }).includeHiddenModels).toBe(
      true,
    );
    expect(
      AppUpdateSettingsInputSchema.parse({
        modelGovernance: { hiddenModels: ['a'], agents: { dsh: { priority: ['p'] } } },
      }).modelGovernance,
    ).toBeDefined();
    expect(AppUpdateSettingsInputSchema.parse({ modelGovernance: null }).modelGovernance).toBeNull();
    const saveBase = {
      id: 'custom-gov',
      name: 'Custom Gov',
      protocol: 'cli' as const,
      command: 'node',
    };
    expect(
      AppSaveAgentInputSchema.parse({
        ...saveBase,
        modelGovernance: { blockedModels: ['b'] },
      }).modelGovernance,
    ).toEqual({ blockedModels: ['b'] });
    expect(
      AppSaveAgentInputSchema.parse({ ...saveBase, modelGovernance: null }).modelGovernance,
    ).toBeNull();
  });
});

describe('model governance integration', () => {
  it('persists, normalizes, merges, and clears model governance in ConfigStore', async () => {
    const dir = await makeTempDir('ac-gov-store-');
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'dsh',
        agents: [
          {
            id: 'dsh',
            name: 'DSH',
            protocol: 'acp',
            command: 'dsh',
            args: ['--profile', 'acp'],
            enabled: true,
            modelGovernance: {
              hiddenModels: [' h1 ', 'h1'],
              priority: [' dsh-pin '],
              modelTiers: { m: ' fast ' },
            },
          },
          {
            id: 'custom-gov',
            name: 'Custom',
            protocol: 'cli',
            command: 'node',
            args: [],
            enabled: true,
          },
        ],
        modelGovernance: {
          blockedModels: ['global-b', 'global-b'],
          priority: [' gpin '],
          agents: {
            dsh: {
              blockedModels: ['sg-b'],
              modelNotes: { '*': ' global note ' },
            },
          },
        },
      }),
      'utf8',
    );

    const store = new ConfigStore(dir);
    const loaded = await store.load();
    expect(existsSync(path.join(dir, MODEL_GOVERNANCE_FILE))).toBe(false);
    expect(loaded.modelGovernance?.blockedModels).toEqual(['global-b']);
    expect(loaded.modelGovernance?.pinnedModels).toEqual(['gpin']);
    expect(loaded.modelGovernance?.agents?.dsh).toEqual({
      blockedModels: ['sg-b'],
      modelNotes: { '*': 'global note' },
    });
    const loadedDsh = loaded.agents.find((agent) => agent.id === 'dsh');
    expect(loadedDsh?.modelGovernance).toEqual({
      hiddenModels: ['h1'],
      pinnedModels: ['dsh-pin'],
      modelTiers: { m: 'fast' },
    });

    const externalPath = path.join(dir, MODEL_GOVERNANCE_FILE);
    await writeFile(
      externalPath,
      JSON.stringify({
        hiddenModels: ['ext-h'],
        pinnedModels: ['ext-p'],
        modelTiers: { m: 'ext-tier' },
        agents: {
          dsh: {
            blockedModels: ['ext-b'],
            modelTiers: { m: 'ext-agent-tier' },
          },
        },
      }),
      'utf8',
    );
    expect(store.getExternalModelGovernance()).toEqual({
      hiddenModels: ['ext-h'],
      pinnedModels: ['ext-p'],
      modelTiers: { m: 'ext-tier' },
      agents: { dsh: { blockedModels: ['ext-b'], modelTiers: { m: 'ext-agent-tier' } } },
    });
    expect(store.getExternalModelGovernanceStamp()).toMatch(/^\d+:\d+$/);

    const effective = store.getEffectiveModelGovernance('dsh');
    expect(effective.hiddenModels).toEqual(['h1', 'ext-h']);
    expect(effective.blockedModels).toEqual(['sg-b', 'ext-b', 'global-b']);
    expect(effective.pinnedModels).toEqual(['dsh-pin', 'gpin', 'ext-p']);
    expect(effective.modelTiers?.m).toBe('fast');
    expect(effective.modelNotes?.['*']).toBe('global note');

    await writeFile(
      externalPath,
      JSON.stringify({
        hiddenModels: ['ext-h2'],
        pinnedModels: ['ext-p2'],
        agents: {
          dsh: {
            blockedModels: ['ext-b2'],
            modelTiers: { m: 'ext-agent-tier2' },
            modelNotes: { '*': 'external agent note' },
          },
        },
      }),
      'utf8',
    );
    const effectiveAfterExternalEdit = store.getEffectiveModelGovernance('dsh');
    expect(effectiveAfterExternalEdit.hiddenModels).toEqual(['h1', 'ext-h2']);
    expect(effectiveAfterExternalEdit.blockedModels).toEqual(['sg-b', 'ext-b2', 'global-b']);
    expect(effectiveAfterExternalEdit.pinnedModels).toEqual(['dsh-pin', 'gpin', 'ext-p2']);
    expect(effectiveAfterExternalEdit.modelTiers?.m).toBe('fast');
    expect(effectiveAfterExternalEdit.modelNotes?.['*']).toBe('global note');

    await store.updateSettings({
      modelGovernance: {
        hiddenModels: [' new-h ', 'new-h'],
        priority: [' new-pin '],
        agents: { dsh: { blockedModels: ['new-b'] } },
      } as ModelGovernanceConfig,
    });
    expect(store.getSettings().modelGovernance).toEqual({
      hiddenModels: ['new-h'],
      pinnedModels: ['new-pin'],
      agents: { dsh: { blockedModels: ['new-b'] } },
    });
    expect(store.getEffectiveModelGovernance('dsh').blockedModels).toEqual(['new-b', 'ext-b2']);
    const onDisk = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')) as {
      modelGovernance?: ModelGovernanceConfig;
    };
    expect(onDisk.modelGovernance?.hiddenModels).toEqual(['new-h']);
    expect(onDisk.modelGovernance?.pinnedModels).toEqual(['new-pin']);

    await store.saveAgent({
      id: 'custom-gov',
      name: 'Custom',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
      modelGovernance: {
        blockedModels: [' x ', 'x'],
        priority: [' cp '],
        modelNotes: { '*': ' note ' },
      } as ModelGovernancePolicy,
    });
    expect(store.getAgent('custom-gov')?.modelGovernance).toEqual({
      blockedModels: ['x'],
      pinnedModels: ['cp'],
      modelNotes: { '*': 'note' },
    });

    const reloaded = new ConfigStore(dir);
    const reloadedSettings = await reloaded.load();
    expect(reloadedSettings.modelGovernance?.hiddenModels).toEqual(['new-h']);
    expect(reloaded.getAgent('custom-gov')?.modelGovernance?.blockedModels).toEqual(['x']);

    await reloaded.updateSettings({ modelGovernance: null });
    expect(reloaded.getSettings().modelGovernance).toBeUndefined();
    const reloadedAfterClear = new ConfigStore(dir);
    expect((await reloadedAfterClear.load()).modelGovernance).toBeUndefined();

    await reloadedAfterClear.updateSettings({
      modelGovernance: { hiddenModels: ['   '] },
    });
    expect(reloadedAfterClear.getSettings().modelGovernance).toBeUndefined();

    await reloadedAfterClear.saveAgent({
      id: 'custom-gov',
      name: 'Custom',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
    });
    expect(reloadedAfterClear.getAgent('custom-gov')?.modelGovernance).toBeUndefined();
  });

  it('applies governance in AdapterRegistry without restarting adapters or mutating raw probes', async () => {
    const dataDir = await makeTempDir('ac-gov-reg-');
    const store = new ConfigStore(dataDir);
    await store.load();
    const rawModels: ModelOption[] = [
      { value: 'm-safe', name: 'Safe', provider: 'p' },
      { value: 'm-hidden', name: 'Hidden', provider: 'p' },
      { value: 'm-blocked', name: 'Blocked', provider: 'p' },
      { value: 'm-pinned', name: 'Pinned', provider: 'p', description: 'Pinned base' },
    ];
    const created: GovernanceStubAdapter[] = [];
    const registry = new AdapterRegistry(store, (cfg) => {
      const adapter = new GovernanceStubAdapter(cfg, rawModels);
      created.push(adapter);
      return adapter;
    });
    const customAdapters = () => created.filter((adapter) => adapter.config.id === 'custom-gov');

    try {
      await store.saveAgent({
        id: 'custom-gov',
        name: 'Custom Gov',
        protocol: 'cli',
        command: 'node',
        args: [],
        enabled: true,
        modelGovernance: {
          hiddenModels: ['m-hidden'],
          blockedModels: ['m-blocked'],
          pinnedModels: ['m-pinned'],
          modelTiers: { 'm-pinned': 'fast' },
          modelNotes: { 'm-pinned': 'top pick' },
        },
      });

      const first = await registry.listRuntimeInfo();
      const info1 = first.find((agent) => agent.id === 'custom-gov')!;
      expect(info1.models.map((model) => model.value)).toEqual(['m-pinned', 'm-safe']);
      expect(info1.hiddenModelCount).toBe(1);
      expect(info1.blockedModelCount).toBe(1);
      expect(info1.models[0]).toMatchObject({
        value: 'm-pinned',
        name: 'Pinned',
        provider: 'p',
        pinned: true,
        tier: 'fast',
        note: 'top pick',
      });
      expect(info1.models[0]?.description).toBe('[fast] top pick | Pinned base');
      expect(customAdapters()).toHaveLength(1);
      expect(customAdapters()[0]?.probeCount).toBe(1);
      const adapterBefore = registry.getAdapter('custom-gov');
      expect(adapterBefore).toBe(customAdapters()[0]);
      expect(rawModels.every((model) => model.hidden === undefined && model.pinned === undefined)).toBe(
        true,
      );
      expect(customAdapters()[0]?.getCachedProbe()?.models).toHaveLength(4);

      const withHidden = await registry.listRuntimeInfo({ includeHiddenModels: true });
      const infoHidden = withHidden.find((agent) => agent.id === 'custom-gov')!;
      const byValue = new Map(infoHidden.models.map((model) => [model.value, model]));
      expect(byValue.get('m-hidden')?.hidden).toBe(true);
      expect(byValue.get('m-hidden')?.blocked).toBeUndefined();
      expect(byValue.get('m-blocked')?.hidden).toBe(true);
      expect(byValue.get('m-blocked')?.blocked).toBe(true);
      expect(infoHidden.hiddenModelCount).toBe(1);
      expect(infoHidden.blockedModelCount).toBe(1);
      expect(customAdapters()[0]?.probeCount).toBe(1);

      const agent = store.getAgent('custom-gov')!;
      await store.saveAgent({ ...agent, modelGovernance: { pinnedModels: ['m-safe'] } });
      await registry.syncFromConfig();
      expect(customAdapters()).toHaveLength(1);
      expect(customAdapters()[0]?.disposeCount).toBe(0);
      expect(registry.getAdapter('custom-gov')).toBe(adapterBefore);

      const afterChange = await registry.listRuntimeInfo();
      const info2 = afterChange.find((agentInfo) => agentInfo.id === 'custom-gov')!;
      expect(info2.models.map((model) => model.value)).toEqual([
        'm-safe',
        'm-hidden',
        'm-blocked',
        'm-pinned',
      ]);
      expect(info2.models[0]?.pinned).toBe(true);
      expect(info2.models[0]?.tier).toBeUndefined();
      expect(info2.hiddenModelCount).toBeUndefined();
      expect(info2.blockedModelCount).toBeUndefined();
      expect(customAdapters()[0]?.probeCount).toBe(1);
      expect(customAdapters()[0]?.disposeCount).toBe(0);
    } finally {
      await registry.dispose();
    }
  });

  it('blocks TaskManager dispatch for blocked models, allows hidden-only models, and invalidates dashboard versions on external edits', async () => {
    const dataDir = await makeTempDir('ac-gov-tm-');
    const workspaceDir = await makeTempDir('ac-gov-ws-');
    const store = new ConfigStore(dataDir);
    await store.load();
    await store.updateSettings({ autoWorktree: false });
    const rawModels: ModelOption[] = [
      { value: 'safe-model', name: 'Safe Model' },
      { value: 'hidden-model', name: 'Hidden Model' },
      { value: 'blocked-model', name: 'Blocked Model' },
      { value: 'raw-paid', name: 'Friendly Paid Name' },
    ];
    const created: GovernanceStubAdapter[] = [];
    const registry = new AdapterRegistry(store, (cfg) => {
      const adapter = new GovernanceStubAdapter(cfg, rawModels, {
        primeCachedProbe: cfg.id === 'custom-gov',
      });
      created.push(adapter);
      return adapter;
    });
    const manager = new TaskManager(store, registry);

    try {
      await manager.load();
      await store.saveAgent({
        id: 'custom-gov',
        name: 'Custom Gov',
        protocol: 'cli',
        command: 'node',
        args: [],
        enabled: true,
        defaultModel: 'blocked-model',
        modelGovernance: {
          hiddenModels: ['hidden-model'],
          blockedModels: ['blocked-model', 'Friendly Paid Name'],
        },
      });

      registry.getAdapter('custom-gov');
      const customAdapter = created.find((adapter) => adapter.config.id === 'custom-gov');
      expect(customAdapter).toBeDefined();

      await expect(
        manager.dispatchTask({
          prompt: 'blocked default',
          cwd: workspaceDir,
          agentId: 'custom-gov',
          waitMs: 500,
        }),
      ).rejects.toThrow(
        'Model "blocked-model" is blocked by local model governance for agent "custom-gov" (matched "blocked-model").',
      );

      await expect(
        manager.dispatchTask({
          prompt: 'blocked explicit',
          cwd: workspaceDir,
          agentId: 'custom-gov',
          model: 'blocked-model',
          waitMs: 500,
        }),
      ).rejects.toThrow('blocked by local model governance');

      await expect(
        manager.dispatchTask({
          prompt: 'blocked via raw display name',
          cwd: workspaceDir,
          agentId: 'custom-gov',
          model: 'raw-paid',
          waitMs: 500,
        }),
      ).rejects.toThrow('(matched "Friendly Paid Name")');
      expect(customAdapter?.turnRequests).toHaveLength(0);

      const hiddenTask = await manager.dispatchTask({
        prompt: 'run hidden only',
        cwd: workspaceDir,
        agentId: 'custom-gov',
        model: 'hidden-model',
        waitMs: 5000,
      });
      expect(hiddenTask.status).toBe('completed');
      expect(hiddenTask.model).toBe('hidden-model');
      expect(customAdapter?.turnRequests).toHaveLength(1);
      expect(customAdapter?.turnRequests[0]?.model).toBe('hidden-model');

      const state1 = await manager.getDashboardState({ includeUsage: false });
      expect(state1.stateVersion).toBeTruthy();
      await writeFile(
        path.join(dataDir, MODEL_GOVERNANCE_FILE),
        JSON.stringify({ hiddenModels: ['safe-model'] }),
        'utf8',
      );
      const stateOrUnchanged = await manager.getDashboardStateOrUnchanged({
        knownVersion: state1.stateVersion,
        includeUsage: false,
      });
      expect('unchanged' in stateOrUnchanged).toBe(false);
      if ('stateVersion' in stateOrUnchanged) {
        expect(stateOrUnchanged.stateVersion).not.toBe(state1.stateVersion);
        const unchanged = await manager.getDashboardStateOrUnchanged({
          knownVersion: stateOrUnchanged.stateVersion,
          includeUsage: false,
        });
        expect('unchanged' in unchanged && unchanged.unchanged).toBe(true);
      }
    } finally {
      manager.dispose();
      await registry.dispose();
    }
  });

  it('exposes governance through MCP list_agents, app_update_settings, and app_save_agent', async () => {
    const dataDir = await makeTempDir('ac-gov-mcp-');
    const store = new ConfigStore(dataDir);
    await store.load();
    await store.updateSettings({ toolProfile: 'full' });
    const rawModels: ModelOption[] = [
      { value: 'safe-model', name: 'Safe Model', description: 'Safe base' },
      { value: 'hidden-model', name: 'Hidden Model' },
      { value: 'blocked-model', name: 'Blocked Model' },
    ];
    const registry = new AdapterRegistry(store, (cfg) => {
      return new GovernanceStubAdapter(cfg, cfg.id === 'custom-gov' ? rawModels : []);
    });
    const manager = new TaskManager(store, registry);
    await manager.load();
    const server = createCommanderMcpServer({
      configStore: store,
      registry,
      taskManager: manager,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: 'model-governance-test-client', version: '0.1.0' },
      { capabilities: {} },
    );
    await client.connect(clientTransport);

    try {
      const saveRes = await client.callTool({
        name: 'app_save_agent',
        arguments: {
          id: 'custom-gov',
          name: 'Custom Gov',
          protocol: 'cli',
          command: 'node',
          args: ['-v'],
          enabled: true,
          modelGovernance: {
            hiddenModels: ['hidden-model'],
            blockedModels: ['blocked-model'],
            priority: ['safe-model'],
            modelTiers: { 'safe-model': 'fast' },
            modelNotes: { 'safe-model': 'preferred' },
          },
        },
      });
      expect(saveRes.isError).not.toBe(true);
      expect(store.getAgent('custom-gov')?.modelGovernance).toEqual({
        hiddenModels: ['hidden-model'],
        blockedModels: ['blocked-model'],
        pinnedModels: ['safe-model'],
        modelTiers: { 'safe-model': 'fast' },
        modelNotes: { 'safe-model': 'preferred' },
      });

      const listRes = await client.callTool({ name: 'list_agents', arguments: {} });
      expect(listRes.isError).not.toBe(true);
      const payload = listRes.structuredContent as {
        agents: Array<{
          id: string;
          models: ModelOption[];
          hiddenModelCount?: number;
          blockedModelCount?: number;
        }>;
      };
      const custom = payload.agents.find((agent) => agent.id === 'custom-gov');
      expect(custom).toBeDefined();
      expect(custom?.models.map((model) => model.value)).toEqual(['safe-model']);
      expect(custom?.models[0]).toMatchObject({
        value: 'safe-model',
        pinned: true,
        tier: 'fast',
        note: 'preferred',
        description: '[fast] preferred | Safe base',
      });
      expect(custom?.hiddenModelCount).toBe(1);
      expect(custom?.blockedModelCount).toBe(1);
      const listText = (listRes.content as Array<{ type: string; text?: string }>)
        .map((item) => item.text ?? '')
        .join('\n');
      const summaryLine = listText
        .split('\n')
        .find((line) => line.startsWith('- custom-gov '));
      expect(summaryLine).toContain('hidden=1');
      expect(summaryLine).toContain('blocked=1');

      const hiddenRes = await client.callTool({
        name: 'list_agents',
        arguments: { includeHiddenModels: true },
      });
      expect(hiddenRes.isError).not.toBe(true);
      const hiddenPayload = hiddenRes.structuredContent as typeof payload;
      const hiddenCustom = hiddenPayload.agents.find((agent) => agent.id === 'custom-gov');
      expect(hiddenCustom?.models.map((model) => model.value).sort()).toEqual([
        'blocked-model',
        'hidden-model',
        'safe-model',
      ]);
      const hiddenByValue = new Map(
        (hiddenCustom?.models ?? []).map((model) => [model.value, model]),
      );
      expect(hiddenByValue.get('hidden-model')?.hidden).toBe(true);
      expect(hiddenByValue.get('hidden-model')?.blocked).toBeUndefined();
      expect(hiddenByValue.get('blocked-model')?.hidden).toBe(true);
      expect(hiddenByValue.get('blocked-model')?.blocked).toBe(true);
      expect(hiddenCustom?.hiddenModelCount).toBe(1);
      expect(hiddenCustom?.blockedModelCount).toBe(1);

      const updateRes = await client.callTool({
        name: 'app_update_settings',
        arguments: {
          modelGovernance: {
            hiddenModels: ['global-hidden'],
            blockedModels: ['global-blocked'],
            priority: ['global-pin'],
          },
        },
      });
      expect(updateRes.isError).not.toBe(true);
      expect(store.getSettings().modelGovernance).toEqual({
        hiddenModels: ['global-hidden'],
        blockedModels: ['global-blocked'],
        pinnedModels: ['global-pin'],
      });

      const clearSettingsRes = await client.callTool({
        name: 'app_update_settings',
        arguments: { modelGovernance: null },
      });
      expect(clearSettingsRes.isError).not.toBe(true);
      expect(store.getSettings().modelGovernance).toBeUndefined();

      const clearAgentRes = await client.callTool({
        name: 'app_save_agent',
        arguments: {
          id: 'custom-gov',
          name: 'Custom Gov',
          protocol: 'cli',
          command: 'node',
          args: ['-v'],
          enabled: true,
          modelGovernance: null,
        },
      });
      expect(clearAgentRes.isError).not.toBe(true);
      expect(store.getAgent('custom-gov')?.modelGovernance).toBeUndefined();

      const emptyAgentRes = await client.callTool({
        name: 'app_save_agent',
        arguments: {
          id: 'custom-gov',
          name: 'Custom Gov',
          protocol: 'cli',
          command: 'node',
          args: ['-v'],
          enabled: true,
          modelGovernance: { hiddenModels: ['   '] },
        },
      });
      expect(emptyAgentRes.isError).not.toBe(true);
      expect(store.getAgent('custom-gov')?.modelGovernance).toBeUndefined();
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      manager.dispose();
      await registry.dispose();
    }
  });
});
