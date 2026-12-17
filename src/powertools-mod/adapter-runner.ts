import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  AgentConfig,
  AgentQuotaConfig,
  AgentQuotaStatus,
  ModelGovernancePolicy,
  ModelOption,
  QuotaAlertLevel,
  ReasoningOption,
  TaskMetrics,
  TaskRecord,
  UsageDashboardSummary,
  UsageInfo,
  UsageLedgerEntry,
  UsageTimeRange,
} from '../shared/types.js';
import { APP_VERSION } from '../shared/version.js';
import { AcpAdapter } from '../server/adapters/acp-adapter.js';
import { CliAdapter } from '../server/adapters/cli-adapter.js';
import type { AdapterProbeResult, ExternalAgentAdapter } from '../server/adapters/types.js';
import {
  applyModelGovernance,
  isModelBlockedByGovernance,
  resolveEffectiveAgentGovernance,
} from '../server/config/model-governance.js';
import { type CommandDetectionResult, detectCommand } from '../server/config/presets.js';
import {
  evaluateCompanionPermission,
  resolveEffectiveCompanionPermission,
} from '../server/permissions/policy.js';
import { resolveEffectiveTaskTimeouts } from '../server/tasks/timeouts.js';
import { appendLedgerEntryToFile, UsageLedger } from '../server/usage/ledger.js';
import {
  COMPANION_MAX_DIAGNOSTIC_CHARS,
  COMPANION_MAX_MODELS,
  COMPANION_MAX_THINKING_CHARS,
  type CompanionQuotaPill,
  type CompanionQuotaTone,
  encodeAgentDefaultSlug,
  encodeAgentModelSlug,
  extractWorkspaceRelativePath,
  formatAgentShortLabel,
  formatQuotaAgentLabel,
  isValidCompanionModelSlug,
  isValidCompanionSessionId,
  mapQuotaLevelToTone,
  type NdjsonEvent,
  normalizeCompanionEfforts,
  parseCompanionTargetModel,
  type ProbeModelEntry,
  type ProbeRequest,
  type ProbeResponse,
  type QuotaRequest,
  type QuotaResponse,
  type RunRequest,
  sanitizeCompanionLabel,
  sanitizeQuotaText,
} from './adapter-protocol.js';
import {
  type CachedProbeEntry,
  CompanionSessionStore,
  type LoadedAgentCatalog,
  loadReadOnlyAgentConfigs,
  ProbeCacheStore,
  resolveCompanionModDataDir,
  resolveReadOnlyCommanderDataDir,
  sortAgentsByCompanionPriority,
} from './session-store.js';

export const DEFAULT_PROBE_BUDGET_MS = 8000;
export const DEFAULT_MAX_LIVE_PROBES = 2;
export const THOUGHT_HEARTBEAT_INTERVAL_MS = 10_000;

export interface CompanionRunnerDeps {
  dataDir?: string;
  agentCommanderDataDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  version?: string;
  probeBudgetMs?: number;
  maxLiveProbes?: number;
  loadCatalog?: () => LoadedAgentCatalog;
  detectCommandFn?: (
    command: string,
    fallbackCommands?: string[],
  ) => Promise<CommandDetectionResult>;
  createAdapter?: (config: AgentConfig, dataDir: string) => ExternalAgentAdapter;
  now?: () => number;
  emit?: (event: NdjsonEvent) => void;
  signal?: AbortSignal;
}

function defaultCreateAdapter(config: AgentConfig, dataDir: string): ExternalAgentAdapter {
  if (config.protocol === 'host') {
    throw new Error(
      `Agent "${config.id}" uses protocol "host": host-protocol agents (such as antigravity-subagent) run via Agent Commander MCP host handoffs and cannot be spawned as external Powertools subagent processes.`,
    );
  }
  return config.protocol === 'acp'
    ? new AcpAdapter(config, undefined, dataDir)
    : new CliAdapter(config);
}

function unrefTimerIfPossible(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; name?: unknown };
  return record.code === 'ABORT_ERR' || record.name === 'AbortError';
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toCompanionUsage(u: UsageInfo): {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  contextWindow?: number;
} {
  const used = Math.max(0, Math.floor(Number(u.used) || 0));
  const size = Math.max(0, Math.floor(Number(u.size) || 0));
  const hasSplit =
    u.inputTokens !== undefined ||
    u.outputTokens !== undefined ||
    u.cachedInputTokens !== undefined;
  const inputTokens = hasSplit
    ? Math.max(0, Math.floor(Number(u.inputTokens) || 0))
    : used;
  const outputTokens = hasSplit
    ? Math.max(0, Math.floor(Number(u.outputTokens) || 0))
    : 0;
  const cachedInputTokens = hasSplit
    ? Math.max(0, Math.floor(Number(u.cachedInputTokens) || 0))
    : 0;
  const rawTotalTokens = Number(u.totalTokens);
  const reportedTotalTokens =
    typeof u.totalTokens === 'number' && Number.isFinite(rawTotalTokens) && rawTotalTokens > 0
      ? Math.floor(rawTotalTokens)
      : 0;
  const totalTokens =
    reportedTotalTokens > 0
      ? reportedTotalTokens
      : used > 0
        ? used
        : inputTokens + outputTokens + cachedInputTokens;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
    ...(size >= 1024 ? { contextWindow: size } : {}),
  };
}

function formatQuotaSuffix(quotaStatus?: AgentQuotaStatus): string {
  if (!quotaStatus || quotaStatus.level === 'ok') return '';
  const label = quotaStatus.blocked ? 'Quota Blocked' : 'Quota Warning';
  const detail = sanitizeCompanionLabel(quotaStatus.reasons.join('; ') || quotaStatus.level, 120);
  return sanitizeCompanionLabel(`[${label}: ${detail}]`, 160);
}

export function resolveCommanderDataDirForRunner(
  deps: Pick<
    CompanionRunnerDeps,
    'dataDir' | 'agentCommanderDataDir' | 'loadCatalog' | 'homeDir'
  >,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (typeof deps.agentCommanderDataDir === 'string' && deps.agentCommanderDataDir.trim()) {
    return path.resolve(deps.agentCommanderDataDir);
  }
  if (deps.dataDir && deps.loadCatalog && !deps.homeDir && !env.AGENT_COMMANDER_DATA_DIR) {
    return undefined;
  }
  return resolveReadOnlyCommanderDataDir(env, deps.homeDir);
}

async function loadUsageLedgerIfPresent(
  dataDir: string,
  commanderDataDir?: string,
): Promise<UsageLedger> {
  const ledger = new UsageLedger(dataDir);
  const additionalPaths: string[] = [];
  if (commanderDataDir && path.resolve(commanderDataDir) !== path.resolve(dataDir)) {
    additionalPaths.push(path.join(commanderDataDir, 'usage-ledger.jsonl'));
  }
  await ledger.loadReadOnly(additionalPaths).catch(() => undefined);
  return ledger;
}

type QuotaWindowKey =
  | 'daily_token'
  | 'daily_cost'
  | 'monthly_token'
  | 'monthly_cost'
  | 'rpm'
  | 'tpm';

interface QuotaWindowMeta {
  window: 'daily' | 'monthly' | 'rpm' | 'tpm';
  kind: 'token' | 'cost' | 'rpm' | 'tpm';
  order: number;
  zhSuffix: string;
  enSuffix: string;
}

