import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SchedulerCancelledError, SchedulerQueue } from '../src/server/tasks/scheduler.js';
import { UsageLedger } from '../src/server/usage/ledger.js';
import type {
  SchedulingSettings,
  SchedulingSnapshot,
  TaskRecord,
} from '../src/shared/types.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSettings(overrides: Partial<SchedulingSettings> = {}): SchedulingSettings {
  return {
    maxConcurrentTasks: 4,
    perAgentMaxConcurrency: {},
    rpmBackoffEnabled: false,
    rpmBackoffMaxWaitMs: 65_000,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('SchedulerQueue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces the global concurrency limit and starts queued work as slots free', async () => {
    const settings = makeSettings({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { a: 5 },
    });
    const scheduler = new SchedulerQueue({ getSettings: () => settings, now: () => 1000 });
    const started: string[] = [];
    const d1 = createDeferred<string>();
    const d2 = createDeferred<string>();
    const d3 = createDeferred<string>();

    const p1 = scheduler.enqueue({
      taskId: 't1',
      agentId: 'a',
      onStart: () => started.push('t1'),
      run: () => d1.promise,
    });
    const p2 = scheduler.enqueue({
      taskId: 't2',
      agentId: 'a',
      onStart: () => started.push('t2'),
      run: () => d2.promise,
    });
    const p3 = scheduler.enqueue({
      taskId: 't3',
      agentId: 'a',
      onStart: () => started.push('t3'),
      run: () => d3.promise,
    });

    expect(started).toEqual(['t1', 't2']);
    expect(scheduler.isQueued('t1')).toBe(false);
    expect(scheduler.isQueued('t2')).toBe(false);
    expect(scheduler.isQueued('t3')).toBe(true);

    const queuedSnapshot = scheduler.getSnapshot();
    expect(queuedSnapshot.runningGlobal).toBe(2);
    expect(queuedSnapshot.queuedCount).toBe(1);
    expect(queuedSnapshot.runningByAgent).toEqual({ a: 2 });
    expect(queuedSnapshot.queuedByAgent).toEqual({ a: 1 });
    expect(queuedSnapshot.maxConcurrentTasks).toBe(2);
    expect(queuedSnapshot.queuedTasks).toHaveLength(1);
    expect(queuedSnapshot.queuedTasks[0]).toMatchObject({
      taskId: 't3',
      agentId: 'a',
      priority: 0,
      position: 1,
      reason: 'global_limit',
      enqueuedAt: 1000,
    });

    d1.resolve('one');
    expect(await p1).toBe('one');
    await flushMicrotasks();
    expect(started).toEqual(['t1', 't2', 't3']);
    expect(scheduler.getSnapshot().runningGlobal).toBe(2);
    expect(scheduler.getSnapshot().queuedCount).toBe(0);

    d2.resolve('two');
    d3.resolve('three');
    expect(await Promise.all([p2, p3])).toEqual(['two', 'three']);
    await flushMicrotasks();
    expect(scheduler.getSnapshot().runningGlobal).toBe(0);
    expect(scheduler.getSnapshot().runningByAgent).toEqual({});
    scheduler.dispose();
  });

  it('enforces per-agent limits without head-of-line blocking other agents', async () => {
    const settings = makeSettings({
      maxConcurrentTasks: 4,
      perAgentMaxConcurrency: { a: 1 },
    });
    const scheduler = new SchedulerQueue({ getSettings: () => settings });
    const started: string[] = [];
    const da = createDeferred<string>();
    const da2 = createDeferred<string>();
    const db = createDeferred<string>();

    const pa = scheduler.enqueue({
      taskId: 'a1',
      agentId: 'a',
      onStart: () => started.push('a1'),
      run: () => da.promise,
    });
    const pa2 = scheduler.enqueue({
      taskId: 'a2',
      agentId: 'a',
      priority: 100,
      onStart: () => started.push('a2'),
      run: () => da2.promise,
    });
    const pb = scheduler.enqueue({
      taskId: 'b1',
      agentId: 'b',
      onStart: () => started.push('b1'),
      run: () => db.promise,
    });

    expect(started).toEqual(['a1', 'b1']);
    expect(scheduler.isQueued('a2')).toBe(true);
    const queuedSnapshot = scheduler.getSnapshot();
    expect(queuedSnapshot.runningByAgent).toEqual({ a: 1, b: 1 });
    expect(queuedSnapshot.queuedByAgent).toEqual({ a: 1 });
    expect(queuedSnapshot.queuedTasks[0]).toMatchObject({
      taskId: 'a2',
      priority: 100,
      position: 1,
      reason: 'agent_limit',
    });

    da.resolve('a1');
    expect(await pa).toBe('a1');
    await flushMicrotasks();
    expect(started).toEqual(['a1', 'b1', 'a2']);
    expect(scheduler.getSnapshot().runningByAgent).toEqual({ a: 1, b: 1 });

    db.resolve('b1');
    da2.resolve('a2');
    expect(await Promise.all([pa2, pb])).toEqual(['a2', 'b1']);
    await flushMicrotasks();
    expect(scheduler.getSnapshot().runningGlobal).toBe(0);
    scheduler.dispose();
  });

  it('orders queued tasks by priority and breaks ties FIFO', async () => {
    const settings = makeSettings({
      maxConcurrentTasks: 1,
      perAgentMaxConcurrency: { a: 10 },
    });
    const scheduler = new SchedulerQueue({ getSettings: () => settings, now: () => 5000 });
    const started: string[] = [];
    const deferreds = new Map<string, Deferred<string>>();
    const promises: Promise<string>[] = [];

    const enqueueTask = (taskId: string, priority?: number): Promise<string> => {
      const deferred = createDeferred<string>();
      deferreds.set(taskId, deferred);
      const promise = scheduler.enqueue({
        taskId,
        agentId: 'a',
        ...(priority !== undefined ? { priority } : {}),
        onStart: () => started.push(taskId),
        run: () => deferred.promise,
      });
      promises.push(promise);
      return promise;
    };

    const pBlocker = enqueueTask('blocker', 10);
    enqueueTask('low-first', 1);
    enqueueTask('high-first', 10);
    enqueueTask('default');
    enqueueTask('high-second', 10);
    enqueueTask('low-second', 1);

    expect(started).toEqual(['blocker']);
    const queuedSnapshot = scheduler.getSnapshot();
    const expectedOrder = [
      'high-first',
      'high-second',
      'low-first',
      'low-second',
      'default',
    ];
    expect(queuedSnapshot.queuedTasks.map((task) => task.taskId)).toEqual(expectedOrder);
    expect(queuedSnapshot.queuedTasks.map((task) => task.position)).toEqual([1, 2, 3, 4, 5]);
    expect(queuedSnapshot.queuedTasks.map((task) => task.reason)).toEqual([
      'global_limit',
      'global_limit',
      'global_limit',
      'global_limit',
      'global_limit',
    ]);

    deferreds.get('blocker')!.resolve('blocker');
    expect(await pBlocker).toBe('blocker');

    for (let i = 0; i < expectedOrder.length; i += 1) {
      const taskId = expectedOrder[i]!;
      expect(started).toEqual(['blocker', ...expectedOrder.slice(0, i + 1)]);
      deferreds.get(taskId)!.resolve(taskId);
      await flushMicrotasks();
    }

    expect(await Promise.all(promises)).toEqual([
      'blocker',
      'low-first',
      'high-first',
      'default',
      'high-second',
      'low-second',
    ]);
    expect(started).toEqual(['blocker', ...expectedOrder]);
    scheduler.dispose();
  });

  it('parks rpm-backed-off agents without blocking others and wakes up on delay', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const rpmReadyAt = clock + 500;
    const settings = makeSettings({
      maxConcurrentTasks: 4,
      perAgentMaxConcurrency: { a: 4, b: 4 },
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 5_000,
    });
    const snapshots: SchedulingSnapshot[] = [];
    const scheduler = new SchedulerQueue({
      getSettings: () => settings,
      now: () => clock,
      getRpmDelayMs: (agentId, now) =>
        agentId === 'a' && now < rpmReadyAt ? rpmReadyAt - now : 0,
      onQueueChange: (snapshot) => snapshots.push(snapshot),
    });
    const started: string[] = [];
    const da = createDeferred<string>();
    const db = createDeferred<string>();

    const pa = scheduler.enqueue({
      taskId: 'a1',
      agentId: 'a',
      priority: 10,
      onStart: () => started.push('a1'),
      run: () => da.promise,
    });
    expect(started).toEqual([]);
    expect(scheduler.isQueued('a1')).toBe(true);
    let snapshot = scheduler.getSnapshot();
    expect(snapshot.queuedTasks[0]).toMatchObject({
      taskId: 'a1',
      reason: 'rpm_backoff',
      nextRetryAt: rpmReadyAt,
    });

    const pb = scheduler.enqueue({
      taskId: 'b1',
      agentId: 'b',
      priority: 1,
      onStart: () => started.push('b1'),
      run: () => db.promise,
    });
    expect(started).toEqual(['b1']);
    snapshot = scheduler.getSnapshot();
    expect(snapshot.runningGlobal).toBe(1);
    expect(snapshot.runningByAgent).toEqual({ b: 1 });
    expect(snapshot.queuedByAgent).toEqual({ a: 1 });
    expect(snapshot.queuedTasks.map((task) => task.taskId)).toEqual(['a1']);
    expect(snapshots.length).toBeGreaterThan(0);
    expect(snapshots.at(-1)?.queuedTasks[0]?.reason).toBe('rpm_backoff');

    clock = rpmReadyAt;
    await vi.advanceTimersByTimeAsync(500);
    expect(started).toEqual(['b1', 'a1']);
    snapshot = scheduler.getSnapshot();
    expect(snapshot.queuedCount).toBe(0);
    expect(snapshot.runningByAgent).toEqual({ a: 1, b: 1 });

    da.resolve('a');
    db.resolve('b');
    expect(await Promise.all([pa, pb])).toEqual(['a', 'b']);
    scheduler.dispose();
  });

  it('rejects a task when required rpm backoff exceeds the maximum wait', async () => {
    const settings = makeSettings({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { a: 2 },
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 1000,
    });
    const scheduler = new SchedulerQueue({
      getSettings: () => settings,
      now: () => 10_000,
      getRpmDelayMs: () => 5000,
    });
    const started: string[] = [];
    const promise = scheduler.enqueue({
      taskId: 't1',
      agentId: 'a',
      onStart: () => started.push('t1'),
      run: async () => 'never',
    });
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/RPM backoff/i);
    expect((error as Error).message).toContain('5000');
    expect(started).toEqual([]);
    expect(scheduler.getSnapshot().queuedCount).toBe(0);
    scheduler.dispose();
  });

  it('cancels a queued task before it starts and leaves running tasks alone', async () => {
    const settings = makeSettings({
      maxConcurrentTasks: 1,
      perAgentMaxConcurrency: { a: 2 },
    });
    const snapshots: SchedulingSnapshot[] = [];
    const scheduler = new SchedulerQueue({
      getSettings: () => settings,
      onQueueChange: (snapshot) => snapshots.push(snapshot),
    });
    const started: string[] = [];
    const blocker = createDeferred<string>();
    const pRunning = scheduler.enqueue({
      taskId: 'running',
      agentId: 'a',
      onStart: () => started.push('running'),
      run: () => blocker.promise,
    });
    let queuedRan = false;
    const pQueued = scheduler.enqueue({
      taskId: 'queued',
      agentId: 'a',
      onStart: () => started.push('queued'),
      run: async () => {
        queuedRan = true;
        return 'queued';
      },
    });
    const cancelled = pQueued.then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(scheduler.isQueued('queued')).toBe(true);
    expect(scheduler.cancel('running')).toBe(false);
    expect(scheduler.cancel('queued')).toBe(true);

    const error = await cancelled;
    expect(error).toBeInstanceOf(SchedulerCancelledError);
    expect((error as SchedulerCancelledError).taskId).toBe('queued');
    expect(scheduler.isQueued('queued')).toBe(false);
    expect(scheduler.cancel('queued')).toBe(false);
    expect(queuedRan).toBe(false);
    expect(started).toEqual(['running']);
    expect(scheduler.getSnapshot().queuedCount).toBe(0);
    expect(snapshots.at(-1)?.queuedCount).toBe(0);
    expect(snapshots.at(-1)?.runningGlobal).toBe(1);

    blocker.resolve('ok');
    expect(await pRunning).toBe('ok');
    await flushMicrotasks();
    expect(queuedRan).toBe(false);
    expect(scheduler.getSnapshot().runningGlobal).toBe(0);
    scheduler.dispose();
  });
});

