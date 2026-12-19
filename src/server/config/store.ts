import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type {
  AgentConfig,
  AgentQuotaConfig,
  CliAdapterOptions,
  CliPermissionTier,
  CommanderSettings,
  FallbackTarget,
  PermissionTier,
  SchedulingSettings,
  WorktreeDefaultsConfig,
} from '../../shared/types.js';
import { BUILTIN_AGENT_PRESETS } from './presets.js';

const CliPermissionArgsSchema = z.object({
  'read-only': z.array(z.string()).optional(),
  'workspace-write': z.array(z.string()).optional(),
  'workspace-exec': z.array(z.string()).optional(),
  'full-access': z.array(z.string()).optional(),
});

const CliAdapterOptionsSchema = z.object({
  promptVia: z.enum(['arg', 'stdin']),
  argsTemplate: z.array(z.string()),
  resumeArgsTemplate: z.array(z.string()).optional(),
  outputFormat: z.enum(['text', 'ndjson']),
  ndjsonDialect: z.enum(['dsh', 'claude', 'codex', 'gemini', 'opencode', 'generic']).optional(),
  sessionIdField: z.string().optional(),
  permissionArgs: CliPermissionArgsSchema.optional(),
});

export const AgentConfigSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1),
  description: z.string().optional(),
  protocol: z.enum(['acp', 'cli', 'host']),
  command: z.string().min(1),
  fallbackCommands: z.array(z.string().min(1)).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
  builtin: z.boolean().optional(),
  cliOptions: CliAdapterOptionsSchema.optional(),
  defaultModel: z.string().optional(),
  defaultReasoningEffort: z.string().optional(),
});

const nonNegativeFiniteNumber = z.number().finite().min(0);

export const PricingConfigSchema = z.object({
  currency: z.string().trim().min(1),
  inputPerMillion: nonNegativeFiniteNumber,
  outputPerMillion: nonNegativeFiniteNumber,
  cachedInputPerMillion: nonNegativeFiniteNumber.optional(),
});

export const AgentQuotaConfigSchema = z.object({
  agentId: z.string().min(1),
  dailyTokenLimit: nonNegativeFiniteNumber.optional(),
  monthlyTokenLimit: nonNegativeFiniteNumber.optional(),
  dailyCostLimit: nonNegativeFiniteNumber.optional(),
  monthlyCostLimit: nonNegativeFiniteNumber.optional(),
  rpmLimit: nonNegativeFiniteNumber.optional(),
  tpmLimit: nonNegativeFiniteNumber.optional(),
  warnThresholdPct: z.number().finite().min(1).max(100).optional(),
  enforcement: z.enum(['warn', 'block']),
  pricing: PricingConfigSchema.optional(),
});

export const DEFAULT_SCHEDULING_SETTINGS: SchedulingSettings = {
  maxConcurrentTasks: 4,
  perAgentMaxConcurrency: {},
  rpmBackoffEnabled: true,
  rpmBackoffMaxWaitMs: 65_000,
};

export const FallbackTargetSchema = z.object({
  agentId: z.string().min(1),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
});

export const SchedulingSettingsSchema = z.object({
  maxConcurrentTasks: z.number().int().min(1).default(4),
  perAgentMaxConcurrency: z
    .record(z.string(), z.number().int().min(1))
    .default({}),
  rpmBackoffEnabled: z.boolean().default(true),
  rpmBackoffMaxWaitMs: nonNegativeFiniteNumber.default(65_000),
  defaultTaskTimeoutMs: nonNegativeFiniteNumber.optional(),
  fallbackChains: z.record(z.string(), z.array(FallbackTargetSchema)).optional(),
});

export type SchedulingSettingsPatch = Omit<Partial<SchedulingSettings>, 'defaultTaskTimeoutMs'> & {
  defaultTaskTimeoutMs?: number | null;
};

