import { randomUUID } from 'node:crypto';
import {
  HOST_MODELS,
  hostReasoningStateForModel,
  resolveHostModel,
} from '../../shared/host-models.js';
import type { AgentConfig, HostHandoff, PermissionTier } from '../../shared/types.js';
import { HostBridge } from './host-bridge.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from './types.js';

export { HOST_MODELS, resolveHostModel } from '../../shared/host-models.js';

const HOST_PROBE_CACHE_TTL_MS = 300_000;

function toPermissionTier(permission: AdapterTurnRequest['permission']): PermissionTier {
  if (permission === 'read-only') return 'read-only';
  if (permission === 'full-access') return 'full-access';
  return 'workspace-write';
}

function buildHostPrompt(prompt: string, cwd: string): string {
  return `${prompt}\n\n[Host Subagent Contract] Work ONLY inside ${cwd} (use absolute paths under it). Do not git commit, push, or switch branches. When finished, reply with a concise final report: what you changed (files), how you verified it (commands + results), and any open issues.`;
}

export class HostAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private readonly bridge: HostBridge;
  private readonly activeSessions = new Set<string>();
  private cachedProbe: AdapterProbeResult | undefined;
  private lastProbedPreferredModel: string | undefined;

  constructor(config: AgentConfig, bridge: HostBridge) {
    this.config = config;
    this.bridge = bridge;
  }

  isConnected(): boolean {
    return true;
  }

  hasFreshProbeCache(preferredModel?: string, now = Date.now()): boolean {
    if (!this.cachedProbe) return false;
    const normalizedPreferred = preferredModel?.trim() || undefined;
    if (normalizedPreferred !== this.lastProbedPreferredModel) return false;
    return now - this.cachedProbe.probedAt < HOST_PROBE_CACHE_TTL_MS;
  }

  getCachedProbe(): AdapterProbeResult | undefined {
    return this.cachedProbe;
  }

  async probe(_cwd?: string, force = false, preferredModel?: string): Promise<AdapterProbeResult> {
    const now = Date.now();
    const normalizedPreferred = preferredModel?.trim() || undefined;
    if (!force && this.hasFreshProbeCache(normalizedPreferred, now) && this.cachedProbe) {
      return {
        ...this.cachedProbe,
        connected: this.isConnected(),
      };
    }

    const reasoning = hostReasoningStateForModel(normalizedPreferred);
    const result: AdapterProbeResult = {
      installed: true,
      connected: true,
      models: HOST_MODELS.map((model) => ({ ...model })),
      currentModel: normalizedPreferred || 'inherit',
      reasoningOptions: reasoning.options,
      ...(reasoning.current !== undefined
        ? { currentReasoningEffort: reasoning.current }
        : {}),
      probedAt: now,
    };
    this.lastProbedPreferredModel = normalizedPreferred;
    this.cachedProbe = result;
    return result;
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    const sessionId = request.sessionId ?? `host_${randomUUID().slice(0, 8)}`;
    callbacks.onSessionCreated?.(sessionId);
    const permission = toPermissionTier(request.permission);
    const handoff: HostHandoff = {
      handoffId: `hnd_${randomUUID().slice(0, 8)}`,
      taskId: request.taskId ?? '',
      agentId: this.config.id,
      sessionId,
      state: 'pending',
      prompt: buildHostPrompt(request.prompt, request.cwd),
      cwd: request.cwd,
      suggestedSubagent: permission === 'read-only' ? 'research' : 'self',
      suggestedModel: resolveHostModel(request.model, request.reasoningEffort),
      ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      permission,
      createdAt: Date.now(),
    };
    this.activeSessions.add(sessionId);
    try {
      callbacks.onHostHandoff?.(handoff);
      const outcome = await this.bridge.open(handoff);
      if (outcome.status === 'completed') {
        return {
          sessionId,
          stopReason: 'end_turn',
          outputText: outcome.outputText ?? '',
        };
      }
      if (outcome.status === 'cancelled') {
        return {
          sessionId,
          stopReason: 'cancelled',
          outputText: outcome.outputText ?? '',
        };
      }
      throw new Error(outcome.error || 'Host subagent reported failure');
    } finally {
      this.activeSessions.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    this.bridge.cancelBySession(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.bridge.cancelBySession(sessionId);
  }

  async dispose(): Promise<void> {
    for (const sessionId of [...this.activeSessions]) {
      this.bridge.cancelBySession(sessionId);
    }
    this.activeSessions.clear();
  }
}
