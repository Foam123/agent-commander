import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentConfig,
  AgentQuotaConfig,
  ModelGovernanceConfig,
  ModelOption,
  PermissionTier,
  ReasoningOption,
  SchedulingSettings,
} from '../shared/types.js';
import {
  loadExternalModelGovernance,
  ModelGovernanceConfigSchema,
  normalizeModelGovernanceConfig,
  normalizeModelGovernancePolicy,
} from '../server/config/model-governance.js';
import { BUILTIN_AGENT_PRESETS } from '../server/config/presets.js';
import {
  AgentConfigSchema,
  AgentQuotaConfigSchema,
  cloneAgentConfig,
  isLegacyStockGeminiCliOptions,
  SchedulingSettingsSchema,
} from '../server/config/store.js';
import { atomicWriteJson } from '../server/storage/atomic-fs.js';

export const COMPANION_MOD_ID = 'agy-powertools-mods-agent-commander';
export const COMPANION_ADAPTER_ID = 'agent-commander';
export const PROBE_CACHE_TTL_MS = 10 * 60_000;
export const MAX_SAVED_SESSIONS = 128;

const AGENT_PRIORITY = new Map<string, number>([
  ['dsh', 0],
  ['qoder-desktop', 1],
  ['qoder-cli', 2],
  ['gemini-acp', 3],
  ['codebuddy-acp', 4],
  ['qwen-acp', 5],
  ['kimi-acp', 6],
  ['cursor-acp', 7],
  ['copilot-acp', 8],
  ['opencode-acp', 9],
  ['claude-acp', 10],
  ['claude-cli', 11],
  ['codex-acp', 12],
  ['codex-cli', 13],
  ['gemini-cli', 14],
  ['dsh-headless', 15],
  ['kiro-acp', 16],
  ['junie-acp', 17],
  ['goose-acp', 18],
  ['auggie-acp', 19],
  ['vibe-acp', 20],
  ['cline-acp', 21],
  ['droid-acp', 22],
  ['amp-acp', 23],
  ['devin-acp', 24],
  ['openhands-acp', 25],
  ['amp-cli', 26],
  ['aider-cli', 27],
  ['continue-cli', 28],
  ['crush-cli', 29],
  ['trae-cli', 30],
  ['opencode-cli', 31],
  ['qwen-cli', 32],
  ['kimi-cli', 33],
  ['cursor-cli', 34],
  ['copilot-cli', 35],
  ['codebuddy-cli', 36],
  ['qoder-cli-headless', 37],
  ['droid-cli', 38],
  ['openhands-cli', 39],
  ['antigravity-acp', 40],
  ['antigravity-cli', 41],
]);

function readCleanDirEnv(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('${')) return undefined;
  return trimmed;
}

export function resolveCompanionModDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const override = readCleanDirEnv(env.AGY_MOD_AGENT_COMMANDER_DATA_DIR);
  if (override) {
    return path.resolve(override);
  }
  return path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', COMPANION_MOD_ID);
}

export function resolveReadOnlyCommanderDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = readCleanDirEnv(env.AGENT_COMMANDER_DATA_DIR);
  if (explicit) {
    return path.resolve(explicit);
  }
  const antigravityDir = path.join(
    homeDir,
    '.gemini',
    'antigravity',
    'plugin_data',
    'agent-commander',
  );
  const legacyDir = path.join(homeDir, '.gemini', 'config', 'plugin-data', 'agent-commander');
  for (const candidate of [antigravityDir, legacyDir]) {
    if (
      existsSync(path.join(candidate, 'config.json')) ||
      existsSync(path.join(candidate, 'settings.json'))
    ) {
      return candidate;
    }
  }
  for (const candidate of [antigravityDir, legacyDir]) {
    if (existsSync(path.join(candidate, 'usage-ledger.jsonl'))) {
      return candidate;
    }
  }
  return antigravityDir;
}

function mergeAgentsWithBuiltins(savedAgents: AgentConfig[]): AgentConfig[] {
  const byId = new Map<string, AgentConfig>();
  for (const preset of BUILTIN_AGENT_PRESETS) {
    byId.set(preset.id, cloneAgentConfig(preset));
  }
  for (const saved of savedAgents) {
    const existing = byId.get(saved.id);
    if (existing?.builtin) {
      const clonedSaved = cloneAgentConfig(saved);
      const merged: AgentConfig = {
        ...existing,
        ...clonedSaved,
        builtin: true,
        ...(existing.verificationTier !== undefined
          ? { verificationTier: existing.verificationTier }
          : {}),
        args: clonedSaved.args.length > 0 ? [...clonedSaved.args] : [...existing.args],
        ...(clonedSaved.fallbackCommands === undefined && existing.fallbackCommands
          ? { fallbackCommands: [...existing.fallbackCommands] }
          : {}),
      };
      if (
        saved.id === 'gemini-cli' &&
        isLegacyStockGeminiCliOptions(clonedSaved.cliOptions) &&
        existing.cliOptions
      ) {
        merged.cliOptions = cloneAgentConfig(existing).cliOptions;
        if (clonedSaved.description === 'Google Gemini CLI non-interactive mode fallback.') {
          merged.description = existing.description;
        }
      }
      byId.set(saved.id, merged);
    } else {
      byId.set(saved.id, cloneAgentConfig(saved));
    }
  }
  return [...byId.values()];
}

