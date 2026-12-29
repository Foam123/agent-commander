import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  agent as createAcpAgentApp,
  methods,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AcpAdapter,
  PROBE_CACHE_ERROR_TTL_MS as ACP_PROBE_CACHE_ERROR_TTL_MS,
  PROBE_CACHE_HEALTHY_TTL_MS,
  PROBE_CACHE_NEGATIVE_TTL_MS,
  PROBE_CACHE_TIMEOUT_TTL_MS as ACP_PROBE_CACHE_TIMEOUT_TTL_MS,
} from '../src/server/adapters/acp-adapter.js';
import { CliAdapter } from '../src/server/adapters/cli-adapter.js';
import {
  AdapterRegistry,
  PROBE_CACHE_ERROR_TTL_MS,
  PROBE_CACHE_TIMEOUT_TTL_MS,
  PROBE_TIMEOUT_MS,
} from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import {
  createCommanderMcpServer,
  DEFAULT_LIST_AGENTS_PROBE_WAIT_MS,
  PANEL_URI,
} from '../src/server/mcp/server.js';
import {
  TaskManager,
  type DashboardStateOptions,
  type DashboardStateOrUnchangedOptions,
} from '../src/server/tasks/manager.js';
import { UsageLedger } from '../src/server/usage/ledger.js';
import type {
  AgentConfig,
  AgentRuntimeInfo,
  CommanderSettings,
  DashboardState,
  DashboardStateUnchanged,
  TaskRecord,
  WorkflowRecord,
} from '../src/shared/types.js';

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

async function makeTempDir(prefix = 'ac-panel-eff-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (!cleanup) continue;
    try {
      await cleanup();
    } catch {
      // Best-effort test cleanup.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeAgent(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    name: `Agent ${id}`,
    protocol: 'cli',
    command: process.execPath,
    args: [],
    enabled: true,
    ...overrides,
  };
}

function makeProbeResult(
  agentId: string,
  overrides: Partial<AdapterProbeResult> = {},
): AdapterProbeResult {
  return {
    installed: true,
    resolvedExecutable: `/mock/${agentId}`,
    connected: true,
    models: [{ value: `${agentId}-model`, name: `${agentId} Model` }],
    reasoningOptions: [],
    probedAt: Date.now(),
    ...overrides,
  };
}

interface ProbeCall {
  cwd?: string;
  force?: boolean;
  preferredModel?: string;
  signal?: AbortSignal;
}

class MockAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  readonly probeCalls: ProbeCall[] = [];
  activeProbes = 0;
  maxActiveProbes = 0;
  probeHandler?: (call: ProbeCall) => Promise<AdapterProbeResult>;
  turnHandler?: (
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ) => Promise<AdapterTurnResult>;
  knownInstallInfo?: { installed: boolean; resolvedExecutable?: string };
  cachedProbe?: AdapterProbeResult;

  constructor(config: AgentConfig) {
    this.config = config;
  }

  isConnected(): boolean {
    return true;
  }

  getCachedProbe(): AdapterProbeResult | undefined {
    return this.cachedProbe;
  }

  getKnownInstallInfo(): { installed: boolean; resolvedExecutable?: string } | undefined {
    return this.knownInstallInfo;
  }

  async probe(
    cwd?: string,
    force?: boolean,
    preferredModel?: string,
    signal?: AbortSignal,
  ): Promise<AdapterProbeResult> {
    const call: ProbeCall = { cwd, force, preferredModel, signal };
    this.probeCalls.push(call);
    this.activeProbes += 1;
    this.maxActiveProbes = Math.max(this.maxActiveProbes, this.activeProbes);
    try {
      if (this.probeHandler) return await this.probeHandler(call);
      return makeProbeResult(this.config.id);
    } finally {
      this.activeProbes -= 1;
    }
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    if (this.turnHandler) return await this.turnHandler(request, callbacks);
    const sessionId = `ses_${this.config.id}`;
    callbacks.onSessionCreated?.(sessionId);
    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `done:${request.prompt}`,
      usage: { used: 10, size: 1000, totalTokens: 10, inputTokens: 6, outputTokens: 4 },
    };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

function createFakeConfigStore(agents: AgentConfig[]): ConfigStore {
  const settings: CommanderSettings = {
    commanderEnabled: true,
    defaultPermission: 'workspace-write',
    defaultAgentId: agents[0]?.id ?? 'dsh',
    autoWorktree: false,
    defaultWaitMs: 1000,
    agents,
  };
  return {
    dataDir: os.tmpdir(),
    getSettings: () => structuredClone(settings),
    getRevision: () => 0,
  } as unknown as ConfigStore;
}

function createMockAcpApp(options?: { error?: Error }) {
  let newSessionCalls = 0;
  const app = createAcpAgentApp({ name: 'panel-acp-mock' })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'panel-mock', version: '1.0.0' },
      agentCapabilities: {},
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async () => {
      newSessionCalls += 1;
      if (options?.error) throw options.error;
      return { sessionId: `ses_panel_${newSessionCalls}` };
    })
    .onRequest(methods.agent.session.close, async () => ({}));
  return { app, getNewSessionCalls: () => newSessionCalls };
}

class FakeRegistry {
  probeRevision = 0;
  probing = false;
  readonly probeListeners = new Set<() => void>();
  readonly listRuntimeInfoCalls: Array<Record<string, unknown>> = [];

  constructor(
    private readonly configStore: ConfigStore,
    private readonly adapter: ExternalAgentAdapter,
  ) {}

  getAdapter(): ExternalAgentAdapter {
    return this.adapter;
  }

  async listRuntimeInfo(options?: Record<string, unknown>): Promise<AgentRuntimeInfo[]> {
    this.listRuntimeInfoCalls.push(options ?? {});
    return this.configStore.getSettings().agents.map((cfg) => ({
      id: cfg.id,
      name: cfg.name,
      protocol: cfg.protocol,
      enabled: cfg.enabled,
      builtin: Boolean(cfg.builtin),
      command: cfg.command,
      args: [...cfg.args],
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      ...(this.probing ? { probing: true } : {}),
    }));
  }

  getProbeRevision(): number {
    return this.probeRevision;
  }

  isProbing(): boolean {
    return this.probing;
  }

  onProbeUpdate(listener: () => void): () => void {
    this.probeListeners.add(listener);
    return () => {
      this.probeListeners.delete(listener);
    };
  }

  bumpProbe(probing = false): void {
    this.probeRevision += 1;
    this.probing = probing;
    for (const listener of [...this.probeListeners]) {
      listener();
    }
  }

  async syncFromConfig(): Promise<void> {}
}

async function createManagerForTest(configure?: (adapter: MockAdapter) => void) {
  const dataDir = await makeTempDir('ac-panel-mgr-data-');
  const workspace = await makeTempDir('ac-panel-mgr-ws-');
  const store = new ConfigStore(dataDir);
  await store.load();
  const config = makeAgent('panel-agent');
  await store.saveAgent(config);
  await store.updateSettings({ autoWorktree: false, defaultAgentId: config.id });
  const adapter = new MockAdapter(config);
  configure?.(adapter);
  const registry = new FakeRegistry(store, adapter);
  const manager = new TaskManager(store, registry as unknown as AdapterRegistry);
  await manager.load();
  cleanups.push(() => {
    manager.dispose();
  });
  return { dataDir, workspace, store, config, adapter, registry, manager };
}

function makeMinimalDashboardState(settings: CommanderSettings): DashboardState {
  return {
    settings,
    agents: [],
    tasks: [],
    pendingApprovals: [],
    serverTime: Date.now(),
  };
}

async function connectServer(deps: {
  configStore: ConfigStore;
  registry: AdapterRegistry;
  taskManager: TaskManager;
}): Promise<{ server: McpServer; client: Client }> {
  const server = createCommanderMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client(
    { name: 'panel-efficiency-test-client', version: '0.1.0' },
    { capabilities: {} },
  );
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  });
  return { server, client };
}

