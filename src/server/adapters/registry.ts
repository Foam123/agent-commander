import type { AgentConfig, AgentRuntimeInfo } from '../../shared/types.js';
import type { HostPlatform } from '../config/host-platform.js';
import { applyModelGovernance } from '../config/model-governance.js';
import type { ConfigStore } from '../config/store.js';
import { AcpAdapter, isTransientProbeTimeoutError } from './acp-adapter.js';
import { CliAdapter } from './cli-adapter.js';
import { HostAdapter } from './host-adapter.js';
import { HostBridge } from './host-bridge.js';
import type { AdapterProbeResult, ExternalAgentAdapter } from './types.js';

export type AdapterFactory = (config: AgentConfig, dataDir: string) => ExternalAgentAdapter;

export interface AdapterRegistryOptions {
  hostBridge?: HostBridge;
  hostPlatform?: HostPlatform;
}

export interface ListRuntimeInfoOptions {
  cwd?: string;
  forceProbe?: boolean;
  probeDisabled?: boolean;
  agentIds?: string[];
  backgroundProbe?: boolean;
  waitForProbeMs?: number;
  includeHiddenModels?: boolean;
}

export const PROBE_CACHE_HEALTHY_TTL_MS = 300_000;
export const PROBE_CACHE_NEGATIVE_TTL_MS = 600_000;
export const PROBE_CACHE_TIMEOUT_TTL_MS = 3_000;
export const PROBE_CACHE_ERROR_TTL_MS = 30_000;
export const MAX_CONCURRENT_PROBES = 4;
export const PROBE_TIMEOUT_MS = 45_000;

function isProbeResultFresh(probe: AdapterProbeResult | undefined, now: number): boolean {
  if (!probe) return false;
  const ttl =
    probe.installed && !probe.error
      ? PROBE_CACHE_HEALTHY_TTL_MS
      : isTransientProbeTimeoutError(probe.error)
        ? PROBE_CACHE_TIMEOUT_TTL_MS
        : probe.installed && Boolean(probe.error)
          ? PROBE_CACHE_ERROR_TTL_MS
          : PROBE_CACHE_NEGATIVE_TTL_MS;
  return now - probe.probedAt < ttl;
}

function unrefTimerIfPossible(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }
}

function adapterConfigsMatch(a: AgentConfig, b: AgentConfig): boolean {
  const aComparable: Record<string, unknown> = { ...a };
  const bComparable: Record<string, unknown> = { ...b };
  delete aComparable.defaultModel;
  delete aComparable.defaultReasoningEffort;
  delete aComparable.verificationTier;
  delete aComparable.capabilities;
  delete aComparable.modelGovernance;
  delete bComparable.defaultModel;
  delete bComparable.defaultReasoningEffort;
  delete bComparable.verificationTier;
  delete bComparable.capabilities;
  delete bComparable.modelGovernance;
  return JSON.stringify(aComparable) === JSON.stringify(bComparable);
}

function defaultAdapterFactory(
  config: AgentConfig,
  dataDir: string,
  hostBridge: HostBridge,
  hostPlatform: HostPlatform,
): ExternalAgentAdapter {
  if (config.protocol === 'host') {
    return new HostAdapter(config, hostBridge, hostPlatform);
  }
  return config.protocol === 'acp'
    ? new AcpAdapter(config, undefined, dataDir)
    : new CliAdapter(config);
}

type RuntimeInfoPlan =
  | { kind: 'info'; info: AgentRuntimeInfo }
  | {
      kind: 'probe';
      cfg: AgentConfig;
      adapter: ExternalAgentAdapter;
      promise: Promise<AdapterProbeResult>;
    };

