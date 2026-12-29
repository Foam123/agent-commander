import type { SchedulingSettings, TaskMode } from '../../shared/types.js';

export const COMPUTER_USE_MIN_IDLE_TIMEOUT_MS = 180_000;
export const HIGH_REASONING_MIN_TASK_TIMEOUT_MS = 1_200_000;
export const HIGH_REASONING_MIN_IDLE_TIMEOUT_MS = 180_000;

export interface EffectiveTimeouts {
  /** Resolved wall-clock task timeout in ms (>0), or undefined when unlimited. */
  timeoutMs?: number;
  /** Resolved no-output idle watchdog timeout in ms (>0), or undefined when disabled. */
  idleTimeoutMs?: number;
  /** True when the effective timeoutMs was clamped or bounded by maxTaskTimeoutMs. */
  clampedByMax?: boolean;
}

export interface ResolveTaskTimeoutsInput {
  agentId: string;
  mode?: TaskMode;
  reasoningEffort?: string;
  requestedTimeoutMs?: number;
  requestedIdleTimeoutMs?: number;
  scheduling?: SchedulingSettings;
}

function isHighReasoningEffort(reasoningEffort?: string): boolean {
  const normalized = reasoningEffort?.trim().toLowerCase();
  return normalized === 'max' || normalized === 'xhigh';
}

function normalizePositiveMs(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

function normalizeNonNegativeMs(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

/**
 * Resolve effective total task timeout and no-output idle watchdog timeout.
 *
 * Total timeout precedence:
 * 1. requestedTimeoutMs (explicit per-task/node value; 0 means unlimited unless maxTaskTimeoutMs is set)
 * 2. scheduling.defaultTaskTimeoutMs
 * 3. Bounded by scheduling.maxTaskTimeoutMs whenever maxTaskTimeoutMs > 0
 *
 * Idle watchdog precedence:
 * 1. requestedIdleTimeoutMs (0 explicitly disables)
 * 2. scheduling.perAgentIdleTimeoutMs[agentId] (0 explicitly disables for this agent)
 * 3. scheduling.defaultIdleTimeoutMs (undefined or 0 disables globally)
 * Bounded by effective timeoutMs when both are active.
 */
export function resolveEffectiveTaskTimeouts(
  input: ResolveTaskTimeoutsInput,
): EffectiveTimeouts {
  const scheduling = input.scheduling;
  const maxCap = normalizePositiveMs(scheduling?.maxTaskTimeoutMs);

  const requestedTotal = normalizeNonNegativeMs(input.requestedTimeoutMs);
  const defaultTotal = normalizePositiveMs(scheduling?.defaultTaskTimeoutMs);
  const highReasoning = isHighReasoningEffort(input.reasoningEffort);

  let timeoutMs: number | undefined;
  let clampedByMax = false;

  if (requestedTotal !== undefined) {
    if (requestedTotal === 0) {
      if (maxCap !== undefined) {
        timeoutMs = maxCap;
        clampedByMax = true;
      }
    } else if (maxCap !== undefined && requestedTotal > maxCap) {
      timeoutMs = maxCap;
      clampedByMax = true;
    } else {
      timeoutMs = requestedTotal;
    }
  } else if (defaultTotal !== undefined) {
    const effectiveDefaultTotal = highReasoning
      ? Math.max(defaultTotal * 2, HIGH_REASONING_MIN_TASK_TIMEOUT_MS)
      : defaultTotal;
    if (maxCap !== undefined && effectiveDefaultTotal > maxCap) {
      timeoutMs = maxCap;
      clampedByMax = true;
    } else {
      timeoutMs = effectiveDefaultTotal;
    }
  } else if (maxCap !== undefined) {
    timeoutMs = maxCap;
    clampedByMax = true;
  }

  const requestedIdle = normalizeNonNegativeMs(input.requestedIdleTimeoutMs);
  const perAgentIdle = normalizeNonNegativeMs(
    scheduling?.perAgentIdleTimeoutMs?.[input.agentId],
  );
  const defaultIdle = normalizeNonNegativeMs(scheduling?.defaultIdleTimeoutMs);

  const chosenIdle =
    requestedIdle !== undefined
      ? requestedIdle
      : perAgentIdle !== undefined
        ? perAgentIdle
        : defaultIdle;

  let idleTimeoutMs = chosenIdle !== undefined && chosenIdle > 0 ? chosenIdle : undefined;
  if (
    input.mode === 'computer-use' &&
    requestedIdle === undefined &&
    idleTimeoutMs !== undefined &&
    idleTimeoutMs < COMPUTER_USE_MIN_IDLE_TIMEOUT_MS
  ) {
    idleTimeoutMs = COMPUTER_USE_MIN_IDLE_TIMEOUT_MS;
  }
  if (
    highReasoning &&
    requestedIdle === undefined &&
    idleTimeoutMs !== undefined &&
    idleTimeoutMs < HIGH_REASONING_MIN_IDLE_TIMEOUT_MS
  ) {
    idleTimeoutMs = HIGH_REASONING_MIN_IDLE_TIMEOUT_MS;
  }
  if (idleTimeoutMs !== undefined && timeoutMs !== undefined && idleTimeoutMs > timeoutMs) {
    idleTimeoutMs = timeoutMs;
  }

  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(clampedByMax ? { clampedByMax: true } : {}),
  };
}