describe('ConfigStore and UsageLedger revisions', () => {
  it('ConfigStore bumps revision on load and every mutating method', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    expect(store.getRevision()).toBe(0);
    await store.load();
    const r1 = store.getRevision();
    expect(r1).toBeGreaterThan(0);

    await store.updateSettings({ defaultPermission: 'read-only' });
    const r2 = store.getRevision();
    expect(r2).toBeGreaterThan(r1);

    await store.updateSchedulingSettings({ maxConcurrentTasks: 3 });
    const r3 = store.getRevision();
    expect(r3).toBeGreaterThan(r2);

    await store.saveAgent(makeAgent('rev-agent'));
    const r4 = store.getRevision();
    expect(r4).toBeGreaterThan(r3);

    await store.saveAgentQuota({
      agentId: 'rev-agent',
      enforcement: 'warn',
      dailyTokenLimit: 1000,
    });
    const r5 = store.getRevision();
    expect(r5).toBeGreaterThan(r4);

    await store.deleteAgentQuota('rev-agent');
    const r6 = store.getRevision();
    expect(r6).toBeGreaterThan(r5);

    await store.deleteAgent('rev-agent');
    const r7 = store.getRevision();
    expect(r7).toBeGreaterThan(r6);
  });

  it('UsageLedger bumps revision on load, recordTask, recordRequestStart, and reset', async () => {
    const dir = await makeTempDir();
    const ledger = new UsageLedger(dir);
    expect(ledger.getRevision()).toBe(0);
    await ledger.load();
    const r1 = ledger.getRevision();
    expect(r1).toBeGreaterThan(0);

    ledger.recordRequestStart('dsh', Date.now(), 't1');
    const r2 = ledger.getRevision();
    expect(r2).toBeGreaterThan(r1);

    const now = Date.now();
    await ledger.recordTask({
      taskId: 't1',
      agentId: 'dsh',
      agentName: 'DSH',
      permission: 'workspace-write',
      prompt: 'p',
      requestedCwd: process.cwd(),
      effectiveCwd: process.cwd(),
      isolation: 'none',
      status: 'completed',
      outputText: 'ok',
      toolActivities: [],
      pendingApprovals: [],
      createdAt: now - 100,
      updatedAt: now,
      completedAt: now,
      usage: { used: 10, size: 100, totalTokens: 10, inputTokens: 6, outputTokens: 4 },
    });
    const r3 = ledger.getRevision();
    expect(r3).toBeGreaterThan(r2);

    await ledger.reset();
    const r4 = ledger.getRevision();
    expect(r4).toBeGreaterThan(r3);
  });
});