const QUOTA_WINDOW_META: Record<QuotaWindowKey, QuotaWindowMeta> = {
  daily_token: { window: 'daily', kind: 'token', order: 0, zhSuffix: '日', enSuffix: ' 1d' },
  daily_cost: { window: 'daily', kind: 'cost', order: 1, zhSuffix: '日费', enSuffix: ' 1d$' },
  monthly_token: { window: 'monthly', kind: 'token', order: 2, zhSuffix: '月', enSuffix: ' 1mo' },
  monthly_cost: { window: 'monthly', kind: 'cost', order: 3, zhSuffix: '月费', enSuffix: ' 1mo$' },
  rpm: { window: 'rpm', kind: 'rpm', order: 4, zhSuffix: ' RPM', enSuffix: ' RPM' },
  tpm: { window: 'tpm', kind: 'tpm', order: 5, zhSuffix: ' TPM', enSuffix: ' TPM' },
};

const QUOTA_RAW_ID_SUFFIX: Record<QuotaWindowKey, string> = {
  daily_token: 'daily',
  daily_cost: 'daily-cost',
  monthly_token: 'monthly',
  monthly_cost: 'monthly-cost',
  rpm: 'rpm',
  tpm: 'tpm',
};

const QUOTA_CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  EUR: '€',
};

interface QuotaPillCandidate {
  agentId: string;
  agentRank: number;
  windowKey: QuotaWindowKey;
  windowOrder: number;
  window: 'daily' | 'monthly' | 'rpm' | 'tpm';
  label: string;
  labelEn: string;
  remainingFraction: number;
  usedCredits: number;
  totalCredits: number;
  resetsAt?: number;
  tone: CompanionQuotaTone;
  detail: string;
  rawIdBase: string;
}

function quotaToneRank(tone: CompanionQuotaTone): number {
  if (tone === 'critical') return 0;
  if (tone === 'warning') return 1;
  return 2;
}

function compareQuotaPillCandidates(a: QuotaPillCandidate, b: QuotaPillCandidate): number {
  const toneDiff = quotaToneRank(a.tone) - quotaToneRank(b.tone);
  if (toneDiff !== 0) return toneDiff;
  if (a.remainingFraction !== b.remainingFraction) {
    return a.remainingFraction - b.remainingFraction;
  }
  if (a.windowOrder !== b.windowOrder) return a.windowOrder - b.windowOrder;
  if (a.agentRank !== b.agentRank) return a.agentRank - b.agentRank;
  const idDiff = a.agentId.localeCompare(b.agentId);
  if (idDiff !== 0) return idDiff;
  return a.windowKey.localeCompare(b.windowKey);
}

function hasAnyNumericQuotaLimit(quota: AgentQuotaConfig): boolean {
  return [
    quota.dailyTokenLimit,
    quota.monthlyTokenLimit,
    quota.dailyCostLimit,
    quota.monthlyCostLimit,
    quota.rpmLimit,
    quota.tpmLimit,
  ].some((limit) => typeof limit === 'number' && Number.isFinite(limit));
}

function startOfLocalDayMs(timestamp: number): number {
  const d = new Date(timestamp);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function startOfLocalMonthMs(timestamp: number): number {
  const d = new Date(timestamp);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function nextLocalDayStartUnixSeconds(nowMs: number): number {
  const d = new Date(nowMs);
  return Math.floor(
    new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime() / 1000,
  );
}

function nextLocalMonthStartUnixSeconds(nowMs: number): number {
  const d = new Date(nowMs);
  return Math.floor(
    new Date(d.getFullYear(), d.getMonth() + 1, 1, 0, 0, 0, 0).getTime() / 1000,
  );
}

function formatQuotaNumberValue(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1_000_000) / 1_000_000);
}

function trimFixedDecimal(value: number, digits: number): string {
  return value.toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
}

function formatQuotaCompactTokens(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  if (safe < 1000) {
    return Number.isInteger(safe) ? String(safe) : formatQuotaNumberValue(safe);
  }
  if (safe < 999_950) {
    const kText = trimFixedDecimal(safe / 1_000, 1);
    if (Number(kText) < 1000) return `${kText}K`;
  }
  return `${trimFixedDecimal(safe / 1_000_000, 1)}M`;
}

function formatQuotaCostAmount(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  if (safe === 0) return '0.00';
  if (safe < 0.01) {
    return trimFixedDecimal(safe, 6) || '0';
  }
  return safe.toFixed(2);
}

function formatQuotaCost(value: number, currency: string): string {
  const amount = formatQuotaCostAmount(value);
  const trimmedCurrency = currency.trim();
  const symbol = QUOTA_CURRENCY_SYMBOLS[trimmedCurrency.toUpperCase()];
  if (symbol) return `${symbol}${amount}`;
  return `${trimmedCurrency || 'USD'} ${amount}`;
}

function formatQuotaTtft(ttftMs: number): string {
  if (ttftMs >= 1000) return `TTFT ${(ttftMs / 1000).toFixed(1)}s`;
  return `TTFT ${Math.round(ttftMs)}ms`;
}

function collectWindowAverages(
  entries: UsageLedgerEntry[],
  startMs: number,
  nowMs: number,
): Map<string, { avgOutputTokensPerSec?: number; avgTtftMs?: number }> {
  const speeds = new Map<string, { sum: number; count: number }>();
  const ttfts = new Map<string, { sum: number; count: number }>();
  for (const entry of entries) {
    if (entry.timestamp < startMs || entry.timestamp > nowMs) continue;
    if (
      typeof entry.outputTokensPerSec === 'number' &&
      Number.isFinite(entry.outputTokensPerSec)
    ) {
      const acc = speeds.get(entry.agentId) ?? { sum: 0, count: 0 };
      acc.sum += entry.outputTokensPerSec;
      acc.count += 1;
      speeds.set(entry.agentId, acc);
    }
    if (typeof entry.ttftMs === 'number' && Number.isFinite(entry.ttftMs)) {
      const acc = ttfts.get(entry.agentId) ?? { sum: 0, count: 0 };
      acc.sum += entry.ttftMs;
      acc.count += 1;
      ttfts.set(entry.agentId, acc);
    }
  }
  const result = new Map<string, { avgOutputTokensPerSec?: number; avgTtftMs?: number }>();
  for (const [agentId, acc] of speeds.entries()) {
    result.set(agentId, {
      ...(result.get(agentId) ?? {}),
      avgOutputTokensPerSec: acc.sum / acc.count,
    });
  }
  for (const [agentId, acc] of ttfts.entries()) {
    result.set(agentId, {
      ...(result.get(agentId) ?? {}),
      avgTtftMs: acc.sum / acc.count,
    });
  }
  return result;
}

function makeUniqueQuotaPillId(rawId: string, usedIds: Set<string>): string {
  const base = sanitizeQuotaText(rawId, 48) || 'quota';
  let id = base;
  if (usedIds.has(id)) {
    let suffix = 2;
    for (;;) {
      const tail = `_${suffix}`;
      const prefix = base.slice(0, Math.max(1, 48 - tail.length));
      const candidate = `${prefix}${tail}`;
      if (!usedIds.has(candidate)) {
        id = candidate;
        break;
      }
      suffix += 1;
    }
  }
  usedIds.add(id);
  return id;
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100;
}