export const WorktreeDefaultsConfigSchema = z.object({
  dirtyPolicy: z.enum(['ask', 'snapshot-dirty', 'head', 'fail']).optional(),
  copyFiles: z.array(z.string().min(1)).optional(),
  symlinkDirs: z.array(z.string().min(1)).optional(),
  setupCommands: z.array(z.string().min(1)).optional(),
  trustedSetupRepos: z.array(z.string().min(1)).optional(),
  autoPruneHours: z.number().finite().min(0).max(8760).optional(),
  gitTimeoutMs: z.number().int().min(1000).max(300000).optional(),
  setupCommandTimeoutMs: z.number().int().min(1000).max(600000).optional(),
});

const CommanderSettingsSchema = z.object({
  commanderEnabled: z.boolean().default(true),
  defaultPermission: z.enum(['read-only', 'workspace-write', 'full-access']).default('workspace-write'),
  defaultAgentId: z.string().min(1).default('dsh'),
  defaultModel: z.string().optional(),
  defaultReasoningEffort: z.string().optional(),
  autoWorktree: z.boolean().default(true),
  defaultWaitMs: z.number().int().min(0).max(150000).default(120000),
  agents: z.array(AgentConfigSchema).default([]),
  quotas: z.record(z.string(), AgentQuotaConfigSchema).optional(),
  scheduling: SchedulingSettingsSchema.optional(),
  worktreeDefaults: WorktreeDefaultsConfigSchema.optional(),
});

export interface ResolveDefaultDataDirOptions {
  hostHint?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  moduleDir?: string;
}

/** Matches `<qoderRoot>/plugins/cache/...` where qoderRoot ends in `.qoder` or `.qoder-cn`. */
const QODER_CACHE_PATH_PATTERN = /^(.*[\\/]\.qoder(?:-cn)?)[\\/]plugins[\\/]cache[\\/]/i;

/**
 * Hosts may pass unexpanded `${VAR}` templates through `--data-dir` / env (for
 * example `${PLUGIN_DATA}` from mcp_config.json). Those must be treated as unset
 * instead of being written to a literal `${...}` directory.
 */
function readDirSetting(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('${')) return undefined;
  return trimmed;
}

function hasEnvValue(value: string | undefined): boolean {
  return Boolean(value && value.trim());
}

/**
 * Resolve the persistent data directory for Agent Commander.
 *
 * Order: explicit Agent Commander override, host-injected plugin data
 * (Antigravity `${PLUGIN_DATA}`, Qoder `${QODER_PLUGIN_DATA}`), Qoder config
 * root when running inside Qoder, then the Antigravity plugin-data default.
 */
export function resolveDefaultDataDir(options: ResolveDefaultDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const moduleDir = options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));

  const explicitDir =
    readDirSetting(env.AGENT_COMMANDER_DATA_DIR) ??
    readDirSetting(env.PLUGIN_DATA) ??
    readDirSetting(env.QODER_PLUGIN_DATA);
  if (explicitDir) {
    return path.resolve(explicitDir);
  }

  const hostHint = options.hostHint?.trim().toLowerCase();
  const moduleDirQoderRoot = QODER_CACHE_PATH_PATTERN.exec(moduleDir)?.[1];
  const isQoderHost =
    hostHint === 'qoder' ||
    hasEnvValue(env.QODER_CONFIG_DIR) ||
    hasEnvValue(env.QODERCN_CONFIG_DIR) ||
    hasEnvValue(env.QODER_HOME) ||
    hasEnvValue(env.QODER_PLUGIN_ROOT) ||
    Boolean(moduleDirQoderRoot);

  if (isQoderHost) {
    const cliHome = readDirSetting(env.QODER_CLI_HOME);
    const cliDirName = readDirSetting(env.QODER_CONFIG_DIR_NAME);
    const qoderConfigRoot =
      readDirSetting(env.QODER_CONFIG_DIR) ??
      readDirSetting(env.QODERCN_CONFIG_DIR) ??
      readDirSetting(env.QODER_HOME) ??
      (cliHome && cliDirName ? path.join(cliHome, cliDirName) : undefined) ??
      moduleDirQoderRoot ??
      (existsSync(path.join(homeDir, '.qoder-cn')) && !existsSync(path.join(homeDir, '.qoder'))
        ? path.join(homeDir, '.qoder-cn')
        : path.join(homeDir, '.qoder'));

    return path.join(qoderConfigRoot, 'plugins', 'data', 'agent-commander');
  }

  return path.join(homeDir, '.gemini', 'config', 'plugin-data', 'agent-commander');
}