describe('AdapterRegistry probing efficiency', () => {
  it('probes in parallel with bounded concurrency and preserves settings order', async () => {
    const agents = Array.from({ length: 8 }, (_v, i) => makeAgent(`agent-${i}`));
    const adapters = new Map<string, MockAdapter>();
    let activeProbes = 0;
    let maxActiveProbes = 0;
    const registry = new AdapterRegistry(createFakeConfigStore(agents), (cfg) => {
      const adapter = new MockAdapter(cfg);
      adapter.probeHandler = async () => {
        activeProbes += 1;
        maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
        try {
          await sleep(60);
          return makeProbeResult(cfg.id);
        } finally {
          activeProbes -= 1;
        }
      };
      adapters.set(cfg.id, adapter);
      return adapter;
    });
    cleanups.push(() => registry.dispose());

    const startedAt = Date.now();
    const infos = await registry.listRuntimeInfo();
    const elapsed = Date.now() - startedAt;

    expect(infos.map((info) => info.id)).toEqual(agents.map((agent) => agent.id));
    expect(infos.every((info) => info.installed && info.connected)).toBe(true);
    for (const adapter of adapters.values()) {
      expect(adapter.probeCalls).toHaveLength(1);
    }
    expect(maxActiveProbes).toBe(4);
    // Serial probing would take 8 * 60ms = 480ms; two waves of 4 should stay well below that.
    expect(elapsed).toBeLessThan(400);

    // Fresh registry cache prevents redundant probes on subsequent reads.
    await registry.listRuntimeInfo();
    for (const adapter of adapters.values()) {
      expect(adapter.probeCalls).toHaveLength(1);
    }
  });

  it('deduplicates concurrent probes for the same agent (single-flight)', async () => {
    const agent = makeAgent('single-flight');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = new MockAdapter(agent);
    let probeCount = 0;
    adapter.probeHandler = async () => {
      probeCount += 1;
      await gate;
      return makeProbeResult(agent.id);
    };
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());

    const first = registry.listRuntimeInfo({ forceProbe: true });
    const second = registry.listRuntimeInfo({ forceProbe: true });
    await waitUntil(() => probeCount === 1);
    await sleep(20);
    expect(probeCount).toBe(1);
    release();
    const [firstInfos, secondInfos] = await Promise.all([first, second]);
    expect(firstInfos[0]?.id).toBe(agent.id);
    expect(secondInfos[0]?.id).toBe(agent.id);
    expect(probeCount).toBe(1);
  });

  it('returns probing placeholders immediately in backgroundProbe mode and notifies on completion', async () => {
    const agent = makeAgent('background');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = new MockAdapter(agent);
    adapter.probeHandler = async () => {
      await gate;
      return makeProbeResult(agent.id, { models: [{ value: 'bg-model', name: 'BG Model' }] });
    };
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());

    const observed: Array<{ revision: number; probing: boolean }> = [];
    const listener = vi.fn(() => {
      observed.push({ revision: registry.getProbeRevision(), probing: registry.isProbing() });
    });
    const unsubscribe = registry.onProbeUpdate(listener);

    const startedAt = Date.now();
    const first = await registry.listRuntimeInfo({ backgroundProbe: true });
    expect(Date.now() - startedAt).toBeLessThan(150);
    expect(first).toHaveLength(1);
    expect(first[0]?.probing).toBe(true);
    expect(first[0]?.installed).toBe(false);
    expect(registry.isProbing()).toBe(true);
    expect(adapter.probeCalls).toHaveLength(1);

    // Repeated background reads stay non-blocking and reuse the in-flight probe.
    const second = await registry.listRuntimeInfo({ backgroundProbe: true });
    expect(second[0]?.probing).toBe(true);
    expect(adapter.probeCalls).toHaveLength(1);
    expect(registry.getProbeRevision()).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    release();
    await waitUntil(() => listener.mock.calls.length === 1 && !registry.isProbing());
    expect(registry.getProbeRevision()).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observed[0]).toEqual({ revision: 1, probing: false });

    const cached = await registry.listRuntimeInfo({ backgroundProbe: true });
    expect(cached[0]?.probing).toBeUndefined();
    expect(cached[0]?.installed).toBe(true);
    expect(cached[0]?.models).toEqual([{ value: 'bg-model', name: 'BG Model' }]);
    expect(adapter.probeCalls).toHaveLength(1);
    unsubscribe();
  });

  it('reports installed=true immediately in backgroundProbe mode when adapter implements detectInstalled', async () => {
    const agent = makeAgent('detect-background');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    class DetectableMockAdapter extends MockAdapter {
      detectCalls = 0;
      async detectInstalled(): Promise<{ installed: boolean; resolvedExecutable?: string }> {
        this.detectCalls += 1;
        const info = { installed: true, resolvedExecutable: `/mock/${this.config.id}.exe` };
        this.knownInstallInfo = info;
        return info;
      }
    }
    const adapter = new DetectableMockAdapter(agent);
    adapter.probeHandler = async () => {
      await gate;
      return makeProbeResult(agent.id);
    };
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());

    const first = await registry.listRuntimeInfo({ backgroundProbe: true });
    expect(first[0]?.installed).toBe(true);
    expect(first[0]?.resolvedExecutable).toBe('/mock/detect-background.exe');
    expect(first[0]?.probing).toBe(true);
    expect(adapter.detectCalls).toBeGreaterThanOrEqual(1);
    expect(adapter.probeCalls).toHaveLength(1);

    release();
    await waitUntil(() => !registry.isProbing());
    const cached = await registry.listRuntimeInfo({ backgroundProbe: true });
    expect(cached[0]?.installed).toBe(true);
    expect(cached[0]?.probing).toBeUndefined();
  });

  it('returns installed=true probing=true after waitForProbeMs without aborting the in-flight probe', async () => {
    const agent = makeAgent('slow-cold');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    class DetectableMockAdapter extends MockAdapter {
      async detectInstalled(): Promise<{ installed: boolean; resolvedExecutable?: string }> {
        const info = { installed: true, resolvedExecutable: `/mock/${this.config.id}.exe` };
        this.knownInstallInfo = info;
        return info;
      }
    }
    const adapter = new DetectableMockAdapter(agent);
    adapter.probeHandler = async () => {
      await gate;
      return makeProbeResult(agent.id, {
        installed: true,
        resolvedExecutable: `/mock/${agent.id}.exe`,
        models: [{ value: 'slow-model', name: 'Slow Model' }],
      });
    };
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());
    const listener = vi.fn();
    registry.onProbeUpdate(listener);

    const startedAt = Date.now();
    const infos = await registry.listRuntimeInfo({ waitForProbeMs: 30 });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(20);
    expect(infos[0]?.installed).toBe(true);
    expect(infos[0]?.resolvedExecutable).toBe(`/mock/${agent.id}.exe`);
    expect(infos[0]?.probing).toBe(true);
    expect(adapter.probeCalls).toHaveLength(1);
    expect(adapter.probeCalls[0]?.signal?.aborted).toBe(false);
    expect(registry.isProbing()).toBe(true);

    release();
    await waitUntil(() => !registry.isProbing() && listener.mock.calls.length > 0);
    const cached = await registry.listRuntimeInfo({ waitForProbeMs: 30 });
    expect(cached[0]?.installed).toBe(true);
    expect(cached[0]?.probing).toBeUndefined();
    expect(cached[0]?.models).toEqual([{ value: 'slow-model', name: 'Slow Model' }]);
    expect(adapter.probeCalls).toHaveLength(1);
  });

  it('uses PROBE_CACHE_ERROR_TTL_MS for installed error probes and PROBE_CACHE_NEGATIVE_TTL_MS for uninstalled probes', async () => {
    const errorAgent = makeAgent('error-mock');
    const missingAgent = makeAgent('missing-mock');
    const adapters = new Map<string, MockAdapter>();
    const baseNow = 2_000_000;
    let now = baseNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

    const errorAdapter = new MockAdapter(errorAgent);
    errorAdapter.probeHandler = async () =>
      makeProbeResult(errorAgent.id, {
        probedAt: now,
        installed: true,
        connected: false,
        models: [],
        error: 'probe exploded',
      });
    const missingAdapter = new MockAdapter(missingAgent);
    missingAdapter.probeHandler = async () =>
      makeProbeResult(missingAgent.id, {
        probedAt: now,
        installed: false,
        connected: false,
        models: [],
      });
    adapters.set(errorAgent.id, errorAdapter);
    adapters.set(missingAgent.id, missingAdapter);

    const registry = new AdapterRegistry(
      createFakeConfigStore([errorAgent, missingAgent]),
      (cfg) => adapters.get(cfg.id)!,
    );
    cleanups.push(() => registry.dispose());

    await registry.listRuntimeInfo();
    expect(errorAdapter.probeCalls).toHaveLength(1);
    expect(missingAdapter.probeCalls).toHaveLength(1);

    now = baseNow + PROBE_CACHE_ERROR_TTL_MS - 1;
    await registry.listRuntimeInfo();
    expect(errorAdapter.probeCalls).toHaveLength(1);
    expect(missingAdapter.probeCalls).toHaveLength(1);

    now = baseNow + PROBE_CACHE_ERROR_TTL_MS;
    await registry.listRuntimeInfo();
    expect(errorAdapter.probeCalls).toHaveLength(2);
    expect(missingAdapter.probeCalls).toHaveLength(1);

    now = baseNow + PROBE_CACHE_NEGATIVE_TTL_MS;
    await registry.listRuntimeInfo();
    expect(missingAdapter.probeCalls).toHaveLength(2);
    nowSpy.mockRestore();
  });

  it('only force-probes targeted agentIds when forceProbe is true', async () => {
    const agents = ['a', 'b', 'c'].map((id) => makeAgent(id));
    const adapters = new Map<string, MockAdapter>();
    const registry = new AdapterRegistry(createFakeConfigStore(agents), (cfg) => {
      const adapter = new MockAdapter(cfg);
      adapters.set(cfg.id, adapter);
      return adapter;
    });
    cleanups.push(() => registry.dispose());

    await registry.listRuntimeInfo();
    for (const adapter of adapters.values()) {
      adapter.probeCalls.length = 0;
    }

    const infos = await registry.listRuntimeInfo({ forceProbe: true, agentIds: ['b'] });
    expect(infos.map((info) => info.id)).toEqual(['a', 'b', 'c']);
    expect(adapters.get('a')?.probeCalls).toHaveLength(0);
    expect(adapters.get('c')?.probeCalls).toHaveLength(0);
    expect(adapters.get('b')?.probeCalls).toHaveLength(1);
    expect(adapters.get('b')?.probeCalls[0]?.force).toBe(true);
  });

  it('uses tiered TTL cache (5m healthy / 10m negative) for adapters without probe-cache helpers', async () => {
    const healthyAgent = makeAgent('healthy-mock');
    const negativeAgent = makeAgent('negative-mock');
    const adapters = new Map<string, MockAdapter>();
    const healthNow = 1_000_000;
    let now = healthNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

    const healthyAdapter = new MockAdapter(healthyAgent);
    healthyAdapter.probeHandler = async () =>
      makeProbeResult(healthyAgent.id, { probedAt: now, installed: true });
    const negativeAdapter = new MockAdapter(negativeAgent);
    negativeAdapter.probeHandler = async () =>
      makeProbeResult(negativeAgent.id, { probedAt: now, installed: false, connected: false });
    adapters.set(healthyAgent.id, healthyAdapter);
    adapters.set(negativeAgent.id, negativeAdapter);

    const registry = new AdapterRegistry(
      createFakeConfigStore([healthyAgent, negativeAgent]),
      (cfg) => adapters.get(cfg.id)!,
    );
    cleanups.push(() => registry.dispose());

    await registry.listRuntimeInfo();
    expect(healthyAdapter.probeCalls).toHaveLength(1);
    expect(negativeAdapter.probeCalls).toHaveLength(1);

    now = healthNow + PROBE_CACHE_HEALTHY_TTL_MS - 1;
    await registry.listRuntimeInfo();
    expect(healthyAdapter.probeCalls).toHaveLength(1);
    expect(negativeAdapter.probeCalls).toHaveLength(1);

    now = healthNow + PROBE_CACHE_HEALTHY_TTL_MS;
    await registry.listRuntimeInfo();
    expect(healthyAdapter.probeCalls).toHaveLength(2);
    // Negative probe result keeps its 10 minute TTL.
    expect(negativeAdapter.probeCalls).toHaveLength(1);

    now = healthNow + PROBE_CACHE_NEGATIVE_TTL_MS;
    await registry.listRuntimeInfo();
    expect(negativeAdapter.probeCalls).toHaveLength(2);
    nowSpy.mockRestore();
  });

  it('times out hung probes without hanging and clears probing state', async () => {
    vi.useFakeTimers();
    const agent = makeAgent('hung');
    const adapter = new MockAdapter(agent);
    adapter.probeHandler = () => new Promise<AdapterProbeResult>(() => {});
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());

    const pending = registry.listRuntimeInfo();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    const infos = await pending;
    expect(infos[0]?.probeError).toContain('timed out');
    expect(infos[0]?.installed).toBe(false);
    expect(registry.isProbing()).toBe(false);
  });

  it('does not count probe queue wait time toward PROBE_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    const agents = Array.from({ length: 5 }, (_v, i) => makeAgent(`queued-${i}`));
    let activeProbes = 0;
    let maxActiveProbes = 0;
    const waveDuration = Math.floor(PROBE_TIMEOUT_MS * 0.8);
    const registry = new AdapterRegistry(createFakeConfigStore(agents), (cfg) => {
      const adapter = new MockAdapter(cfg);
      adapter.probeHandler = async () => {
        activeProbes += 1;
        maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
        try {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, waveDuration);
          });
          return makeProbeResult(cfg.id);
        } finally {
          activeProbes -= 1;
        }
      };
      return adapter;
    });
    cleanups.push(() => registry.dispose());

    const pending = registry.listRuntimeInfo();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(waveDuration);
    await vi.advanceTimersByTimeAsync(waveDuration);
    const infos = await pending;

    expect(infos).toHaveLength(5);
    expect(infos.every((info) => info.installed && !info.probeError)).toBe(true);
    expect(maxActiveProbes).toBe(4);
  });

  it('aborts timed-out probes, preserves known install info, and retries after the short timeout TTL', async () => {
    vi.useFakeTimers();
    const agent = makeAgent('known-install');
    const adapter = new MockAdapter(agent);
    adapter.knownInstallInfo = { installed: true, resolvedExecutable: '/mock/dsh.exe' };
    let probeCount = 0;
    adapter.probeHandler = () => {
      probeCount += 1;
      if (probeCount === 1) {
        return new Promise<AdapterProbeResult>(() => {});
      }
      return Promise.resolve(makeProbeResult(agent.id));
    };
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());

    const pending = registry.listRuntimeInfo();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    const infos = await pending;
    expect(infos[0]?.probeError).toContain('timed out');
    expect(infos[0]?.installed).toBe(true);
    expect(infos[0]?.resolvedExecutable).toBe('/mock/dsh.exe');
    expect(adapter.probeCalls).toHaveLength(1);
    expect(adapter.probeCalls[0]?.signal?.aborted).toBe(true);
    expect(registry.isProbing()).toBe(false);

    await vi.advanceTimersByTimeAsync(PROBE_CACHE_TIMEOUT_TTL_MS - 1);
    const cached = await registry.listRuntimeInfo();
    expect(adapter.probeCalls).toHaveLength(1);
    expect(cached[0]?.installed).toBe(true);
    expect(cached[0]?.resolvedExecutable).toBe('/mock/dsh.exe');

    await vi.advanceTimersByTimeAsync(1);
    const recovered = await registry.listRuntimeInfo();
    expect(adapter.probeCalls).toHaveLength(2);
    expect(recovered[0]?.installed).toBe(true);
    expect(recovered[0]?.probeError).toBeUndefined();
  });

  it('expires unknown-install timeout failures after the short timeout TTL', async () => {
    vi.useFakeTimers();
    const agent = makeAgent('unknown-hung');
    const adapter = new MockAdapter(agent);
    let calls = 0;
    adapter.probeHandler = () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<AdapterProbeResult>(() => {});
      }
      return Promise.resolve(makeProbeResult(agent.id));
    };
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());

    const pending = registry.listRuntimeInfo();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    const timedOut = await pending;
    expect(timedOut[0]?.installed).toBe(false);
    expect(timedOut[0]?.probeError).toContain('timed out');

    await vi.advanceTimersByTimeAsync(PROBE_CACHE_TIMEOUT_TTL_MS - 1);
    await registry.listRuntimeInfo();
    expect(adapter.probeCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    const recovered = await registry.listRuntimeInfo();
    expect(adapter.probeCalls).toHaveLength(2);
    expect(recovered[0]?.installed).toBe(true);
  });

  it('preserves installed state from cached probes and previous results on failure', async () => {
    vi.useFakeTimers();
    const cachedAgent = makeAgent('cached-install');
    const cachedAdapter = new MockAdapter(cachedAgent);
    cachedAdapter.cachedProbe = makeProbeResult(cachedAgent.id, {
      resolvedExecutable: '/mock/cached',
    });
    cachedAdapter.probeHandler = () => new Promise<AdapterProbeResult>(() => {});
    const cachedRegistry = new AdapterRegistry(
      createFakeConfigStore([cachedAgent]),
      () => cachedAdapter,
    );
    cleanups.push(() => cachedRegistry.dispose());

    const cachedPending = cachedRegistry.listRuntimeInfo();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    const cachedInfos = await cachedPending;
    const cachedInfo = cachedInfos[0];
    expect(cachedInfo?.probeError).toContain('timed out');
    expect(cachedInfo?.installed).toBe(true);
    expect(cachedInfo?.resolvedExecutable).toBe('/mock/cached');

    const prevAgent = makeAgent('prev-install');
    const prevAdapter = new MockAdapter(prevAgent);
    let prevCalls = 0;
    prevAdapter.probeHandler = () => {
      prevCalls += 1;
      if (prevCalls === 1) {
        return Promise.resolve(
          makeProbeResult(prevAgent.id, { resolvedExecutable: '/mock/prev' }),
        );
      }
      return new Promise<AdapterProbeResult>(() => {});
    };
    const prevRegistry = new AdapterRegistry(
      createFakeConfigStore([prevAgent]),
      () => prevAdapter,
    );
    cleanups.push(() => prevRegistry.dispose());

    const healthyInfos = await prevRegistry.listRuntimeInfo();
    expect(healthyInfos[0]?.installed).toBe(true);
    const prevPending = prevRegistry.listRuntimeInfo({ forceProbe: true });
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    const prevInfos = await prevPending;
    const prevInfo = prevInfos[0];
    expect(prevInfo?.probeError).toContain('timed out');
    expect(prevInfo?.installed).toBe(true);
    expect(prevInfo?.resolvedExecutable).toBe('/mock/prev');
  });

  it('backfills late healthy settlements after timeout and notifies listeners', async () => {
    vi.useFakeTimers();
    const agent = makeAgent('late-healthy');
    const adapter = new MockAdapter(agent);
    let resolveLate!: (result: AdapterProbeResult) => void;
    adapter.probeHandler = () =>
      new Promise<AdapterProbeResult>((resolve) => {
        resolveLate = resolve;
      });
    const registry = new AdapterRegistry(createFakeConfigStore([agent]), () => adapter);
    cleanups.push(() => registry.dispose());
    const listener = vi.fn();
    registry.onProbeUpdate(listener);

    const pending = registry.listRuntimeInfo();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    const timedOut = await pending;
    expect(timedOut[0]?.probeError).toContain('timed out');
    expect(adapter.probeCalls[0]?.signal?.aborted).toBe(true);
    expect(registry.getProbeRevision()).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    const lateResult = makeProbeResult(agent.id, {
      models: [{ value: 'late-model', name: 'Late Model' }],
      probedAt: Date.now(),
    });
    resolveLate(lateResult);
    await vi.advanceTimersByTimeAsync(0);

    expect(registry.getProbeRevision()).toBe(2);
    expect(listener).toHaveBeenCalledTimes(2);

    const cached = await registry.listRuntimeInfo();
    expect(adapter.probeCalls).toHaveLength(1);
    expect(cached[0]?.installed).toBe(true);
    expect(cached[0]?.probeError).toBeUndefined();
    expect(cached[0]?.models).toEqual([{ value: 'late-model', name: 'Late Model' }]);
  });
});

