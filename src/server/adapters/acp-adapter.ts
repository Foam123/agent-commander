import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  type ClientContext,
  methods,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk';
import type {
  AgentConfig,
  CliPermissionTier,
  ModelOption,
  ReasoningOption,
  UsageInfo,
} from '../../shared/types.js';
import { isDshAgentConfig, mapPermissionToDshMode } from '../config/dsh-overlay.js';
import { detectCommand } from '../config/presets.js';
import {
  AcpClientManager,
  type AcpLaunchProfile,
  type AcpTransportFactory,
  type LegacyAcpSessionModels,
  type ParsedConfigOptions,
  parseAcpConfigOptions,
} from './acp-client.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from './types.js';

export const PROBE_CACHE_HEALTHY_TTL_MS = 300_000;
export const PROBE_CACHE_NEGATIVE_TTL_MS = 600_000;
export const PROBE_CACHE_TIMEOUT_TTL_MS = 3_000;
export const PROBE_CACHE_ERROR_TTL_MS = 30_000;

export function isTransientProbeTimeoutError(error?: string): boolean {
  return Boolean(error && /timed out|timeout|aborted|cancelled/i.test(error));
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function raceAgainstAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  message: string,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createAbortError(message));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(createAbortError(message));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

interface DshSessionCacheEntry {
  filePath: string;
  lastReadAt: number;
  lastUsage: UsageInfo;
}

const dshLocalSessionCache = new Map<string, DshSessionCacheEntry>();

function encodeDshCwd(rawCwd: string): string {
  let norm = path.resolve(rawCwd || '.');
  if (/^[a-zA-Z]:/.test(norm)) {
    norm = norm[0]!.toUpperCase() + norm.slice(2);
  }
  norm = norm.replace(/[\\/]+/g, '-');
  let out = '';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (/^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch;
    } else {
      out += `~${norm.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`;
    }
  }
  return `--${out}--`;
}

function readLatestDshUsageFromZstd(
  filePath: string,
): { usage: Record<string, unknown>; userText: string } | null {
  const zstdDecompressSync = (zlib as unknown as { zstdDecompressSync?: (buf: Buffer) => Buffer })
    .zstdDecompressSync;
  if (typeof zstdDecompressSync !== 'function') return null;
  const buf = fs.readFileSync(filePath);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const offsets: number[] = [];
  let pos = 0;
  while ((pos = buf.indexOf(magic, pos)) !== -1) {
    offsets.push(pos);
    pos += 4;
  }
  if (offsets.length === 0) return null;
  const minFrame = Math.max(0, offsets.length - 8);
  let foundUsage: Record<string, unknown> | null = null;
  let firstTextSample = '';
  for (let k = offsets.length - 1; k >= minFrame; k--) {
    const start = offsets[k]!;
    const end = k + 1 < offsets.length ? offsets[k + 1]! : buf.length;
    const chunk = buf.subarray(start, end);
    let txt = '';
    try {
      txt = zstdDecompressSync(chunk).toString('utf8');
    } catch {
      continue;
    }
    const lines = txt.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]!) as {
          type?: unknown;
          data?: {
            usage?: Record<string, unknown>;
            message?: { usage?: Record<string, unknown>; content?: unknown };
          };
        };
        if (!foundUsage) {
          const u = obj?.data?.message?.usage ?? obj?.data?.usage;
          if (u && typeof u === 'object') {
            foundUsage = u;
          }
        }
        if (!firstTextSample && obj?.type === 'user/message') {
          const content = obj?.data?.message?.content;
          if (typeof content === 'string') {
            firstTextSample = content;
          } else if (Array.isArray(content)) {
            firstTextSample = content
              .map((c: unknown) =>
                c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string'
                  ? (c as { text: string }).text
                  : '',
              )
              .join('');
          }
        }
      } catch {
        // ignore malformed jsonl lines
      }
    }
    if (foundUsage && firstTextSample) break;
  }
  if (!foundUsage) return null;
  return { usage: foundUsage, userText: firstTextSample };
}

function buildEnrichedDshUsage(
  u: Record<string, unknown>,
  baseUsage: UsageInfo | undefined,
): UsageInfo {
  const totalTokens = typeof u.totalTokens === 'number' && u.totalTokens > 0 ? u.totalTokens : 0;
  const inputTokens = typeof u.inputTokens === 'number' ? u.inputTokens : 0;
  const outputTokens = typeof u.outputTokens === 'number' ? u.outputTokens : 0;
  const cachedInputTokens =
    typeof u.cacheReadTokens === 'number'
      ? u.cacheReadTokens
      : typeof u.cachedReadTokens === 'number'
        ? u.cachedReadTokens
        : 0;
  return {
    ...(baseUsage ?? {}),
    used: totalTokens > 0 ? totalTokens : (baseUsage?.used ?? 0),
    size: baseUsage?.size ?? 0,
    ...(totalTokens > 0 ? { totalTokens } : {}),
    inputTokens,
    outputTokens,
    cachedInputTokens,
  };
}

