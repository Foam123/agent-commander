import type { HostHandoff } from '../../shared/types.js';

export interface HostTurnOutcome {
  status: 'completed' | 'failed' | 'cancelled';
  outputText?: string;
  error?: string;
  subagentConversationId?: string;
}

interface PendingHostTurn {
  handoff: HostHandoff;
  resolve: (outcome: HostTurnOutcome) => void;
}

export class HostBridge {
  private readonly pendingByTask = new Map<string, PendingHostTurn>();
  private readonly taskIdByHandoff = new Map<string, string>();
  private disposed = false;

  open(handoff: HostHandoff): Promise<HostTurnOutcome> {
    if (this.disposed) {
      return Promise.resolve({ status: 'cancelled' });
    }
    const existing = this.pendingByTask.get(handoff.taskId);
    if (existing) {
      this.settle(handoff.taskId, { status: 'cancelled' });
    }
    let resolveFn!: (outcome: HostTurnOutcome) => void;
    const promise = new Promise<HostTurnOutcome>((resolve) => {
      resolveFn = resolve;
    });
    this.pendingByTask.set(handoff.taskId, { handoff, resolve: resolveFn });
    this.taskIdByHandoff.set(handoff.handoffId, handoff.taskId);
    return promise;
  }

  private settle(taskId: string, outcome: HostTurnOutcome): boolean {
    const entry = this.pendingByTask.get(taskId);
    if (!entry) return false;
    this.pendingByTask.delete(taskId);
    this.taskIdByHandoff.delete(entry.handoff.handoffId);
    entry.resolve(outcome);
    return true;
  }

  private resolveTaskId(taskIdOrHandoffId: string): string | undefined {
    if (this.pendingByTask.has(taskIdOrHandoffId)) return taskIdOrHandoffId;
    return this.taskIdByHandoff.get(taskIdOrHandoffId);
  }

  complete(taskIdOrHandoffId: string, outcome: HostTurnOutcome): boolean {
    const taskId = this.resolveTaskId(taskIdOrHandoffId);
    if (!taskId) return false;
    return this.settle(taskId, outcome);
  }

  cancelBySession(sessionId: string): boolean {
    let cancelled = false;
    for (const [taskId, entry] of [...this.pendingByTask.entries()]) {
      if (entry.handoff.sessionId === sessionId) {
        if (this.settle(taskId, { status: 'cancelled' })) {
          cancelled = true;
        }
      }
    }
    return cancelled;
  }

  get(taskId: string): HostHandoff | undefined {
    return this.pendingByTask.get(taskId)?.handoff;
  }

  getByHandoffId(handoffId: string): HostHandoff | undefined {
    const taskId = this.taskIdByHandoff.get(handoffId);
    return taskId ? this.pendingByTask.get(taskId)?.handoff : undefined;
  }

  listPending(): HostHandoff[] {
    return [...this.pendingByTask.values()].map((entry) => entry.handoff);
  }

  dispose(): void {
    this.disposed = true;
    for (const taskId of [...this.pendingByTask.keys()]) {
      this.settle(taskId, { status: 'cancelled' });
    }
  }
}