describe('Adapter tiered probe caches', () => {
  it('CliAdapter caches healthy probes for 5 minutes, negative probes for 10 minutes, and bypasses on force', async () => {
    const installed = new CliAdapter(makeAgent('cli-installed'));
    cleanups.push(() => installed.dispose());
    const first = await installed.probe();
    expect(first.installed).toBe(true);
    expect(installed.hasFreshProbeCache()).toBe(true);
    expect(installed.hasFreshProbeCache(undefined, first.probedAt + PROBE_CACHE_HEALTHY_TTL_MS - 1)).toBe(true);
    expect(installed.hasFreshProbeCache(undefined, first.probedAt + PROBE_CACHE_HEALTHY_TTL_MS)).toBe(false);
    expect(installed.getCachedProbe()).toEqual(first);

    const cachedHit = await installed.probe();
    expect(cachedHit.probedAt).toBe(first.probedAt);
    expect(installed.getCachedProbe()?.probedAt).toBe(first.probedAt);

    await sleep(5);
    const forced = await installed.probe(undefined, true);
    expect(forced.probedAt).toBeGreaterThan(first.probedAt);
    expect(installed.getCachedProbe()?.probedAt).toBe(forced.probedAt);

    const missing = new CliAdapter(makeAgent('cli-missing', { command: '__ac_missing_cli_999__' }));
    cleanups.push(() => missing.dispose());
    const negative = await missing.probe();
    expect(negative.installed).toBe(false);
    expect(missing.hasFreshProbeCache()).toBe(true);
    expect(missing.hasFreshProbeCache(undefined, negative.probedAt + PROBE_CACHE_NEGATIVE_TTL_MS - 1)).toBe(true);
    expect(missing.hasFreshProbeCache(undefined, negative.probedAt + PROBE_CACHE_NEGATIVE_TTL_MS)).toBe(false);
    const negativeHit = await missing.probe();
    expect(negativeHit.probedAt).toBe(negative.probedAt);
  });

  it('AcpAdapter caches healthy probes for 5 minutes, error probes for 30 seconds, and bypasses on force', async () => {
    const healthyMock = createMockAcpApp();
    const healthy = new AcpAdapter(
      makeAgent('acp-healthy', { protocol: 'acp', command: 'mock-acp' }),
      async () => ({ agentApp: healthyMock.app }),
    );
    cleanups.push(() => healthy.dispose());
    const first = await healthy.probe(path.resolve('.'));
    expect(first.installed).toBe(true);
    expect(first.connected).toBe(true);
    expect(first.error).toBeUndefined();
    expect(healthyMock.getNewSessionCalls()).toBe(1);
    expect(healthy.getCachedProbe()).toEqual(first);
    expect(healthy.hasFreshProbeCache(undefined, first.probedAt + PROBE_CACHE_HEALTHY_TTL_MS - 1)).toBe(true);
    expect(healthy.hasFreshProbeCache(undefined, first.probedAt + PROBE_CACHE_HEALTHY_TTL_MS)).toBe(false);
    expect(healthy.hasFreshProbeCache('some-model', first.probedAt)).toBe(false);

    const cacheHit = await healthy.probe(path.resolve('.'));
    expect(cacheHit.probedAt).toBe(first.probedAt);
    expect(cacheHit.connected).toBe(healthy.isConnected());
    expect(healthyMock.getNewSessionCalls()).toBe(1);

    await sleep(5);
    const forced = await healthy.probe(path.resolve('.'), true);
    expect(healthyMock.getNewSessionCalls()).toBe(2);
    expect(forced.probedAt).toBeGreaterThan(first.probedAt);

    const errorMock = createMockAcpApp({ error: new Error('probe exploded') });
    const errored = new AcpAdapter(
      makeAgent('acp-error', { protocol: 'acp', command: 'mock-acp' }),
      async () => ({ agentApp: errorMock.app }),
    );
    cleanups.push(() => errored.dispose());
    const errorResult = await errored.probe(path.resolve('.'));
    expect(errorResult.installed).toBe(true);
    expect(errorResult.error).toBeTruthy();
    expect(
      errored.hasFreshProbeCache(undefined, errorResult.probedAt + ACP_PROBE_CACHE_ERROR_TTL_MS - 1),
    ).toBe(true);
    expect(
      errored.hasFreshProbeCache(undefined, errorResult.probedAt + ACP_PROBE_CACHE_ERROR_TTL_MS),
    ).toBe(false);
    expect(
      errored.hasFreshProbeCache(undefined, errorResult.probedAt + PROBE_CACHE_NEGATIVE_TTL_MS - 1),
    ).toBe(false);

    const missing = new AcpAdapter(
      makeAgent('acp-missing', { protocol: 'acp', command: '__ac_missing_acp_999__' }),
    );
    cleanups.push(() => missing.dispose());
    const missingResult = await missing.probe(path.resolve('.'));
    expect(missingResult.installed).toBe(false);
    expect(missing.hasFreshProbeCache(undefined, missingResult.probedAt + PROBE_CACHE_NEGATIVE_TTL_MS - 1)).toBe(true);
    expect(missing.hasFreshProbeCache(undefined, missingResult.probedAt + PROBE_CACHE_NEGATIVE_TTL_MS)).toBe(false);
  });
});