async function probeSingleAgentBounded(
  config: AgentConfig,
  dataDir: string,
  createAdapter: (config: AgentConfig, dataDir: string) => ExternalAgentAdapter,
  timeoutMs: number,
): Promise<AdapterProbeResult | undefined> {
  const adapter = createAdapter(config, dataDir);
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const probePromise = adapter.probe(undefined, true, config.defaultModel).catch((error) => ({
    installed: true,
    connected: false,
    models: [] as ModelOption[],
    reasoningOptions: [] as ReasoningOption[],
    error: formatErrorMessage(error),
    probedAt: Date.now(),
  }));

  const timeoutPromise = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      void adapter.dispose().catch(() => undefined);
      resolve(undefined);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  try {
    const result = await Promise.race([probePromise, timeoutPromise]);
    if (timedOut) {
      void probePromise.catch(() => undefined);
      return undefined;
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    await adapter.dispose().catch(() => undefined);
  }
}

function findMatchingModelOption(models: ModelOption[], requested: string): ModelOption | undefined {
  const needle = requested.trim();
  if (!needle) return undefined;
  const exact = models.find((m) => m.value === needle);
  if (exact) return exact;
  const lower = needle.toLowerCase();
  return models.find((m) => m.name.toLowerCase() === lower || m.value.toLowerCase() === lower);
}

function buildProbeEntriesForAgent(
  config: AgentConfig,
  probeData: Pick<
    CachedProbeEntry,
    'models' | 'currentModel' | 'reasoningOptions' | 'currentReasoningEffort' | 'error'
  > | null,
  quotaStatus?: AgentQuotaStatus,
  policy?: ModelGovernancePolicy,
): ProbeModelEntry[] {
  const entries: ProbeModelEntry[] = [];
  const shortLabel = formatAgentShortLabel(config);
  const supportedEfforts = normalizeCompanionEfforts(probeData?.reasoningOptions ?? []);
  const rawDefaultEffort =
    (config.defaultReasoningEffort ?? probeData?.currentReasoningEffort)?.trim().toLowerCase() ??
    '';
  const defaultEffort = supportedEfforts.includes(rawDefaultEffort) ? rawDefaultEffort : '';

  const rawBaseDesc = probeData?.error
    ? sanitizeCompanionLabel(probeData.error, 200)
    : sanitizeCompanionLabel(config.description || config.name, 200);
  const quotaSuffix = formatQuotaSuffix(quotaStatus);
  const baseDesc = quotaSuffix
    ? sanitizeCompanionLabel(
        rawBaseDesc
          ? `${rawBaseDesc.slice(0, Math.max(0, 200 - quotaSuffix.length - 1)).trimEnd()} ${quotaSuffix}`
          : quotaSuffix,
        200,
      )
    : rawBaseDesc;

  entries.push({
    model: encodeAgentDefaultSlug(config.id),
    displayName: sanitizeCompanionLabel(`${shortLabel} (Default)`, 80),
    ...(baseDesc ? { description: baseDesc } : {}),
    ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  });

  const governedModels = applyModelGovernance(
    config.id,
    probeData?.models ?? [],
    policy ?? {},
    { maxDescriptionLen: 200 },
  ).models;

  for (const opt of governedModels) {
    const slug = encodeAgentModelSlug(config.id, opt);
    if (!isValidCompanionModelSlug(slug)) continue;
    const desc = sanitizeCompanionLabel(opt.description || opt.provider || '', 200);
    entries.push({
      model: slug,
      displayName: sanitizeCompanionLabel(`${shortLabel} - ${opt.name}`, 80),
      ...(desc ? { description: desc } : {}),
      ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }

  return entries;
}

export async function runProbeAction(
  _req: ProbeRequest,
  deps: CompanionRunnerDeps = {},
): Promise<ProbeResponse> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const commanderDataDir = resolveCommanderDataDirForRunner(deps, env);
  const now = deps.now ?? (() => Date.now());
  const detectCommandFn = deps.detectCommandFn ?? detectCommand;
  const createAdapter = deps.createAdapter ?? defaultCreateAdapter;
  const probeBudgetMs = Math.max(100, deps.probeBudgetMs ?? DEFAULT_PROBE_BUDGET_MS);
  const maxLiveProbes = Math.max(0, deps.maxLiveProbes ?? DEFAULT_MAX_LIVE_PROBES);

  const catalog = deps.loadCatalog
    ? deps.loadCatalog()
    : loadReadOnlyAgentConfigs({
        env,
        homeDir,
        agentCommanderDataDir: deps.agentCommanderDataDir,
      });
  const usageLedger = await loadUsageLedgerIfPresent(dataDir, commanderDataDir);

  const enabledAgents = catalog.agents.filter((a) => a.enabled && a.protocol !== 'host');
  const detections = await Promise.all(
    enabledAgents.map(async (config) => ({
      config,
      detection: await detectCommandFn(config.command, config.fallbackCommands).catch(
        (): CommandDetectionResult => ({ installed: false }),
      ),
    })),
  );

  const installedItems = detections.filter((item) => item.detection.installed);
  if (installedItems.length === 0) {
    return {
      available: false,
      error:
        'No supported ACP/CLI agents found on PATH (dsh, qoder-desktop, qodercli, claude, codex, gemini, codebuddy, qwen, kimi, cursor-agent/agent, copilot, opencode).',
    };
  }

  const probeCache = new ProbeCacheStore(dataDir);
  const cachedMap = await probeCache.getAllFresh(now());
  const resolvedProbeById = new Map<string, CachedProbeEntry>();
  let rawCache: Map<string, CachedProbeEntry> | undefined;
  const loadRawCache = async (): Promise<Map<string, CachedProbeEntry>> => {
    if (!rawCache) {
      rawCache = await probeCache.getAllRaw().catch(() => new Map<string, CachedProbeEntry>());
    }
    return rawCache;
  };

  const uncachedAcpTargets: Array<{ config: AgentConfig; resolvedExecutable?: string }> = [];
  for (const { config, detection } of installedItems) {
    const cached = cachedMap.get(config.id);
    if (cached) {
      resolvedProbeById.set(config.id, cached);
      continue;
    }
    if (config.protocol === 'acp' && uncachedAcpTargets.length < maxLiveProbes) {
      uncachedAcpTargets.push({ config, resolvedExecutable: detection.resolvedExecutable });
    }
  }

  if (uncachedAcpTargets.length > 0) {
    const liveEntries: CachedProbeEntry[] = [];
    await Promise.all(
      uncachedAcpTargets.map(async ({ config, resolvedExecutable }) => {
        const live = await probeSingleAgentBounded(config, dataDir, createAdapter, probeBudgetMs);
        if (!live) {
          const staleFallback = (await loadRawCache()).get(config.id);
          if (
            staleFallback &&
            Array.isArray(staleFallback.models) &&
            staleFallback.models.length > 0 &&
            !staleFallback.error
          ) {
            resolvedProbeById.set(config.id, staleFallback);
          }
          return;
        }
        const entry: CachedProbeEntry = {
          agentId: config.id,
          installed: live.installed,
          resolvedExecutable: live.resolvedExecutable ?? resolvedExecutable,
          models: live.models,
          currentModel: live.currentModel,
          reasoningOptions: live.reasoningOptions,
          currentReasoningEffort: live.currentReasoningEffort,
          ...(live.error ? { error: live.error } : {}),
          probedAt: now(),
        };
        resolvedProbeById.set(config.id, entry);
        liveEntries.push(entry);
      }),
    );

    if (liveEntries.length > 0) {
      await probeCache.setMany(liveEntries).catch(() => undefined);
    }
  }

  const models: ProbeModelEntry[] = [];
  const seenSlugs = new Set<string>();
  for (const { config } of installedItems) {
    const quotaConfig = catalog.quotas?.[config.id];
    const quotaStatus = quotaConfig
      ? usageLedger.evaluateAgentQuota(config.id, quotaConfig, now())
      : undefined;
    const governancePolicy = resolveEffectiveAgentGovernance(config.id, {
      settingsGlobal: catalog.modelGovernance,
      agentConfig: config.modelGovernance,
      external: catalog.externalModelGovernance,
    });
    const entries = buildProbeEntriesForAgent(
      config,
      resolvedProbeById.get(config.id) ?? null,
      quotaStatus,
      governancePolicy,
    );
    for (const entry of entries) {
      if (models.length >= COMPANION_MAX_MODELS) break;
      if (seenSlugs.has(entry.model)) continue;
      seenSlugs.add(entry.model);
      models.push(entry);
    }
    if (models.length >= COMPANION_MAX_MODELS) break;
  }

  const preferredAgent =
    installedItems.find((item) => item.config.id === catalog.defaultAgentId)?.config ??
    installedItems[0]!.config;

  return {
    available: true,
    version: sanitizeCompanionLabel(deps.version ?? APP_VERSION, 48),
    defaultModel: encodeAgentDefaultSlug(preferredAgent.id),
    models,
  };
}

export async function runWarmupAction(deps: CompanionRunnerDeps = {}): Promise<{
  probedAgents: Array<{ agentId: string; modelsCount: number; error?: string }>;
}> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const now = deps.now ?? (() => Date.now());
  const detectCommandFn = deps.detectCommandFn ?? detectCommand;
  const createAdapter = deps.createAdapter ?? defaultCreateAdapter;
  const probeBudgetMs = Math.max(1000, deps.probeBudgetMs ?? 12_000);

  const catalog = deps.loadCatalog
    ? deps.loadCatalog()
    : loadReadOnlyAgentConfigs({
        env,
        homeDir,
        agentCommanderDataDir: deps.agentCommanderDataDir,
      });

  const enabledAcp = catalog.agents.filter((a) => a.enabled && a.protocol === 'acp');
  const probeCache = new ProbeCacheStore(dataDir);
  const cachedToSave: CachedProbeEntry[] = [];
  const summary: Array<{ agentId: string; modelsCount: number; error?: string }> = [];

  for (const config of enabledAcp) {
    const det = await detectCommandFn(config.command, config.fallbackCommands).catch(
      (): CommandDetectionResult => ({ installed: false }),
    );
    if (!det.installed) continue;

    const live = await probeSingleAgentBounded(config, dataDir, createAdapter, probeBudgetMs);
    if (!live) {
      summary.push({ agentId: config.id, modelsCount: 0, error: 'probe timed out' });
      continue;
    }

    const entry: CachedProbeEntry = {
      agentId: config.id,
      installed: live.installed,
      resolvedExecutable: live.resolvedExecutable,
      models: live.models,
      currentModel: live.currentModel,
      reasoningOptions: live.reasoningOptions,
      currentReasoningEffort: live.currentReasoningEffort,
      ...(live.error ? { error: live.error } : {}),
      probedAt: now(),
    };
    cachedToSave.push(entry);
    summary.push({
      agentId: config.id,
      modelsCount: live.models.length,
      ...(live.error ? { error: live.error } : {}),
    });
  }

  if (cachedToSave.length > 0) {
    await probeCache.setMany(cachedToSave);
  }
  return { probedAgents: summary };
}

export async function runExecAction(
  req: RunRequest,
  deps: CompanionRunnerDeps = {},
): Promise<{ ok: boolean; exitCode: number }> {
  const emit = deps.emit ?? ((event: NdjsonEvent) => process.stdout.write(`${JSON.stringify(event)}\n`));
  const fail = (code: string, message: string): { ok: false; exitCode: number } => {
    emit({
      type: 'error',
      code,
      message: sanitizeCompanionLabel(message, COMPANION_MAX_DIAGNOSTIC_CHARS) || 'Companion adapter failed',
    });
    return { ok: false, exitCode: 1 };
  };

  const promptText = typeof req.prompt === 'string' ? req.prompt.trim() : '';
  if (!promptText) {
    return fail('prompt-required', 'Prompt must be a non-empty string');
  }

  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const commanderDataDir = resolveCommanderDataDirForRunner(deps, env);
  const now = deps.now ?? (() => Date.now());
  const detectCommandFn = deps.detectCommandFn ?? detectCommand;
  const createAdapter = deps.createAdapter ?? defaultCreateAdapter;

  const cwd = path.resolve(typeof req.cwd === 'string' && req.cwd.trim() ? req.cwd.trim() : process.cwd());
  const ephemeral = req.ephemeral === true;

  const catalog = deps.loadCatalog
    ? deps.loadCatalog()
    : loadReadOnlyAgentConfigs({
        env,
        homeDir,
        agentCommanderDataDir: deps.agentCommanderDataDir,
      });
  const permission = resolveEffectiveCompanionPermission(req.permission, {
    defaultPermission: catalog.defaultPermission,
    enforceSettingsPermission: catalog.enforceSettingsPermission === true,
  });
  const usageLedger = await loadUsageLedgerIfPresent(dataDir, commanderDataDir);

  const sessionStore = new CompanionSessionStore(dataDir);
  const probeCache = new ProbeCacheStore(dataDir);
  const knownAgentIds = catalog.agents.map((a) => a.id);
  const enabledAgents = catalog.agents.filter((a) => a.enabled);
  const fallbackAgentId = enabledAgents.some((a) => a.id === catalog.defaultAgentId)
    ? catalog.defaultAgentId
    : (enabledAgents[0]?.id ?? 'dsh');

  const requestedSessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  let rawSessionId: string | undefined;
  let publicSessionId = '';
  let targetConfig: AgentConfig | undefined;
  let requestedModel: string | undefined;

  if (requestedSessionId) {
    if (!isValidCompanionSessionId(requestedSessionId)) {
      return fail('invalid-session-id', `Invalid companion sessionId: ${requestedSessionId}`);
    }
    const saved = await sessionStore.get(requestedSessionId);
    if (!saved) {
      return fail('invalid-session-id', `Companion session not found or expired: ${requestedSessionId}`);
    }
    targetConfig = catalog.agents.find((a) => a.id === saved.agentId);
    if (!targetConfig || !targetConfig.enabled) {
      return fail('agent-unavailable', `Agent "${saved.agentId}" is disabled or missing`);
    }
    rawSessionId = saved.rawSessionId;
    publicSessionId = saved.sessionId;
    if (typeof req.model === 'string' && req.model.trim()) {
      const parsed = parseCompanionTargetModel(req.model, knownAgentIds, saved.agentId);
      if (parsed.agentId === saved.agentId && parsed.model) {
        requestedModel = parsed.model;
      }
    }
  } else {
    const parsed = parseCompanionTargetModel(req.model, knownAgentIds, fallbackAgentId);
    targetConfig = catalog.agents.find((a) => a.id === parsed.agentId);
    if (!targetConfig) {
      return fail('unknown-agent', `Unknown agent target: ${parsed.agentId}`);
    }
    if (!targetConfig.enabled) {
      return fail('agent-disabled', `Agent "${targetConfig.id}" is disabled in Agent Commander settings`);
    }
    requestedModel = parsed.model;
    publicSessionId = ephemeral ? '' : CompanionSessionStore.generateSessionId();
  }

  if (targetConfig.protocol === 'host') {
    return fail(
      'unsupported-protocol',
      `Agent "${targetConfig.id}" uses protocol "host": host-protocol agents run via Agent Commander MCP host handoffs rather than the Powertools external adapter.`,
    );
  }

  const effectivePolicy = resolveEffectiveAgentGovernance(targetConfig.id, {
    settingsGlobal: catalog.modelGovernance,
    agentConfig: targetConfig.modelGovernance,
    external: catalog.externalModelGovernance,
  });
  const effectiveRequestedModel = requestedModel ?? targetConfig.defaultModel;
  if (effectivePolicy.blockedModels?.length && effectiveRequestedModel) {
    const rawProbeEntries = await probeCache
      .getAllRaw()
      .catch(() => new Map<string, CachedProbeEntry>());
    const cachedProbe = rawProbeEntries.get(targetConfig.id);
    const governanceCheck = isModelBlockedByGovernance(
      targetConfig.id,
      effectiveRequestedModel,
      effectivePolicy,
      cachedProbe?.models,
    );
    if (governanceCheck.blocked) {
      return fail(
        'model-blocked',
        `Model "${effectiveRequestedModel}" is blocked by local model governance for agent "${targetConfig.id}" (matched "${governanceCheck.matchedPattern}").`,
      );
    }
  }

  const detection = await detectCommandFn(
    targetConfig.command,
    targetConfig.fallbackCommands,
  ).catch(
    (): CommandDetectionResult => ({ installed: false }),
  );
  if (!detection.installed) {
    return fail(
      'agent-not-installed',
      `External agent "${targetConfig.name}" (${targetConfig.command}) is not installed on PATH`,
    );
  }
  const ledgerAgent: AgentConfig = targetConfig;
  const quotaConfig = catalog.quotas?.[ledgerAgent.id];
  const startedAt = now();
  const quotaStatus = usageLedger.evaluateAgentQuota(ledgerAgent.id, quotaConfig, startedAt);
  if (quotaStatus.blocked) {
    return fail(
      'quota-exceeded',
      `Quota exceeded for agent "${ledgerAgent.id}" (enforcement=block): ${quotaStatus.reasons.join('; ')}`,
    );
  }
  const runTaskId = `tsk_${randomBytes(4).toString('hex')}`;
  if (!ephemeral) {
    usageLedger.recordRequestStart(ledgerAgent.id, startedAt, runTaskId);
  }

  const isFirstTurn = !requestedSessionId;
  const systemPrompt = typeof req.systemPrompt === 'string' ? req.systemPrompt.trim() : '';
  const effectivePrompt =
    isFirstTurn && systemPrompt ? `${systemPrompt}\n\n${req.prompt}` : String(req.prompt);

  if (deps.signal?.aborted) {
    return fail('ABORT_ERR', 'Operation aborted before start');
  }

  const adapter = createAdapter(targetConfig, dataDir);
  let activeRawSessionId = rawSessionId ?? '';
  let activeModelSlug =
    requestedModel && isValidCompanionModelSlug(`${targetConfig.id}/${requestedModel}`)
      ? `${targetConfig.id}/${requestedModel}`
      : encodeAgentDefaultSlug(targetConfig.id);
  let initEmitted = false;
  let thoughtBuffer = '';
  let lastThoughtHeartbeatAt = 0;
  let pendingSessionSave: Promise<void> = Promise.resolve();
  const tools = new Map<string, { name: string; path: string }>();
  const deniedPermissions: Array<{
    toolCallId: string;
    toolName: string;
    summary: string;
    reason: string;
    riskLevel: 'low' | 'medium' | 'high';
  }> = [];
  const endedToolCalls = new Set<string>();
  let lastUsage:
    | {
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens: number;
        totalTokens: number;
      }
    | undefined;
  let firstTokenAt: number | undefined;
  let lastStreamAt: number | undefined;
  let outputChars = 0;
  let latestRawUsage: UsageInfo | undefined;
  let ledgerRecorded = false;

  const queueSessionSave = (rawSid: string) => {
    if (ephemeral || !publicSessionId || !rawSid || !targetConfig) return;
    const recordSnapshot = {
      sessionId: publicSessionId,
      agentId: targetConfig.id,
      rawSessionId: rawSid,
      model: activeModelSlug,
      cwd,
      updatedAt: now(),
    };
    pendingSessionSave = pendingSessionSave
      .then(() => sessionStore.save(recordSnapshot, { ephemeral: false }))
      .catch(() => undefined);
  };

  const ensureInit = () => {
    if (initEmitted) return;
    initEmitted = true;
    emit({
      type: 'init',
      ...(!ephemeral && publicSessionId ? { sessionId: publicSessionId } : {}),
      model: activeModelSlug,
    });
  };

  const flushThoughts = () => {
    if (!thoughtBuffer.trim()) {
      thoughtBuffer = '';
      return;
    }
    const clean = thoughtBuffer.trim().slice(0, COMPANION_MAX_THINKING_CHARS);
    thoughtBuffer = '';
    emit({ type: 'thinking', text: clean });
  };

  const formatPermissionDeniedOutput = (denied: {
    reason: string;
    summary: string;
  }): string =>
    sanitizeCompanionLabel(
      `[Permission denied (${permission})] ${denied.reason} (${denied.summary})`,
      COMPANION_MAX_DIAGNOSTIC_CHARS,
    );

  const buildPermissionDeniedMessage = (): string => {
    const details = deniedPermissions
      .map((denied) => `${denied.reason} (${denied.summary})`)
      .join('; ');
    const hasHighRisk = deniedPermissions.some((denied) => denied.riskLevel === 'high');
    const hint =
      (permission === 'read-only' || permission === 'workspace-write') && !hasHighRisk
        ? ' 如果确实需要执行终端命令或写入文件，请将权限切换到 workspace-exec 或 full-access。'
        : '';
    return `Permission denied under ${permission} tier: ${details}.${hint}`;
  };

  const updateActiveModelFromOptions = (models?: ModelOption[], currentModel?: string) => {
    if (!targetConfig || !currentModel) return;
    const matched = models ? findMatchingModelOption(models, currentModel) : undefined;
    const slug = matched
      ? encodeAgentModelSlug(targetConfig.id, matched)
      : encodeAgentModelSlug(targetConfig.id, { value: currentModel, name: currentModel });
    if (isValidCompanionModelSlug(slug)) {
      activeModelSlug = slug;
    }
  };

  const trackStream = (chunk: string) => {
    if (!chunk) return;
    const chunkAt = now();
    if (firstTokenAt === undefined) {
      firstTokenAt = chunkAt;
    }
    lastStreamAt = chunkAt;
    outputChars += chunk.length;
  };

  const buildTaskMetrics = (finishedAt: number, apiDurationMs?: number): TaskMetrics => {
    const durationMs = Math.max(0, finishedAt - startedAt);
    const ttftMs =
      firstTokenAt !== undefined ? Math.max(0, firstTokenAt - startedAt) : undefined;
    const streamDurationMs =
      firstTokenAt !== undefined && lastStreamAt !== undefined
        ? Math.max(0, lastStreamAt - firstTokenAt)
        : undefined;
    const speedMs =
      streamDurationMs !== undefined && streamDurationMs >= 100
        ? streamDurationMs
        : Math.max(1, durationMs);
    const outputTokens = latestRawUsage?.outputTokens ?? 0;
    const outputTokensPerSec =
      outputTokens > 0 ? roundMetric(outputTokens / (speedMs / 1000)) : undefined;
    const charsPerSec =
      outputChars > 0 ? roundMetric(outputChars / (speedMs / 1000)) : undefined;
    return {
      startedAt,
      ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      durationMs,
      approvalWaitMs: 0,
      activeDurationMs: durationMs,
      ...(streamDurationMs !== undefined ? { streamDurationMs } : {}),
      outputChars,
      ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
      ...(charsPerSec !== undefined ? { charsPerSec } : {}),
      ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
    };
  };

  const recordLedgerOutcome = async (
    status: TaskRecord['status'],
    finishedAt: number,
    outputText: string,
    apiDurationMs?: number,
  ): Promise<void> => {
    if (ephemeral || ledgerRecorded) return;
    ledgerRecorded = true;
    const sessionId = publicSessionId || activeRawSessionId;
    const taskRecord: TaskRecord = {
      taskId: runTaskId,
      ...(sessionId ? { sessionId } : {}),
      agentId: ledgerAgent.id,
      agentName: ledgerAgent.name,
      model: activeModelSlug,
      permission: permission as TaskRecord['permission'],
      prompt: promptText,
      requestedCwd: cwd,
      effectiveCwd: cwd,
      isolation: 'none',
      status,
      outputText,
      toolActivities: [],
      pendingApprovals: [],
      ...(latestRawUsage ? { usage: latestRawUsage } : {}),
      metrics: buildTaskMetrics(finishedAt, apiDurationMs),
      createdAt: startedAt,
      updatedAt: finishedAt,
      completedAt: finishedAt,
    };
    const recordedEntry = await usageLedger
      .recordTask(taskRecord, quotaConfig, ledgerAgent.protocol)
      .catch(() => undefined);
    if (
      recordedEntry &&
      commanderDataDir &&
      path.resolve(commanderDataDir) !== path.resolve(dataDir) &&
      existsSync(commanderDataDir)
    ) {
      await appendLedgerEntryToFile(
        path.join(commanderDataDir, 'usage-ledger.jsonl'),
        recordedEntry,
      ).catch(() => undefined);
    }
  };

  const onAbort = () => {
    if (activeRawSessionId) {
      void adapter.cancel(activeRawSessionId).catch(() => undefined);
    }
    void adapter.dispose().catch(() => undefined);
  };
  deps.signal?.addEventListener('abort', onAbort, { once: true });

  const { timeoutMs: effectiveTimeoutMs, idleTimeoutMs: effectiveIdleTimeoutMs } =
    resolveEffectiveTaskTimeouts({
      agentId: targetConfig.id,
      requestedTimeoutMs:
        typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs)
          ? req.timeoutMs
          : undefined,
      requestedIdleTimeoutMs:
        typeof req.idleTimeoutMs === 'number' && Number.isFinite(req.idleTimeoutMs)
          ? req.idleTimeoutMs
          : undefined,
      scheduling: catalog.scheduling,
    });

  let timeoutReason: string | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout: ((err: Error) => void) | undefined;

  const clearTimers = () => {
    if (totalTimer !== undefined) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const triggerTimeout = (reason: string) => {
    if (timeoutReason) return;
    timeoutReason = reason;
    clearTimers();
    if (activeRawSessionId) {
      void adapter.cancel(activeRawSessionId).catch(() => undefined);
    }
    void adapter.dispose().catch(() => undefined);
    const err = new Error(reason);
    err.name = 'TimeoutError';
    rejectTimeout?.(err);
  };

  const resetIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (!effectiveIdleTimeoutMs || effectiveIdleTimeoutMs <= 0 || timeoutReason) {
      return;
    }
    idleTimer = setTimeout(() => {
      triggerTimeout(
        `Task timed out after ${effectiveIdleTimeoutMs}ms of inactivity (idle watchdog)`,
      );
    }, effectiveIdleTimeoutMs);
    unrefTimerIfPossible(idleTimer);
  };

  const hasInnerTimeout =
    (effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0) ||
    (effectiveIdleTimeoutMs !== undefined && effectiveIdleTimeoutMs > 0);
  const timeoutPromise = hasInnerTimeout
    ? new Promise<never>((_resolve, reject) => {
        rejectTimeout = reject;
      })
    : undefined;
  if (effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0) {
    totalTimer = setTimeout(() => {
      triggerTimeout(`Task timed out after ${effectiveTimeoutMs}ms`);
    }, effectiveTimeoutMs);
    unrefTimerIfPossible(totalTimer);
  }
  resetIdleTimer();

  try {
    const effectiveModel = requestedModel ?? targetConfig.defaultModel;
    const explicitReasoning =
      typeof req.reasoningEffort === 'string' && req.reasoningEffort.trim()
        ? req.reasoningEffort.trim()
        : undefined;
    const effectiveReasoningEffort =
      explicitReasoning ??
      (!requestedModel || requestedModel === targetConfig.defaultModel
        ? targetConfig.defaultReasoningEffort
        : undefined);
    const turnPromise = adapter.runTurn(
      {
        cwd,
        prompt: effectivePrompt,
        sessionId: rawSessionId,
        model: effectiveModel,
        reasoningEffort: effectiveReasoningEffort,
        permission,
      },
      {
        onSessionCreated: (sid) => {
          resetIdleTimer();
          activeRawSessionId = sid;
          ensureInit();
          queueSessionSave(sid);
          lastThoughtHeartbeatAt = now();
          emit({ type: 'phase', phase: 'thinking' });
        },
        onConfigOptions: (models, currentModel) => {
          resetIdleTimer();
          const prevModel = activeModelSlug;
          updateActiveModelFromOptions(models, currentModel);
          if (activeRawSessionId && activeModelSlug !== prevModel) {
            queueSessionSave(activeRawSessionId);
          }
        },
        onThought: (chunk) => {
          if (typeof chunk !== 'string' || !chunk) return;
          resetIdleTimer();
          trackStream(chunk);
          if (thoughtBuffer.length < COMPANION_MAX_THINKING_CHARS) {
            thoughtBuffer += chunk.slice(0, COMPANION_MAX_THINKING_CHARS - thoughtBuffer.length);
          }
          const ts = now();
          if (ts - lastThoughtHeartbeatAt >= THOUGHT_HEARTBEAT_INTERVAL_MS) {
            lastThoughtHeartbeatAt = ts;
            ensureInit();
            emit({ type: 'phase', phase: 'thinking' });
          }
        },
        onToolCall: (activity) => {
          resetIdleTimer();
          ensureInit();
          flushThoughts();
          lastThoughtHeartbeatAt = now();
          const toolName =
            sanitizeCompanionLabel(activity.title || activity.kind || 'tool', 64) || 'tool';
          const relPath = extractWorkspaceRelativePath(cwd, activity.rawInput);
          tools.set(activity.callId, { name: toolName, path: relPath });
          emit({
            type: 'tool_start',
            id: activity.callId,
            name: toolName,
            ...(relPath ? { path: relPath } : {}),
          });
        },
        onToolResult: (callId, status, outputPreview) => {
          resetIdleTimer();
          endedToolCalls.add(callId);
          const prev = tools.get(callId);
          const denied = deniedPermissions.find((entry) => entry.toolCallId === callId);
          const rawPreview = typeof outputPreview === 'string' ? outputPreview : '';
          const output = rawPreview.trim()
            ? rawPreview.slice(0, COMPANION_MAX_DIAGNOSTIC_CHARS)
            : denied
              ? formatPermissionDeniedOutput(denied)
              : '';
          emit({
            type: 'tool_end',
            id: callId,
            ok: status === 'completed',
            ...(prev?.path ? { path: prev.path } : {}),
            ...(output ? { output } : {}),
          });
        },
        onImage: () => {
          resetIdleTimer();
        },
        onText: (chunk) => {
          if (typeof chunk !== 'string' || !chunk) return;
          resetIdleTimer();
          trackStream(chunk);
          ensureInit();
          flushThoughts();
          lastThoughtHeartbeatAt = now();
          emit({ type: 'delta', text: chunk });
        },
        onUsage: (u) => {
          resetIdleTimer();
          latestRawUsage = u;
          const formatted = toCompanionUsage(u);
          const { contextWindow, ...counts } = formatted;
          lastUsage = counts;
          emit({
            type: 'usage',
            ...counts,
            ...(contextWindow ? { contextWindow } : {}),
          });
        },
        onPermissionRequest: async (permReq) => {
          resetIdleTimer();
          const evaluation = evaluateCompanionPermission({
            tier: permission,
            workspaceRoot: cwd,
            toolName: permReq.toolName,
            toolKind: permReq.kind,
            rawInput: permReq.rawInput,
          });
          if (evaluation.action === 'allow') {
            return 'allow';
          }
          deniedPermissions.push({
            toolCallId: permReq.toolCallId,
            toolName: permReq.toolName,
            summary: evaluation.summary,
            reason: evaluation.reason,
            riskLevel: evaluation.riskLevel,
          });
          return 'deny';
        },
      },
    );
    if (timeoutPromise) {
      void turnPromise.catch(() => undefined);
    }
    const result = timeoutPromise
      ? await Promise.race([turnPromise, timeoutPromise])
      : await turnPromise;
    clearTimers();

    if (deps.signal?.aborted) {
      if (result.usage) {
        latestRawUsage = result.usage;
      }
      await recordLedgerOutcome('cancelled', now(), result.outputText, result.apiDurationMs);
      return fail('ABORT_ERR', 'Operation aborted');
    }

    if (result.usage) {
      latestRawUsage = result.usage;
    }

    if (
      deniedPermissions.length > 0 &&
      (!result.outputText.trim() ||
        result.stopReason === 'refusal' ||
        result.stopReason === 'cancelled')
    ) {
      for (const denied of deniedPermissions) {
        if (!tools.has(denied.toolCallId) || endedToolCalls.has(denied.toolCallId)) {
          continue;
        }
        endedToolCalls.add(denied.toolCallId);
        const prev = tools.get(denied.toolCallId);
        emit({
          type: 'tool_end',
          id: denied.toolCallId,
          ok: false,
          ...(prev?.path ? { path: prev.path } : {}),
          output: formatPermissionDeniedOutput(denied),
        });
      }
      flushThoughts();
      const finishedAt = now();
      await recordLedgerOutcome('failed', finishedAt, '', result.apiDurationMs);
      return fail('permission-denied', buildPermissionDeniedMessage());
    }

    ensureInit();
    flushThoughts();
    updateActiveModelFromOptions(result.models, result.currentModel);

    if (result.usage) {
      const { contextWindow: _cw, ...counts } = toCompanionUsage(result.usage);
      lastUsage = counts;
    }
    const finishedAt = now();

    const finalRawSessionId = result.sessionId || activeRawSessionId;
    if (!ephemeral && publicSessionId && finalRawSessionId) {
      queueSessionSave(finalRawSessionId);
      await pendingSessionSave;

      if (result.models && result.models.length > 0) {
        await probeCache
          .setMany([
            {
              agentId: targetConfig.id,
              installed: true,
              models: result.models,
              currentModel: result.currentModel,
              reasoningOptions: result.reasoningOptions ?? [],
              currentReasoningEffort: result.currentReasoningEffort,
              probedAt: now(),
            },
          ])
          .catch(() => undefined);
      }
    }

    await recordLedgerOutcome('completed', finishedAt, result.outputText, result.apiDurationMs);

    emit({
      type: 'done',
      text: result.outputText,
      model: activeModelSlug,
      ...(!ephemeral && publicSessionId ? { sessionId: publicSessionId } : {}),
      ...(lastUsage ? { usage: lastUsage } : {}),
    });

    return { ok: true, exitCode: 0 };
  } catch (error) {
    clearTimers();
    const finishedAt = now();
    if (timeoutReason) {
      await recordLedgerOutcome('failed', finishedAt, '');
      return fail('timeout', timeoutReason);
    }
    if (isAbortError(error, deps.signal)) {
      await recordLedgerOutcome('cancelled', finishedAt, '');
      return fail('ABORT_ERR', 'Companion adapter execution aborted');
    }
    const msg = formatErrorMessage(error);
    await recordLedgerOutcome('failed', finishedAt, '');
    if (/does not support session\/resume/i.test(msg)) {
      return fail('resume-unsupported', msg);
    }
    return fail('agent-execution-failed', msg);
  } finally {
    clearTimers();
    deps.signal?.removeEventListener('abort', onAbort);
    await pendingSessionSave.catch(() => undefined);
    await adapter.dispose().catch(() => undefined);
  }
}

