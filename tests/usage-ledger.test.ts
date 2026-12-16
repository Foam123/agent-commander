import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_LEDGER_ENTRIES, UsageLedger } from '../src/server/usage/ledger.js';
import type {
  AgentQuotaConfig,
  TaskRecord,
  UsageInfo,
  UsageLedgerEntry,
} from '../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-ledger-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeTask(input: {
  taskId: string;
  agentId?: string;
  agentName?: string;
  model?: string;
  sessionId?: string;
  status?: TaskRecord['status'];
  completedAt: number;
  durationMs?: number;
  usage?: UsageInfo;
  outputText?: string;
}): TaskRecord {
  const startedAt = input.completedAt - (input.durationMs ?? 1000);
  const task: TaskRecord = {
    taskId: input.taskId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    agentId: input.agentId ?? 'dsh',
    agentName: input.agentName ?? 'DSH',
    ...(input.model ? { model: input.model } : {}),
    permission: 'workspace-write',
    prompt: 'test prompt',
    requestedCwd: process.cwd(),
    effectiveCwd: process.cwd(),
    isolation: 'none',
    status: input.status ?? 'completed',
    outputText: input.outputText ?? 'hello',
    toolActivities: [],
    pendingApprovals: [],
    createdAt: startedAt,
    updatedAt: input.completedAt,
    completedAt: input.completedAt,
    ...(input.usage ? { usage: input.usage } : {}),
  };
  return task;
}