export class AdapterRegistry {
  private readonly adapters = new Map<string, ExternalAgentAdapter>();
  private readonly lastProbes = new Map<string, AdapterProbeResult>();
  private readonly lastProbePreferredModels = new Map<string, string | undefined>();
  private readonly factory: AdapterFactory;
  private probeRevision = 0;
  private readonly probeListeners = new Set<() => void>();
  private readonly inFlightProbes = new Map<string, Promise<AdapterProbeResult>>();
  private readonly inFlightProbeInfo = new Map<
    string,
    { force: boolean; preferredModel: string | undefined; adapter: ExternalAgentAdapter }
  >();
  private readonly probingAgentIds = new Set<string>();
  private readonly disposeProbeHandlers = new Set<() => void>();
  private readonly probeSlotWaiters: Array<(granted: boolean) => void> = [];
  private activeProbeSlots = 0;
  private disposed = false;

  private readonly hostBridge: HostBridge;
  private readonly hostPlatform: HostPlatform;

  constructor(
    private readonly configStore: ConfigStore,
    factory?: AdapterFactory,
    options?: AdapterRegistryOptions,
  ) {
    this.hostBridge = options?.hostBridge ?? new HostBridge();
    this.hostPlatform = options?.hostPlatform ?? 'antigravity';
    this.factory =
      factory ??
      ((config, dataDir) =>
        defaultAdapterFactory(config, dataDir, this.hostBridge, this.hostPlatform));
  }

  getHostBridge(): HostBridge {
    return this.hostBridge;
  }

  getProbeRevision(): number {
    return this.probeRevision;
  }

  isProbing(): boolean {
    return this.probingAgentIds.size > 0 || this.inFlightProbes.size > 0;
  }

  onProbeUpdate(listener: () => void): () => void {
    this.probeListeners.add(listener);
    return () => {
      this.probeListeners.delete(listener);
    };
  }

  getAdapter(agentId?: string): ExternalAgentAdapter {
    const settings = this.configStore.getSettings();
    const targetId = agentId ?? settings.defaultAgentId;
    const config = settings.agents.find((a) => a.id === targetId);
    if (!config) {
      throw new Error(`Unknown agentId: ${targetId}`);
    }
    if (!config.enabled) {
      throw new Error(`Agent "${targetId}" is currently disabled in Agent Commander settings.`);
    }

    const existing = this.adapters.get(targetId);
    if (existing && adapterConfigsMatch(existing.config, config)) {
      return existing;
    }

    if (existing) {
      this.lastProbes.delete(targetId);
      this.lastProbePreferredModels.delete(targetId);
      this.inFlightProbes.delete(targetId);
      this.inFlightProbeInfo.delete(targetId);
      this.probingAgentIds.delete(targetId);
      void existing.dispose().catch(() => undefined);
    }
    const created = this.factory(config, this.configStore.dataDir);
    this.adapters.set(targetId, created);
    return created;
  }

  async syncFromConfig(): Promise<void> {
    const settings = this.configStore.getSettings();
    const validIds = new Set(settings.agents.map((a) => a.id));
    const removedOrChanged = new Set<string>();

    for (const [id, adapter] of [...this.adapters.entries()]) {
      const cfg = settings.agents.find((a) => a.id === id);
      const configChanged = !cfg || !adapterConfigsMatch(adapter.config, cfg);
      if (!validIds.has(id) || !cfg || !cfg.enabled || configChanged) {
        this.adapters.delete(id);
        if (configChanged) {
          removedOrChanged.add(id);
        }
        this.inFlightProbes.delete(id);
        this.inFlightProbeInfo.delete(id);
        this.probingAgentIds.delete(id);
        await adapter.dispose().catch(() => undefined);
      }
    }

    for (const id of [...this.lastProbes.keys()]) {
      const cfg = settings.agents.find((a) => a.id === id);
      if (!cfg || removedOrChanged.has(id)) {
        this.lastProbes.delete(id);
        this.lastProbePreferredModels.delete(id);
      }
    }

    this.probeRevision += 1;
  }

