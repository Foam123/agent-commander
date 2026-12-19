import { describe, expect, it } from 'vitest';
import {
  HOST_MODELS,
  HostAdapter,
  resolveHostModel,
} from '../src/server/adapters/host-adapter.js';
import { HostBridge } from '../src/server/adapters/host-bridge.js';
import type { AdapterTurnCallbacks } from '../src/server/adapters/types.js';
import type { AgentConfig, HostHandoff } from '../src/shared/types.js';

function hostConfig(): AgentConfig {
  return {
    id: 'antigravity-subagent',
    name: 'Antigravity Subagent (Host)',
    protocol: 'host',
    command: 'host',
    args: [],
    enabled: true,
    builtin: true,
  };
}

function makeHandoff(overrides: Partial<HostHandoff> = {}): HostHandoff {
  return {
    handoffId: 'hnd_default',
    taskId: 'tsk_default',
    agentId: 'antigravity-subagent',
    sessionId: 'host_default',
    state: 'pending',
    prompt: 'do work',
    cwd: '/tmp/work',
    suggestedSubagent: 'self',
    suggestedModel: 'inherit',
    permission: 'workspace-write',
    createdAt: 1000,
    ...overrides,
  };
}

function callbacks(overrides: Partial<AdapterTurnCallbacks> = {}): AdapterTurnCallbacks {
  return {
    onPermissionRequest: async () => 'allow',
    ...overrides,
  };
}

describe('HostBridge', () => {
  it('opens a handoff and settles it by taskId or handoffId exactly once', async () => {
    const bridge = new HostBridge();
    const first = makeHandoff({ taskId: 'tsk_a', handoffId: 'hnd_a', sessionId: 'host_a' });
    const firstTurn = bridge.open(first);
    expect(bridge.get('tsk_a')).toEqual(first);
    expect(bridge.getByHandoffId('hnd_a')).toEqual(first);
    expect(bridge.listPending()).toEqual([first]);

    expect(bridge.complete('hnd_a', { status: 'completed', outputText: 'done' })).toBe(true);
    await expect(firstTurn).resolves.toEqual({ status: 'completed', outputText: 'done' });
    expect(bridge.get('tsk_a')).toBeUndefined();
    expect(bridge.getByHandoffId('hnd_a')).toBeUndefined();
    expect(bridge.listPending()).toEqual([]);
    expect(bridge.complete('hnd_a', { status: 'failed', error: 'late' })).toBe(false);

    const second = makeHandoff({ taskId: 'tsk_b', handoffId: 'hnd_b', sessionId: 'host_b' });
    const secondTurn = bridge.open(second);
    expect(bridge.complete('tsk_b', { status: 'failed', error: 'nope' })).toBe(true);
    await expect(secondTurn).resolves.toEqual({ status: 'failed', error: 'nope' });

    expect(bridge.complete('unknown-task', { status: 'completed' })).toBe(false);
    expect(bridge.complete('unknown-handoff', { status: 'completed' })).toBe(false);
  });

  it('cancels the previous handoff when the same task opens a new one', async () => {
    const bridge = new HostBridge();
    const first = makeHandoff({ taskId: 'tsk_same', handoffId: 'hnd_old', sessionId: 'host_1' });
    const firstTurn = bridge.open(first);
    const second = makeHandoff({ taskId: 'tsk_same', handoffId: 'hnd_new', sessionId: 'host_2' });
    const secondTurn = bridge.open(second);

    await expect(firstTurn).resolves.toEqual({ status: 'cancelled' });
    expect(bridge.getByHandoffId('hnd_old')).toBeUndefined();
    expect(bridge.getByHandoffId('hnd_new')).toEqual(second);
    expect(bridge.get('tsk_same')).toEqual(second);

    expect(bridge.complete('hnd_new', { status: 'completed', outputText: 'second' })).toBe(true);
    await expect(secondTurn).resolves.toEqual({ status: 'completed', outputText: 'second' });
  });

  it('cancels pending handoffs by session and on dispose, and rejects opens after dispose', async () => {
    const bridge = new HostBridge();
    const first = makeHandoff({ taskId: 'tsk_1', handoffId: 'hnd_1', sessionId: 'host_1' });
    const firstTurn = bridge.open(first);
    expect(bridge.cancelBySession('host_1')).toBe(true);
    await expect(firstTurn).resolves.toEqual({ status: 'cancelled' });
    expect(bridge.cancelBySession('host_1')).toBe(false);

    const second = makeHandoff({ taskId: 'tsk_2', handoffId: 'hnd_2', sessionId: 'host_2' });
    const secondTurn = bridge.open(second);
    const third = makeHandoff({ taskId: 'tsk_3', handoffId: 'hnd_3', sessionId: 'host_3' });
    const thirdTurn = bridge.open(third);
    bridge.dispose();
    await expect(secondTurn).resolves.toEqual({ status: 'cancelled' });
    await expect(thirdTurn).resolves.toEqual({ status: 'cancelled' });
    expect(bridge.listPending()).toEqual([]);

    const afterDispose = makeHandoff({ taskId: 'tsk_4', handoffId: 'hnd_4', sessionId: 'host_4' });
    await expect(bridge.open(afterDispose)).resolves.toEqual({ status: 'cancelled' });
    expect(bridge.listPending()).toEqual([]);
  });
});