describe('UsageLedger', () => {
  it('appends JSONL entries, skips malformed lines on load, and reloads cleanly', async () => {
    const dir = await makeTempDir();
    const ledger = new UsageLedger(dir);
    await ledger.load();

    const now = Date.now();
    const first = await ledger.recordTask(
      makeTask({
        taskId: 'tsk_1',
        completedAt: now,
        usage: { used: 100, size: 1000, totalTokens: 100, inputTokens: 60, outputTokens: 40 },
      }),
    );
    const second = await ledger.recordTask(
      makeTask({
        taskId: 'tsk_2',
        status: 'failed',
        completedAt: now + 1,
        usage: { used: 50, size: 1000, totalTokens: 50, inputTokens: 30, outputTokens: 20 },
      }),
    );
    expect(first.id).not.toBe(second.id);
    expect(first.totalTokens).toBe(100);

    const rawAfterAppend = await readFile(ledger.ledgerPath, 'utf8');
    const lines = rawAfterAppend.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!) as UsageLedgerEntry).toMatchObject({
      taskId: 'tsk_1',
      agentId: 'dsh',
      status: 'completed',
      totalTokens: 100,
    });

    // Append malformed lines without a trailing newline to verify safe loading and append recovery.
    await writeFile(
      ledger.ledgerPath,
      `${rawAfterAppend}not valid json\n[]\n{"missing":"fields"}`,
      'utf8',
    );
    const reloaded = new UsageLedger(dir);
    await reloaded.load();
    expect(reloaded.getEntries().map((entry) => entry.taskId)).toEqual(['tsk_1', 'tsk_2']);

    const third = await reloaded.recordTask(
      makeTask({
        taskId: 'tsk_3',
        completedAt: now + 2,
        usage: { used: 25, size: 1000, totalTokens: 25, inputTokens: 15, outputTokens: 10 },
      }),
    );
    const rawFinal = await readFile(reloaded.ledgerPath, 'utf8');
    const finalLines = rawFinal.trim().split('\n');
    const lastEntry = JSON.parse(finalLines[finalLines.length - 1]!) as UsageLedgerEntry;
    expect(lastEntry.id).toBe(third.id);
    expect(lastEntry.taskId).toBe('tsk_3');
  });

  it('compacts the ledger to the most recent MAX_LEDGER_ENTRIES entries on load', async () => {
    const dir = await makeTempDir();
    const ledgerPath = path.join(dir, 'usage-ledger.jsonl');
    const total = MAX_LEDGER_ENTRIES + 5;
    const lines: string[] = [];
    for (let i = 0; i < total; i += 1) {
      lines.push(
        JSON.stringify({
          id: `led_${i}`,
          agentId: 'dsh',
          agentName: 'DSH',
          status: 'completed',
          timestamp: i,
          totalTokens: i,
        }),
      );
    }
    await writeFile(ledgerPath, `${lines.join('\n')}\n`, 'utf8');

    const ledger = new UsageLedger(dir);
    await ledger.load();
    const entries = ledger.getEntries();
    expect(entries).toHaveLength(MAX_LEDGER_ENTRIES);
    expect(entries[0]?.id).toBe('led_5');
    expect(entries[entries.length - 1]?.id).toBe(`led_${total - 1}`);

    const compacted = (await readFile(ledgerPath, 'utf8')).trim().split('\n');
    expect(compacted).toHaveLength(MAX_LEDGER_ENTRIES);
    expect(JSON.parse(compacted[0]!) as { id: string }).toMatchObject({ id: 'led_5' });
  });

  it('tracks ACP cumulative cost deltas per session and seeds them from loaded entries', async () => {
    const dir = await makeTempDir();
    const ledger = new UsageLedger(dir);
    await ledger.load();

    const acpUsage = (amount: number): UsageInfo => ({
      used: 100,
      size: 1000,
      cost: { amount, currency: 'USD' },
    });
    expect(ledger.resolveTurnCost(acpUsage(1), undefined, 'acp', 'ses_a')).toEqual({
      amount: 1,
      currency: 'USD',
    });
    expect(ledger.resolveTurnCost(acpUsage(1.4), undefined, 'acp', 'ses_a')).toEqual({
      amount: 0.4,
      currency: 'USD',
    });
    expect(ledger.resolveTurnCost(acpUsage(1.4), undefined, 'acp', 'ses_a')).toEqual({
      amount: 0,
      currency: 'USD',
    });
    expect(ledger.sessionCumulativeCost.get('ses_a')).toBe(1.4);
    // CLI reported costs are already per-turn.
    expect(ledger.resolveTurnCost(acpUsage(1), undefined, 'cli', 'ses_a')).toEqual({
      amount: 1,
      currency: 'USD',
    });

    const now = Date.now();
    const first = await ledger.recordTask(
      makeTask({
        taskId: 'tsk_acp_1',
        sessionId: 'ses_b',
        completedAt: now,
        usage: acpUsage(2),
      }),
      undefined,
      'acp',
    );
    expect(first.costAmount).toBe(2);
    expect(first.costEstimated).toBeUndefined();
    const second = await ledger.recordTask(
      makeTask({
        taskId: 'tsk_acp_2',
        sessionId: 'ses_b',
        completedAt: now + 1,
        usage: acpUsage(2.5),
      }),
      undefined,
      'acp',
    );
    expect(second.costAmount).toBe(0.5);

    const reloaded = new UsageLedger(dir);
    await reloaded.load();
    expect(reloaded.sessionCumulativeCost.get('ses_b')).toBe(2.5);
    expect(reloaded.resolveTurnCost(acpUsage(3), undefined, 'acp', 'ses_b')).toEqual({
      amount: 0.5,
      currency: 'USD',
    });

    // Locally estimated costs must not pollute the ACP reported-cost baseline.
    await ledger.recordTask(
      makeTask({
        taskId: 'tsk_acp_est',
        sessionId: 'ses_estimated',
        completedAt: now + 2,
        usage: {
          used: 100,
          size: 1000,
          inputTokens: 60,
          outputTokens: 40,
        },
      }),
      {
        agentId: 'dsh',
        enforcement: 'warn',
        pricing: { currency: 'USD', inputPerMillion: 10, outputPerMillion: 20 },
      },
      'acp',
    );
    const reloadedWithEstimate = new UsageLedger(dir);
    await reloadedWithEstimate.load();
    expect(reloadedWithEstimate.sessionCumulativeCost.get('ses_estimated')).toBeUndefined();
    expect(
      reloadedWithEstimate.resolveTurnCost(acpUsage(1), undefined, 'acp', 'ses_estimated'),
    ).toEqual({ amount: 1, currency: 'USD' });
  });

  it('estimates cost from pricing when reported cost is missing or estimated', async () => {
    const dir = await makeTempDir();
    const ledger = new UsageLedger(dir);
    await ledger.load();
    const pricing = {
      currency: 'USD',
      inputPerMillion: 2,
      outputPerMillion: 4,
      cachedInputPerMillion: 0.5,
    };
    const usage: UsageInfo = {
      used: 1700,
      size: 10000,
      inputTokens: 1000,
      outputTokens: 500,
      cachedInputTokens: 200,
    };
    const estimated = ledger.resolveTurnCost(usage, pricing, 'cli');
    expect(estimated?.currency).toBe('USD');
    expect(estimated?.estimated).toBe(true);
    expect(estimated?.amount).toBeCloseTo(0.0041, 10);

    const reportedEstimated = ledger.resolveTurnCost(
      { ...usage, cost: { amount: 9, currency: 'USD', estimated: true } },
      pricing,
      'cli',
    );
    expect(reportedEstimated?.estimated).toBe(true);
    expect(reportedEstimated?.amount).toBeCloseTo(0.0041, 10);

    expect(
      ledger.resolveTurnCost(
        { ...usage, cost: { amount: 9, currency: 'USD', estimated: true } },
        undefined,
        'cli',
      ),
    ).toBeUndefined();
    expect(ledger.resolveTurnCost({ used: 0, size: 0 }, pricing, 'cli')).toBeUndefined();
    expect(
      ledger.resolveTurnCost({ ...usage, cost: { amount: 0.25, currency: 'USD' } }, pricing, 'cli'),
    ).toEqual({ amount: 0.25, currency: 'USD' });

    const now = Date.now();
    const entry = await ledger.recordTask(
      makeTask({ taskId: 'tsk_cost', completedAt: now, usage }),
      {
        agentId: 'dsh',
        enforcement: 'warn',
        pricing,
      },
    );
    expect(entry.costEstimated).toBe(true);
    expect(entry.costAmount).toBeCloseTo(0.0041, 10);
    expect(entry.costCurrency).toBe('USD');
  });

  it('evaluates daily/monthly token and cost quotas plus rolling RPM/TPM', async () => {
    const dir = await makeTempDir();
    const ledger = new UsageLedger(dir);
    await ledger.load();
    const now = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const earlierToday = now - 2000;
    const earlierThisMonth = new Date(2025, 0, 10, 12, 0, 0).getTime();
    const previousMonth = new Date(2024, 11, 20, 12, 0, 0).getTime();

    await ledger.recordTask(
      makeTask({
        taskId: 'task-a',
        completedAt: now - 1000,
        usage: {
          used: 500,
          size: 1000,
          totalTokens: 500,
          cost: { amount: 0.5, currency: 'USD' },
        },
      }),
      undefined,
      'cli',
    );
    await ledger.recordTask(
      makeTask({
        taskId: 'task-b',
        completedAt: earlierToday,
        usage: {
          used: 300,
          size: 1000,
          totalTokens: 300,
          cost: { amount: 0.25, currency: 'USD' },
        },
      }),
      undefined,
      'cli',
    );
    await ledger.recordTask(
      makeTask({
        taskId: 'task-month',
        completedAt: earlierThisMonth,
        usage: {
          used: 500,
          size: 1000,
          totalTokens: 500,
          cost: { amount: 1, currency: 'USD' },
        },
      }),
      undefined,
      'cli',
    );
    await ledger.recordTask(
      makeTask({
        taskId: 'task-prev-month',
        completedAt: previousMonth,
        usage: {
          used: 900,
          size: 1000,
          totalTokens: 900,
          cost: { amount: 2, currency: 'USD' },
        },
      }),
      undefined,
      'cli',
    );

    ledger.recordRequestStart('dsh', now - 1000, 'task-a');
    ledger.recordRequestStart('dsh', now - 500, 'task-inflight');
    ledger.recordRequestStart('dsh', now - 120_000, 'task-old');

    const base = ledger.evaluateAgentQuota('dsh', undefined, now);
    expect(base.todayTokens).toBe(800);
    expect(base.todayCost).toBeCloseTo(0.75, 10);
    expect(base.monthTokens).toBe(1300);
    expect(base.monthCost).toBeCloseTo(1.75, 10);
    expect(base.rpm).toBe(3);
    expect(base.tpm).toBe(800);
    expect(base.currency).toBe('USD');
    expect(base.level).toBe('ok');
    expect(base.enforcement).toBe('warn');
    expect(base.blocked).toBe(false);
    expect(base.reasons).toEqual([]);

    const warningQuota: AgentQuotaConfig = {
      agentId: 'dsh',
      dailyTokenLimit: 1000,
      dailyCostLimit: 1,
      rpmLimit: 4,
      tpmLimit: 1000,
      warnThresholdPct: 80,
      enforcement: 'warn',
      pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 1 },
    };
    const warning = ledger.evaluateAgentQuota('dsh', warningQuota, now);
    expect(warning.level).toBe('warning');
    expect(warning.blocked).toBe(false);
    expect(warning.dailyTokenPct).toBe(80);
    expect(warning.reasons.some((reason) => reason.includes('Daily token usage warning'))).toBe(true);
    expect(warning.reasons.some((reason) => reason.includes('TPM usage warning'))).toBe(true);

    const exceededQuota: AgentQuotaConfig = {
      ...warningQuota,
      dailyTokenLimit: 800,
      monthlyTokenLimit: 1000,
      monthlyCostLimit: 2,
      rpmLimit: 2,
      tpmLimit: 800,
      enforcement: 'block',
    };
    const exceeded = ledger.evaluateAgentQuota('dsh', exceededQuota, now);
    expect(exceeded.level).toBe('exceeded');
    expect(exceeded.blocked).toBe(true);
    expect(exceeded.monthlyTokenPct).toBe(130);
    expect(exceeded.reasons.some((reason) => reason.includes('Daily token limit exceeded'))).toBe(
      true,
    );
    expect(exceeded.reasons.some((reason) => reason.includes('Monthly token limit exceeded'))).toBe(
      true,
    );
    expect(exceeded.reasons.some((reason) => reason.includes('RPM limit exceeded'))).toBe(true);
    expect(exceeded.reasons.some((reason) => reason.includes('TPM limit exceeded'))).toBe(true);

    const eurQuota: AgentQuotaConfig = {
      ...warningQuota,
      pricing: { currency: 'EUR', inputPerMillion: 1, outputPerMillion: 1 },
    };
    const eurStatus = ledger.evaluateAgentQuota('dsh', eurQuota, now);
    expect(eurStatus.currency).toBe('EUR');
    expect(eurStatus.todayCost).toBe(0);
    expect(eurStatus.level).toBe('warning');
  });

  it('summarizes usage by range, agent, model, and 14-day series', async () => {
    const dir = await makeTempDir();
    const ledger = new UsageLedger(dir);
    await ledger.load();
    const now = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const twoDaysAgo = new Date(2025, 0, 13, 10, 0, 0).getTime();
    const tenDaysAgo = new Date(2025, 0, 5, 10, 0, 0).getTime();
    const fortyDaysAgo = new Date(2024, 11, 6, 10, 0, 0).getTime();

    const t1 = makeTask({
      taskId: 't1',
      model: 'model-a',
      completedAt: now - 1000,
      usage: {
        used: 100,
        size: 1000,
        totalTokens: 100,
        inputTokens: 60,
        outputTokens: 40,
        cost: { amount: 0.1, currency: 'USD' },
      },
    });
    t1.metrics = {
      startedAt: now - 2000,
      durationMs: 1000,
      approvalWaitMs: 0,
      activeDurationMs: 1000,
      outputChars: 50,
      ttftMs: 100,
      outputTokensPerSec: 10,
      charsPerSec: 50,
    };
    await ledger.recordTask(t1, undefined, 'cli');

    const t2 = makeTask({
      taskId: 't2',
      model: 'model-b',
      completedAt: twoDaysAgo,
      usage: {
        used: 300,
        size: 1000,
        totalTokens: 300,
        inputTokens: 180,
        outputTokens: 120,
        cost: { amount: 0.3, currency: 'USD' },
      },
    });
    t2.metrics = {
      startedAt: twoDaysAgo - 2000,
      durationMs: 2000,
      approvalWaitMs: 0,
      activeDurationMs: 2000,
      outputChars: 100,
      ttftMs: 300,
      outputTokensPerSec: 30,
      charsPerSec: 100,
    };
    await ledger.recordTask(t2, undefined, 'cli');

    await ledger.recordTask(
      makeTask({
        taskId: 't3',
        agentId: 'legacy',
        agentName: 'Legacy Agent',
        model: 'model-a',
        completedAt: tenDaysAgo,
        usage: {
          used: 500,
          size: 1000,
          totalTokens: 500,
          inputTokens: 300,
          outputTokens: 200,
          cost: { amount: 0.5, currency: 'USD' },
        },
      }),
      undefined,
      'cli',
    );
    await ledger.recordTask(
      makeTask({
        taskId: 't4',
        agentId: 'ancient',
        agentName: 'Ancient Agent',
        completedAt: fortyDaysAgo,
        usage: { used: 700, size: 1000, totalTokens: 700 },
      }),
      undefined,
      'cli',
    );

    const agents = [{ id: 'dsh', name: 'DSH' }];
    const todaySummary = ledger.getSummary({
      range: 'today',
      agents,
      activeTasksByAgent: new Map([['dsh', 2]]),
      quotas: {
        dsh: {
          agentId: 'dsh',
          dailyTokenLimit: 100,
          enforcement: 'block',
        },
      },
      now,
    });
    expect(todaySummary.range).toBe('today');
    expect(todaySummary.generatedAt).toBe(now);
    expect(todaySummary.ledgerCount).toBe(1);
    expect(todaySummary.totals).toMatchObject({
      totalTasks: 1,
      succeededTasks: 1,
      failedTasks: 0,
      cancelledTasks: 0,
      totalTokens: 100,
      inputTokens: 60,
      outputTokens: 40,
      currentRpm: 1,
      currentTpm: 100,
    });
    expect(todaySummary.totals.totalCostByCurrency).toEqual({ USD: 0.1 });
    expect(todaySummary.byAgent).toHaveLength(1);
    const dshToday = todaySummary.byAgent.find((agent) => agent.agentId === 'dsh');
    expect(dshToday).toMatchObject({
      agentId: 'dsh',
      agentName: 'DSH',
      totalTasks: 1,
      activeTasks: 2,
      totalTokens: 100,
      avgTtftMs: 100,
      avgOutputTokensPerSec: 10,
      avgCharsPerSec: 50,
    });
    expect(dshToday?.quotaStatus.blocked).toBe(true);
    expect(todaySummary.byModel).toHaveLength(1);
    expect(todaySummary.byModel[0]).toMatchObject({
      agentId: 'dsh',
      model: 'model-a',
      totalTasks: 1,
      totalTokens: 100,
    });
    expect(todaySummary.dailySeries).toHaveLength(14);
    const lastPoint = todaySummary.dailySeries[todaySummary.dailySeries.length - 1];
    expect(lastPoint).toMatchObject({
      date: '2025-01-15',
      tasks: 1,
      totalTokens: 100,
      costByCurrency: { USD: 0.1 },
    });
    expect(todaySummary.dailySeries[0]?.date).toBe('2025-01-02');

    const weekSummary = ledger.getSummary({ range: '7d', agents, now });
    expect(weekSummary.ledgerCount).toBe(2);
    expect(weekSummary.totals.totalTokens).toBe(400);
    expect(weekSummary.totals.totalTasks).toBe(2);
    expect(weekSummary.byAgent.find((agent) => agent.agentId === 'dsh')?.avgTtftMs).toBe(200);
    expect(
      weekSummary.byAgent.find((agent) => agent.agentId === 'dsh')?.avgOutputTokensPerSec,
    ).toBe(20);
    expect(
      weekSummary.byAgent.find((agent) => agent.agentId === 'dsh')?.avgCharsPerSec,
    ).toBe(75);
    expect(weekSummary.byModel.map((model) => model.model)).toEqual(['model-b', 'model-a']);

    const monthSummary = ledger.getSummary({ range: '30d', agents, now });
    expect(monthSummary.ledgerCount).toBe(3);
    expect(monthSummary.totals.totalTokens).toBe(900);
    expect(monthSummary.byAgent).toHaveLength(2);
    expect(
      monthSummary.byAgent.find((agent) => agent.agentId === 'legacy')?.totalTokens,
    ).toBe(500);

    const allSummary = ledger.getSummary({ range: 'all', agents, now });
    expect(allSummary.ledgerCount).toBe(4);
    expect(allSummary.totals.totalTokens).toBe(1600);
    expect(allSummary.byAgent.map((agent) => agent.agentId)).toEqual([
      'dsh',
      'legacy',
      'ancient',
    ]);

    const legacyOnly = ledger.getSummary({ range: 'all', agents, agentId: 'legacy', now });
    expect(legacyOnly.ledgerCount).toBe(1);
    expect(legacyOnly.totals.totalTokens).toBe(500);
    expect(legacyOnly.byAgent).toHaveLength(1);
    expect(legacyOnly.byAgent[0]).toMatchObject({ agentId: 'legacy', agentName: 'Legacy Agent' });
  });

  it('resets scoped entries and exports JSON/CSV with proper escaping', async () => {
    const dir = await makeTempDir();
    const ledger = new UsageLedger(dir);
    await ledger.load();
    const now = Date.now();
    const old = now - 10_000;

    await ledger.recordTask(
      makeTask({
        taskId: 'old-a',
        agentId: 'agent-a',
        agentName: 'Agent, "A"',
        completedAt: old,
        usage: { used: 10, size: 100, totalTokens: 10 },
      }),
      undefined,
      'cli',
    );
    await ledger.recordTask(
      makeTask({
        taskId: 'new-a',
        agentId: 'agent-a',
        agentName: 'Agent, "A"',
        completedAt: now,
        usage: { used: 20, size: 100, totalTokens: 20 },
      }),
      undefined,
      'cli',
    );
    await ledger.recordTask(
      makeTask({
        taskId: 'new-b',
        agentId: 'agent-b',
        agentName: 'Agent B',
        completedAt: now,
        usage: { used: 30, size: 100, totalTokens: 30 },
      }),
      undefined,
      'cli',
    );
    ledger.recordRequestStart('agent-a', now, 'new-a');

    const json = JSON.parse(ledger.exportRecords('json', 'all')) as UsageLedgerEntry[];
    expect(json).toHaveLength(3);
    const csv = ledger.exportRecords('csv', 'all');
    const csvLines = csv.split('\n');
    expect(csvLines).toHaveLength(4);
    expect(csvLines[0]).toContain('id,taskId,sessionId,agentId,agentName');
    expect(csv).toContain('"Agent, ""A"""');

    const partialReset = await ledger.reset({ agentId: 'agent-a', beforeTimestamp: now });
    expect(partialReset).toEqual({ removed: 1, remaining: 2 });
    expect(ledger.getEntries().map((entry) => entry.taskId)).toEqual(['new-a', 'new-b']);
    const fileAfterPartial = (await readFile(ledger.ledgerPath, 'utf8')).trim().split('\n');
    expect(fileAfterPartial).toHaveLength(2);

    const fullReset = await ledger.reset();
    expect(fullReset).toEqual({ removed: 2, remaining: 0 });
    expect(ledger.getEntries()).toEqual([]);
    expect(await readFile(ledger.ledgerPath, 'utf8')).toBe('');
    expect(ledger.evaluateAgentQuota('agent-a').rpm).toBe(0);
  });
});
