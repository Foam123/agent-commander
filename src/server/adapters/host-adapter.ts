import { randomUUID } from 'node:crypto';
import type { AgentConfig, HostHandoff, ModelOption, PermissionTier } from '../../shared/types.js';
import { HostBridge } from './host-bridge.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from './types.js';

const HOST_MODELS: ModelOption[] = [
  { value: 'inherit', name: 'Inherit (host default)' },
  { value: 'flash_lite', name: 'Flash Lite' },
  { value: 'flash', name: 'Flash' },
  { value: 'pro', name: 'Pro' },
];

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

  constructor(config: AgentConfig, bridge: HostBridge) {
    this.config = config;
    this.bridge = bridge;
  }

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: HOST_MODELS.map((model) => ({ ...model })),
      currentModel: 'inherit',
      reasoningOptions: [],
      probedAt: Date.now(),
    };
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
      suggestedModel: request.model ?? 'inherit',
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