describe('TaskManager dashboard efficiency', () => {
  it('slims task and workflow payloads for the dashboard without mutating full records', async () => {
    const { manager, workspace, config, adapter } = await createManagerForTest();
    const now = Date.now();
    const fullTask: TaskRecord = {
      taskId: 'tsk_slim',
      agentId: config.id,
      agentName: config.name,
      permission: 'workspace-write',
      prompt: 'p'.repeat(6000),
      requestedCwd: workspace,
      effectiveCwd: workspace,
      isolation: 'none',
      status: 'completed',
      outputText: 'o'.repeat(5000),
      toolActivities: Array.from({ length: 12 }, (_v, i) => ({
        callId: `call-${i}`,
        title: `tool-${i}`,
        status: 'completed',
        rawInput: { secret: i },
        outputPreview: `preview-${i}`,
        startedAt: now + i,
      })),
      pendingApprovals: [],
      diffSummary: {
        changedFiles: [{ path: 'src/a.ts', status: 'modified' }],
        statText: '1 file changed',
        diffPreview: 'd'.repeat(2000),
        truncated: false,
      },
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };

    const slimTask = manager.slimTaskForDashboard(fullTask);
    expect(slimTask.outputText).toHaveLength(4000);
    expect(slimTask.outputTextLength).toBe(5000);
    expect(slimTask.outputTextTruncated).toBe(true);
    expect(slimTask.toolActivities).toHaveLength(8);
    expect(slimTask.toolActivities.map((activity) => activity.callId)).toEqual([
      'call-4',
      'call-5',
      'call-6',
      'call-7',
      'call-8',
      'call-9',
      'call-10',
      'call-11',
    ]);
    for (const activity of slimTask.toolActivities) {
      expect(activity.rawInput).toBeUndefined();
      expect('rawInput' in activity).toBe(false);
    }
    expect(slimTask.diffSummary).toEqual({
      changedFiles: [{ path: 'src/a.ts', status: 'modified' }],
      statText: '1 file changed',
      truncated: false,
      diffPreview: '',
    });
    // Original record is untouched.
    expect(fullTask.outputText).toHaveLength(5000);
    expect(fullTask.toolActivities).toHaveLength(12);
    expect(fullTask.toolActivities[0]?.rawInput).toEqual({ secret: 0 });
    expect(fullTask.diffSummary?.diffPreview).toHaveLength(2000);

    const workflow: WorkflowRecord = {
      workflowId: 'wf_slim',
      name: 'Slim Workflow',
      pattern: 'dag',
      cwd: workspace,
      status: 'completed',
      onNodeError: 'fail_fast',
      nodes: [
        {
          nodeId: 'node-1',
          kind: 'task',
          dependsOn: [],
          workspaceMode: 'none',
          status: 'completed',
          attemptTaskIds: [],
          promptTemplate: 'p'.repeat(2500),
          outputText: 'o'.repeat(3500),
          verifyOutput: 'v'.repeat(3500),
          gatePrompt: 'g'.repeat(1800),
          diffSummary: {
            changedFiles: [{ path: 'b.ts', status: 'added' }],
            statText: '1 file added',
            diffPreview: 'd'.repeat(1000),
            truncated: true,
          },
        },
      ],
      createdAt: 1,
      updatedAt: 2,
    };
    const slimWorkflow = manager.slimWorkflowForDashboard(workflow);
    const slimNode = slimWorkflow.nodes[0]!;
    expect(slimNode.promptTemplate).toHaveLength(2000);
    expect(slimNode.outputText).toHaveLength(3000);
    expect(slimNode.verifyOutput).toHaveLength(3000);
    expect(slimNode.gatePrompt).toHaveLength(1600);
    expect(slimNode.diffSummary?.diffPreview).toBe('');
    expect(slimNode.diffSummary?.changedFiles).toEqual([{ path: 'b.ts', status: 'added' }]);
    expect(slimNode.diffSummary?.truncated).toBe(true);
    expect(workflow.nodes[0]?.promptTemplate).toHaveLength(2500);
    expect(workflow.nodes[0]?.outputText).toHaveLength(3500);

    adapter.turnHandler = async (_request, callbacks) => {
      callbacks.onSessionCreated?.('ses_slim_live');
      for (let i = 0; i < 12; i += 1) {
        callbacks.onToolCall?.({
          callId: `live-${i}`,
          title: `live-tool-${i}`,
          status: 'in_progress',
          rawInput: { index: i },
          startedAt: Date.now(),
        });
        callbacks.onToolResult?.(`live-${i}`, 'completed', 'ok');
      }
      const output = 'z'.repeat(5000);
      callbacks.onText?.(output);
      return {
        sessionId: 'ses_slim_live',
        stopReason: 'end_turn',
        outputText: output,
        usage: { used: 20, size: 1000, totalTokens: 20, inputTokens: 12, outputTokens: 8 },
      };
    };
    const liveTask = await manager.dispatchTask({
      prompt: 'generate long dashboard payload',
      cwd: workspace,
      waitMs: 5000,
    });
    expect(liveTask.status).toBe('completed');

    manager.attachWorkflowProvider(() => [workflow]);
    const dashboard = await manager.getDashboardState({ includeUsage: false });
    const dashboardTask = dashboard.tasks.find((task) => task.taskId === liveTask.taskId);
    expect(dashboardTask?.outputText).toHaveLength(4000);
    expect(dashboardTask?.outputTextLength).toBe(5000);
    expect(dashboardTask?.outputTextTruncated).toBe(true);
    expect(dashboardTask?.toolActivities).toHaveLength(8);
    expect(dashboardTask?.toolActivities.every((activity) => activity.rawInput === undefined)).toBe(
      true,
    );
    expect(dashboard.workflows?.[0]?.nodes[0]?.outputText).toHaveLength(3000);
    expect(dashboard.workflows?.[0]?.nodes[0]?.diffSummary?.diffPreview).toBe('');

    const fullLiveTask = manager.getTask(liveTask.taskId);
    expect(fullLiveTask?.outputText).toHaveLength(5000);
    expect(fullLiveTask?.toolActivities).toHaveLength(12);
    expect(fullLiveTask?.toolActivities[0]?.rawInput).toEqual({ index: 0 });
    expect(manager.listTasks()[0]?.outputText).toHaveLength(5000);
  });

  it('returns unchanged when knownVersion matches and full state after mutations', async () => {
    const { manager, registry, store, workspace } = await createManagerForTest();
    const base = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
    });
    expect('unchanged' in base).toBe(false);
    const baseState = base as DashboardState;
    expect(typeof baseState.stateVersion).toBe('string');
    expect(baseState.probingAgents).toBe(false);

    const unchanged = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
      knownVersion: baseState.stateVersion,
    });
    expect(unchanged).toMatchObject({
      unchanged: true,
      stateVersion: baseState.stateVersion,
      probingAgents: false,
    });
    expect('agents' in unchanged).toBe(false);

    // Task mutation.
    const task = await manager.dispatchTask({
      prompt: 'mutate task state',
      cwd: workspace,
      waitMs: 5000,
    });
    expect(task.status).toBe('completed');
    const afterTaskResult = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
      knownVersion: baseState.stateVersion,
    });
    expect('unchanged' in afterTaskResult).toBe(false);
    const afterTaskState = afterTaskResult as DashboardState;
    expect(afterTaskState.stateVersion).not.toBe(baseState.stateVersion);

    // Config mutation.
    await store.updateSettings({ defaultPermission: 'read-only' });
    const afterConfigResult = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
      knownVersion: afterTaskState.stateVersion,
    });
    expect('unchanged' in afterConfigResult).toBe(false);
    const afterConfigState = afterConfigResult as DashboardState;
    expect(afterConfigState.stateVersion).not.toBe(afterTaskState.stateVersion);

    // Probe mutation.
    registry.bumpProbe(true);
    const afterProbeResult = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
      knownVersion: afterConfigState.stateVersion,
    });
    expect('unchanged' in afterProbeResult).toBe(false);
    const afterProbeState = afterProbeResult as DashboardState;
    expect(afterProbeState.probingAgents).toBe(true);
    expect(afterProbeState.stateVersion).not.toBe(afterConfigState.stateVersion);
    registry.bumpProbe(false);
    const stableBaseResult = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
    });
    const stableBase = stableBaseResult as DashboardState;
    expect(stableBase.probingAgents).toBe(false);

    // Usage mutation.
    manager.usageLedger.recordRequestStart('panel-agent', Date.now(), 'external-usage');
    const afterUsageResult = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
      knownVersion: stableBase.stateVersion,
    });
    expect('unchanged' in afterUsageResult).toBe(false);
    const afterUsageState = afterUsageResult as DashboardState;
    expect(afterUsageState.stateVersion).not.toBe(stableBase.stateVersion);

    // forceProbe always returns full state even when the version matches.
    const forced = await manager.getDashboardStateOrUnchanged({
      usageRange: 'today',
      includeUsage: true,
      knownVersion: afterUsageState.stateVersion,
      forceProbe: true,
    });
    expect('unchanged' in forced).toBe(false);
  });

  it('omits usageSummary when includeUsage is false while keeping agents[].quotaStatus, without double quota evaluation', async () => {
    const { manager, store } = await createManagerForTest();
    const expectedAgentCount = store.getSettings().agents.length;

    const withoutUsage = await manager.getDashboardState({ includeUsage: false });
    expect('usageSummary' in withoutUsage).toBe(false);
    expect(withoutUsage.usageSummary).toBeUndefined();
    const panelAgent = withoutUsage.agents.find((agent) => agent.id === 'panel-agent');
    expect(panelAgent?.quotaStatus).toBeDefined();
    expect(panelAgent?.quotaStatus?.agentId).toBe('panel-agent');

    const evaluateSpy = vi.spyOn(manager.usageLedger, 'evaluateAgentQuota');
    const withUsage = await manager.getDashboardState({
      usageRange: '7d',
      includeUsage: true,
    });
    expect(withUsage.usageSummary?.range).toBe('7d');
    expect(withUsage.agents.find((agent) => agent.id === 'panel-agent')?.quotaStatus).toBeDefined();
    expect(evaluateSpy).toHaveBeenCalledTimes(expectedAgentCount);
    evaluateSpy.mockRestore();
  });

  it('stabilizes stateVersion when idle and adds a 15s time bucket only for active rpm/tpm traffic', async () => {
    const { manager, store } = await createManagerForTest();
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

    const idleBaseResult = await manager.getDashboardState({ usageRange: 'today' });
    expect(idleBaseResult.stateVersion).toBeDefined();
    const idleVersion = idleBaseResult.stateVersion!;
    now += 60_000;
    const idleLater = await manager.getDashboardState({ usageRange: 'today' });
    expect(idleLater.stateVersion).toBe(idleVersion);

    manager.usageLedger.recordRequestStart('panel-agent', now, 'rpm-task');
    const active1 = await manager.getDashboardState({ usageRange: 'today' });
    now += 16_000;
    const active2 = await manager.getDashboardState({ usageRange: 'today' });
    expect(active1.stateVersion).not.toBe(idleVersion);
    expect(active2.stateVersion).not.toBe(active1.stateVersion);

    // Without includeUsage the time bucket must never be included, even with active traffic.
    const noUsage1 = await manager.getDashboardState({ includeUsage: false, usageRange: '7d' });
    now += 16_000;
    const noUsage2 = await manager.getDashboardState({ includeUsage: false, usageRange: '7d' });
    expect(noUsage1.stateVersion).toBe(noUsage2.stateVersion);
    expect(store.getRevision()).toBeGreaterThan(0);
    nowSpy.mockRestore();
  });
});

