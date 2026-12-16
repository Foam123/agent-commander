import type {
  QueuedTaskSnapshot,
  SchedulingSettings,
  SchedulingSnapshot,
} from '../../shared/types.js';

export interface SchedulerOptions {
  getSettings: () => SchedulingSettings;
  getRpmDelayMs?: (agentId: string, now: number) => number;
  onQueueChange?: (snapshot: SchedulingSnapshot) => void;
  now?: () => number;
}

export interface SchedulerEnqueueItem<T> {
  taskId: string;
  agentId: string;
  priority?: number;
  onStart?: () => void;
  run: () => Promise<T>;
}

export class SchedulerCancelledError extends Error {
  readonly taskId?: string;

  constructor(message = 'Task was cancelled while queued.', taskId?: string) {
    super(message);
    this.name = 'SchedulerCancelledError';
    if (taskId !== undefined) this.taskId = taskId;
  }
}

type QueueReason = QueuedTaskSnapshot['reason'];

interface QueueEntry {
  taskId: string;
  agentId: string;
  priority: number;
  enqueuedAt: number;
  sequence: number;
  reason: QueueReason;
  nextRetryAt?: number;
  onStart?: () => void;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

function compareEntries(a: QueueEntry, b: QueueEntry): number {
  if (b.priority !== a.priority) return b.priority - a.priority;
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
  return a.sequence - b.sequence;
}

function unrefTimerIfPossible(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }
}

export class SchedulerQueue {
  private readonly getSettings: () => SchedulingSettings;
  private readonly getRpmDelayMs?: (agentId: string, now: number) => number;
  private readonly onQueueChange?: (snapshot: SchedulingSnapshot) => void;
  private readonly now: () => number;
  private readonly queue: QueueEntry[] = [];
  private readonly runningByAgent = new Map<string, number>();
  private runningGlobal = 0;
  private nextSequence = 0;
  private wakeupTimer: ReturnType<typeof setTimeout> | undefined;
  private draining = false;
  private drainPending = false;
  private changePending = false;

  constructor(options: SchedulerOptions) {
    this.getSettings = options.getSettings;
    this.getRpmDelayMs = options.getRpmDelayMs;
    this.onQueueChange = options.onQueueChange;
    this.now = options.now ?? (() => Date.now());
  }