  async listRuntimeInfo(options?: ListRuntimeInfoOptions): Promise<AgentRuntimeInfo[]> {
    const settings = this.configStore.getSettings();
    const forceProbe = Boolean(options?.forceProbe);
    const deferProbes = Boolean(options?.backgroundProbe) && !forceProbe;
    const includeHiddenModels = options?.includeHiddenModels === true;
    const targetIds =
      options?.agentIds && options.agentIds.length > 0 ? new Set(options.agentIds) : undefined;
    const now = Date.now();
    const plans: RuntimeInfoPlan[] = [];

    for (const cfg of settings.agents) {
      if (!cfg.enabled && !options?.probeDisabled) {
        const prev = this.lastProbes.get(cfg.id);
        plans.push({
          kind: 'info',
          info: this.buildRuntimeInfo(cfg, prev, false, true, undefined, includeHiddenModels),
        });
        continue;
      }

      let adapter = this.adapters.get(cfg.id);
      if (!adapter || !adapterConfigsMatch(adapter.config, cfg)) {
        if (adapter) {
          await adapter.dispose().catch(() => undefined);
          this.inFlightProbes.delete(cfg.id);
          this.inFlightProbeInfo.delete(cfg.id);
          this.probingAgentIds.delete(cfg.id);
        }
        this.lastProbes.delete(cfg.id);
        this.lastProbePreferredModels.delete(cfg.id);
        adapter = this.factory(cfg, this.configStore.dataDir);
        this.adapters.set(cfg.id, adapter);
      }

      const preferredModel =
        cfg.defaultModel ??
        (cfg.id === settings.defaultAgentId ? settings.defaultModel : undefined);
      const forceForAgent = forceProbe && (!targetIds || targetIds.has(cfg.id));
      const cached = forceForAgent
        ? adapter.getCachedProbe?.() ?? this.lastProbes.get(cfg.id)
        : this.getFreshCachedProbe(adapter, cfg.id, preferredModel, now);

      if (!forceForAgent && cached) {
        this.lastProbes.set(cfg.id, cached);
        plans.push({
          kind: 'info',
          info: this.buildRuntimeInfo(cfg, cached, false, false, undefined, includeHiddenModels),
        });
        continue;
      }

      const existingInFlight = this.inFlightProbes.get(cfg.id);
      if (deferProbes) {
        if (
          !cached &&
          !adapter.getKnownInstallInfo?.() &&
          typeof adapter.detectInstalled === 'function'
        ) {
          await adapter.detectInstalled().catch(() => undefined);
        }
        if (!existingInFlight) {
          this.startProbe(cfg.id, adapter, options?.cwd, false, preferredModel);
        }
        this.probingAgentIds.add(cfg.id);
        const placeholder =
          cached ?? adapter.getCachedProbe?.() ?? this.lastProbes.get(cfg.id);
        plans.push({
          kind: 'info',
          info: this.buildRuntimeInfo(
            cfg,
            placeholder,
            true,
            false,
            adapter.getKnownInstallInfo?.(),
            includeHiddenModels,
          ),
        });
        continue;
      }

      let probePromise: Promise<AdapterProbeResult>;
      const existingInfo = this.inFlightProbeInfo.get(cfg.id);
      const canReuseExisting =
        Boolean(existingInFlight) &&
        existingInfo?.preferredModel === preferredModel &&
        existingInfo?.adapter === adapter &&
        (!forceForAgent || existingInfo.force === true);
      if (canReuseExisting && existingInFlight) {
        probePromise = existingInFlight;
      } else {
        probePromise = this.startProbe(
          cfg.id,
          adapter,
          options?.cwd,
          forceForAgent,
          preferredModel,
        );
      }
      plans.push({ kind: 'probe', cfg, adapter, promise: probePromise });
    }

    const results: AgentRuntimeInfo[] = [];
    const waitForProbeMs = options?.waitForProbeMs;
    const probePlans = plans.filter(
      (plan): plan is Extract<RuntimeInfoPlan, { kind: 'probe' }> => plan.kind === 'probe',
    );
    if (
      !deferProbes &&
      waitForProbeMs !== undefined &&
      Number.isFinite(waitForProbeMs) &&
      waitForProbeMs > 0 &&
      probePlans.length > 0
    ) {
      await Promise.all(
        probePlans.map(async (plan) => {
          if (
            !plan.adapter.getKnownInstallInfo?.() &&
            typeof plan.adapter.detectInstalled === 'function'
          ) {
            await plan.adapter.detectInstalled().catch(() => undefined);
          }
        }),
      );

      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<{ kind: 'timeout' }>((resolve) => {
        waitTimer = setTimeout(() => resolve({ kind: 'timeout' }), waitForProbeMs);
        unrefTimerIfPossible(waitTimer);
      });
      try {
        const racedByPlan = new Map<
          RuntimeInfoPlan,
          Promise<{ kind: 'settled'; probe: AdapterProbeResult } | { kind: 'timeout' }>
        >();
        for (const plan of probePlans) {
          const settled = plan.promise.then(
            (probe) => ({ kind: 'settled' as const, probe }),
            () => ({ kind: 'timeout' as const }),
          );
          racedByPlan.set(plan, Promise.race([settled, deadline]));
        }
        const raced = await Promise.all(probePlans.map((plan) => racedByPlan.get(plan)!));
        let probeIndex = 0;
        for (const plan of plans) {
          if (plan.kind === 'info') {
            results.push(plan.info);
            continue;
          }
          const raceResult = raced[probeIndex];
          probeIndex += 1;
          if (raceResult?.kind === 'settled') {
            results.push(
              this.buildRuntimeInfo(
                plan.cfg,
                raceResult.probe,
                false,
                false,
                undefined,
                includeHiddenModels,
              ),
            );
            continue;
          }
          const placeholder =
            plan.adapter.getCachedProbe?.() ?? this.lastProbes.get(plan.cfg.id);
          results.push(
            this.buildRuntimeInfo(
              plan.cfg,
              placeholder,
              true,
              false,
              plan.adapter.getKnownInstallInfo?.(),
              includeHiddenModels,
            ),
          );
        }
        return results;
      } finally {
        if (waitTimer !== undefined) {
          clearTimeout(waitTimer);
        }
      }
    }

    for (const plan of plans) {
      if (plan.kind === 'info') {
        results.push(plan.info);
      } else {
        const probe = await plan.promise;
        results.push(
          this.buildRuntimeInfo(plan.cfg, probe, false, false, undefined, includeHiddenModels),
        );
      }
    }
    return results;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const handlers = [...this.disposeProbeHandlers];
    this.disposeProbeHandlers.clear();
    for (const handler of handlers) {
      try {
        handler();
      } catch {
        // Ignore disposal handler failures.
      }
    }
    const waiters = this.probeSlotWaiters.splice(0);
    for (const resolve of waiters) {
      resolve(false);
    }
    this.activeProbeSlots = 0;
    this.inFlightProbes.clear();
    this.inFlightProbeInfo.clear();
    this.probingAgentIds.clear();
    this.lastProbes.clear();
    this.lastProbePreferredModels.clear();
    this.probeListeners.clear();

    const all = [...this.adapters.values()];
    this.adapters.clear();
    await Promise.all(all.map((adapter) => adapter.dispose().catch(() => undefined)));
  }

