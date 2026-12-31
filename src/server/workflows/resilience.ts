import type {
  FallbackTarget,
  SchedulingSettings,
  TaskRecord,
  WorkflowNode,
  WorkflowRecord,
  WorkflowStatus,
} from '../../shared/types.js';
import { classifyUpstreamRateLimit } from '../tasks/rate-limit.js';

export function validateDagNodes(nodes: Array<{ nodeId: string; dependsOn: string[] }>): void {
  const nodeIds = new Set<string>();
  for (const node of nodes) {
    if (nodeIds.has(node.nodeId)) {
      throw new Error(`Duplicate nodeId "${node.nodeId}" in workflow DAG.`);
    }
    nodeIds.add(node.nodeId);
  }

  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      if (depId === node.nodeId) {
        throw new Error(`Node "${node.nodeId}" cannot depend on itself (self-dependency).`);
      }
      if (!nodeIds.has(depId)) {
        throw new Error(`Node "${node.nodeId}" depends on unknown node "${depId}".`);
      }
    }
  }

  const nodesById = new Map(nodes.map((node) => [node.nodeId, node]));
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];

  const visit = (nodeId: string): void => {
    state.set(nodeId, 'visiting');
    stack.push(nodeId);
    const node = nodesById.get(nodeId);
    if (node) {
      for (const depId of node.dependsOn) {
        const depState = state.get(depId);
        if (depState === 'visiting') {
          const cycleStart = stack.indexOf(depId);
          const cycle = [...stack.slice(cycleStart), depId];
          throw new Error(`Workflow DAG contains a cycle: ${cycle.join(' -> ')}`);
        }
        if (depState !== 'visited') {
          visit(depId);
        }
      }
    }
    stack.pop();
    state.set(nodeId, 'visited');
  };

  for (const node of nodes) {
    if (!state.has(node.nodeId)) visit(node.nodeId);
  }
}

export function topologicalSortNodes<T extends { nodeId: string; dependsOn: string[] }>(
  nodes: T[],
): T[] {
  validateDagNodes(nodes);

  const nodesById = new Map<string, T>();
  const inputIndex = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const remainingDeps = new Map<string, number>();

  nodes.forEach((node, index) => {
    nodesById.set(node.nodeId, node);
    inputIndex.set(node.nodeId, index);
    remainingDeps.set(node.nodeId, node.dependsOn.length);
    for (const depId of node.dependsOn) {
      const list = dependents.get(depId);
      if (list) list.push(node.nodeId);
      else dependents.set(depId, [node.nodeId]);
    }
  });

  // Among all currently ready nodes, always pick the one that appeared first in
  // the input so equal-constraint nodes keep a stable, predictable order.
  const ready: string[] = nodes
    .filter((node) => (remainingDeps.get(node.nodeId) ?? 0) === 0)
    .map((node) => node.nodeId);
  const sorted: T[] = [];

  while (ready.length > 0) {
    ready.sort((a, b) => (inputIndex.get(a) ?? 0) - (inputIndex.get(b) ?? 0));
    const nodeId = ready.shift();
    if (nodeId === undefined) break;
    const node = nodesById.get(nodeId);
    if (node) sorted.push(node);
    for (const dependentId of dependents.get(nodeId) ?? []) {
      const nextRemaining = (remainingDeps.get(dependentId) ?? 0) - 1;
      remainingDeps.set(dependentId, nextRemaining);
      if (nextRemaining === 0) ready.push(dependentId);
    }
  }

  if (sorted.length !== nodes.length) {
    throw new Error('Workflow DAG contains a cycle; topological sort is impossible.');
  }
  return sorted;
}

export function getTransitiveDependents(
  nodes: Array<{ nodeId: string; dependsOn: string[] }>,
  rootNodeId: string,
): string[] {
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      const list = children.get(depId);
      if (list) list.push(node.nodeId);
      else children.set(depId, [node.nodeId]);
    }
  }

  const visited = new Set<string>([rootNodeId]);
  const queue: string[] = [rootNodeId];
  const result: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const childId of children.get(current) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      result.push(childId);
      queue.push(childId);
    }
  }
  return result;
}

export type FailureKind =
  | 'approval_denied'
  | 'cancelled'
  | 'hard_quota_blocked'
  | 'rate_limited'
  | 'timeout'
  | 'runtime_error';

export function classifyNodeFailure(task?: TaskRecord, errorMessage?: string): FailureKind {
  if (task?.deniedByApproval === true) return 'approval_denied';
  if (task?.status === 'cancelled' || task?.stopReason === 'cancelled') return 'cancelled';

  const message = errorMessage ?? task?.error ?? '';
  const rateLimit = classifyUpstreamRateLimit(message);
  if (rateLimit?.kind === 'hard_quota_exhausted') return 'hard_quota_blocked';
  if (rateLimit?.kind === 'transient_rate_limit') return 'rate_limited';
  if (/timed out after/i.test(message)) return 'timeout';
  return 'runtime_error';
}