  enqueue<T>(item: SchedulerEnqueueItem<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        taskId: item.taskId,
        agentId: item.agentId,
        priority: item.priority ?? 0,
        enqueuedAt: this.now(),
        sequence: this.nextSequence++,
        reason: 'global_limit',
        onStart: item.onStart,
        run: item.run,
        resolve: (value) => resolve(value as T),
        reject,
      };
      this.insert(entry);
      this.markChanged();
      this.drain();
    });
  }

  cancel(taskId: string): boolean {
    const index = this.queue.findIndex((entry) => entry.taskId === taskId);
    if (index < 0) return false;
    const entry = this.queue[index];
    if (!entry) return false;
    this.queue.splice(index, 1);
    this.markChanged();
    entry.reject(new SchedulerCancelledError(`Task ${taskId} was cancelled while queued.`, taskId));
    if (!this.draining) {
      this.scheduleWakeup();
      this.flushChange();
    }
    return true;
  }

  isQueued(taskId: string): boolean {
    return this.queue.some((entry) => entry.taskId === taskId);
  }

  getSnapshot(): SchedulingSnapshot {
    const settings = this.getSettings();
    const queuedByAgent: Record<string, number> = {};
    const queuedTasks: QueuedTaskSnapshot[] = this.queue.map((entry, index) => {
      queuedByAgent[entry.agentId] = (queuedByAgent[entry.agentId] ?? 0) + 1;
      return {
        taskId: entry.taskId,
        agentId: entry.agentId,
        priority: entry.priority,
        position: index + 1,
        reason: entry.reason,
        enqueuedAt: entry.enqueuedAt,
        ...(entry.nextRetryAt !== undefined ? { nextRetryAt: entry.nextRetryAt } : {}),
      };
    });

    const runningByAgent: Record<string, number> = {};
    for (const [agentId, count] of this.runningByAgent) {
      if (count > 0) runningByAgent[agentId] = count;
    }

    return {
      maxConcurrentTasks: settings.maxConcurrentTasks,
      runningGlobal: this.runningGlobal,
      queuedCount: this.queue.length,
      runningByAgent,
      queuedByAgent,
      perAgentMaxConcurrency: { ...settings.perAgentMaxConcurrency },
      rpmBackoffEnabled: settings.rpmBackoffEnabled,
      queuedTasks,
    };
  }

  dispose(): void {
    if (this.wakeupTimer !== undefined) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = undefined;
    }
  }

  private insert(entry: QueueEntry): void {
    let index = this.queue.length;
    while (index > 0) {
      const previous = this.queue[index - 1];
      if (!previous || compareEntries(previous, entry) <= 0) break;
      index -= 1;
    }
    this.queue.splice(index, 0, entry);
  }

  private markChanged(): void {
    this.changePending = true;
  }

  private flushChange(): void {
    if (!this.changePending) return;
    this.changePending = false;
    this.onQueueChange?.(this.getSnapshot());
  }

  private drain(): void {
    if (this.draining) {
      this.drainPending = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainPending = false;
        const started = this.selectRunnable();
        for (const entry of started) {
          this.launch(entry);
        }
      } while (this.drainPending);
      this.scheduleWakeup();
    } finally {
      this.draining = false;
    }
    this.flushChange();
  }

  private selectRunnable(): QueueEntry[] {
    const settings = this.getSettings();
    const maxGlobal = Math.max(1, settings.maxConcurrentTasks);
    const maxWaitMs = settings.rpmBackoffMaxWaitMs;
    const rpmCheckEnabled = settings.rpmBackoffEnabled && this.getRpmDelayMs !== undefined;
    const started: QueueEntry[] = [];

    let index = 0;
    while (index < this.queue.length) {
      if (this.runningGlobal >= maxGlobal) {
        for (let rest = index; rest < this.queue.length; rest += 1) {
          const pending = this.queue[rest];
          if (!pending) continue;
          if (pending.reason !== 'global_limit' || pending.nextRetryAt !== undefined) {
            pending.reason = 'global_limit';
            delete pending.nextRetryAt;
            this.markChanged();
          }
        }
        break;
      }

      const entry = this.queue[index];
      if (!entry) break;

      const perAgentMax = Math.max(1, settings.perAgentMaxConcurrency[entry.agentId] ?? 2);
      const runningForAgent = this.runningByAgent.get(entry.agentId) ?? 0;
      if (runningForAgent >= perAgentMax) {
        if (entry.reason !== 'agent_limit' || entry.nextRetryAt !== undefined) {
          entry.reason = 'agent_limit';
          delete entry.nextRetryAt;
          this.markChanged();
        }
        index += 1;
        continue;
      }

      if (rpmCheckEnabled) {
        const now = this.now();
        const delay = this.getRpmDelayMs!(entry.agentId, now);
        if (delay > 0) {
          if (delay > maxWaitMs) {
            this.queue.splice(index, 1);
            this.markChanged();
            entry.reject(
              new Error(
                `RPM backoff timeout for agent "${entry.agentId}" (task ${entry.taskId}): required wait ${delay}ms exceeds rpmBackoffMaxWaitMs=${maxWaitMs}ms`,
              ),
            );
            continue;
          }
          const retryAt = now + delay;
          if (entry.reason !== 'rpm_backoff' || entry.nextRetryAt !== retryAt) {
            entry.reason = 'rpm_backoff';
            entry.nextRetryAt = retryAt;
            this.markChanged();
          }
          index += 1;
          continue;
        }
      }

      this.queue.splice(index, 1);
      this.runningGlobal += 1;
      this.runningByAgent.set(entry.agentId, runningForAgent + 1);
      this.markChanged();
      started.push(entry);
    }

    return started;
  }

  private launch(entry: QueueEntry): void {
    try {
      entry.onStart?.();
    } catch (error) {
      this.releaseSlot(entry.agentId);
      entry.reject(error);
      this.drainPending = true;
      return;
    }

    let result: Promise<unknown>;
    try {
      result = Promise.resolve(entry.run());
    } catch (error) {
      this.releaseSlot(entry.agentId);
      entry.reject(error);
      this.drainPending = true;
      return;
    }

    result.then(
      (value) => {
        this.releaseSlot(entry.agentId);
        entry.resolve(value);
        this.drain();
      },
      (error) => {
        this.releaseSlot(entry.agentId);
        entry.reject(error);
        this.drain();
      },
    );
  }

  private releaseSlot(agentId: string): void {
    this.runningGlobal = Math.max(0, this.runningGlobal - 1);
    const remainingForAgent = (this.runningByAgent.get(agentId) ?? 1) - 1;
    if (remainingForAgent <= 0) {
      this.runningByAgent.delete(agentId);
    } else {
      this.runningByAgent.set(agentId, remainingForAgent);
    }
    this.markChanged();
  }

  private scheduleWakeup(): void {
    if (this.wakeupTimer !== undefined) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = undefined;
    }

    let earliest: number | undefined;
    for (const entry of this.queue) {
      if (entry.nextRetryAt === undefined) continue;
      if (earliest === undefined || entry.nextRetryAt < earliest) {
        earliest = entry.nextRetryAt;
      }
    }
    if (earliest === undefined) return;

    const delay = Math.max(0, earliest - this.now());
    const timer = setTimeout(() => {
      this.wakeupTimer = undefined;
      this.drain();
    }, delay);
    unrefTimerIfPossible(timer);
    this.wakeupTimer = timer;
  }
}