function clonePermissionArgs(
  permissionArgs?: Partial<Record<CliPermissionTier, string[]>>,
): Partial<Record<CliPermissionTier, string[]>> | undefined {
  if (!permissionArgs) return undefined;
  const cloned: Partial<Record<CliPermissionTier, string[]>> = {};
  for (const tier of ['read-only', 'workspace-write', 'workspace-exec', 'full-access'] as const) {
    const args = permissionArgs[tier];
    if (args) {
      cloned[tier] = [...args];
    }
  }
  return cloned;
}

export function cloneAgentConfig(agent: AgentConfig): AgentConfig {
  return {
    ...agent,
    ...(agent.fallbackCommands ? { fallbackCommands: [...agent.fallbackCommands] } : {}),
    args: [...agent.args],
    ...(agent.env ? { env: { ...agent.env } } : {}),
    ...(agent.cliOptions
      ? {
          cliOptions: {
            ...agent.cliOptions,
            argsTemplate: [...agent.cliOptions.argsTemplate],
            ...(agent.cliOptions.resumeArgsTemplate
              ? { resumeArgsTemplate: [...agent.cliOptions.resumeArgsTemplate] }
              : {}),
            ...(agent.cliOptions.permissionArgs
              ? { permissionArgs: clonePermissionArgs(agent.cliOptions.permissionArgs) }
              : {}),
          },
        }
      : {}),
  };
}

export function isLegacyStockGeminiCliOptions(options?: CliAdapterOptions): boolean {
  if (!options) return false;
  return (
    options.promptVia === 'arg' &&
    options.outputFormat === 'text' &&
    options.argsTemplate.length === 2 &&
    options.argsTemplate[0] === '-p' &&
    options.argsTemplate[1] === '{{prompt}}' &&
    !options.resumeArgsTemplate &&
    !options.ndjsonDialect &&
    !options.sessionIdField &&
    !options.permissionArgs
  );
}

export function createDefaultSettings(): CommanderSettings {
  return {
    commanderEnabled: true,
    defaultPermission: 'workspace-write',
    defaultAgentId: 'dsh',
    autoWorktree: true,
    defaultWaitMs: 120000,
    agents: BUILTIN_AGENT_PRESETS.map((preset) => cloneAgentConfig(preset)),
  };
}