  private getFreshCachedProbe(
    adapter: ExternalAgentAdapter,
    agentId: string,
    preferredModel: string | undefined,
    now: number,
  ): AdapterProbeResult | undefined {
    if (typeof adapter.hasFreshProbeCache === 'function') {
      if (!adapter.hasFreshProbeCache(preferredModel)) {
        return undefined;
      }
      return adapter.getCachedProbe?.() ?? this.lastProbes.get(agentId);
    }
    const cached = this.lastProbes.get(agentId);
    if (!cached || !isProbeResultFresh(cached, now)) return undefined;
    if (
      this.lastProbePreferredModels.has(agentId) &&
      this.lastProbePreferredModels.get(agentId) !== preferredModel
    ) {
      return undefined;
    }
    return cached;
  }

  private buildRuntimeInfo(
    cfg: AgentConfig,
    probe: AdapterProbeResult | undefined,
    probing: boolean,
    disconnected: boolean,
    knownInstallInfo?: { installed: boolean; resolvedExecutable?: string },
    includeHiddenModels = false,
  ): AgentRuntimeInfo {
    const policy = this.configStore.getEffectiveModelGovernance?.(cfg.id) ?? {};
    const governed = applyModelGovernance(cfg.id, probe?.models ?? [], policy, {
      includeHidden: includeHiddenModels,
    });
    return {
      id: cfg.id,
      name: cfg.name,
      description: cfg.description,
      protocol: cfg.protocol,
      enabled: cfg.enabled,
      builtin: Boolean(cfg.builtin),
      command: cfg.command,
      ...(cfg.fallbackCommands?.length ? { fallbackCommands: [...cfg.fallbackCommands] } : {}),
      args: [...cfg.args],
      installed: probe?.installed ?? knownInstallInfo?.installed ?? false,
      resolvedExecutable:
        probe?.resolvedExecutable ?? knownInstallInfo?.resolvedExecutable,
      connected: disconnected ? false : probe?.connected ?? false,
      models: governed.models,
      currentModel: probe?.currentModel,
      reasoningOptions: probe?.reasoningOptions ?? [],
      currentReasoningEffort: probe?.currentReasoningEffort,
      lastProbeAt: probe?.probedAt,
      probeError: probe?.error,
      ...(probing ? { probing: true } : {}),
      ...(cfg.defaultModel !== undefined ? { defaultModel: cfg.defaultModel } : {}),
      ...(cfg.defaultReasoningEffort !== undefined
        ? { defaultReasoningEffort: cfg.defaultReasoningEffort }
        : {}),
      ...(cfg.verificationTier !== undefined
        ? { verificationTier: cfg.verificationTier }
        : {}),
      ...(cfg.capabilities?.length ? { capabilities: [...cfg.capabilities] } : {}),
      ...(governed.hiddenCount > 0
        ? { hiddenModelCount: governed.hiddenCount }
        : {}),
      ...(governed.blockedCount > 0
        ? { blockedModelCount: governed.blockedCount }
        : {}),
    };
  }

