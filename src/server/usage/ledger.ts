import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentProtocol,
  AgentQuotaConfig,
  AgentQuotaStatus,
  AgentUsageSummary,
  CostInfo,
  DailyUsagePoint,
  ModelUsageSummary,
  PricingConfig,
  QuotaAlertLevel,
  TaskRecord,
  UsageDashboardSummary,
  UsageInfo,
  UsageLedgerEntry,
  UsageTimeRange,
  UsageTotalsSummary,
} from '../../shared/types.js';

export const MAX_LEDGER_ENTRIES = 10_000;
const ROLLING_WINDOW_MS = 60_000;
const DAILY_SERIES_DAYS = 14;

interface RecentRequestStart {
  timestamp: number;
  taskId?: string;
}

export interface UsageSummaryOptions {
  range: UsageTimeRange;
  agents: Array<{ id: string; name: string }>;
  activeTasksByAgent?: Map<string, number>;
  quotas?: Record<string, AgentQuotaConfig>;
  agentId?: string;
  now?: number;
  precomputedQuotaByAgent?: ReadonlyMap<string, AgentQuotaStatus>;
}

interface AggregateStats {
  totalTasks: number;
  succeededTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalCostByCurrency: Record<string, number>;
  avgTtftMs?: number;
  avgOutputTokensPerSec?: number;
  avgCharsPerSec?: number;
}