function normalizeOptionalModelField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasModelText(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function resolveAgentDefaultModel(
  settings: CommanderSettings,
  agentId: string,
): { defaultModel?: string; defaultReasoningEffort?: string } {
  const agent = settings.agents.find((a) => a.id === agentId);
  const isDefaultAgent = agentId === settings.defaultAgentId;
  const defaultModel = hasModelText(agent?.defaultModel)
    ? agent.defaultModel.trim()
    : isDefaultAgent && hasModelText(settings.defaultModel)
      ? settings.defaultModel.trim()
      : undefined;
  const defaultReasoningEffort = hasModelText(agent?.defaultReasoningEffort)
    ? agent.defaultReasoningEffort.trim()
    : isDefaultAgent && hasModelText(settings.defaultReasoningEffort)
      ? settings.defaultReasoningEffort.trim()
      : undefined;
  return {
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
  };
}

function normalizeAgentModelFields(agent: AgentConfig): void {
  const defaultModel = normalizeOptionalModelField(agent.defaultModel);
  if (defaultModel !== undefined) agent.defaultModel = defaultModel;
  else delete agent.defaultModel;

  const defaultReasoningEffort = normalizeOptionalModelField(agent.defaultReasoningEffort);
  if (defaultReasoningEffort !== undefined) agent.defaultReasoningEffort = defaultReasoningEffort;
  else delete agent.defaultReasoningEffort;
}

function reconcileDefaultModelFields(settings: CommanderSettings): void {
  for (const agent of settings.agents) {
    normalizeAgentModelFields(agent);
  }
  const defaultAgent = settings.agents.find((a) => a.id === settings.defaultAgentId);
  if (!defaultAgent) {
    delete settings.defaultModel;
    delete settings.defaultReasoningEffort;
    return;
  }

  const legacyModel = normalizeOptionalModelField(settings.defaultModel);
  const legacyReasoning = normalizeOptionalModelField(settings.defaultReasoningEffort);
  if (defaultAgent.defaultModel === undefined && legacyModel !== undefined) {
    defaultAgent.defaultModel = legacyModel;
  }
  if (defaultAgent.defaultReasoningEffort === undefined && legacyReasoning !== undefined) {
    defaultAgent.defaultReasoningEffort = legacyReasoning;
  }

  if (defaultAgent.defaultModel !== undefined) {
    settings.defaultModel = defaultAgent.defaultModel;
  } else {
    delete settings.defaultModel;
  }
  if (defaultAgent.defaultReasoningEffort !== undefined) {
    settings.defaultReasoningEffort = defaultAgent.defaultReasoningEffort;
  } else {
    delete settings.defaultReasoningEffort;
  }
}

function mergeAgentsWithBuiltins(savedAgents: AgentConfig[]): AgentConfig[] {
  const byId = new Map<string, AgentConfig>();
  for (const preset of BUILTIN_AGENT_PRESETS) {
    byId.set(preset.id, cloneAgentConfig(preset));
  }

  for (const agent of savedAgents) {
    const builtin = byId.get(agent.id);
    if (builtin) {
      const clonedSaved = cloneAgentConfig(agent);
      const merged: AgentConfig = {
        ...builtin,
        ...clonedSaved,
        builtin: true,
        ...(clonedSaved.fallbackCommands === undefined && builtin.fallbackCommands
          ? { fallbackCommands: [...builtin.fallbackCommands] }
          : {}),
      };
      if (
        agent.id === 'gemini-cli' &&
        isLegacyStockGeminiCliOptions(clonedSaved.cliOptions) &&
        builtin.cliOptions
      ) {
        merged.cliOptions = cloneAgentConfig(builtin).cliOptions;
        if (clonedSaved.description === 'Google Gemini CLI non-interactive mode fallback.') {
          merged.description = builtin.description;
        }
      }
      byId.set(agent.id, merged);
    } else {
      byId.set(agent.id, { ...cloneAgentConfig(agent), builtin: false });
    }
  }

  return [...byId.values()];
}

export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmpPath, filePath);
}

export interface SettingsUpdatePatch {
  commanderEnabled?: boolean;
  defaultPermission?: PermissionTier;
  defaultAgentId?: string;
  defaultModel?: string | null;
  defaultReasoningEffort?: string | null;
  autoWorktree?: boolean;
  defaultWaitMs?: number;
  scheduling?: SchedulingSettingsPatch;
  worktreeDefaults?: WorktreeDefaultsConfig | null;
}

function cloneFallbackTarget(target: FallbackTarget): FallbackTarget {
  return {
    agentId: target.agentId,
    ...(target.model !== undefined ? { model: target.model } : {}),
    ...(target.reasoningEffort !== undefined ? { reasoningEffort: target.reasoningEffort } : {}),
  };
}