  private startProbe(
    agentId: string,
    adapter: ExternalAgentAdapter,
    cwd: string | undefined,
    force: boolean,
    preferredModel: string | undefined,
  ): Promise<AdapterProbeResult> {
    const promise = this.executeProbe(agentId, adapter, cwd, force, preferredModel);
    this.inFlightProbes.set(agentId, promise);
    this.inFlightProbeInfo.set(agentId, { force, preferredModel, adapter });
    this.probingAgentIds.add(agentId);
    void promise.then((probe) => {
      const isCurrent = this.inFlightProbes.get(agentId) === promise;
      if (isCurrent) {
        this.inFlightProbes.delete(agentId);
        this.inFlightProbeInfo.delete(agentId);
        this.probingAgentIds.delete(agentId);
        if (!this.disposed && this.adapters.get(agentId) === adapter) {
          this.lastProbes.set(agentId, probe);
          this.lastProbePreferredModels.set(agentId, preferredModel);
        }
      }
      if (!this.disposed) {
        this.probeRevision += 1;
        this.notifyProbeListeners();
      }
    });
    return promise;
  }

  private notifyProbeListeners(): void {
    for (const listener of [...this.probeListeners]) {
      try {
        listener();
      } catch {
        // Ignore listener errors so probe bookkeeping still completes.
      }
    }
  }