describe('HostAdapter', () => {
  it('probes as installed and connected with all 7 host models and dynamic reasoning options', async () => {
    const adapter = new HostAdapter(hostConfig(), new HostBridge());
    expect(adapter.isConnected()).toBe(true);
    expect(adapter.getCachedProbe()).toBeUndefined();
    expect(adapter.hasFreshProbeCache()).toBe(false);

    const probe = await adapter.probe();
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.currentModel).toBe('inherit');
    expect(probe.reasoningOptions).toEqual([]);
    expect(probe.currentReasoningEffort).toBeUndefined();
    expect(probe.models).toHaveLength(7);
    expect(probe.models.map((model) => model.value)).toEqual([
      'inherit',
      'Gemini Neon',
      'Gemini Carbon',
      'Gemini Helium',
      'Gemini Hydrogen',
      'Orchestrator (Neon)',
      'Orchestrator (Carbon)',
    ]);
    expect(probe.models.map((model) => model.provider)).toEqual([
      'Default',
      'Gemini',
      'Gemini',
      'Gemini',
      'Gemini',
      'Orchestrator',
      'Orchestrator',
    ]);
    expect(HOST_MODELS).toHaveLength(7);
    expect(probe.probedAt).toBeTypeOf('number');
    expect(adapter.getCachedProbe()).toEqual(probe);
    expect(adapter.hasFreshProbeCache(undefined, probe.probedAt + 1000)).toBe(true);
    expect(adapter.hasFreshProbeCache('', probe.probedAt + 1000)).toBe(true);
    expect(adapter.hasFreshProbeCache('Gemini Neon', probe.probedAt + 1000)).toBe(false);
    expect(adapter.hasFreshProbeCache(undefined, probe.probedAt + 300_000)).toBe(false);

    const neonProbe = await adapter.probe(undefined, false, 'Gemini Neon');
    expect(neonProbe.currentModel).toBe('Gemini Neon');
    expect(neonProbe.reasoningOptions.map((r) => r.value)).toEqual([
      'Low',
      'Medium',
      'High',
      'XHigh',
    ]);
    expect(neonProbe.currentReasoningEffort).toBe('High');
    expect(adapter.hasFreshProbeCache('Gemini Neon', neonProbe.probedAt + 1000)).toBe(true);
    expect(adapter.hasFreshProbeCache('Gemini Carbon', neonProbe.probedAt + 1000)).toBe(false);

    const carbonProbe = await adapter.probe(undefined, false, 'Gemini Carbon');
    expect(carbonProbe.currentModel).toBe('Gemini Carbon');
    expect(carbonProbe.reasoningOptions.map((r) => r.value)).toEqual(['Low', 'Medium', 'High']);
    expect(carbonProbe.currentReasoningEffort).toBe('Medium');

    const heliumProbe = await adapter.probe(undefined, false, 'Gemini Helium');
    expect(heliumProbe.reasoningOptions.map((r) => r.value)).toEqual([
      'Low',
      'Medium',
      'High',
      'XHigh',
    ]);

    const hydrogenProbe = await adapter.probe(undefined, false, 'Gemini Hydrogen');
    expect(hydrogenProbe.reasoningOptions.map((r) => r.value)).toEqual([
      'Low',
      'Medium',
      'High',
      'XHigh',
    ]);

    const orchProbe = await adapter.probe(undefined, false, 'Orchestrator (Neon)');
    expect(orchProbe.currentModel).toBe('Orchestrator (Neon)');
    expect(orchProbe.reasoningOptions).toEqual([]);
    expect(orchProbe.currentReasoningEffort).toBeUndefined();
  });

  it('resolves host model and reasoning effort to exact invoke_subagent Model enum values', async () => {
    expect(resolveHostModel()).toBe('inherit');
    expect(resolveHostModel('')).toBe('inherit');
    expect(resolveHostModel('inherit', 'High')).toBe('inherit');
    expect(resolveHostModel('Gemini Neon')).toBe('Gemini Neon (High)');
    expect(resolveHostModel('Gemini Neon', 'Low')).toBe('Gemini Neon (Low)');
    expect(resolveHostModel('Gemini Helium', 'xhigh')).toBe('Gemini Helium (XHigh)');
    expect(resolveHostModel('Gemini Hydrogen', 'Medium')).toBe('Gemini Hydrogen (Medium)');
    expect(resolveHostModel('Gemini Carbon')).toBe('Gemini Carbon (Medium)');
    expect(resolveHostModel('Gemini Carbon', 'XHigh')).toBe('Gemini Carbon (High)');
    expect(resolveHostModel('Gemini Carbon (XHigh)')).toBe('Gemini Carbon (High)');
    expect(resolveHostModel('Gemini Neon (Low)', 'XHigh')).toBe('Gemini Neon (XHigh)');
    expect(resolveHostModel('Gemini Neon (Low)')).toBe('Gemini Neon (Low)');
    expect(resolveHostModel('Orchestrator (Neon)', 'High')).toBe('Orchestrator (Neon)');
    expect(resolveHostModel('Orchestrator (Carbon)', 'Low')).toBe('Orchestrator (Carbon)');
    expect(resolveHostModel('pro', 'high')).toBe('pro');
    expect(resolveHostModel(' flash ')).toBe('flash');

    const bridge = new HostBridge();
    const adapter = new HostAdapter(hostConfig(), bridge);
    let handoff: HostHandoff | undefined;
    const turn = adapter.runTurn(
      {
        cwd: '/repo/work',
        prompt: 'Use Helium XHigh',
        taskId: 'tsk_helium',
        model: 'Gemini Helium',
        reasoningEffort: 'XHigh',
      },
      callbacks({ onHostHandoff: (value) => (handoff = value) }),
    );
    expect(handoff?.suggestedModel).toBe('Gemini Helium (XHigh)');
    expect(handoff?.reasoningEffort).toBe('XHigh');
    bridge.complete(handoff!.handoffId, { status: 'completed', outputText: 'ok' });
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn', outputText: 'ok' });
  });

  it('emits a handoff synchronously and resolves a completed turn with the host report', async () => {
    const bridge = new HostBridge();
    const adapter = new HostAdapter(hostConfig(), bridge);
    const events: string[] = [];
    let handoff: HostHandoff | undefined;
    const turn = adapter.runTurn(
      {
        cwd: '/repo/work',
        prompt: 'Implement feature X',
        taskId: 'tsk_turn_1',
        model: 'pro',
        reasoningEffort: 'high',
        permission: 'read-only',
      },
      callbacks({
        onSessionCreated: (sessionId) => events.push(`session:${sessionId}`),
        onHostHandoff: (value) => {
          handoff = value;
          events.push('handoff');
        },
      }),
    );

    expect(handoff).toBeDefined();
    expect(events).toEqual([`session:${handoff!.sessionId}`, 'handoff']);
    expect(handoff!.taskId).toBe('tsk_turn_1');
    expect(handoff!.agentId).toBe('antigravity-subagent');
    expect(handoff!.state).toBe('pending');
    expect(handoff!.cwd).toBe('/repo/work');
    expect(handoff!.permission).toBe('read-only');
    expect(handoff!.suggestedSubagent).toBe('research');
    expect(handoff!.suggestedModel).toBe('pro');
    expect(handoff!.reasoningEffort).toBe('high');
    expect(handoff!.handoffId).toMatch(/^hnd_[0-9a-f]{8}$/);
    expect(handoff!.sessionId).toMatch(/^host_[0-9a-f]{8}$/);
    expect(handoff!.prompt).toContain('Implement feature X');
    expect(handoff!.prompt).toContain('[Host Subagent Contract]');
    expect(handoff!.prompt).toContain('/repo/work');
    expect(bridge.get('tsk_turn_1')?.handoffId).toBe(handoff!.handoffId);

    expect(bridge.complete(handoff!.handoffId, { status: 'completed', outputText: 'final report' })).toBe(
      true,
    );
    await expect(turn).resolves.toEqual({
      sessionId: handoff!.sessionId,
      stopReason: 'end_turn',
      outputText: 'final report',
    });
  });

  it('maps permission tiers, reuses session ids, and rejects failed outcomes', async () => {
    const bridge = new HostBridge();
    const adapter = new HostAdapter(hostConfig(), bridge);
    let handoff: HostHandoff | undefined;
    const failedTurn = adapter.runTurn(
      {
        cwd: '/repo',
        prompt: 'Second task',
        taskId: 'tsk_turn_2',
        sessionId: 'host_existing',
        permission: 'workspace-exec',
      },
      callbacks({ onHostHandoff: (value) => (handoff = value) }),
    );
    expect(handoff!.sessionId).toBe('host_existing');
    expect(handoff!.permission).toBe('workspace-write');
    expect(handoff!.suggestedSubagent).toBe('self');
    expect(handoff!.suggestedModel).toBe('inherit');
    expect(bridge.complete('hnd_does_not_exist', { status: 'completed' })).toBe(false);
    expect(bridge.complete('tsk_turn_2', { status: 'failed', error: 'boom' })).toBe(true);
    await expect(failedTurn).rejects.toThrow('boom');

    let defaultFailureHandoff: HostHandoff | undefined;
    const defaultFailureTurn = adapter.runTurn(
      { cwd: '/repo', prompt: 'No error message', taskId: 'tsk_turn_3' },
      callbacks({ onHostHandoff: (value) => (defaultFailureHandoff = value) }),
    );
    expect(
      bridge.complete(defaultFailureHandoff!.handoffId, {
        status: 'failed',
      }),
    ).toBe(true);
    await expect(defaultFailureTurn).rejects.toThrow('Host subagent reported failure');
  });

  it('resolves cancelled turns via cancel/closeSession and dispose', async () => {
    const bridge = new HostBridge();
    const adapter = new HostAdapter(hostConfig(), bridge);

    let cancelHandoff: HostHandoff | undefined;
    const cancelledTurn = adapter.runTurn(
      { cwd: '/repo', prompt: 'Cancel me', taskId: 'tsk_cancel' },
      callbacks({ onHostHandoff: (value) => (cancelHandoff = value) }),
    );
    await adapter.cancel(cancelHandoff!.sessionId);
    await expect(cancelledTurn).resolves.toMatchObject({
      sessionId: cancelHandoff!.sessionId,
      stopReason: 'cancelled',
    });

    let closeHandoff: HostHandoff | undefined;
    const closedTurn = adapter.runTurn(
      { cwd: '/repo', prompt: 'Close me', taskId: 'tsk_close' },
      callbacks({ onHostHandoff: (value) => (closeHandoff = value) }),
    );
    await adapter.closeSession(closeHandoff!.sessionId);
    await expect(closedTurn).resolves.toMatchObject({ stopReason: 'cancelled' });

    let disposeHandoff: HostHandoff | undefined;
    const disposedTurn = adapter.runTurn(
      { cwd: '/repo', prompt: 'Dispose me', taskId: 'tsk_dispose' },
      callbacks({ onHostHandoff: (value) => (disposeHandoff = value) }),
    );
    expect(bridge.get('tsk_dispose')?.handoffId).toBe(disposeHandoff!.handoffId);
    await adapter.dispose();
    await expect(disposedTurn).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(bridge.listPending()).toEqual([]);
  });
});