function mergeSchedulingSettings(
  base: SchedulingSettings,
  patch: SchedulingSettingsPatch,
): SchedulingSettings {
  const merged: SchedulingSettings = {
    maxConcurrentTasks: patch.maxConcurrentTasks ?? base.maxConcurrentTasks,
    perAgentMaxConcurrency: {
      ...base.perAgentMaxConcurrency,
      ...(patch.perAgentMaxConcurrency ?? {}),
    },
    rpmBackoffEnabled: patch.rpmBackoffEnabled ?? base.rpmBackoffEnabled,
    rpmBackoffMaxWaitMs: patch.rpmBackoffMaxWaitMs ?? base.rpmBackoffMaxWaitMs,
  };

  if (patch.defaultTaskTimeoutMs !== null) {
    const defaultTaskTimeoutMs = patch.defaultTaskTimeoutMs ?? base.defaultTaskTimeoutMs;
    if (defaultTaskTimeoutMs !== undefined) {
      merged.defaultTaskTimeoutMs = defaultTaskTimeoutMs;
    }
  }

  if (patch.fallbackChains !== undefined || base.fallbackChains !== undefined) {
    const chains: Record<string, FallbackTarget[]> = {};
    for (const [key, targets] of Object.entries(base.fallbackChains ?? {})) {
      chains[key] = targets.map(cloneFallbackTarget);
    }
    for (const [key, targets] of Object.entries(patch.fallbackChains ?? {})) {
      chains[key] = targets.map(cloneFallbackTarget);
    }
    merged.fallbackChains = chains;
  }

  return merged;
}

export class ConfigStore {
  readonly dataDir: string;
  readonly configPath: string;
  private settings: CommanderSettings;
  private writeQueue: Promise<void> = Promise.resolve();
  private revision = 0;

  constructor(dataDir?: string) {
    this.dataDir = path.resolve(dataDir ?? resolveDefaultDataDir());
    this.configPath = path.join(this.dataDir, 'config.json');
    this.settings = createDefaultSettings();
  }

  async load(): Promise<CommanderSettings> {
    await mkdir(this.dataDir, { recursive: true });
    if (!existsSync(this.configPath)) {
      this.settings = createDefaultSettings();
      await this.save();
      this.revision += 1;
      return this.getSettings();
    }

    try {
      const raw = await readFile(this.configPath, 'utf8');
      const parsedJson = JSON.parse(raw) as unknown;
      const validated = CommanderSettingsSchema.parse(parsedJson);
      const mergedAgents = mergeAgentsWithBuiltins(validated.agents);
      const defaultAgentExists = mergedAgents.some((a) => a.id === validated.defaultAgentId);
      const quotas = validated.quotas;
      const scheduling = validated.scheduling;
      const worktreeDefaults = validated.worktreeDefaults;
      this.settings = {
        ...validated,
        ...(quotas ? { quotas } : {}),
        ...(scheduling ? { scheduling } : {}),
        ...(worktreeDefaults ? { worktreeDefaults } : {}),
        defaultAgentId: defaultAgentExists ? validated.defaultAgentId : 'dsh',
        agents: mergedAgents,
      };
      reconcileDefaultModelFields(this.settings);
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to load config.json, using defaults: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      this.settings = createDefaultSettings();
    }
    this.revision += 1;
    return this.getSettings();
  }

  getSettings(): CommanderSettings {
    return structuredClone(this.settings);
  }

  getRevision(): number {
    return this.revision;
  }

  getSchedulingSettings(): SchedulingSettings {
    return mergeSchedulingSettings(DEFAULT_SCHEDULING_SETTINGS, this.settings.scheduling ?? {});
  }

  getAgent(agentId: string): AgentConfig | undefined {
    const found = this.settings.agents.find((a) => a.id === agentId);
    return found ? structuredClone(found) : undefined;
  }