function enrichDshUsageFromDisk(
  configId: string | undefined,
  sessionId: string,
  cwd: string,
  prompt: string,
  turnStartMs: number,
  baseUsage: UsageInfo | undefined,
  forceRead = false,
): UsageInfo | undefined {
  if (configId !== 'dsh') return baseUsage;
  if (
    baseUsage &&
    baseUsage.inputTokens !== undefined &&
    baseUsage.outputTokens !== undefined &&
    baseUsage.cachedInputTokens !== undefined
  ) {
    return baseUsage;
  }
  try {
    const cachedEntry = dshLocalSessionCache.get(sessionId);
    const nowMs = Date.now();
    if (!forceRead && cachedEntry && nowMs - cachedEntry.lastReadAt < 800) {
      return {
        ...baseUsage,
        ...cachedEntry.lastUsage,
        size: baseUsage?.size ?? cachedEntry.lastUsage.size ?? 0,
      };
    }
    let targetFile = cachedEntry?.filePath;
    if (targetFile && !fs.existsSync(targetFile)) {
      targetFile = undefined;
    }
    if (!targetFile) {
      const sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions', encodeDshCwd(cwd));
      if (!fs.existsSync(sessionsRoot)) return baseUsage;
      const dirs = fs.readdirSync(sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
      const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
      for (const d of dirs) {
        const zf = path.join(sessionsRoot, d.name, 'session.v4.jsonl.zstd');
        try {
          const st = fs.statSync(zf);
          if (st.mtimeMs >= turnStartMs - 15_000) {
            candidates.push({ filePath: zf, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore unreadable session dirs
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const promptNeedle = typeof prompt === 'string' ? prompt.trim().slice(0, 60) : '';
      const usedHint = typeof baseUsage?.used === 'number' ? baseUsage.used : 0;
      let fallbackMatch: {
        filePath: string;
        parsed: { usage: Record<string, unknown>; userText: string };
      } | null = null;
      for (const cand of candidates.slice(0, 6)) {
        const parsed = readLatestDshUsageFromZstd(cand.filePath);
        if (!parsed) continue;
        if (!fallbackMatch) fallbackMatch = { filePath: cand.filePath, parsed };
        const totalMatch = usedHint > 0 && parsed.usage.totalTokens === usedHint;
        const promptMatch = Boolean(promptNeedle && parsed.userText && parsed.userText.includes(promptNeedle));
        if (promptMatch || totalMatch) {
          targetFile = cand.filePath;
          const enriched = buildEnrichedDshUsage(parsed.usage, baseUsage);
          dshLocalSessionCache.set(sessionId, { filePath: targetFile, lastReadAt: nowMs, lastUsage: enriched });
          return enriched;
        }
      }
      if (fallbackMatch && candidates.length === 1) {
        targetFile = fallbackMatch.filePath;
        const enriched = buildEnrichedDshUsage(fallbackMatch.parsed.usage, baseUsage);
        dshLocalSessionCache.set(sessionId, { filePath: targetFile, lastReadAt: nowMs, lastUsage: enriched });
        return enriched;
      }
      return baseUsage;
    }
    const parsed = readLatestDshUsageFromZstd(targetFile);
    if (!parsed) return baseUsage;
    const enriched = buildEnrichedDshUsage(parsed.usage, baseUsage);
    dshLocalSessionCache.set(sessionId, { filePath: targetFile, lastReadAt: nowMs, lastUsage: enriched });
    return enriched;
  } catch {
    return baseUsage;
  }
}

function matchModelChoice(models: ModelOption[], requested: string): string | undefined {
  const needle = requested.trim();
  if (!needle) return undefined;

  // 1. Exact value match (including opaque JSON strings like '["deepseek-official","deepseek-flash"]')
  const exactValue = models.find((m) => m.value === needle);
  if (exactValue) return exactValue.value;

  // 2. Match JSON-encoded [provider, model] emitted by DSH
  for (const m of models) {
    if (m.value.startsWith('[')) {
      try {
        const decoded = JSON.parse(m.value) as unknown;
        if (Array.isArray(decoded) && decoded.length >= 2) {
          const provider = String(decoded[0]);
          const modelId = String(decoded[1]);
          if (
            `${provider}/${modelId}` === needle ||
            `${provider}::${modelId}` === needle ||
            modelId === needle
          ) {
            return m.value;
          }
        }
      } catch {
        // ignore non-JSON opaque value
      }
    }
  }

  // 3. Exact or case-insensitive name match
  const lower = needle.toLowerCase();
  const byName =
    models.find((m) => m.name === needle) ??
    models.find((m) => m.name.toLowerCase() === lower) ??
    models.find((m) => m.value.toLowerCase() === lower);
  return byName?.value;
}

function matchReasoningChoice(options: ReasoningOption[], requested: string): string | undefined {
  const needle = requested.trim();
  const exact = options.find((o) => o.value === needle);
  if (exact) return exact.value;
  const lower = needle.toLowerCase();
  return options.find((o) => o.name.toLowerCase() === lower || o.value.toLowerCase() === lower)?.value;
}

function isSameUsageInfo(a: UsageInfo | undefined, b: UsageInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.used === b.used &&
    a.size === b.size &&
    a.totalTokens === b.totalTokens &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.cachedWriteTokens === b.cachedWriteTokens &&
    a.thoughtTokens === b.thoughtTokens &&
    a.cost?.amount === b.cost?.amount &&
    a.cost?.currency === b.cost?.currency &&
    a.cost?.estimated === b.cost?.estimated
  );
}

type SessionResponseWithLegacyModels = {
  models?: LegacyAcpSessionModels | null;
};

function hasModelConfigOption(options?: SessionConfigOption[] | null): boolean {
  return Boolean(options?.some((option) => option.id === 'model'));
}

function shouldUseLegacyModelFallback(
  configOptions: SessionConfigOption[] | null | undefined,
  legacyModels: LegacyAcpSessionModels | undefined,
): boolean {
  return !hasModelConfigOption(configOptions) && Boolean(legacyModels?.availableModels?.length);
}

async function requestLegacySetModel(
  agent: ClientContext,
  sessionId: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<void> {
  const sessionMethods = methods.agent.session as typeof methods.agent.session & {
    setModel?: string;
  };
  const method =
    typeof sessionMethods.setModel === 'string' ? sessionMethods.setModel : 'session/set_model';
  await agent.request<unknown, { sessionId: string; modelId: string }>(
    method,
    {
      sessionId,
      modelId,
    },
    signal ? { cancellationSignal: signal } : undefined,
  );
}

async function applySessionModelChoice(
  agent: ClientContext,
  sessionId: string,
  matchedModel: string,
  parsed: ParsedConfigOptions,
  configOptions: SessionConfigOption[] | null | undefined,
  legacyModels: LegacyAcpSessionModels | undefined,
  signal?: AbortSignal,
): Promise<ParsedConfigOptions> {
  try {
    const updated = await agent.request(
      methods.agent.session.setConfigOption,
      {
        sessionId,
        configId: 'model',
        value: matchedModel,
      },
      signal ? { cancellationSignal: signal } : undefined,
    );
    const next = parseAcpConfigOptions(updated.configOptions, legacyModels);
    if (!updated.configOptions?.length && next.models.length > 0) {
      next.currentModel = matchedModel;
    }
    return next;
  } catch (error) {
    if (signal?.aborted || !shouldUseLegacyModelFallback(configOptions, legacyModels)) {
      throw error;
    }
    await requestLegacySetModel(agent, sessionId, matchedModel, signal);
    return { ...parsed, currentModel: matchedModel };
  }
}

function isAuthenticationError(error: unknown): boolean {
  const record =
    error && typeof error === 'object'
      ? (error as { message?: unknown; code?: unknown })
      : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof record?.message === 'string'
        ? record.message
        : String(error);
  return (
    /authentication required|auth(?:entication)?[_ ]required|not authenticated|未登录|鉴权/i.test(
      message,
    ) || record?.code === -32000
  );
}

function permissionConfigValueCandidates(permission: CliPermissionTier): string[] {
  switch (permission) {
    case 'read-only':
      return ['read-only'];
    case 'workspace-write':
    case 'workspace-exec':
      return ['workspace-write'];
    case 'full-access':
      return ['danger-full-access', 'full-access', 'bypassPermissions'];
  }
}

function permissionSessionModeCandidates(permission: CliPermissionTier): string[] {
  switch (permission) {
    case 'read-only':
      return ['read-only', 'read_only', 'readonly', 'plan', 'ask'];
    case 'workspace-write':
    case 'workspace-exec':
      return [
        'workspace-write',
        'workspace_write',
        'workspacewrite',
        'acceptedits',
        'accept-edits',
        'accept_edits',
        'edit',
        'auto-edit',
      ];
    case 'full-access':
      return [
        'danger-full-access',
        'danger_full_access',
        'full-access',
        'full_access',
        'fullaccess',
        'bypasspermissions',
        'bypass-permissions',
        'bypass_permissions',
        'yolo',
      ];
  }
}

function isSandboxModeConfigOption(option: SessionConfigOption): boolean {
  if (option.type !== 'select') return false;
  const id = option.id.trim().toLowerCase();
  const category = (option.category ?? '').trim().toLowerCase();
  if (
    id === 'model' ||
    category === 'model' ||
    category === 'model_config' ||
    id === 'reasoning_effort' ||
    category === 'thought_level'
  ) {
    return false;
  }
  const matches = (value: string): boolean =>
    value === 'mode' ||
    value === 'sandbox' ||
    value === 'sandbox_mode' ||
    value === 'permission_mode' ||
    value.endsWith('_mode') ||
    value.endsWith('-mode') ||
    value.includes('sandbox') ||
    value.includes('permission');
  return matches(id) || matches(category);
}

function flattenSelectOptionValues(
  option: SessionConfigOption,
): Array<{ value: string; name: string }> {
  if (option.type !== 'select') return [];
  const out: Array<{ value: string; name: string }> = [];
  for (const item of option.options) {
    if ('group' in item) {
      for (const entry of item.options) {
        out.push({ value: entry.value, name: entry.name });
      }
    } else {
      out.push({ value: item.value, name: item.name });
    }
  }
  return out;
}

async function syncPermissionModeToSession(
  agent: ClientContext,
  sessionId: string,
  permission: CliPermissionTier,
  sessionConfigOptions: SessionConfigOption[] | null | undefined,
  sessionModes: SessionModeState | null | undefined,
): Promise<void> {
  const configOption = sessionConfigOptions?.find(
    (option) => option && isSandboxModeConfigOption(option),
  );
  if (configOption) {
    const candidates = new Set(
      permissionConfigValueCandidates(permission).map((value) => value.toLowerCase()),
    );
    const matched = flattenSelectOptionValues(configOption).find((choice) =>
      candidates.has(choice.value.trim().toLowerCase()),
    );
    if (matched && matched.value !== configOption.currentValue) {
      try {
        await agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: configOption.id,
          value: matched.value,
        });
      } catch {
        // Best-effort permission sync; agents may not support runtime mode changes.
      }
    }
  }

  const availableModes = sessionModes?.availableModes;
  if (availableModes && availableModes.length > 0) {
    const candidates = new Set(
      permissionSessionModeCandidates(permission).map((value) => value.toLowerCase()),
    );
    const matchedMode = availableModes.find((mode) => {
      const id = (mode.id ?? '').trim().toLowerCase();
      const name = (mode.name ?? '').trim().toLowerCase();
      return candidates.has(id) || candidates.has(name);
    });
    if (matchedMode && matchedMode.id !== sessionModes?.currentModeId) {
      try {
        await agent.request(methods.agent.session.setMode, {
          sessionId,
          modeId: matchedMode.id,
        });
      } catch {
        // Best-effort permission sync; agents may not support session/set_mode.
      }
    }
  }
}

export class AcpAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private readonly client: AcpClientManager;
  private readonly profileClients = new Map<string, AcpClientManager>();
  private readonly sessionClients = new Map<string, AcpClientManager>();
  private cachedProbe: AdapterProbeResult | undefined;
  private lastProbedPreferredModel: string | undefined;
  private lastDetected: { installed: boolean; resolvedExecutable?: string } | undefined;
  private readonly transportFactory?: AcpTransportFactory;
  private readonly dataDir?: string;

  constructor(config: AgentConfig, transportFactory?: AcpTransportFactory, dataDir?: string) {
    this.config = config;
    this.transportFactory = transportFactory;
    this.dataDir = dataDir;
    this.client = new AcpClientManager(config, transportFactory, dataDir);
  }

  private usesDshClientProfiles(): boolean {
    return !this.transportFactory && isDshAgentConfig(this.config);
  }

  private normalizeAdditionalRoots(directories?: string[]): string[] {
    if (!directories || directories.length === 0) return [];
    const seen = new Set<string>();
    const roots: string[] = [];
    for (const raw of directories) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) continue;
      const resolved = path.resolve(trimmed);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(resolved);
    }
    return roots;
  }

  private selectTurnClient(request: AdapterTurnRequest): AcpClientManager {
    if (!this.usesDshClientProfiles()) return this.client;
    const dshMode = mapPermissionToDshMode(request.permission);
    if (!dshMode) return this.client;
    const requestedRoots = this.normalizeAdditionalRoots(request.additionalDirectories);
    const effectiveRoots = dshMode === 'danger-full-access' ? [] : requestedRoots;
    const poolKey = `${dshMode}|${effectiveRoots.join('\0')}`;
    const existing = this.profileClients.get(poolKey);
    if (existing) return existing;

    const launchProfile: AcpLaunchProfile = {
      dshPermissionMode: dshMode,
      ...(effectiveRoots.length > 0 ? { dshAdditionalWritableRoots: effectiveRoots } : {}),
      ...(request.cwd ? { workspaceRootFallback: path.resolve(request.cwd) } : {}),
    };
    const created = new AcpClientManager(
      this.config,
      this.transportFactory,
      this.dataDir,
      launchProfile,
    );
    this.profileClients.set(poolKey, created);
    this.evictIdleProfileClients(poolKey);
    return created;
  }

  private evictIdleProfileClients(activeKey: string): void {
    if (this.profileClients.size <= 4) return;
    for (const [key, client] of [...this.profileClients.entries()]) {
      if (this.profileClients.size <= 4) break;
      if (key === activeKey) continue;
      if (client.hasActiveSessions()) continue;
      this.profileClients.delete(key);
      for (const [sessionId, mapped] of [...this.sessionClients.entries()]) {
        if (mapped === client) {
          this.sessionClients.delete(sessionId);
        }
      }
      void client.dispose().catch(() => undefined);
    }
  }

  isConnected(): boolean {
    if (this.client.isConnected()) return true;
    for (const client of this.profileClients.values()) {
      if (client.isConnected()) return true;
    }
    return false;
  }

  hasFreshProbeCache(preferredModel?: string, now = Date.now()): boolean {
    if (!this.cachedProbe) return false;
    if (preferredModel !== this.lastProbedPreferredModel) return false;
    const ttl =
      this.cachedProbe.installed && !this.cachedProbe.error
        ? PROBE_CACHE_HEALTHY_TTL_MS
        : isTransientProbeTimeoutError(this.cachedProbe.error)
          ? PROBE_CACHE_TIMEOUT_TTL_MS
          : this.cachedProbe.installed && Boolean(this.cachedProbe.error)
            ? PROBE_CACHE_ERROR_TTL_MS
            : PROBE_CACHE_NEGATIVE_TTL_MS;
    return now - this.cachedProbe.probedAt < ttl;
  }

  getCachedProbe(): AdapterProbeResult | undefined {
    return this.cachedProbe;
  }

  getKnownInstallInfo(): { installed: boolean; resolvedExecutable?: string } | undefined {
    return this.lastDetected;
  }

  async detectInstalled(): Promise<{ installed: boolean; resolvedExecutable?: string }> {
    if (this.transportFactory) {
      this.lastDetected = { installed: true };
      return this.lastDetected;
    }
    const detection = await detectCommand(this.config.command, this.config.fallbackCommands);
    this.lastDetected = {
      installed: detection.installed,
      ...(detection.resolvedExecutable !== undefined
        ? { resolvedExecutable: detection.resolvedExecutable }
        : {}),
    };
    return this.lastDetected;
  }

  async probe(
    cwd?: string,
    force = false,
    preferredModel?: string,
    signal?: AbortSignal,
  ): Promise<AdapterProbeResult> {
    let overlaySynced = false;
    const now = Date.now();
    if (!force && this.hasFreshProbeCache(preferredModel, now) && this.cachedProbe) {
      if (!this.cachedProbe.error) {
        return {
          ...this.cachedProbe,
          connected: this.isConnected(),
        };
      }
      const overlayChanged = await this.client.syncOverlayIfChanged().catch(() => false);
      overlaySynced = true;
      if (!overlayChanged) {
        return {
          ...this.cachedProbe,
          connected: this.isConnected(),
        };
      }
      this.cachedProbe = undefined;
    }

    if (!overlaySynced) {
      const overlayReset = await this.client.syncOverlayIfChanged().catch(() => false);
      if (overlayReset) {
        this.cachedProbe = undefined;
      }
    }

    const detection = await this.detectInstalled();
    const installed = detection.installed;
    const resolvedExecutable = detection.resolvedExecutable;

    if (!installed) {
      this.lastProbedPreferredModel = preferredModel;
      this.cachedProbe = {
        installed: false,
        connected: false,
        models: [],
        reasoningOptions: [],
        probedAt: now,
      };
      return this.cachedProbe;
    }

    if (!this.config.enabled) {
      this.lastProbedPreferredModel = preferredModel;
      this.cachedProbe = {
        installed: true,
        resolvedExecutable,
        connected: false,
        models: this.cachedProbe?.models ?? [],
        reasoningOptions: this.cachedProbe?.reasoningOptions ?? [],
        probedAt: now,
      };
      return this.cachedProbe;
    }

    const abortMessage = `ACP probe for ${this.config.id} was aborted.`;
    try {
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      const agent = await this.client.ensureConnected(signal);
      const probeCwd = path.resolve(cwd ?? os.tmpdir());
      const created = await raceAgainstAbort(
        agent.request(
          methods.agent.session.new,
          {
            cwd: probeCwd,
            mcpServers: [],
          },
          signal ? { cancellationSignal: signal } : undefined,
        ),
        signal,
        abortMessage,
      );
      const legacyModels = (created as SessionResponseWithLegacyModels).models ?? undefined;
      let parsed = parseAcpConfigOptions(created.configOptions, legacyModels);

      if (preferredModel && parsed.models.length > 0) {
        const matched = matchModelChoice(parsed.models, preferredModel);
        if (matched && matched !== parsed.currentModel) {
          try {
            parsed = await raceAgainstAbort(
              applySessionModelChoice(
                agent,
                created.sessionId,
                matched,
                parsed,
                created.configOptions,
                legacyModels,
                signal,
              ),
              signal,
              abortMessage,
            );
          } catch (error) {
            if (signal?.aborted) {
              throw error;
            }
            // Keep baseline options if setting preferredModel fails
          }
        }
      }

      await raceAgainstAbort(
        agent.request(
          methods.agent.session.close,
          { sessionId: created.sessionId },
          signal ? { cancellationSignal: signal } : undefined,
        ),
        signal,
        abortMessage,
      )
        .catch(() => undefined);
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }

      this.lastProbedPreferredModel = preferredModel;
      this.cachedProbe = {
        installed: true,
        resolvedExecutable,
        connected: true,
        models: parsed.models,
        currentModel: parsed.currentModel,
        reasoningOptions: parsed.reasoningOptions,
        currentReasoningEffort: parsed.currentReasoningEffort,
        probedAt: Date.now(),
      };
      return this.cachedProbe;
    } catch (error) {
      if (signal?.aborted && !this.client.hasActiveSessions()) {
        await this.client.resetConnection().catch(() => undefined);
      }
      const authProbeError = this.formatAuthProbeError(error);
      this.lastProbedPreferredModel = preferredModel;
      this.cachedProbe = {
        installed: true,
        resolvedExecutable,
        connected: authProbeError ? true : this.isConnected(),
        models: [],
        reasoningOptions: [],
        error: authProbeError ?? (error instanceof Error ? error.message : String(error)),
        probedAt: Date.now(),
      };
      return this.cachedProbe;
    }
  }

  private formatAuthProbeError(error: unknown): string | undefined {
    const init = this.client.getInitializeResponse();
    if (!init?.authMethods?.length || !isAuthenticationError(error)) {
      return undefined;
    }

    const agentName = init.agentInfo?.name ?? this.config.name;
    const agentVersion = init.agentInfo?.version;
    const agentLabel = agentVersion ? `${agentName} ${agentVersion}` : agentName;
    const isQoder = /qoder/i.test(`${agentName} ${this.config.id} ${this.config.command}`);
    const loginHint = isQoder
      ? '请运行登录命令（如 qodercli login / qoderclicn login）或设置 QODER_PERSONAL_ACCESS_TOKEN 后刷新探测。'
      : '请先完成该 Agent 的登录/授权后刷新探测。';
    return `${isQoder ? 'Qoder ACP' : 'ACP'} 已连接 (${agentLabel})，但尚未完成登录鉴权 (Authentication required)。${loginHint}`;
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    const absCwd = path.resolve(request.cwd);
    const client = this.selectTurnClient(request);
    const agent = await client.ensureConnected();
    const caps = client.getInitializeResponse()?.agentCapabilities;
    const additionalDirectories =
      request.additionalDirectories &&
      request.additionalDirectories.length > 0 &&
      Boolean(caps?.sessionCapabilities?.additionalDirectories)
        ? request.additionalDirectories
        : undefined;

    let sessionId = request.sessionId;
    let parsedConfig: ParsedConfigOptions = { models: [], reasoningOptions: [] };
    let sessionConfigOptions: SessionConfigOption[] | null | undefined;
    let sessionModes: SessionModeState | null | undefined;
    let legacyModels: LegacyAcpSessionModels | undefined;

    if (sessionId) {
      const previousOwner = this.sessionClients.get(sessionId);
      if (
        previousOwner &&
        previousOwner !== client &&
        previousOwner.hasActiveSession(sessionId)
      ) {
        try {
          const previousAgent = await previousOwner.ensureConnected();
          await previousAgent.request(methods.agent.session.close, { sessionId });
        } catch {
          // Best-effort close on the old profile client before resuming on the target client.
        } finally {
          previousOwner.markSessionClosed(sessionId);
        }
      }
    }

    if (!sessionId) {
      const created = await agent.request(methods.agent.session.new, {
        cwd: absCwd,
        mcpServers: [],
        ...(additionalDirectories ? { additionalDirectories } : {}),
      });
      sessionId = created.sessionId;
      client.markSessionActive(sessionId);
      this.sessionClients.set(sessionId, client);
      sessionConfigOptions = created.configOptions;
      sessionModes = created.modes;
      legacyModels = (created as SessionResponseWithLegacyModels).models ?? undefined;
      parsedConfig = parseAcpConfigOptions(sessionConfigOptions, legacyModels);
    } else if (!client.hasActiveSession(sessionId)) {
      if (caps?.sessionCapabilities?.resume) {
        const resumed = await agent.request(methods.agent.session.resume, {
          sessionId,
          cwd: absCwd,
          mcpServers: [],
          ...(additionalDirectories ? { additionalDirectories } : {}),
        });
        client.markSessionActive(sessionId);
        this.sessionClients.set(sessionId, client);
        sessionConfigOptions = resumed.configOptions;
        sessionModes = resumed.modes;
        legacyModels = (resumed as SessionResponseWithLegacyModels).models ?? undefined;
        parsedConfig = parseAcpConfigOptions(sessionConfigOptions, legacyModels);
      } else if (caps?.loadSession) {
        const loaded = (await agent.request(methods.agent.session.load, {
          sessionId,
          cwd: absCwd,
          mcpServers: [],
          ...(additionalDirectories ? { additionalDirectories } : {}),
        })) as
          | ({
              configOptions?: SessionConfigOption[] | null;
              modes?: SessionModeState | null;
            } & SessionResponseWithLegacyModels)
          | undefined
          | void;
        client.markSessionActive(sessionId);
        this.sessionClients.set(sessionId, client);
        sessionConfigOptions = loaded?.configOptions;
        sessionModes = loaded?.modes;
        legacyModels = loaded?.models ?? undefined;
        parsedConfig = parseAcpConfigOptions(sessionConfigOptions, legacyModels);
      } else {
        throw new Error(`ACP agent "${this.config.id}" does not support session/resume for ${sessionId}`);
      }
    } else {
      this.sessionClients.set(sessionId, client);
      if (this.cachedProbe) {
        parsedConfig = {
          models: this.cachedProbe.models,
          currentModel: this.cachedProbe.currentModel,
          reasoningOptions: this.cachedProbe.reasoningOptions,
          currentReasoningEffort: this.cachedProbe.currentReasoningEffort,
        };
      }
    }

    if (request.permission) {
      await syncPermissionModeToSession(
        agent,
        sessionId,
        request.permission,
        sessionConfigOptions,
        sessionModes,
      );
    }

    callbacks.onSessionCreated?.(sessionId);

    // Apply model override if requested and different
    if (request.model && parsedConfig.models.length > 0) {
      const matchedModel = matchModelChoice(parsedConfig.models, request.model);
      if (!matchedModel) {
        throw new Error(
          `Requested model "${request.model}" not found in ${this.config.id} catalog.`,
        );
      }
      if (matchedModel !== parsedConfig.currentModel) {
        parsedConfig = await applySessionModelChoice(
          agent,
          sessionId,
          matchedModel,
          parsedConfig,
          sessionConfigOptions,
          legacyModels,
        );
      }
    }

    // Apply reasoning effort override if requested and supported by current model
    if (request.reasoningEffort !== undefined && request.reasoningEffort !== '') {
      if (parsedConfig.reasoningOptions.length > 0) {
        const matchedEffort = matchReasoningChoice(
          parsedConfig.reasoningOptions,
          request.reasoningEffort,
        );
        if (!matchedEffort) {
          throw new Error(
            `Requested reasoningEffort "${request.reasoningEffort}" is not supported by the selected model.`,
          );
        }
        if (matchedEffort !== parsedConfig.currentReasoningEffort) {
          const updated = await agent.request(methods.agent.session.setConfigOption, {
            sessionId,
            configId: 'reasoning_effort',
            value: matchedEffort,
          });
          parsedConfig = parseAcpConfigOptions(updated.configOptions, legacyModels);
        }
      }
    }

    callbacks.onConfigOptions?.(
      parsedConfig.models,
      parsedConfig.currentModel,
      parsedConfig.reasoningOptions,
      parsedConfig.currentReasoningEffort,
    );

    const turnStartMs = Date.now();
    let outputText = '';
    let thoughtSummary = '';
    let latestUsage: UsageInfo | undefined;

    const unregister = client.registerSessionListener(sessionId, {
      onText: (chunk) => {
        outputText += chunk;
        callbacks.onText?.(chunk);
      },
      onThought: (chunk) => {
        thoughtSummary += chunk;
        callbacks.onThought?.(chunk);
      },
      onToolCall: (activity) => {
        callbacks.onToolCall?.(activity);
      },
      onToolResult: (callId, status, preview) => {
        callbacks.onToolResult?.(callId, status, preview);
      },
      onImage: (artifact) => {
        callbacks.onImage?.(artifact);
      },
      onUsage: (usage) => {
        const enriched =
          enrichDshUsageFromDisk(
            this.config?.id,
            sessionId,
            request.cwd,
            request.prompt,
            turnStartMs,
            usage,
            false,
          ) ?? usage;
        latestUsage = enriched;
        callbacks.onUsage?.(enriched);
      },
      onConfigOptions: (models, currentModel, reasoningOptions, currentReasoningEffort) => {
        parsedConfig = {
          models,
          currentModel,
          reasoningOptions: reasoningOptions ?? [],
          currentReasoningEffort,
        };
        callbacks.onConfigOptions?.(models, currentModel, reasoningOptions, currentReasoningEffort);
      },
      onPermissionRequest: callbacks.onPermissionRequest,
    });

    try {
      const promptRes = await agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: request.prompt }],
      });

      const promptUsage = promptRes.usage;
      if (promptUsage) {
        const nextUsage: UsageInfo = {
          ...(latestUsage ?? { used: promptUsage.totalTokens, size: 0 }),
          totalTokens: promptUsage.totalTokens,
          inputTokens: promptUsage.inputTokens,
          outputTokens: promptUsage.outputTokens,
          ...(typeof promptUsage.thoughtTokens === 'number' &&
          Number.isFinite(promptUsage.thoughtTokens)
            ? { thoughtTokens: promptUsage.thoughtTokens }
            : {}),
          ...(typeof promptUsage.cachedReadTokens === 'number' &&
          Number.isFinite(promptUsage.cachedReadTokens)
            ? { cachedInputTokens: promptUsage.cachedReadTokens }
            : {}),
          ...(typeof promptUsage.cachedWriteTokens === 'number' &&
          Number.isFinite(promptUsage.cachedWriteTokens)
            ? { cachedWriteTokens: promptUsage.cachedWriteTokens }
            : {}),
        };
        if (!isSameUsageInfo(latestUsage, nextUsage)) {
          latestUsage = nextUsage;
          callbacks.onUsage?.(nextUsage);
        }
      } else {
        const finalEnriched = enrichDshUsageFromDisk(
          this.config?.id,
          sessionId,
          request.cwd,
          request.prompt,
          turnStartMs,
          latestUsage,
          true,
        );
        if (finalEnriched && !isSameUsageInfo(latestUsage, finalEnriched)) {
          latestUsage = finalEnriched;
          callbacks.onUsage?.(finalEnriched);
        }
      }

      if (this.cachedProbe && parsedConfig.models.length > 0) {
        this.cachedProbe = {
          ...this.cachedProbe,
          models: parsedConfig.models,
          currentModel: parsedConfig.currentModel,
          reasoningOptions: parsedConfig.reasoningOptions,
          currentReasoningEffort: parsedConfig.currentReasoningEffort,
          probedAt: Date.now(),
        };
      }

      return {
        sessionId,
        stopReason: promptRes.stopReason,
        outputText: outputText.trim(),
        ...(thoughtSummary.trim() ? { thoughtSummary: thoughtSummary.trim() } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        models: parsedConfig.models,
        currentModel: parsedConfig.currentModel,
        reasoningOptions: parsedConfig.reasoningOptions,
        currentReasoningEffort: parsedConfig.currentReasoningEffort,
      };
    } finally {
      unregister();
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const client = this.sessionClients.get(sessionId) ?? this.client;
    if (!client.isConnected()) return;
    const agent = await client.ensureConnected();
    await agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    const client = this.sessionClients.get(sessionId) ?? this.client;
    if (!client.hasActiveSession(sessionId)) return;
    try {
      const agent = await client.ensureConnected();
      await agent.request(methods.agent.session.close, { sessionId });
    } finally {
      client.markSessionClosed(sessionId);
      if (this.sessionClients.get(sessionId) === client) {
        this.sessionClients.delete(sessionId);
      }
    }
  }

  async dispose(): Promise<void> {
    const pooledClients = [...this.profileClients.values()];
    this.profileClients.clear();
    this.sessionClients.clear();
    await Promise.allSettled(pooledClients.map((client) => client.dispose()));
    await this.client.dispose();
  }
}