export async function runStatsAction(
  options?: { range?: UsageTimeRange; agentId?: string },
  deps: CompanionRunnerDeps = {},
): Promise<UsageDashboardSummary> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const commanderDataDir = resolveCommanderDataDirForRunner(deps, env);
  const now = deps.now ?? (() => Date.now());
  const catalog = deps.loadCatalog
    ? deps.loadCatalog()
    : loadReadOnlyAgentConfigs({
        env,
        homeDir,
        agentCommanderDataDir: deps.agentCommanderDataDir,
      });
  const usageLedger = await loadUsageLedgerIfPresent(dataDir, commanderDataDir);
  const range = options?.range ?? 'today';
  const agentId = options?.agentId?.trim() || undefined;
  return usageLedger.getSummary({
    range,
    agents: catalog.agents.map((agent) => ({ id: agent.id, name: agent.name })),
    ...(catalog.quotas ? { quotas: catalog.quotas } : {}),
    ...(agentId ? { agentId } : {}),
    now: now(),
  });
}

export async function runExportAction(
  options?: { format?: 'json' | 'csv'; range?: UsageTimeRange; agentId?: string },
  deps: CompanionRunnerDeps = {},
): Promise<string> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const usageLedger = await loadUsageLedgerIfPresent(dataDir);
  const format = options?.format === 'csv' ? 'csv' : 'json';
  const range = options?.range ?? 'today';
  const agentId = options?.agentId?.trim() || undefined;
  return usageLedger.exportRecords(format, range, agentId);
}