export function sortAgentsByCompanionPriority(agents: AgentConfig[]): AgentConfig[] {
  return [...agents].sort((a, b) => {
    const rankA = AGENT_PRIORITY.get(a.id) ?? (a.builtin ? 30 : 20);
    const rankB = AGENT_PRIORITY.get(b.id) ?? (b.builtin ? 30 : 20);
    if (rankA !== rankB) return rankA - rankB;
    return a.id.localeCompare(b.id);
  });
}

export interface LoadedAgentCatalog {
  agents: AgentConfig[];
  defaultAgentId: string;
  defaultPermission?: PermissionTier;
  enforceSettingsPermission?: boolean;
  scheduling?: SchedulingSettings;
  quotas?: Record<string, AgentQuotaConfig>;
  modelGovernance?: ModelGovernanceConfig;
  externalModelGovernance?: ModelGovernanceConfig;
}

function parseReadOnlyQuotas(raw: unknown): Record<string, AgentQuotaConfig> {
  const quotas: Record<string, AgentQuotaConfig> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return quotas;
  }
  for (const [agentId, entry] of Object.entries(raw)) {
    const parsed = AgentQuotaConfigSchema.safeParse(entry);
    if (!parsed.success || parsed.data.agentId !== agentId) {
      continue;
    }
    quotas[agentId] = parsed.data;
  }
  return quotas;
}

export function loadReadOnlyAgentConfigs(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  agentCommanderDataDir?: string;
}): LoadedAgentCatalog {
  const dataDir =
    options?.agentCommanderDataDir ??
    resolveReadOnlyCommanderDataDir(options?.env, options?.homeDir);
  const configFile = path.join(dataDir, 'config.json');
  const legacySettingsFile = path.join(dataDir, 'settings.json');
  const targetFile = existsSync(configFile) ? configFile : legacySettingsFile;
  const externalModelGovernance = loadExternalModelGovernance(dataDir, { silent: true });

  const fallbackAgents = sortAgentsByCompanionPriority(BUILTIN_AGENT_PRESETS.map(cloneAgentConfig));
  if (!existsSync(targetFile)) {
    return {
      agents: fallbackAgents,
      defaultAgentId: 'dsh',
      defaultPermission: 'workspace-write',
      enforceSettingsPermission: false,
      quotas: {},
      ...(externalModelGovernance ? { externalModelGovernance } : {}),
    };
  }

  try {
    const raw = JSON.parse(readFileSync(targetFile, 'utf8')) as {
      defaultAgentId?: unknown;
      defaultPermission?: unknown;
      enforceSettingsPermission?: unknown;
      defaultModel?: unknown;
      defaultReasoningEffort?: unknown;
      agents?: unknown;
      quotas?: unknown;
      scheduling?: unknown;
      modelGovernance?: unknown;
    };
    const parsedAgents: AgentConfig[] = [];
    if (Array.isArray(raw?.agents)) {
      for (const item of raw.agents) {
        const res = AgentConfigSchema.safeParse(item);
        if (res.success) {
          const agent = res.data;
          if (agent.modelGovernance) {
            const normalizedGovernance = normalizeModelGovernancePolicy(agent.modelGovernance);
            if (normalizedGovernance) {
              agent.modelGovernance = normalizedGovernance;
            } else {
              delete agent.modelGovernance;
            }
          }
          parsedAgents.push(agent);
        }
      }
    }
    const merged = sortAgentsByCompanionPriority(mergeAgentsWithBuiltins(parsedAgents));
    const defaultAgentId =
      typeof raw?.defaultAgentId === 'string' && merged.some((a) => a.id === raw.defaultAgentId)
        ? raw.defaultAgentId
        : 'dsh';
    const legacyDefaultModel =
      typeof raw?.defaultModel === 'string' && raw.defaultModel.trim()
        ? raw.defaultModel.trim()
        : undefined;
    const legacyDefaultReasoningEffort =
      typeof raw?.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort.trim()
        ? raw.defaultReasoningEffort.trim()
        : undefined;
    const defaultAgent = merged.find((a) => a.id === defaultAgentId);
    if (defaultAgent) {
      if (
        legacyDefaultModel !== undefined &&
        !(typeof defaultAgent.defaultModel === 'string' && defaultAgent.defaultModel.trim())
      ) {
        defaultAgent.defaultModel = legacyDefaultModel;
      }
      if (
        legacyDefaultReasoningEffort !== undefined &&
        !(
          typeof defaultAgent.defaultReasoningEffort === 'string' &&
          defaultAgent.defaultReasoningEffort.trim()
        )
      ) {
        defaultAgent.defaultReasoningEffort = legacyDefaultReasoningEffort;
      }
    }
    const quotas = parseReadOnlyQuotas(raw?.quotas);
    const defaultPermission: PermissionTier =
      raw?.defaultPermission === 'read-only' ||
      raw?.defaultPermission === 'workspace-write' ||
      raw?.defaultPermission === 'full-access'
        ? raw.defaultPermission
        : 'workspace-write';
    const enforceSettingsPermission = raw?.enforceSettingsPermission === true;
    const parsedScheduling = SchedulingSettingsSchema.safeParse(raw?.scheduling);
    const parsedGovernance = ModelGovernanceConfigSchema.safeParse(raw?.modelGovernance);
    const modelGovernance = parsedGovernance.success
      ? normalizeModelGovernanceConfig(parsedGovernance.data)
      : undefined;
    return {
      agents: merged,
      defaultAgentId,
      defaultPermission,
      enforceSettingsPermission,
      ...(parsedScheduling.success ? { scheduling: parsedScheduling.data } : {}),
      quotas,
      ...(modelGovernance ? { modelGovernance } : {}),
      ...(externalModelGovernance ? { externalModelGovernance } : {}),
    };
  } catch {
    return {
      agents: fallbackAgents,
      defaultAgentId: 'dsh',
      defaultPermission: 'workspace-write',
      enforceSettingsPermission: false,
      quotas: {},
      ...(externalModelGovernance ? { externalModelGovernance } : {}),
    };
  }
}