describe('MCP dashboard efficiency integration', () => {
  it('app_get_state forwards options and uses getDashboardStateOrUnchanged with fallback to getDashboardState', async () => {
    const dataDir = await makeTempDir();
    const store = new ConfigStore(dataDir);
    await store.load();
    const minimalState = makeMinimalDashboardState(store.getSettings());

    const orUnchangedSpy = vi.fn(
      async (
        options: DashboardStateOrUnchangedOptions,
      ): Promise<DashboardState | DashboardStateUnchanged> => ({
        unchanged: true,
        stateVersion: options.knownVersion ?? 'v1',
        serverTime: Date.now(),
        probingAgents: false,
      }),
    );
    const getStateSpy = vi.fn(async () => minimalState);
    const taskManager = {
      getDashboardState: getStateSpy,
      getDashboardStateOrUnchanged: orUnchangedSpy,
    } as unknown as TaskManager;
    const registry = {
      listRuntimeInfo: async () => [],
      syncFromConfig: async () => undefined,
    } as unknown as AdapterRegistry;
    const { client } = await connectServer({
      configStore: store,
      registry,
      taskManager,
    });

    const result = await client.callTool({
      name: 'app_get_state',
      arguments: {
        cwd: '/tmp/workspace',
        forceProbe: false,
        probeAgentIds: ['dsh'],
        usageRange: '7d',
        includeUsage: false,
        knownVersion: 'v1',
      },
    });
    expect(result.isError).not.toBe(true);
    expect(orUnchangedSpy).toHaveBeenCalledTimes(1);
    expect(orUnchangedSpy.mock.calls[0]?.[0]).toMatchObject({
      cwd: '/tmp/workspace',
      forceProbe: false,
      probeAgentIds: ['dsh'],
      backgroundProbe: true,
      usageRange: '7d',
      includeUsage: false,
      knownVersion: 'v1',
    });
    expect((result.structuredContent as unknown as { unchanged?: boolean }).unchanged).toBe(true);
    expect(getStateSpy).not.toHaveBeenCalled();

    orUnchangedSpy.mockResolvedValueOnce(minimalState);
    const forced = await client.callTool({
      name: 'app_get_state',
      arguments: { forceProbe: true, usageRange: 'today' },
    });
    expect(forced.isError).not.toBe(true);
    expect(orUnchangedSpy.mock.calls[1]?.[0]).toMatchObject({
      forceProbe: true,
      backgroundProbe: false,
      usageRange: 'today',
    });

    const fallbackGet = vi.fn(async (_options?: DashboardStateOptions) => minimalState);
    const fallbackTaskManager = {
      getDashboardState: fallbackGet,
    } as unknown as TaskManager;
    const { client: fallbackClient } = await connectServer({
      configStore: store,
      registry,
      taskManager: fallbackTaskManager,
    });
    const fallbackResult = await fallbackClient.callTool({
      name: 'app_get_state',
      arguments: {
        usageRange: '7d',
        includeUsage: false,
        knownVersion: 'v2',
        probeAgentIds: ['dsh'],
      },
    });
    expect(fallbackResult.isError).not.toBe(true);
    expect(fallbackGet).toHaveBeenCalledTimes(1);
    expect(fallbackGet.mock.calls[0]?.[0]).toMatchObject({
      probeAgentIds: ['dsh'],
      backgroundProbe: true,
      usageRange: '7d',
      includeUsage: false,
      knownVersion: 'v2',
    });
  });

  it('app_update_settings and app_save_agent forward probe/usage options and schemas', async () => {
    const dataDir = await makeTempDir();
    const store = new ConfigStore(dataDir);
    await store.load();
    const minimalState = makeMinimalDashboardState(store.getSettings());
    const capturedOptions: DashboardStateOptions[] = [];
    const syncSpy = vi.fn(async () => undefined);
    const taskManager = {
      getDashboardState: async (options?: DashboardStateOptions) => {
        capturedOptions.push(options ?? {});
        return { ...minimalState, settings: store.getSettings() };
      },
    } as unknown as TaskManager;
    const registry = {
      listRuntimeInfo: async () => [],
      syncFromConfig: syncSpy,
    } as unknown as AdapterRegistry;
    const { client } = await connectServer({
      configStore: store,
      registry,
      taskManager,
    });

    const updateModelResult = await client.callTool({
      name: 'app_update_settings',
      arguments: {
        defaultModel: 'model-x',
        defaultPermission: 'read-only',
        usageRange: '7d',
        includeUsage: false,
      },
    });
    expect(updateModelResult.isError).not.toBe(true);
    expect(store.getSettings().defaultModel).toBe('model-x');
    expect(store.getSettings().defaultPermission).toBe('read-only');
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(capturedOptions.at(-1)).toMatchObject({
      forceProbe: true,
      probeAgentIds: [store.getSettings().defaultAgentId],
      usageRange: '7d',
      includeUsage: false,
    });
    expect(capturedOptions.at(-1)?.backgroundProbe).toBeUndefined();

    const updateGenericResult = await client.callTool({
      name: 'app_update_settings',
      arguments: {
        autoWorktree: false,
        usageRange: '30d',
        includeUsage: true,
      },
    });
    expect(updateGenericResult.isError).not.toBe(true);
    expect(capturedOptions.at(-1)).toMatchObject({
      backgroundProbe: true,
      usageRange: '30d',
      includeUsage: true,
    });
    expect(capturedOptions.at(-1)?.forceProbe).toBeUndefined();
    expect(capturedOptions.at(-1)?.probeAgentIds).toBeUndefined();

    const saveEnabledResult = await client.callTool({
      name: 'app_save_agent',
      arguments: {
        id: 'mcp-agent',
        name: 'MCP Agent',
        protocol: 'cli',
        command: 'node',
        args: [],
        usageRange: '7d',
        includeUsage: true,
      },
    });
    expect(saveEnabledResult.isError).not.toBe(true);
    expect(store.getSettings().agents.some((agent) => agent.id === 'mcp-agent')).toBe(true);
    expect(capturedOptions.at(-1)).toMatchObject({
      forceProbe: true,
      probeAgentIds: ['mcp-agent'],
      backgroundProbe: false,
      usageRange: '7d',
      includeUsage: true,
    });

    const saveDisabledResult = await client.callTool({
      name: 'app_save_agent',
      arguments: {
        id: 'mcp-agent',
        name: 'MCP Agent',
        protocol: 'cli',
        command: 'node',
        args: [],
        enabled: false,
        usageRange: 'today',
        includeUsage: false,
      },
    });
    expect(saveDisabledResult.isError).not.toBe(true);
    expect(capturedOptions.at(-1)).toMatchObject({
      forceProbe: false,
      probeAgentIds: ['mcp-agent'],
      backgroundProbe: true,
      usageRange: 'today',
      includeUsage: false,
    });
    expect(syncSpy).toHaveBeenCalledTimes(4);
  });

  it('uses app-only mutation schemas with usageRange/includeUsage and forwards them', async () => {
    const dataDir = await makeTempDir();
    const store = new ConfigStore(dataDir);
    await store.load();
    const minimalState = makeMinimalDashboardState(store.getSettings());
    const capturedOptions: DashboardStateOptions[] = [];
    const cancelTask = vi.fn(async () => ({ taskId: 'tsk_1' }));
    const taskManager = {
      getDashboardState: async (options?: DashboardStateOptions) => {
        capturedOptions.push(options ?? {});
        return minimalState;
      },
      cancelTask,
      listTasks: () => [],
      listPendingApprovals: () => [],
    } as unknown as TaskManager;
    const registry = {
      listRuntimeInfo: async () => [],
      syncFromConfig: async () => undefined,
    } as unknown as AdapterRegistry;
    const { client } = await connectServer({
      configStore: store,
      registry,
      taskManager,
    });

    const tools = await client.listTools();
    for (const name of [
      'app_resolve_approval',
      'app_cancel_task',
      'app_merge_task',
      'app_discard_task',
      'app_manage_worktree',
    ]) {
      const tool = tools.tools.find((candidate) => candidate.name === name);
      const schema = tool?.inputSchema as unknown as { properties?: Record<string, unknown> };
      expect(schema.properties?.['usageRange'], `missing usageRange on ${name}`).toBeDefined();
      expect(schema.properties?.['includeUsage'], `missing includeUsage on ${name}`).toBeDefined();
    }

    const cancelResult = await client.callTool({
      name: 'app_cancel_task',
      arguments: { taskId: 'tsk_1', usageRange: '7d', includeUsage: false },
    });
    expect(cancelResult.isError).not.toBe(true);
    expect(cancelTask).toHaveBeenCalledWith('tsk_1');
    expect(capturedOptions.at(-1)).toMatchObject({
      usageRange: '7d',
      includeUsage: false,
      backgroundProbe: true,
    });
  });

  it('caches panel HTML by resolved path and mtime', async () => {
    const dir = await makeTempDir();
    const htmlPath = path.join(dir, 'panel.html');
    await writeFile(htmlPath, '<!doctype html><html><body>v1</body></html>', 'utf8');
    const previousOverride = process.env.AGENT_COMMANDER_APP_HTML;
    process.env.AGENT_COMMANDER_APP_HTML = htmlPath;
    cleanups.push(() => {
      if (previousOverride === undefined) {
        delete process.env.AGENT_COMMANDER_APP_HTML;
      } else {
        process.env.AGENT_COMMANDER_APP_HTML = previousOverride;
      }
    });

    const dataDir = await makeTempDir();
    const store = new ConfigStore(dataDir);
    await store.load();
    const minimalState = makeMinimalDashboardState(store.getSettings());
    const taskManager = {
      getDashboardState: async () => minimalState,
    } as unknown as TaskManager;
    const registry = {
      listRuntimeInfo: async () => [],
      syncFromConfig: async () => undefined,
    } as unknown as AdapterRegistry;
    const { client } = await connectServer({
      configStore: store,
      registry,
      taskManager,
    });

    const first = await client.readResource({ uri: PANEL_URI });
    const firstContent = first.contents[0] as unknown as { text?: string };
    expect(firstContent.text).toContain('v1');

    await writeFile(htmlPath, '<!doctype html><html><body>v2</body></html>', 'utf8');
    const future = new Date(Date.now() + 5000);
    await utimes(htmlPath, future, future);
    const second = await client.readResource({ uri: PANEL_URI });
    const secondContent = second.contents[0] as unknown as { text?: string };
    expect(secondContent.text).toContain('v2');
  });

  it('keeps cold-start probe timeout generous and transient timeout cache TTL short and aligned', () => {
    expect(PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(45_000);
    expect(PROBE_CACHE_TIMEOUT_TTL_MS).toBe(ACP_PROBE_CACHE_TIMEOUT_TTL_MS);
    expect(PROBE_CACHE_TIMEOUT_TTL_MS).toBeLessThanOrEqual(5_000);
    expect(PROBE_CACHE_ERROR_TTL_MS).toBe(30_000);
    expect(ACP_PROBE_CACHE_ERROR_TTL_MS).toBe(30_000);
  });

  it('marks installed & enabled agents with transient probe timeout/abort as dispatchable in list_agents', async () => {
    const dataDir = await makeTempDir();
    const store = new ConfigStore(dataDir);
    await store.load();
    let probeResult: AgentRuntimeInfo[] = [
      {
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        protocol: 'acp',
        enabled: true,
        builtin: true,
        command: 'dsh',
        args: ['--profile', 'acp'],
        installed: true,
        connected: false,
        models: [],
        reasoningOptions: [],
        probeError: 'Probe timed out after 45000ms',
      },
      {
        id: 'qoder-cli',
        name: 'Qoder CLI (ACP)',
        protocol: 'acp',
        enabled: true,
        builtin: true,
        command: 'qodercli',
        args: ['--acp'],
        installed: true,
        connected: true,
        models: [],
        reasoningOptions: [],
        probeError: 'Authentication required',
      },
    ];
    const taskManager = {
      listTasks: () => [],
      listPendingApprovals: () => [],
    } as unknown as TaskManager;
    const registry = {
      listRuntimeInfo: async () => probeResult,
      syncFromConfig: async () => undefined,
    } as unknown as AdapterRegistry;
    const { client } = await connectServer({
      configStore: store,
      registry,
      taskManager,
    });

    const timedOutRes = await client.callTool({ name: 'list_agents', arguments: {} });
    const timedOutText = (timedOutRes.content as Array<{ text?: string }>)[0]?.text ?? '';
    expect(timedOutText).toContain('- dsh (acp): installed=true enabled=true models=0 dispatchable=true');
    expect(timedOutText).toContain('Note: dsh installed & enabled (transient probe timeout/abort); you can still call dispatch_task directly');
    expect(timedOutText).toContain('- qoder-cli (acp): installed=true enabled=true models=0 error="Authentication required"');
    expect(timedOutText).not.toContain('qoder-cli (acp): installed=true enabled=true models=0 dispatchable=true');

    probeResult = [
      {
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        protocol: 'acp',
        enabled: true,
        builtin: true,
        command: 'dsh',
        args: ['--profile', 'acp'],
        installed: true,
        connected: true,
        models: [{ value: 'deepseek-v4.1', name: 'DeepSeek V4.1' }],
        reasoningOptions: [],
      },
    ];
    const healthyRes = await client.callTool({ name: 'list_agents', arguments: {} });
    const healthyText = (healthyRes.content as Array<{ text?: string }>)[0]?.text ?? '';
    expect(healthyText).toContain('- dsh (acp): installed=true enabled=true models=1');
    expect(healthyText).not.toContain('dispatchable=true');
    expect(healthyText).not.toContain('transient probe timeout/abort');
  });

  it('marks warming-up probing agents as probing=true dispatchable=true with a warming-up note in list_agents', async () => {
    const dataDir = await makeTempDir();
    const store = new ConfigStore(dataDir);
    await store.load();
    const probeResult: AgentRuntimeInfo[] = [
      {
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        protocol: 'acp',
        enabled: true,
        builtin: true,
        command: 'dsh',
        args: ['--profile', 'acp'],
        installed: true,
        connected: false,
        models: [],
        reasoningOptions: [],
        probing: true,
      },
      {
        id: 'qoder-cli',
        name: 'Qoder CLI (ACP)',
        protocol: 'acp',
        enabled: true,
        builtin: true,
        command: 'qodercli',
        args: ['--acp'],
        installed: true,
        connected: true,
        models: [],
        reasoningOptions: [],
        probeError: 'Authentication required',
      },
    ];
    const calls: Array<Record<string, unknown>> = [];
    const taskManager = {
      listTasks: () => [],
      listPendingApprovals: () => [],
    } as unknown as TaskManager;
    const registry = {
      listRuntimeInfo: async (options?: Record<string, unknown>) => {
        calls.push(options ?? {});
        return probeResult;
      },
      syncFromConfig: async () => undefined,
    } as unknown as AdapterRegistry;
    const { client } = await connectServer({
      configStore: store,
      registry,
      taskManager,
    });

    const res = await client.callTool({ name: 'list_agents', arguments: {} });
    const text = (res.content as Array<{ text?: string }>)[0]?.text ?? '';
    expect(calls[0]).toMatchObject({ waitForProbeMs: DEFAULT_LIST_AGENTS_PROBE_WAIT_MS });
    expect(text).toContain(
      '- dsh (acp): installed=true enabled=true models=0 probing=true dispatchable=true',
    );
    expect(text).toContain(
      'Note: dsh installed & enabled (warming up in background); you can call dispatch_task directly (omit model to use its default).',
    );
    expect(text).toContain(
      '- qoder-cli (acp): installed=true enabled=true models=0 error="Authentication required"',
    );
    expect(text).not.toContain('qoder-cli (acp): installed=true enabled=true models=0 dispatchable=true');

    await client.callTool({ name: 'list_agents', arguments: { forceProbe: true } });
    expect(calls[1]).toMatchObject({ forceProbe: true });
    expect(calls[1]).not.toHaveProperty('waitForProbeMs');
  });
});