describe('UsageLedger.getRpmBackoffDelayMs', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function makeLedger(): Promise<UsageLedger> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-scheduler-ledger-test-'));
    tempDirs.push(dir);
    const ledger = new UsageLedger(dir);
    await ledger.load();
    return ledger;
  }

  function makeTask(input: { taskId: string; agentId?: string; completedAt: number }): TaskRecord {
    const startedAt = input.completedAt - 1000;
    return {
      taskId: input.taskId,
      agentId: input.agentId ?? 'dsh',
      agentName: 'DSH',
      permission: 'workspace-write',
      prompt: 'test prompt',
      requestedCwd: process.cwd(),
      effectiveCwd: process.cwd(),
      isolation: 'none',
      status: 'completed',
      outputText: 'hello',
      toolActivities: [],
      pendingApprovals: [],
      createdAt: startedAt,
      updatedAt: input.completedAt,
      completedAt: input.completedAt,
    };
  }

  it('returns 0 for missing/invalid limits and when under the limit', async () => {
    const ledger = await makeLedger();
    expect(ledger.getRpmBackoffDelayMs('dsh', undefined, 1000)).toBe(0);
    expect(ledger.getRpmBackoffDelayMs('dsh', 0, 1000)).toBe(0);
    expect(ledger.getRpmBackoffDelayMs('dsh', -5, 1000)).toBe(0);
    expect(ledger.getRpmBackoffDelayMs('dsh', Number.NaN, 1000)).toBe(0);
    ledger.recordRequestStart('dsh', 10_000, 'tsk_1');
    expect(ledger.getRpmBackoffDelayMs('dsh', 2, 25_000)).toBe(0);
  });

  it('computes the wait until the oldest excess request leaves the rolling window', async () => {
    const ledger = await makeLedger();
    ledger.recordRequestStart('dsh', 10_000, 'tsk_1');
    ledger.recordRequestStart('dsh', 20_000, 'tsk_2');

    // Timestamps [10000, 20000] with limit 2 at now=25000: the oldest slot frees at 10000 + 60000.
    expect(ledger.getRpmBackoffDelayMs('dsh', 2, 25_000)).toBe(45_025);
    // Limit 1: the second-oldest frees at 20000 + 60000.
    expect(ledger.getRpmBackoffDelayMs('dsh', 1, 25_000)).toBe(55_025);
    // At the exact release time the request is still inside the inclusive window: minimum 50ms.
    expect(ledger.getRpmBackoffDelayMs('dsh', 2, 70_000)).toBe(50);
    // One millisecond later the oldest request has left the window.
    expect(ledger.getRpmBackoffDelayMs('dsh', 2, 70_001)).toBe(0);
    expect(ledger.getRpmBackoffDelayMs('other', 2, 25_000)).toBe(0);
  });

  it('dedupes matching taskIds between recentRequests and ledger entries', async () => {
    const ledger = await makeLedger();
    ledger.recordRequestStart('dsh', 10_000, 'tsk_1');
    await ledger.recordTask(makeTask({ taskId: 'tsk_1', completedAt: 12_000 }));

    // Only one request is counted: the ledger entry is deduped against the recorded start.
    expect(ledger.getRpmBackoffDelayMs('dsh', 2, 25_000)).toBe(0);
    // Limit 1: the release time comes from the recorded start at 10000.
    expect(ledger.getRpmBackoffDelayMs('dsh', 1, 25_000)).toBe(45_025);
  });

  it('falls back to ledger entries when recentRequests has no record', async () => {
    const ledger = await makeLedger();
    await ledger.recordTask(makeTask({ taskId: 'tsk_1', completedAt: 10_000 }));
    await ledger.recordTask(makeTask({ taskId: 'tsk_2', completedAt: 30_000 }));
    // Timestamps [10000, 30000], limit 2, now=35000: release at 10000 + 60000 = 70000.
    expect(ledger.getRpmBackoffDelayMs('dsh', 2, 35_000)).toBe(35_025);
  });
});