export interface CachedProbeEntry {
  agentId: string;
  installed: boolean;
  resolvedExecutable?: string;
  models: ModelOption[];
  currentModel?: string;
  reasoningOptions: ReasoningOption[];
  currentReasoningEffort?: string;
  error?: string;
  probedAt: number;
}

export class ProbeCacheStore {
  readonly filePath: string;
  private readonly ttlMs: number;

  constructor(dataDir: string, ttlMs = PROBE_CACHE_TTL_MS) {
    this.filePath = path.join(dataDir, 'probe-cache.json');
    this.ttlMs = ttlMs;
  }

  private async readMap(): Promise<Record<string, CachedProbeEntry>> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, CachedProbeEntry>;
      }
    } catch {
      // Ignore missing or corrupt cache
    }
    return {};
  }

  async getFresh(agentId: string, now = Date.now()): Promise<CachedProbeEntry | undefined> {
    const map = await this.readMap();
    const entry = map[agentId];
    if (!entry || typeof entry.probedAt !== 'number') return undefined;
    if (now - entry.probedAt > this.ttlMs) return undefined;
    return entry;
  }

  async getAllFresh(now = Date.now()): Promise<Map<string, CachedProbeEntry>> {
    const map = await this.readMap();
    const result = new Map<string, CachedProbeEntry>();
    for (const [id, entry] of Object.entries(map)) {
      if (entry && typeof entry.probedAt === 'number' && now - entry.probedAt <= this.ttlMs) {
        result.set(id, entry);
      }
    }
    return result;
  }

  async getAllRaw(): Promise<Map<string, CachedProbeEntry>> {
    const map = await this.readMap();
    const result = new Map<string, CachedProbeEntry>();
    for (const [id, entry] of Object.entries(map)) {
      if (entry && typeof entry.probedAt === 'number') {
        result.set(id, entry);
      }
    }
    return result;
  }

  async setMany(entries: CachedProbeEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const map = await this.readMap();
    for (const entry of entries) {
      map[entry.agentId] = entry;
    }
    await atomicWriteJson(this.filePath, map);
  }
}

export interface CompanionSessionRecord {
  sessionId: string;
  agentId: string;
  rawSessionId: string;
  model?: string;
  cwd: string;
  updatedAt: number;
}

export class CompanionSessionStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'sessions.json');
  }

  static generateSessionId(): string {
    return `ac_${randomBytes(8).toString('hex')}`;
  }

  private async readMap(): Promise<Record<string, CompanionSessionRecord>> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, CompanionSessionRecord>;
      }
    } catch {
      // Ignore missing or corrupt store
    }
    return {};
  }

  async get(sessionId: string): Promise<CompanionSessionRecord | undefined> {
    const map = await this.readMap();
    const rec = map[sessionId];
    if (!rec || typeof rec.rawSessionId !== 'string' || typeof rec.agentId !== 'string') {
      return undefined;
    }
    return rec;
  }

  async save(record: CompanionSessionRecord, options?: { ephemeral?: boolean }): Promise<void> {
    if (options?.ephemeral) {
      return;
    }
    const map = await this.readMap();
    map[record.sessionId] = record;

    const sorted = Object.values(map)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SAVED_SESSIONS);
    const pruned: Record<string, CompanionSessionRecord> = {};
    for (const item of sorted) {
      pruned[item.sessionId] = item;
    }
    await atomicWriteJson(this.filePath, pruned);
  }
}