  async updateSettings(patch: SettingsUpdatePatch): Promise<CommanderSettings> {
    const scheduling =
      patch.scheduling !== undefined
        ? SchedulingSettingsSchema.parse(
            mergeSchedulingSettings(this.settings.scheduling ?? DEFAULT_SCHEDULING_SETTINGS, patch.scheduling),
          )
        : this.settings.scheduling;
    const nextAgents = this.settings.agents.map((agent) => cloneAgentConfig(agent));
    const previousDefaultAgentId = this.settings.defaultAgentId;
    const nextDefaultAgentId = patch.defaultAgentId ?? previousDefaultAgentId;
    const next: CommanderSettings = {
      ...this.settings,
      ...(scheduling !== undefined ? { scheduling } : {}),
      ...(patch.commanderEnabled !== undefined ? { commanderEnabled: patch.commanderEnabled } : {}),
      ...(patch.defaultPermission !== undefined ? { defaultPermission: patch.defaultPermission } : {}),
      ...(patch.defaultAgentId !== undefined ? { defaultAgentId: patch.defaultAgentId } : {}),
      ...(patch.autoWorktree !== undefined ? { autoWorktree: patch.autoWorktree } : {}),
      ...(patch.defaultWaitMs !== undefined
        ? { defaultWaitMs: Math.max(0, Math.min(150000, Math.round(patch.defaultWaitMs))) }
        : {}),
      agents: nextAgents,
    };

    if (!nextAgents.some((a) => a.id === nextDefaultAgentId)) {
      throw new Error(`Unknown defaultAgentId: ${nextDefaultAgentId}`);
    }

    if (nextDefaultAgentId !== previousDefaultAgentId) {
      const selectedAgent = nextAgents.find((a) => a.id === nextDefaultAgentId);
      if (patch.defaultModel === undefined) {
        if (hasModelText(selectedAgent?.defaultModel)) {
          next.defaultModel = selectedAgent.defaultModel.trim();
        } else {
          delete next.defaultModel;
        }
      }
      if (patch.defaultReasoningEffort === undefined) {
        if (hasModelText(selectedAgent?.defaultReasoningEffort)) {
          next.defaultReasoningEffort = selectedAgent.defaultReasoningEffort.trim();
        } else {
          delete next.defaultReasoningEffort;
        }
      }
    }

    const activeDefaultAgent = nextAgents.find((a) => a.id === nextDefaultAgentId);

    if (patch.defaultModel !== undefined) {
      const defaultModel =
        patch.defaultModel === null ? undefined : normalizeOptionalModelField(patch.defaultModel);
      if (defaultModel !== undefined) {
        next.defaultModel = defaultModel;
        if (activeDefaultAgent) activeDefaultAgent.defaultModel = defaultModel;
      } else {
        delete next.defaultModel;
        if (activeDefaultAgent) delete activeDefaultAgent.defaultModel;
      }
    }

    if (patch.defaultReasoningEffort !== undefined) {
      const defaultReasoningEffort =
        patch.defaultReasoningEffort === null
          ? undefined
          : normalizeOptionalModelField(patch.defaultReasoningEffort);
      if (defaultReasoningEffort !== undefined) {
        next.defaultReasoningEffort = defaultReasoningEffort;
        if (activeDefaultAgent) activeDefaultAgent.defaultReasoningEffort = defaultReasoningEffort;
      } else {
        delete next.defaultReasoningEffort;
        if (activeDefaultAgent) delete activeDefaultAgent.defaultReasoningEffort;
      }
    }

    if (patch.worktreeDefaults === null) {
      delete next.worktreeDefaults;
    } else if (patch.worktreeDefaults !== undefined) {
      const mergedDefaults = WorktreeDefaultsConfigSchema.parse({
        ...(this.settings.worktreeDefaults ?? {}),
        ...patch.worktreeDefaults,
      });
      next.worktreeDefaults = mergedDefaults;
    }

    this.settings = next;
    this.revision += 1;
    await this.save();
    return this.getSettings();
  }

  async updateSchedulingSettings(patch: SchedulingSettingsPatch): Promise<CommanderSettings> {
    return await this.updateSettings({ scheduling: patch });
  }