export async function runResetUsageAction(
  options?: { agentId?: string; beforeTimestamp?: number },
  deps: CompanionRunnerDeps = {},
): Promise<{ removed: number; remaining: number }> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const usageLedger = new UsageLedger(dataDir);
  if (!existsSync(usageLedger.ledgerPath)) {
    return { removed: 0, remaining: 0 };
  }
  await usageLedger.load().catch(() => undefined);
  const agentId = options?.agentId?.trim() || undefined;
  return usageLedger.reset({
    ...(agentId ? { agentId } : {}),
    ...(options?.beforeTimestamp !== undefined && Number.isFinite(options.beforeTimestamp)
      ? { beforeTimestamp: options.beforeTimestamp }
      : {}),
  });
}

export async function runQuotaAction(
  _req: QuotaRequest = {},
  deps: CompanionRunnerDeps = {},
): Promise<QuotaResponse> {
  try {
    const env = deps.env ?? process.env;
    const homeDir = deps.homeDir;
    const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
    const commanderDataDir = resolveCommanderDataDirForRunner(deps, env);
    const now = deps.now ?? (() => Date.now());
    const nowMs = now();

    const catalog = deps.loadCatalog
      ? deps.loadCatalog()
      : loadReadOnlyAgentConfigs({
          env,
          homeDir,
          ...(commanderDataDir ? { agentCommanderDataDir: commanderDataDir } : {}),
        });
    const quotas = catalog.quotas ?? {};
    const configuredQuotaEntries = Object.entries(quotas).filter(
      ([, quotaConfig]) => quotaConfig && hasAnyNumericQuotaLimit(quotaConfig),
    );
    if (configuredQuotaEntries.length === 0) {
      return { available: false };
    }

    const usageLedger = await loadUsageLedgerIfPresent(dataDir, commanderDataDir);
    const ledgerEntries = usageLedger.getEntries();
    const todayMetricsByAgent = collectWindowAverages(
      ledgerEntries,
      startOfLocalDayMs(nowMs),
      nowMs,
    );
    const monthMetricsByAgent = collectWindowAverages(
      ledgerEntries,
      startOfLocalMonthMs(nowMs),
      nowMs,
    );
    const agentById = new Map(catalog.agents.map((agent) => [agent.id, agent]));
    const sortedCatalogAgents = sortAgentsByCompanionPriority(catalog.agents);
    const agentRank = new Map<string, number>();
    for (const [index, agent] of sortedCatalogAgents.entries()) {
      if (!agentRank.has(agent.id)) agentRank.set(agent.id, index);
    }

    const candidatesByAgent = new Map<string, QuotaPillCandidate[]>();
    for (const [agentId, quota] of configuredQuotaEntries) {
      const status = usageLedger.evaluateAgentQuota(agentId, quota, nowMs);
      const agent = agentById.get(agentId);
      const baseLabel = formatQuotaAgentLabel(agent ?? { id: agentId, name: agentId });
      const todayMetrics = todayMetricsByAgent.get(agentId);
      const monthMetrics = monthMetricsByAgent.get(agentId);
      const limits: Array<{ key: QuotaWindowKey; limit: number | undefined; used: number }> = [
        { key: 'daily_token', limit: quota.dailyTokenLimit, used: status.todayTokens },
        { key: 'daily_cost', limit: quota.dailyCostLimit, used: status.todayCost },
        { key: 'monthly_token', limit: quota.monthlyTokenLimit, used: status.monthTokens },
        { key: 'monthly_cost', limit: quota.monthlyCostLimit, used: status.monthCost },
        { key: 'rpm', limit: quota.rpmLimit, used: status.rpm },
        { key: 'tpm', limit: quota.tpmLimit, used: status.tpm },
      ];
      const agentCandidates: QuotaPillCandidate[] = [];
      for (const { key, limit, used } of limits) {
        if (typeof limit !== 'number' || !Number.isFinite(limit)) continue;
        const meta = QUOTA_WINDOW_META[key];
        const usedCredits =
          typeof used === 'number' && Number.isFinite(used) && used > 0 ? used : 0;
        const totalCredits = limit > 0 ? limit : 0;
        const pct =
          limit <= 0
            ? usedCredits > 0
              ? 100
              : 0
            : (usedCredits / limit) * 100;
        const rawRemaining =
          limit <= 0 ? (usedCredits > 0 ? 0 : 1) : 1 - usedCredits / limit;
        const remainingFraction =
          Math.round(Math.min(1, Math.max(0, rawRemaining)) * 10000) / 10000;
        const warnThresholdPct =
          typeof quota.warnThresholdPct === 'number' && Number.isFinite(quota.warnThresholdPct)
            ? quota.warnThresholdPct
            : 80;
        const level: QuotaAlertLevel =
          pct >= 100 ? 'exceeded' : pct >= warnThresholdPct ? 'warning' : 'ok';
        const tone = mapQuotaLevelToTone(level);
        const resetsAt =
          meta.window === 'daily'
            ? nextLocalDayStartUnixSeconds(nowMs)
            : meta.window === 'monthly'
              ? nextLocalMonthStartUnixSeconds(nowMs)
              : undefined;
        const currency = status.currency || 'USD';
        let detailHead: string;
        if (key === 'daily_token') {
          detailHead = `${baseLabel} 今日已用 ${formatQuotaCompactTokens(usedCredits)} / ${formatQuotaCompactTokens(totalCredits)} tokens`;
        } else if (key === 'monthly_token') {
          detailHead = `${baseLabel} 本月已用 ${formatQuotaCompactTokens(usedCredits)} / ${formatQuotaCompactTokens(totalCredits)} tokens`;
        } else if (key === 'daily_cost') {
          detailHead = `${baseLabel} 今日费用 ${formatQuotaCost(usedCredits, currency)} / ${formatQuotaCost(totalCredits, currency)}`;
        } else if (key === 'monthly_cost') {
          detailHead = `${baseLabel} 本月费用 ${formatQuotaCost(usedCredits, currency)} / ${formatQuotaCost(totalCredits, currency)}`;
        } else if (key === 'rpm') {
          detailHead = `${baseLabel} RPM ${formatQuotaNumberValue(usedCredits)} / ${formatQuotaNumberValue(totalCredits)}`;
        } else {
          detailHead = `${baseLabel} TPM ${formatQuotaCompactTokens(usedCredits)} / ${formatQuotaCompactTokens(totalCredits)}`;
        }
        const detailSegments: string[] = [detailHead];
        if (meta.kind !== 'cost') {
          const costForWindow = meta.window === 'monthly' ? status.monthCost : status.todayCost;
          if (
            typeof costForWindow === 'number' &&
            Number.isFinite(costForWindow) &&
            costForWindow > 0
          ) {
            detailSegments.push(`费用 ${formatQuotaCost(costForWindow, currency)}`);
          }
        }
        const preferredMetrics =
          meta.window === 'monthly'
            ? {
                avgOutputTokensPerSec:
                  todayMetrics?.avgOutputTokensPerSec ?? monthMetrics?.avgOutputTokensPerSec,
                avgTtftMs: todayMetrics?.avgTtftMs ?? monthMetrics?.avgTtftMs,
              }
            : {
                avgOutputTokensPerSec: todayMetrics?.avgOutputTokensPerSec,
                avgTtftMs: todayMetrics?.avgTtftMs,
              };
        const avgOutputTokensPerSec = preferredMetrics.avgOutputTokensPerSec;
        if (
          typeof avgOutputTokensPerSec === 'number' &&
          Number.isFinite(avgOutputTokensPerSec)
        ) {
          detailSegments.push(`均速 ${avgOutputTokensPerSec.toFixed(1)} tok/s`);
        }
        const avgTtftMs = preferredMetrics.avgTtftMs;
        if (typeof avgTtftMs === 'number' && Number.isFinite(avgTtftMs)) {
          detailSegments.push(formatQuotaTtft(avgTtftMs));
        }
        if (
          key !== 'rpm' &&
          typeof status.rpm === 'number' &&
          Number.isFinite(status.rpm) &&
          status.rpm > 0
        ) {
          detailSegments.push(`RPM ${formatQuotaNumberValue(status.rpm)}`);
        }
        if (
          key !== 'tpm' &&
          typeof status.tpm === 'number' &&
          Number.isFinite(status.tpm) &&
          status.tpm > 0
        ) {
          detailSegments.push(`TPM ${formatQuotaCompactTokens(status.tpm)}`);
        }
        agentCandidates.push({
          agentId,
          agentRank: agentRank.get(agentId) ?? Number.MAX_SAFE_INTEGER,
          windowKey: key,
          windowOrder: meta.order,
          window: meta.window,
          label: sanitizeQuotaText(`${baseLabel}${meta.zhSuffix}`, 24),
          labelEn: sanitizeQuotaText(`${baseLabel}${meta.enSuffix}`, 24),
          remainingFraction,
          usedCredits,
          totalCredits,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
          tone,
          detail: sanitizeQuotaText(detailSegments.join(' | '), 240),
          rawIdBase: `${agentId}-${QUOTA_RAW_ID_SUFFIX[key]}`,
        });
      }
      agentCandidates.sort(compareQuotaPillCandidates);
      candidatesByAgent.set(agentId, agentCandidates);
    }

    const primaries: QuotaPillCandidate[] = [];
    const secondaries: QuotaPillCandidate[] = [];
    for (const agentCandidates of candidatesByAgent.values()) {
      if (agentCandidates.length === 0) continue;
      primaries.push(agentCandidates[0]!);
      for (let index = 1; index < agentCandidates.length; index += 1) {
        secondaries.push(agentCandidates[index]!);
      }
    }
    if (primaries.length === 0) return { available: false };
    primaries.sort(compareQuotaPillCandidates);
    secondaries.sort(compareQuotaPillCandidates);
    const selected: QuotaPillCandidate[] = primaries.slice(0, 4);
    for (const candidate of secondaries) {
      if (selected.length >= 4) break;
      selected.push(candidate);
    }
    selected.sort(compareQuotaPillCandidates);

    const usedIds = new Set<string>();
    const pills: CompanionQuotaPill[] = selected.map((candidate) => {
      const id = makeUniqueQuotaPillId(candidate.rawIdBase, usedIds);
      return {
        id,
        window: candidate.window,
        label: candidate.label,
        labelEn: candidate.labelEn,
        remainingFraction: candidate.remainingFraction,
        usedCredits: candidate.usedCredits,
        totalCredits: candidate.totalCredits,
        ...(candidate.resetsAt !== undefined ? { resetsAt: candidate.resetsAt } : {}),
        tone: candidate.tone,
        detail: candidate.detail,
      };
    });
    return {
      available: true,
      label: sanitizeQuotaText('Agent Commander', 40),
      pills,
    };
  } catch {
    return { available: false };
  }
}