export function resolveFallbackChain(
  node: WorkflowNode,
  primaryAgentId: string,
  scheduling?: SchedulingSettings,
): FallbackTarget[] {
  if (node.fallbackChain && node.fallbackChain.length > 0) {
    return [...node.fallbackChain];
  }
  return [...(scheduling?.fallbackChains?.[primaryAgentId] ?? [])];
}

export function fallbackTargetKey(target: FallbackTarget): string {
  return `${target.agentId}::${target.model ?? ''}::${target.reasoningEffort ?? ''}`;
}

export interface AttemptDecision {
  action: 'retry_same' | 'fallback' | 'fail';
  nextTarget?: FallbackTarget;
  nextAttempt: number;
  reason: string;
}

export interface DecideNextAttemptOptions {
  currentTarget: FallbackTarget;
  currentAttempt: number;
  maxRetries: number;
  failureKind: FailureKind;
  fallbackChain: FallbackTarget[];
  triedKeys: Set<string>;
}

export function decideNextAttempt(options: DecideNextAttemptOptions): AttemptDecision {
  const { currentTarget, currentAttempt, maxRetries, failureKind, fallbackChain, triedKeys } =
    options;

  if (failureKind === 'approval_denied') {
    return {
      action: 'fail',
      nextAttempt: currentAttempt,
      reason: 'Approval denied (approval_denied); not retrying or falling back.',
    };
  }

  if (failureKind === 'cancelled') {
    return {
      action: 'fail',
      nextAttempt: currentAttempt,
      reason: 'Task cancelled (cancelled); not retrying or falling back.',
    };
  }

  if (failureKind === 'hard_quota_blocked') {
    // A hard quota is scoped to the agent, so retrying the same agent (even with
    // another model) would fail immediately; jump straight to a different agent.
    const nextTarget = fallbackChain.find(
      (target) =>
        target.agentId !== currentTarget.agentId && !triedKeys.has(fallbackTargetKey(target)),
    );
    if (nextTarget) {
      return {
        action: 'fallback',
        nextTarget,
        nextAttempt: currentAttempt + 1,
        reason: `Hard quota blocked (hard_quota_blocked) on agent "${currentTarget.agentId}"; skipping same-agent retry and using fallback agent "${nextTarget.agentId}".`,
      };
    }
    return {
      action: 'fail',
      nextAttempt: currentAttempt,
      reason: `Hard quota blocked (hard_quota_blocked) on agent "${currentTarget.agentId}"; no untried fallback agent is available.`,
    };
  }

  const failureLabel =
    failureKind === 'timeout'
      ? 'Timeout (timeout)'
      : failureKind === 'rate_limited'
        ? 'Rate limit (rate_limited)'
        : 'Runtime error (runtime_error)';

  if (currentAttempt <= maxRetries) {
    return {
      action: 'retry_same',
      nextTarget: currentTarget,
      nextAttempt: currentAttempt + 1,
      reason: `${failureLabel} on attempt ${currentAttempt}; retrying the same target.`,
    };
  }

  const nextTarget = fallbackChain.find((target) => !triedKeys.has(fallbackTargetKey(target)));
  if (nextTarget) {
    return {
      action: 'fallback',
      nextTarget,
      nextAttempt: currentAttempt + 1,
      reason: `${failureLabel} persists after ${currentAttempt} attempts; fallback to agent "${nextTarget.agentId}".`,
    };
  }

  return {
    action: 'fail',
    nextAttempt: currentAttempt,
    reason: `${failureLabel} persists after ${currentAttempt} attempts; no untried fallback target is available.`,
  };
}

export interface FailurePropagationPlan {
  workflowStatus?: WorkflowStatus;
  skippedNodeIds: string[];
  cancelNodeIds: string[];
}

function isCancelledOnFailFast(status: WorkflowNode['status']): boolean {
  return status === 'running' || status === 'queued' || status === 'waiting_approval';
}

export function planFailurePropagation(
  workflow: WorkflowRecord,
  failedNodeId: string,
): FailurePropagationPlan {
  const nodeById = new Map(workflow.nodes.map((node) => [node.nodeId, node]));

  switch (workflow.onNodeError) {
    case 'continue_independent': {
      const skippedNodeIds = getTransitiveDependents(workflow.nodes, failedNodeId).filter(
        (nodeId) => {
          const status = nodeById.get(nodeId)?.status;
          return status === 'pending' || status === 'queued';
        },
      );
      return { skippedNodeIds, cancelNodeIds: [] };
    }
    case 'pause_for_commander':
      return { workflowStatus: 'paused', skippedNodeIds: [], cancelNodeIds: [] };
    case 'fail_fast': {
      const skippedNodeIds: string[] = [];
      const cancelNodeIds: string[] = [];
      for (const node of workflow.nodes) {
        if (node.nodeId === failedNodeId) continue;
        if (node.status === 'pending') {
          skippedNodeIds.push(node.nodeId);
        } else if (isCancelledOnFailFast(node.status)) {
          cancelNodeIds.push(node.nodeId);
        }
      }
      return { workflowStatus: 'failed', skippedNodeIds, cancelNodeIds };
    }
    default: {
      const exhaustive: never = workflow.onNodeError;
      throw new Error(`Unsupported workflow onNodeError mode: ${String(exhaustive)}`);
    }
  }
}