function startOfLocalDay(timestamp: number): number {
  const d = new Date(timestamp);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function startOfLocalMonth(timestamp: number): number {
  const d = new Date(timestamp);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function rangeStart(range: UsageTimeRange, now: number): number | undefined {
  if (range === 'all') return undefined;
  const todayStart = startOfLocalDay(now);
  if (range === 'today') return todayStart;
  const daysBack = range === '7d' ? 6 : 29;
  const startDate = new Date(todayStart);
  startDate.setDate(startDate.getDate() - daysBack);
  return startDate.getTime();
}

function localDateKey(timestamp: number): string {
  const d = new Date(timestamp);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function sanitizeLoadedEntry(raw: Record<string, unknown>): UsageLedgerEntry | undefined {
  if (typeof raw.agentId !== 'string' || !raw.agentId) return undefined;
  if (typeof raw.timestamp !== 'number' || !Number.isFinite(raw.timestamp)) return undefined;
  const inputTokens = toFiniteNumber(raw.inputTokens, 0);
  const outputTokens = toFiniteNumber(raw.outputTokens, 0);
  const cachedInputTokens = toFiniteNumber(raw.cachedInputTokens, 0);
  const cachedWriteTokens = toFiniteNumber(raw.cachedWriteTokens, 0);
  const thoughtTokens = toFiniteNumber(raw.thoughtTokens, 0);
  const totalTokens = toFiniteNumber(
    raw.totalTokens,
    inputTokens + outputTokens + cachedInputTokens + cachedWriteTokens + thoughtTokens,
  );
  const status =
    raw.status === 'completed' || raw.status === 'failed' || raw.status === 'cancelled'
      ? raw.status
      : 'completed';
  const durationMs = toFiniteNumber(raw.durationMs, 0);

  const entry: UsageLedgerEntry = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `led_${randomUUID().slice(0, 12)}`,
    ...(typeof raw.taskId === 'string' && raw.taskId ? { taskId: raw.taskId } : {}),
    ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {}),
    agentId: raw.agentId,
    agentName:
      typeof raw.agentName === 'string' && raw.agentName ? raw.agentName : raw.agentId,
    ...(typeof raw.model === 'string' && raw.model ? { model: raw.model } : {}),
    status,
    timestamp: raw.timestamp,
    startedAt: toFiniteNumber(raw.startedAt, raw.timestamp),
    durationMs,
    activeDurationMs: toFiniteNumber(raw.activeDurationMs, durationMs),
    approvalWaitMs: toFiniteNumber(raw.approvalWaitMs, 0),
    ...(typeof raw.ttftMs === 'number' && Number.isFinite(raw.ttftMs)
      ? { ttftMs: raw.ttftMs }
      : {}),
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
    ...(typeof raw.contextUsed === 'number' && Number.isFinite(raw.contextUsed)
      ? { contextUsed: raw.contextUsed }
      : {}),
    ...(typeof raw.contextSize === 'number' && Number.isFinite(raw.contextSize)
      ? { contextSize: raw.contextSize }
      : {}),
    outputChars: toFiniteNumber(raw.outputChars, 0),
    ...(typeof raw.outputTokensPerSec === 'number' && Number.isFinite(raw.outputTokensPerSec)
      ? { outputTokensPerSec: raw.outputTokensPerSec }
      : {}),
    ...(typeof raw.charsPerSec === 'number' && Number.isFinite(raw.charsPerSec)
      ? { charsPerSec: raw.charsPerSec }
      : {}),
    ...(typeof raw.costAmount === 'number' && Number.isFinite(raw.costAmount)
      ? { costAmount: raw.costAmount }
      : {}),
    ...(typeof raw.costCurrency === 'string' && raw.costCurrency
      ? { costCurrency: raw.costCurrency }
      : {}),
    ...(raw.costEstimated === true ? { costEstimated: true } : {}),
  };
  return entry;
}

function averageNumber(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function aggregateEntries(entries: UsageLedgerEntry[]): AggregateStats {
  const totalCostByCurrency: Record<string, number> = {};
  const ttfts: number[] = [];
  const outputSpeeds: number[] = [];
  const charSpeeds: number[] = [];
  let succeededTasks = 0;
  let failedTasks = 0;
  let cancelledTasks = 0;
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cachedWriteTokens = 0;
  let thoughtTokens = 0;

  for (const entry of entries) {
    if (entry.status === 'completed') succeededTasks += 1;
    else if (entry.status === 'failed') failedTasks += 1;
    else if (entry.status === 'cancelled') cancelledTasks += 1;

    totalTokens += entry.totalTokens;
    inputTokens += entry.inputTokens;
    outputTokens += entry.outputTokens;
    cachedInputTokens += entry.cachedInputTokens;
    cachedWriteTokens += entry.cachedWriteTokens;
    thoughtTokens += entry.thoughtTokens;

    if (typeof entry.costAmount === 'number' && Number.isFinite(entry.costAmount)) {
      const currency = entry.costCurrency ?? 'USD';
      totalCostByCurrency[currency] = normalizeCost(
        (totalCostByCurrency[currency] ?? 0) + entry.costAmount,
      );
    }
    if (typeof entry.ttftMs === 'number' && Number.isFinite(entry.ttftMs)) {
      ttfts.push(entry.ttftMs);
    }
    if (
      typeof entry.outputTokensPerSec === 'number' &&
      Number.isFinite(entry.outputTokensPerSec)
    ) {
      outputSpeeds.push(entry.outputTokensPerSec);
    }
    if (typeof entry.charsPerSec === 'number' && Number.isFinite(entry.charsPerSec)) {
      charSpeeds.push(entry.charsPerSec);
    }
  }

  const avgTtftMs = averageNumber(ttfts);
  const avgOutputTokensPerSec = averageNumber(outputSpeeds);
  const avgCharsPerSec = averageNumber(charSpeeds);

  return {
    totalTasks: entries.length,
    succeededTasks,
    failedTasks,
    cancelledTasks,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalCostByCurrency,
    ...(avgTtftMs !== undefined ? { avgTtftMs } : {}),
    ...(avgOutputTokensPerSec !== undefined ? { avgOutputTokensPerSec } : {}),
    ...(avgCharsPerSec !== undefined ? { avgCharsPerSec } : {}),
  };
}

function limitPercentage(value: number, limit: number | undefined): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) return undefined;
  if (limit <= 0) return value > 0 ? 100 : 0;
  return (value / limit) * 100;
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1000) / 1000);
}

function formatPct(pct: number): string {
  if (Number.isInteger(pct)) return String(pct);
  return String(Math.round(pct * 10) / 10);
}