  private executeProbe(
    agentId: string,
    adapter: ExternalAgentAdapter,
    cwd: string | undefined,
    force: boolean,
    preferredModel: string | undefined,
  ): Promise<AdapterProbeResult> {
    return new Promise<AdapterProbeResult>((resolve) => {
      let settled = false;
      let acquired = false;
      let released = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const controller = new AbortController();

      const releaseSlotOnce = (): void => {
        if (!acquired || released) return;
        released = true;
        this.releaseProbeSlot();
      };

      const abortProbe = (): void => {
        if (!controller.signal.aborted) {
          controller.abort();
        }
      };

      const finish = (result: AdapterProbeResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.disposeProbeHandlers.delete(onDispose);
        releaseSlotOnce();
        resolve(result);
      };

      const onDispose = (): void => {
        abortProbe();
        finish(
          this.buildProbeFailureResult(agentId, 'Probe cancelled: registry disposed', adapter),
        );
      };
      this.disposeProbeHandlers.add(onDispose);

      const backfillLateHealthyResult = (result: AdapterProbeResult): void => {
        if (!result.installed || result.error) return;
        if (this.disposed) return;
        if (this.adapters.get(agentId) !== adapter) return;
        if (this.inFlightProbes.has(agentId)) return;
        this.lastProbes.set(agentId, result);
        this.lastProbePreferredModels.set(agentId, preferredModel);
        this.probeRevision += 1;
        this.notifyProbeListeners();
      };

      const scheduleLateHealthyBackfill = (result: AdapterProbeResult): void => {
        if (!result.installed || result.error) return;
        // Defer past the timed-out outer promise's bookkeeping so its old
        // inFlightProbes entry is not mistaken for a newer in-flight probe.
        queueMicrotask(() => {
          backfillLateHealthyResult(result);
        });
      };

      void (async () => {
        try {
          const granted = await this.acquireProbeSlot();
          acquired = granted;
          if (!granted) {
            finish(
              this.buildProbeFailureResult(agentId, 'Probe cancelled: registry disposed', adapter),
            );
            return;
          }
          if (settled) {
            releaseSlotOnce();
            return;
          }

          timer = setTimeout(() => {
            abortProbe();
            finish(
              this.buildProbeFailureResult(
                agentId,
                `Probe timed out after ${PROBE_TIMEOUT_MS}ms`,
                adapter,
              ),
            );
          }, PROBE_TIMEOUT_MS);
          unrefTimerIfPossible(timer);

          if (
            !adapter.getKnownInstallInfo?.() &&
            typeof adapter.detectInstalled === 'function'
          ) {
            await adapter.detectInstalled().catch(() => undefined);
            if (settled) return;
          }

          try {
            const result = await adapter.probe(cwd, force, preferredModel, controller.signal);
            if (settled) {
              scheduleLateHealthyBackfill(result);
              return;
            }
            finish(result);
          } catch (error) {
            if (settled) return;
            finish(
              this.buildProbeFailureResult(
                agentId,
                error instanceof Error ? error.message : String(error),
                adapter,
              ),
            );
          }
        } catch (error) {
          if (!settled) {
            finish(
              this.buildProbeFailureResult(
                agentId,
                error instanceof Error ? error.message : String(error),
                adapter,
              ),
            );
          }
        } finally {
          releaseSlotOnce();
        }
      })();
    });
  }

  private buildProbeFailureResult(
    agentId: string,
    error: string,
    adapter?: ExternalAgentAdapter,
  ): AdapterProbeResult {
    const prev = this.lastProbes.get(agentId);
    const cached = adapter?.getCachedProbe?.();
    const known = adapter?.getKnownInstallInfo?.();
    const installed =
      prev?.installed === true || cached?.installed === true || known?.installed === true;
    const resolvedExecutable =
      prev?.resolvedExecutable ?? cached?.resolvedExecutable ?? known?.resolvedExecutable;
    const base = prev?.installed ? prev : cached?.installed ? cached : undefined;
    return {
      installed,
      ...(resolvedExecutable !== undefined ? { resolvedExecutable } : {}),
      connected: false,
      models: base?.models ?? [],
      ...(base?.currentModel !== undefined ? { currentModel: base.currentModel } : {}),
      reasoningOptions: base?.reasoningOptions ?? [],
      ...(base?.currentReasoningEffort !== undefined
        ? { currentReasoningEffort: base.currentReasoningEffort }
        : {}),
      error,
      probedAt: Date.now(),
    };
  }

  private acquireProbeSlot(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.activeProbeSlots < MAX_CONCURRENT_PROBES) {
      this.activeProbeSlots += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      this.probeSlotWaiters.push(resolve);
    });
  }

  private releaseProbeSlot(): void {
    if (this.disposed) return;
    const next = this.probeSlotWaiters.shift();
    if (next) {
      next(true);
      return;
    }
    this.activeProbeSlots = Math.max(0, this.activeProbeSlots - 1);
  }
}