  async saveAgent(input: AgentConfig): Promise<CommanderSettings> {
    const parsed = AgentConfigSchema.parse(input);
    const isBuiltin = BUILTIN_AGENT_PRESETS.some((p) => p.id === parsed.id);
    const normalized: AgentConfig = {
      ...cloneAgentConfig(parsed),
      builtin: isBuiltin,
    };
    normalizeAgentModelFields(normalized);

    const existingIdx = this.settings.agents.findIndex((a) => a.id === normalized.id);
    const agents = [...this.settings.agents];
    if (existingIdx >= 0) {
      agents[existingIdx] = normalized;
    } else {
      agents.push(normalized);
    }

    const next: CommanderSettings = {
      ...this.settings,
      agents,
    };
    if (normalized.id === this.settings.defaultAgentId) {
      if (normalized.defaultModel !== undefined) {
        next.defaultModel = normalized.defaultModel;
      } else {
        delete next.defaultModel;
      }
      if (normalized.defaultReasoningEffort !== undefined) {
        next.defaultReasoningEffort = normalized.defaultReasoningEffort;
      } else {
        delete next.defaultReasoningEffort;
      }
    }
    this.settings = next;
    this.revision += 1;
    await this.save();
    return this.getSettings();
  }

  async deleteAgent(agentId: string): Promise<CommanderSettings> {
    const target = this.settings.agents.find((a) => a.id === agentId);
    if (!target) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    if (target.builtin) {
      throw new Error(`Built-in agent "${agentId}" cannot be deleted; disable it instead.`);
    }

    const agents = this.settings.agents.filter((a) => a.id !== agentId);
    const defaultAgentId =
      this.settings.defaultAgentId === agentId ? 'dsh' : this.settings.defaultAgentId;

    const next: CommanderSettings = {
      ...this.settings,
      defaultAgentId,
      agents,
    };
    if (this.settings.defaultAgentId === agentId) {
      const fallbackAgent = agents.find((a) => a.id === defaultAgentId);
      if (hasModelText(fallbackAgent?.defaultModel)) {
        next.defaultModel = fallbackAgent.defaultModel.trim();
      } else {
        delete next.defaultModel;
      }
      if (hasModelText(fallbackAgent?.defaultReasoningEffort)) {
        next.defaultReasoningEffort = fallbackAgent.defaultReasoningEffort.trim();
      } else {
        delete next.defaultReasoningEffort;
      }
    }
    if (next.quotas) {
      const remaining = { ...next.quotas };
      delete remaining[agentId];
      if (Object.keys(remaining).length > 0) {
        next.quotas = remaining;
      } else {
        delete next.quotas;
      }
    }
    this.settings = next;
    this.revision += 1;
    await this.save();
    return this.getSettings();
  }

  async saveAgentQuota(input: AgentQuotaConfig): Promise<CommanderSettings> {
    const parsed = AgentQuotaConfigSchema.parse(input);
    const quotas = {
      ...(this.settings.quotas ?? {}),
      [parsed.agentId]: parsed,
    };
    this.settings = {
      ...this.settings,
      quotas,
    };
    this.revision += 1;
    await this.save();
    return this.getSettings();
  }

  async deleteAgentQuota(agentId: string): Promise<CommanderSettings> {
    const next: CommanderSettings = { ...this.settings };
    if (next.quotas) {
      const remaining = { ...next.quotas };
      delete remaining[agentId];
      if (Object.keys(remaining).length > 0) {
        next.quotas = remaining;
      } else {
        delete next.quotas;
      }
    }
    this.settings = next;
    this.revision += 1;
    await this.save();
    return this.getSettings();
  }

  private async save(): Promise<void> {
    const snapshot = structuredClone(this.settings);
    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(() => atomicWriteJson(this.configPath, snapshot));
    await this.writeQueue;
  }
}