function normalizeCost(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

function csvCell(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

const CSV_COLUMNS: Array<keyof UsageLedgerEntry> = [
  'id',
  'taskId',
  'sessionId',
  'agentId',
  'agentName',
  'model',
  'status',
  'timestamp',
  'startedAt',
  'durationMs',
  'activeDurationMs',
  'approvalWaitMs',
  'ttftMs',
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'cachedWriteTokens',
  'thoughtTokens',
  'totalTokens',
  'contextUsed',
  'contextSize',
  'outputChars',
  'outputTokensPerSec',
  'charsPerSec',
  'costAmount',
  'costCurrency',
  'costEstimated',
];

export class UsageLedger {
  readonly ledgerPath: string;
  readonly sessionCumulativeCost = new Map<string, number>();
  private entries: UsageLedgerEntry[] = [];
  private readonly recentRequests = new Map<string, RecentRequestStart[]>();
  private writeQueue: Promise<void> = Promise.resolve();
  private fileEndsWithNewline = true;
  private revision = 0;

  constructor(readonly dataDir: string) {
    this.ledgerPath = path.join(dataDir, 'usage-ledger.jsonl');
  }

  async load(): Promise<void> {
    this.entries = [];
    this.sessionCumulativeCost.clear();
    this.fileEndsWithNewline = true;
    this.revision += 1;

    await mkdir(this.dataDir, { recursive: true });
    if (!existsSync(this.ledgerPath)) return;

    let raw = '';
    try {
      raw = await readFile(this.ledgerPath, 'utf8');
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to read usage-ledger.jsonl: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return;
    }

    this.fileEndsWithNewline = raw.length === 0 || raw.endsWith('\n');
    const loaded: UsageLedgerEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const entry = sanitizeLoadedEntry(parsed as Record<string, unknown>);
        if (entry) loaded.push(entry);
      } catch {
        // Skip malformed JSON lines without discarding the rest of the ledger.
      }
    }

    let kept = loaded;
    let needsCompaction = false;
    if (kept.length > MAX_LEDGER_ENTRIES) {
      kept = kept.slice(-MAX_LEDGER_ENTRIES);
      needsCompaction = true;
    }
    this.entries = kept;
    this.seedSessionCumulativeCost(kept);
    if (needsCompaction) {
      const snapshot = kept.slice();
      await this.enqueueWrite(() => this.rewriteLedger(snapshot));
    }
  }

  getEntries(): UsageLedgerEntry[] {
    return structuredClone(this.entries);
  }

  getRevision(): number {
    return this.revision;
  }

  hasQuotaTraffic(agentIds: ReadonlySet<string>, now = Date.now()): boolean {
    if (agentIds.size === 0) return false;
    const cutoff = now - ROLLING_WINDOW_MS;
    for (const [agentId, starts] of this.recentRequests.entries()) {
      if (!agentIds.has(agentId)) continue;
      for (const start of starts) {
        if (start.timestamp >= cutoff && start.timestamp <= now) {
          return true;
        }
      }
    }
    for (const entry of this.entries) {
      if (!agentIds.has(entry.agentId)) continue;
      if (entry.timestamp >= cutoff && entry.timestamp <= now) {
        return true;
      }
    }
    return false;
  }

  resolveTurnCost(
    usage: UsageInfo | undefined,
    pricing: PricingConfig | undefined,
    protocol?: AgentProtocol,
    sessionId?: string,
  ): CostInfo | undefined {
    const reported = usage?.cost;
    if (reported && !reported.estimated) {
      const currency = reported.currency.trim() || 'USD';
      if (protocol === 'acp' && sessionId) {
        const prevCumulative = this.sessionCumulativeCost.get(sessionId) ?? 0;
        const delta = normalizeCost(Math.max(0, reported.amount - prevCumulative));
        this.sessionCumulativeCost.set(sessionId, reported.amount);
        return { amount: delta, currency };
      }
      return { amount: reported.amount, currency };
    }

    if (pricing) {
      const inputTokens = usage?.inputTokens ?? 0;
      const outputTokens = usage?.outputTokens ?? 0;
      const cachedInputTokens = usage?.cachedInputTokens ?? 0;
      if (inputTokens + outputTokens + cachedInputTokens > 0) {
        const amount =
          (inputTokens * pricing.inputPerMillion +
            outputTokens * pricing.outputPerMillion +
            cachedInputTokens * (pricing.cachedInputPerMillion ?? 0)) /
          1_000_000;
        return { amount, currency: pricing.currency, estimated: true };
      }
    }
    return undefined;
  }

  recordRequestStart(agentId: string, timestamp = Date.now(), taskId?: string): void {
    const cutoff = timestamp - ROLLING_WINDOW_MS;
    const existing = this.recentRequests.get(agentId) ?? [];
    const pruned = existing.filter((item) => item.timestamp >= cutoff);
    pruned.push({ timestamp, ...(taskId ? { taskId } : {}) });
    if (pruned.length > 10_000) {
      pruned.splice(0, pruned.length - 10_000);
    }
    this.recentRequests.set(agentId, pruned);
    this.revision += 1;
  }

  getRpmBackoffDelayMs(agentId: string, rpmLimit?: number, now = Date.now()): number {
    if (rpmLimit === undefined || !Number.isFinite(rpmLimit) || rpmLimit <= 0) return 0;
    const limit = Math.floor(rpmLimit);
    if (limit <= 0) return 0;

    const cutoff = now - ROLLING_WINDOW_MS;
    const timestamps: number[] = [];
    const taskIdsFromStarts = new Set<string>();
    for (const start of this.recentRequests.get(agentId) ?? []) {
      if (start.timestamp < cutoff || start.timestamp > now) continue;
      timestamps.push(start.timestamp);
      if (start.taskId) taskIdsFromStarts.add(start.taskId);
    }

    const seenEntryTaskIds = new Set<string>();
    for (const entry of this.entries) {
      if (entry.agentId !== agentId) continue;
      if (entry.timestamp < cutoff || entry.timestamp > now) continue;
      if (entry.taskId) {
        if (taskIdsFromStarts.has(entry.taskId) || seenEntryTaskIds.has(entry.taskId)) continue;
        seenEntryTaskIds.add(entry.taskId);
      }
      timestamps.push(entry.timestamp);
    }

    if (timestamps.length < limit) return 0;
    timestamps.sort((a, b) => a - b);
    const releaseAt = timestamps[timestamps.length - limit]! + ROLLING_WINDOW_MS;
    return Math.max(50, Math.ceil(releaseAt - now) + 25);
  }

  async recordTask(
    task: TaskRecord,
    quotaConfig?: AgentQuotaConfig,
    protocol?: AgentProtocol,
  ): Promise<UsageLedgerEntry> {
    const usage = task.usage;
    const metrics = task.metrics;
    const startedAt = metrics?.startedAt ?? task.createdAt;
    const timestamp = task.completedAt ?? Date.now();
    const durationMs = metrics?.durationMs ?? Math.max(0, timestamp - startedAt);
    const inputTokens = usage?.inputTokens ?? 0;
    const outputTokens = usage?.outputTokens ?? 0;
    const cachedInputTokens = usage?.cachedInputTokens ?? 0;
    const cachedWriteTokens = usage?.cachedWriteTokens ?? 0;
    const thoughtTokens = usage?.thoughtTokens ?? 0;
    const tokenSum =
      inputTokens + outputTokens + cachedInputTokens + cachedWriteTokens + thoughtTokens;
    const totalTokens =
      usage?.totalTokens ?? (usage ? (usage.used > 0 ? usage.used : tokenSum) : 0);
    const cost = this.resolveTurnCost(usage, quotaConfig?.pricing, protocol, task.sessionId);
    const status: UsageLedgerEntry['status'] =
      task.status === 'completed'
        ? 'completed'
        : task.status === 'cancelled'
          ? 'cancelled'
          : 'failed';

    const entry: UsageLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      ...(task.taskId ? { taskId: task.taskId } : {}),
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      agentId: task.agentId,
      agentName: task.agentName,
      ...(task.model ? { model: task.model } : {}),
      status,
      timestamp,
      startedAt,
      durationMs,
      activeDurationMs: metrics?.activeDurationMs ?? durationMs,
      approvalWaitMs: metrics?.approvalWaitMs ?? 0,
      ...(metrics?.ttftMs !== undefined ? { ttftMs: metrics.ttftMs } : {}),
      inputTokens,
      outputTokens,
      cachedInputTokens,
      cachedWriteTokens,
      thoughtTokens,
      totalTokens,
      ...(usage ? { contextUsed: usage.used, contextSize: usage.size } : {}),
      outputChars: metrics?.outputChars ?? task.outputText.length,
      ...(metrics?.outputTokensPerSec !== undefined
        ? { outputTokensPerSec: metrics.outputTokensPerSec }
        : {}),
      ...(metrics?.charsPerSec !== undefined ? { charsPerSec: metrics.charsPerSec } : {}),
      ...(cost
        ? {
            costAmount: cost.amount,
            costCurrency: cost.currency,
            ...(cost.estimated ? { costEstimated: true } : {}),
          }
        : {}),
    };

    this.entries.push(entry);
    this.revision += 1;
    const compactNeeded = this.entries.length > MAX_LEDGER_ENTRIES;
    if (compactNeeded) {
      this.entries = this.entries.slice(-MAX_LEDGER_ENTRIES);
    }
    const snapshot = compactNeeded ? this.entries.slice() : undefined;

    await this.enqueueWrite(async () => {
      if (compactNeeded && snapshot) {
        await this.rewriteLedger(snapshot);
        return;
      }
      await mkdir(this.dataDir, { recursive: true });
      const prefix = this.fileEndsWithNewline ? '' : '\n';
      await appendFile(this.ledgerPath, `${prefix}${JSON.stringify(entry)}\n`, 'utf8');
      this.fileEndsWithNewline = true;
    });

    return entry;
  }

  evaluateAgentQuota(
    agentId: string,
    quotaConfig?: AgentQuotaConfig,
    now = Date.now(),
  ): AgentQuotaStatus {
    const dayStart = startOfLocalDay(now);
    const monthStart = startOfLocalMonth(now);
    const agentEntries = this.entries.filter(
      (entry) => entry.agentId === agentId && entry.timestamp <= now,
    );
    const currency = this.resolveCurrency(agentEntries, quotaConfig);

    let todayTokens = 0;
    let todayCost = 0;
    let monthTokens = 0;
    let monthCost = 0;
    for (const entry of agentEntries) {
      if (entry.timestamp >= monthStart) {
        monthTokens += entry.totalTokens;
        monthCost = normalizeCost(monthCost + this.costInCurrency(entry, currency));
      }
      if (entry.timestamp >= dayStart) {
        todayTokens += entry.totalTokens;
        todayCost = normalizeCost(todayCost + this.costInCurrency(entry, currency));
      }
    }

    const rpm = this.computeRpm(agentId, now, agentEntries);
    const tpm = this.computeTpm(agentId, now, agentEntries);

    const dailyTokenPct = limitPercentage(todayTokens, quotaConfig?.dailyTokenLimit);
    const monthlyTokenPct = limitPercentage(monthTokens, quotaConfig?.monthlyTokenLimit);
    const dailyCostPct = limitPercentage(todayCost, quotaConfig?.dailyCostLimit);
    const monthlyCostPct = limitPercentage(monthCost, quotaConfig?.monthlyCostLimit);
    const rpmPct = limitPercentage(rpm, quotaConfig?.rpmLimit);
    const tpmPct = limitPercentage(tpm, quotaConfig?.tpmLimit);

    const warnThresholdPct = quotaConfig?.warnThresholdPct ?? 80;
    const checks: Array<{
      label: string;
      value: number;
      limit: number;
      unit: string;
      pct: number;
    }> = [];
    const pushCheck = (
      label: string,
      value: number,
      limit: number | undefined,
      pct: number | undefined,
      unit: string,
    ): void => {
      if (limit === undefined || pct === undefined) return;
      checks.push({ label, value, limit, unit, pct });
    };
    pushCheck(
      'Daily token',
      todayTokens,
      quotaConfig?.dailyTokenLimit,
      dailyTokenPct,
      ' tokens',
    );
    pushCheck(
      'Monthly token',
      monthTokens,
      quotaConfig?.monthlyTokenLimit,
      monthlyTokenPct,
      ' tokens',
    );
    pushCheck(
      'Daily cost',
      todayCost,
      quotaConfig?.dailyCostLimit,
      dailyCostPct,
      ` ${currency}`,
    );
    pushCheck(
      'Monthly cost',
      monthCost,
      quotaConfig?.monthlyCostLimit,
      monthlyCostPct,
      ` ${currency}`,
    );
    pushCheck('RPM', rpm, quotaConfig?.rpmLimit, rpmPct, ' requests/min');
    pushCheck('TPM', tpm, quotaConfig?.tpmLimit, tpmPct, ' tokens/min');

    let hasExceeded = false;
    let hasWarning = false;
    const reasons: string[] = [];
    for (const check of checks) {
      if (check.pct >= 100) {
        hasExceeded = true;
        reasons.push(
          `${check.label} limit exceeded: ${formatNumber(check.value)} / ${formatNumber(check.limit)}${check.unit} (${formatPct(check.pct)}%)`,
        );
      } else if (check.pct >= warnThresholdPct) {
        hasWarning = true;
        reasons.push(
          `${check.label} usage warning: ${formatNumber(check.value)} / ${formatNumber(check.limit)}${check.unit} (${formatPct(check.pct)}%)`,
        );
      }
    }

    const level: QuotaAlertLevel = hasExceeded ? 'exceeded' : hasWarning ? 'warning' : 'ok';
    const enforcement = quotaConfig?.enforcement ?? 'warn';

    return {
      agentId,
      level,
      enforcement,
      blocked: level === 'exceeded' && enforcement === 'block',
      reasons,
      rpm,
      tpm,
      todayTokens,
      todayCost,
      monthTokens,
      monthCost,
      currency,
      ...(dailyTokenPct !== undefined ? { dailyTokenPct } : {}),
      ...(monthlyTokenPct !== undefined ? { monthlyTokenPct } : {}),
      ...(dailyCostPct !== undefined ? { dailyCostPct } : {}),
      ...(monthlyCostPct !== undefined ? { monthlyCostPct } : {}),
      ...(rpmPct !== undefined ? { rpmPct } : {}),
      ...(tpmPct !== undefined ? { tpmPct } : {}),
    };
  }

  getSummary(options: UsageSummaryOptions): UsageDashboardSummary {
    const now = options.now ?? Date.now();
    const filtered = this.filterEntries(options.range, options.agentId, now);
    const stats = aggregateEntries(filtered);
    const scopeEntries = options.agentId
      ? this.entries.filter((entry) => entry.agentId === options.agentId)
      : this.entries;
    const totals: UsageTotalsSummary = {
      ...stats,
      currentRpm: this.computeRpm(options.agentId, now, scopeEntries),
      currentTpm: this.computeTpm(options.agentId, now, scopeEntries),
    };

    const agentInfo = new Map<string, string>();
    if (options.agentId) {
      const configured = options.agents.find((agent) => agent.id === options.agentId);
      const historical = filtered.find((entry) => entry.agentId === options.agentId);
      agentInfo.set(
        options.agentId,
        configured?.name ?? historical?.agentName ?? options.agentId,
      );
    } else {
      for (const agent of options.agents) {
        if (!agentInfo.has(agent.id)) agentInfo.set(agent.id, agent.name);
      }
      for (const entry of filtered) {
        if (!agentInfo.has(entry.agentId)) {
          agentInfo.set(entry.agentId, entry.agentName);
        }
      }
    }

    const entriesByAgent = new Map<string, UsageLedgerEntry[]>();
    for (const entry of filtered) {
      let agentEntries = entriesByAgent.get(entry.agentId);
      if (!agentEntries) {
        agentEntries = [];
        entriesByAgent.set(entry.agentId, agentEntries);
      }
      agentEntries.push(entry);
    }

    const byAgent: AgentUsageSummary[] = [];
    for (const [agentId, agentName] of agentInfo.entries()) {
      const agentEntries = entriesByAgent.get(agentId) ?? [];
      const agentStats = aggregateEntries(agentEntries);
      byAgent.push({
        agentId,
        agentName,
        totalTasks: agentStats.totalTasks,
        succeededTasks: agentStats.succeededTasks,
        failedTasks: agentStats.failedTasks,
        cancelledTasks: agentStats.cancelledTasks,
        activeTasks: options.activeTasksByAgent?.get(agentId) ?? 0,
        totalTokens: agentStats.totalTokens,
        inputTokens: agentStats.inputTokens,
        outputTokens: agentStats.outputTokens,
        cachedInputTokens: agentStats.cachedInputTokens,
        cachedWriteTokens: agentStats.cachedWriteTokens,
        thoughtTokens: agentStats.thoughtTokens,
        totalCostByCurrency: agentStats.totalCostByCurrency,
        ...(agentStats.avgTtftMs !== undefined ? { avgTtftMs: agentStats.avgTtftMs } : {}),
        ...(agentStats.avgOutputTokensPerSec !== undefined
          ? { avgOutputTokensPerSec: agentStats.avgOutputTokensPerSec }
          : {}),
        ...(agentStats.avgCharsPerSec !== undefined
          ? { avgCharsPerSec: agentStats.avgCharsPerSec }
          : {}),
        quotaStatus:
          options.precomputedQuotaByAgent?.get(agentId) ??
          this.evaluateAgentQuota(agentId, options.quotas?.[agentId], now),
      });
    }

    const modelGroups = new Map<
      string,
      { agentId: string; agentName: string; model: string; entries: UsageLedgerEntry[] }
    >();
    for (const entry of filtered) {
      const model = entry.model?.trim() ? entry.model : 'unknown';
      const key = `${entry.agentId}\u0000${model}`;
      let group = modelGroups.get(key);
      if (!group) {
        group = {
          agentId: entry.agentId,
          agentName: entry.agentName,
          model,
          entries: [],
        };
        modelGroups.set(key, group);
      }
      group.entries.push(entry);
    }
    const byModel: ModelUsageSummary[] = [...modelGroups.values()]
      .map((group) => {
        const modelStats = aggregateEntries(group.entries);
        return {
          agentId: group.agentId,
          agentName: group.agentName,
          model: group.model,
          totalTasks: modelStats.totalTasks,
          totalTokens: modelStats.totalTokens,
          inputTokens: modelStats.inputTokens,
          outputTokens: modelStats.outputTokens,
          cachedInputTokens: modelStats.cachedInputTokens,
          thoughtTokens: modelStats.thoughtTokens,
          totalCostByCurrency: modelStats.totalCostByCurrency,
          ...(modelStats.avgTtftMs !== undefined ? { avgTtftMs: modelStats.avgTtftMs } : {}),
          ...(modelStats.avgOutputTokensPerSec !== undefined
            ? { avgOutputTokensPerSec: modelStats.avgOutputTokensPerSec }
            : {}),
          ...(modelStats.avgCharsPerSec !== undefined
            ? { avgCharsPerSec: modelStats.avgCharsPerSec }
            : {}),
        };
      })
      .sort(
        (a, b) =>
          b.totalTokens - a.totalTokens ||
          a.agentId.localeCompare(b.agentId) ||
          a.model.localeCompare(b.model),
      );

    return {
      range: options.range,
      generatedAt: now,
      ledgerCount: filtered.length,
      totals,
      byAgent,
      byModel,
      dailySeries: this.buildDailySeries(filtered, now),
    };
  }

  async reset(options?: {
    agentId?: string;
    beforeTimestamp?: number;
  }): Promise<{ removed: number; remaining: number }> {
    return await this.enqueueWrite(async () => {
      const kept: UsageLedgerEntry[] = [];
      let removed = 0;
      for (const entry of this.entries) {
        const matchesAgent = !options?.agentId || entry.agentId === options.agentId;
        const matchesTime =
          options?.beforeTimestamp === undefined || entry.timestamp < options.beforeTimestamp;
        if (matchesAgent && matchesTime) {
          removed += 1;
        } else {
          kept.push(entry);
        }
      }
      this.entries = kept;
      this.revision += 1;
      if (!options?.beforeTimestamp) {
        if (options?.agentId) {
          this.recentRequests.delete(options.agentId);
        } else {
          this.recentRequests.clear();
        }
      }
      this.seedSessionCumulativeCost(kept);
      await this.rewriteLedger(kept);
      return { removed, remaining: kept.length };
    });
  }

  exportRecords(format: 'json' | 'csv', range: UsageTimeRange, agentId?: string): string {
    const filtered = this.filterEntries(range, agentId, Date.now());
    if (format === 'json') {
      return JSON.stringify(filtered, null, 2);
    }
    const header = CSV_COLUMNS.join(',');
    const rows = filtered.map((entry) =>
      CSV_COLUMNS.map((column) => csvCell(entry[column])).join(','),
    );
    return [header, ...rows].join('\n');
  }

  private seedSessionCumulativeCost(entries: UsageLedgerEntry[]): void {
    this.sessionCumulativeCost.clear();
    for (const entry of entries) {
      if (!entry.sessionId) continue;
      if (entry.costEstimated === true) continue;
      if (typeof entry.costAmount !== 'number' || !Number.isFinite(entry.costAmount)) continue;
      this.sessionCumulativeCost.set(
        entry.sessionId,
        (this.sessionCumulativeCost.get(entry.sessionId) ?? 0) + entry.costAmount,
      );
    }
  }

  private resolveCurrency(
    entries: UsageLedgerEntry[],
    quotaConfig?: AgentQuotaConfig,
  ): string {
    const configured = quotaConfig?.pricing?.currency;
    if (configured) return configured;
    const currencies = new Set<string>();
    for (const entry of entries) {
      if (
        typeof entry.costAmount === 'number' &&
        Number.isFinite(entry.costAmount) &&
        typeof entry.costCurrency === 'string' &&
        entry.costCurrency.trim()
      ) {
        currencies.add(entry.costCurrency);
      }
    }
    if (currencies.size === 1) {
      const only = currencies.values().next().value;
      if (only) return only;
    }
    return 'USD';
  }

  private costInCurrency(entry: UsageLedgerEntry, currency: string): number {
    if (typeof entry.costAmount !== 'number' || !Number.isFinite(entry.costAmount)) return 0;
    const entryCurrency = entry.costCurrency ?? currency;
    return entryCurrency === currency ? entry.costAmount : 0;
  }

  private filterEntries(
    range: UsageTimeRange,
    agentId: string | undefined,
    now: number,
  ): UsageLedgerEntry[] {
    const start = rangeStart(range, now);
    return this.entries.filter((entry) => {
      if (agentId && entry.agentId !== agentId) return false;
      if (entry.timestamp > now) return false;
      return start === undefined || entry.timestamp >= start;
    });
  }

  private computeRpm(
    agentId: string | undefined,
    now: number,
    entries: UsageLedgerEntry[],
  ): number {
    const cutoff = now - ROLLING_WINDOW_MS;
    let count = 0;
    const taskIdsFromStarts = new Set<string>();
    for (const [id, starts] of this.recentRequests.entries()) {
      if (agentId && id !== agentId) continue;
      for (const start of starts) {
        if (start.timestamp < cutoff || start.timestamp > now) continue;
        count += 1;
        if (start.taskId) taskIdsFromStarts.add(start.taskId);
      }
    }
    const seenEntryTaskIds = new Set<string>();
    for (const entry of entries) {
      if (agentId && entry.agentId !== agentId) continue;
      if (entry.timestamp < cutoff || entry.timestamp > now) continue;
      if (entry.taskId) {
        if (taskIdsFromStarts.has(entry.taskId) || seenEntryTaskIds.has(entry.taskId)) continue;
        seenEntryTaskIds.add(entry.taskId);
      }
      count += 1;
    }
    return count;
  }

  private computeTpm(
    agentId: string | undefined,
    now: number,
    entries: UsageLedgerEntry[],
  ): number {
    const cutoff = now - ROLLING_WINDOW_MS;
    let tokens = 0;
    for (const entry of entries) {
      if (agentId && entry.agentId !== agentId) continue;
      if (entry.timestamp < cutoff || entry.timestamp > now) continue;
      tokens += entry.totalTokens;
    }
    return tokens;
  }

  private buildDailySeries(
    entries: UsageLedgerEntry[],
    now: number,
  ): DailyUsagePoint[] {
    const series: DailyUsagePoint[] = [];
    const byDate = new Map<string, DailyUsagePoint>();
    const todayStart = startOfLocalDay(now);
    for (let offset = DAILY_SERIES_DAYS - 1; offset >= 0; offset -= 1) {
      const date = new Date(todayStart);
      date.setDate(date.getDate() - offset);
      const point: DailyUsagePoint = {
        date: localDateKey(date.getTime()),
        tasks: 0,
        totalTokens: 0,
        costByCurrency: {},
      };
      series.push(point);
      byDate.set(point.date, point);
    }

    for (const entry of entries) {
      const point = byDate.get(localDateKey(entry.timestamp));
      if (!point) continue;
      point.tasks += 1;
      point.totalTokens += entry.totalTokens;
      if (typeof entry.costAmount === 'number' && Number.isFinite(entry.costAmount)) {
        const currency = entry.costCurrency ?? 'USD';
        point.costByCurrency[currency] = normalizeCost(
          (point.costByCurrency[currency] ?? 0) + entry.costAmount,
        );
      }
    }
    return series;
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.catch(() => undefined).then(operation);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async rewriteLedger(entries: UsageLedgerEntry[]): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const content =
      entries.length > 0 ? `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n` : '';
    const tmpPath = `${this.ledgerPath}.tmp.${process.pid}.${Date.now()}.${Math.random()
      .toString(16)
      .slice(2, 8)}`;
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, this.ledgerPath);
    this.fileEndsWithNewline = true;
  }
}
