import { describe, expect, it } from 'vitest';
import {
  classifyNodeFailure,
  decideNextAttempt,
  fallbackTargetKey,
  getTransitiveDependents,
  planFailurePropagation,
  resolveFallbackChain,
  topologicalSortNodes,
  validateDagNodes,
} from '../src/server/workflows/resilience.js';
import type {
  FallbackTarget,
  SchedulingSettings,
  TaskRecord,
  WorkflowNode,
  WorkflowNodeStatus,
  WorkflowRecord,
} from '../src/shared/types.js';

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: 'task-1',
    agentId: 'agent-a',
    agentName: 'Agent A',
    permission: 'workspace-write',
    prompt: 'do the thing',
    requestedCwd: 'D:/repo',
    effectiveCwd: 'D:/repo',
    isolation: 'none',
    status: 'failed',
    outputText: '',
    toolActivities: [],
    pendingApprovals: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeNode(
  nodeId: string,
  status: WorkflowNodeStatus,
  dependsOn: string[] = [],
): WorkflowNode {
  return {
    nodeId,
    kind: 'task',
    dependsOn,
    workspaceMode: 'inherit',
    status,
    attemptTaskIds: [],
  };
}

function makeWorkflow(
  nodes: WorkflowNode[],
  overrides: Partial<WorkflowRecord> = {},
): WorkflowRecord {
  return {
    workflowId: 'wf-test',
    name: 'Test Workflow',
    pattern: 'dag',
    cwd: 'D:/repo',
    status: 'running',
    onNodeError: 'continue_independent',
    nodes,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const agentA: FallbackTarget = { agentId: 'agent-a', model: 'model-a', reasoningEffort: 'high' };
const agentB: FallbackTarget = { agentId: 'agent-b' };
const agentC: FallbackTarget = { agentId: 'agent-c', model: 'model-c' };

describe('workflow DAG utilities', () => {
  it('accepts a valid DAG', () => {
    expect(() =>
      validateDagNodes([
        { nodeId: 'a', dependsOn: [] },
        { nodeId: 'b', dependsOn: ['a'] },
        { nodeId: 'c', dependsOn: ['a', 'b'] },
      ]),
    ).not.toThrow();
  });

  it('rejects duplicate nodeIds', () => {
    expect(() =>
      validateDagNodes([
        { nodeId: 'a', dependsOn: [] },
        { nodeId: 'a', dependsOn: [] },
      ]),
    ).toThrow(/Duplicate nodeId "a"/);
  });

  it('rejects unknown dependencies', () => {
    expect(() => validateDagNodes([{ nodeId: 'a', dependsOn: ['missing'] }])).toThrow(
      /unknown node "missing"/,
    );
  });

  it('rejects self dependencies', () => {
    expect(() => validateDagNodes([{ nodeId: 'a', dependsOn: ['a'] }])).toThrow(/self-dependency/);
  });

  it('reports the nodes participating in a cycle', () => {
    let message = '';
    try {
      validateDagNodes([
        { nodeId: 'entry', dependsOn: [] },
        { nodeId: 'a', dependsOn: ['b'] },
        { nodeId: 'b', dependsOn: ['c'] },
        { nodeId: 'c', dependsOn: ['a'] },
      ]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/cycle/i);
    expect(message).toContain('a');
    expect(message).toContain('b');
    expect(message).toContain('c');
    expect(message).not.toContain('entry');
  });

  it('sorts linear chains with dependencies before dependents', () => {
    const nodes = [
      { nodeId: 'deploy', dependsOn: ['test'] },
      { nodeId: 'test', dependsOn: ['build'] },
      { nodeId: 'build', dependsOn: [] },
    ];
    expect(topologicalSortNodes(nodes).map((node) => node.nodeId)).toEqual([
      'build',
      'test',
      'deploy',
    ]);
  });

  it('is deterministic and uses input order as the tie-breaker', () => {
    const nodes = [
      { nodeId: 'c', dependsOn: ['a'] },
      { nodeId: 'a', dependsOn: [] },
      { nodeId: 'b', dependsOn: [] },
    ];
    const first = topologicalSortNodes(nodes);
    const second = topologicalSortNodes(nodes);
    // a is ready first (index 1 beats index 2 for b); once a finishes, c (index 0)
    // is ready and wins the tie-break against b.
    expect(first.map((node) => node.nodeId)).toEqual(['a', 'c', 'b']);
    expect(second.map((node) => node.nodeId)).toEqual(['a', 'c', 'b']);
    expect(first[0]).toBe(nodes[1]);
  });

  it('rejects cyclic graphs during topological sort', () => {
    expect(() =>
      topologicalSortNodes([
        { nodeId: 'a', dependsOn: ['b'] },
        { nodeId: 'b', dependsOn: ['a'] },
      ]),
    ).toThrow(/cycle/i);
  });

  it('lists transitive dependents deterministically without duplicates', () => {
    const nodes = [
      { nodeId: 'a', dependsOn: [] },
      { nodeId: 'b', dependsOn: ['a'] },
      { nodeId: 'c', dependsOn: ['a'] },
      { nodeId: 'd', dependsOn: ['b', 'c'] },
      { nodeId: 'e', dependsOn: ['d'] },
      { nodeId: 'unrelated', dependsOn: [] },
    ];
    expect(getTransitiveDependents(nodes, 'a')).toEqual(['b', 'c', 'd', 'e']);
    expect(getTransitiveDependents(nodes, 'b')).toEqual(['d', 'e']);
    expect(getTransitiveDependents(nodes, 'e')).toEqual([]);
    expect(getTransitiveDependents(nodes, 'unrelated')).toEqual([]);
  });
});

describe('classifyNodeFailure', () => {
  it('classifies approval denials first', () => {
    expect(
      classifyNodeFailure(
        makeTask({ deniedByApproval: true, status: 'cancelled', error: 'timed out after 5ms' }),
      ),
    ).toBe('approval_denied');
  });

  it('classifies cancelled status and stopReason', () => {
    expect(classifyNodeFailure(makeTask({ status: 'cancelled' }))).toBe('cancelled');
    expect(classifyNodeFailure(makeTask({ status: 'failed', stopReason: 'cancelled' }))).toBe(
      'cancelled',
    );
  });

  it('classifies hard quota blocks from the error text', () => {
    expect(
      classifyNodeFailure(makeTask({ error: 'Quota exceeded for agent codex (daily)' })),
    ).toBe('hard_quota_blocked');
    expect(
      classifyNodeFailure(makeTask(), 'Request rejected: quota enforcement=block reached'),
    ).toBe('hard_quota_blocked');
  });

  it('classifies timeouts', () => {
    expect(classifyNodeFailure(makeTask({ error: 'Task timed out after 60000ms' }))).toBe(
      'timeout',
    );
    expect(classifyNodeFailure(undefined, 'step TIMED OUT AFTER 5s')).toBe('timeout');
  });

  it('falls back to runtime_error and prefers an explicit errorMessage', () => {
    expect(classifyNodeFailure(makeTask({ error: 'boom' }))).toBe('runtime_error');
    expect(classifyNodeFailure(undefined)).toBe('runtime_error');
    expect(
      classifyNodeFailure(
        makeTask({ error: 'Quota exceeded for agent codex' }),
        'plain failure',
      ),
    ).toBe('runtime_error');
  });
});

describe('resolveFallbackChain', () => {
  const scheduling: SchedulingSettings = {
    maxConcurrentTasks: 2,
    perAgentMaxConcurrency: {},
    rpmBackoffEnabled: false,
    rpmBackoffMaxWaitMs: 0,
    fallbackChains: { 'agent-a': [agentB, agentC] },
  };

  it('prefers a non-empty node fallbackChain', () => {
    const node = { ...makeNode('n1', 'pending'), fallbackChain: [agentB] };
    expect(resolveFallbackChain(node, 'agent-a', scheduling)).toEqual([agentB]);
  });

  it('falls back to scheduling fallbackChains when the node chain is missing or empty', () => {
    expect(
      resolveFallbackChain(makeNode('n1', 'pending'), 'agent-a', scheduling),
    ).toEqual([agentB, agentC]);
    const empty = { ...makeNode('n1', 'pending'), fallbackChain: [] };
    expect(resolveFallbackChain(empty, 'agent-a', scheduling)).toEqual([agentB, agentC]);
  });

  it('returns an empty chain when nothing is configured', () => {
    expect(
      resolveFallbackChain(makeNode('n1', 'pending'), 'agent-z', scheduling),
    ).toEqual([]);
    expect(resolveFallbackChain(makeNode('n1', 'pending'), 'agent-a')).toEqual([]);
  });
});

describe('fallback target keys', () => {
  it('encodes agentId, model, and reasoningEffort', () => {
    expect(fallbackTargetKey({ agentId: 'a' })).toBe('a::::');
    expect(fallbackTargetKey(agentA)).toBe('agent-a::model-a::high');
    expect(fallbackTargetKey({ agentId: 'a', model: 'm' })).toBe('a::m::');
  });
});

describe('decideNextAttempt', () => {
  const baseOptions = {
    currentTarget: agentA,
    currentAttempt: 1,
    maxRetries: 2,
    failureKind: 'runtime_error' as const,
    fallbackChain: [agentB, agentC],
    triedKeys: new Set<string>([fallbackTargetKey(agentA)]),
  };

  it('never retries or falls back on approval_denied', () => {
    const decision = decideNextAttempt({ ...baseOptions, failureKind: 'approval_denied' });
    expect(decision).toMatchObject({ action: 'fail', nextAttempt: 1 });
    expect(decision.nextTarget).toBeUndefined();
    expect(decision.reason.toLowerCase()).toContain('approval');
  });

  it('never retries or falls back on cancelled even with retries left', () => {
    const decision = decideNextAttempt({ ...baseOptions, failureKind: 'cancelled' });
    expect(decision.action).toBe('fail');
    expect(decision.nextAttempt).toBe(1);
    expect(decision.nextTarget).toBeUndefined();
    expect(decision.reason.toLowerCase()).toContain('cancel');
  });

  it('jumps straight to another agent on hard_quota_blocked without same-agent retry', () => {
    const decision = decideNextAttempt({
      ...baseOptions,
      failureKind: 'hard_quota_blocked',
      currentAttempt: 1,
      maxRetries: 3,
      fallbackChain: [{ agentId: 'agent-a', model: 'model-a2' }, agentB, agentC],
      triedKeys: new Set([fallbackTargetKey(agentA)]),
    });
    expect(decision.action).toBe('fallback');
    expect(decision.nextTarget).toEqual(agentB);
    expect(decision.nextAttempt).toBe(2);
    expect(decision.reason.toLowerCase()).toContain('quota');
    expect(decision.reason).toContain('hard_quota_blocked');
  });

  it('skips tried targets on hard_quota_blocked and fails when no other agent remains', () => {
    const triedKeys = new Set([fallbackTargetKey(agentA), fallbackTargetKey(agentB)]);
    const fallbackDecision = decideNextAttempt({
      ...baseOptions,
      failureKind: 'hard_quota_blocked',
      fallbackChain: [agentB, agentC],
      triedKeys,
    });
    expect(fallbackDecision.action).toBe('fallback');
    expect(fallbackDecision.nextTarget).toEqual(agentC);
    expect(fallbackDecision.nextAttempt).toBe(2);

    const failDecision = decideNextAttempt({
      ...baseOptions,
      failureKind: 'hard_quota_blocked',
      fallbackChain: [agentB, { agentId: 'agent-a', model: 'other' }],
      triedKeys,
    });
    expect(failDecision.action).toBe('fail');
    expect(failDecision.nextAttempt).toBe(1);
    expect(failDecision.nextTarget).toBeUndefined();
    expect(triedKeys.size).toBe(2);
  });

  it('retries the same target while currentAttempt <= maxRetries', () => {
    const retry = decideNextAttempt({ ...baseOptions, maxRetries: 1, currentAttempt: 1 });
    expect(retry).toMatchObject({
      action: 'retry_same',
      nextTarget: agentA,
      nextAttempt: 2,
    });
    expect(retry.reason.toLowerCase()).toContain('retry');

    const exhausted = decideNextAttempt({ ...baseOptions, maxRetries: 1, currentAttempt: 2 });
    expect(exhausted.action).toBe('fallback');
    expect(exhausted.nextTarget).toEqual(agentB);
    expect(exhausted.nextAttempt).toBe(3);
  });

  it('treats maxRetries = 0 as no same-target retry', () => {
    const decision = decideNextAttempt({ ...baseOptions, maxRetries: 0, currentAttempt: 1 });
    expect(decision.action).toBe('fallback');
    expect(decision.nextTarget).toEqual(agentB);
    expect(decision.nextAttempt).toBe(2);
  });

  it('falls back to the first untried target after a timeout', () => {
    const decision = decideNextAttempt({
      ...baseOptions,
      failureKind: 'timeout',
      currentAttempt: 3,
      maxRetries: 2,
      triedKeys: new Set([fallbackTargetKey(agentA), fallbackTargetKey(agentB)]),
    });
    expect(decision.action).toBe('fallback');
    expect(decision.nextTarget).toEqual(agentC);
    expect(decision.nextAttempt).toBe(4);
    expect(decision.reason.toLowerCase()).toContain('fallback');
    expect(decision.reason).toContain('timeout');
  });

  it('fails when retries are exhausted and no untried fallback remains', () => {
    const decision = decideNextAttempt({
      ...baseOptions,
      failureKind: 'runtime_error',
      currentAttempt: 3,
      maxRetries: 2,
      triedKeys: new Set([
        fallbackTargetKey(agentA),
        fallbackTargetKey(agentB),
        fallbackTargetKey(agentC),
      ]),
    });
    expect(decision.action).toBe('fail');
    expect(decision.nextAttempt).toBe(3);
    expect(decision.nextTarget).toBeUndefined();
  });
});

describe('planFailurePropagation', () => {
  function propagationNodes(): WorkflowNode[] {
    return [
      makeNode('root', 'failed'),
      makeNode('child_pending', 'pending', ['root']),
      makeNode('child_queued', 'queued', ['root']),
      makeNode('grandchild_pending', 'pending', ['child_pending']),
      makeNode('child_completed', 'completed', ['root']),
      makeNode('child_running', 'running', ['root']),
      makeNode('independent_pending', 'pending'),
      makeNode('independent_running', 'running'),
      makeNode('approval_node', 'waiting_approval', ['root']),
      makeNode('gate_node', 'waiting_gate', ['root']),
    ];
  }

  it('skips only pending/queued transitive dependents for continue_independent', () => {
    const plan = planFailurePropagation(
      makeWorkflow(propagationNodes(), { onNodeError: 'continue_independent' }),
      'root',
    );
    expect(plan).toEqual({
      skippedNodeIds: ['child_pending', 'child_queued', 'grandchild_pending'],
      cancelNodeIds: [],
    });
    expect(plan.workflowStatus).toBeUndefined();
  });

  it('pauses the workflow for pause_for_commander', () => {
    const plan = planFailurePropagation(
      makeWorkflow(propagationNodes(), { onNodeError: 'pause_for_commander' }),
      'root',
    );
    expect(plan).toEqual({
      workflowStatus: 'paused',
      skippedNodeIds: [],
      cancelNodeIds: [],
    });
  });

  it('skips pending nodes and cancels active nodes for fail_fast', () => {
    const plan = planFailurePropagation(
      makeWorkflow(propagationNodes(), { onNodeError: 'fail_fast' }),
      'root',
    );
    expect(plan.workflowStatus).toBe('failed');
    expect(plan.skippedNodeIds).toEqual([
      'child_pending',
      'grandchild_pending',
      'independent_pending',
    ]);
    expect(plan.cancelNodeIds).toEqual([
      'child_queued',
      'child_running',
      'independent_running',
      'approval_node',
    ]);
  });
});
