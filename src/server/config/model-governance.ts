import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  ModelGovernanceConfig,
  ModelGovernancePolicy,
  ModelOption,
} from '../../shared/types.js';

export const MODEL_GOVERNANCE_FILE = 'model-governance.json';
export const MAX_MODEL_PATTERN_LENGTH = 160;
export const MAX_MODEL_TIER_LENGTH = 24;
export const MAX_MODEL_NOTE_LENGTH = 120;

const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const FORBIDDEN_DOT_RE = /\s*[\u00b7\u2022\u2027\u30fb]\s*/g;

export const ModelGovernancePolicySchema = z.object({
  hiddenModels: z.array(z.string()).optional(),
  blockedModels: z.array(z.string()).optional(),
  pinnedModels: z.array(z.string()).optional(),
  priority: z.array(z.string()).optional(),
  modelTiers: z.record(z.string(), z.string()).optional(),
  modelNotes: z.record(z.string(), z.string()).optional(),
});

export const ModelGovernanceConfigSchema = ModelGovernancePolicySchema.extend({
  agents: z.record(z.string(), ModelGovernancePolicySchema).optional(),
});

export type ModelGovernancePolicyInput = ModelGovernancePolicy & {
  priority?: string[];
};

export type ModelGovernanceConfigInput = Omit<ModelGovernanceConfig, 'agents'> & {
  priority?: string[];
  agents?: Record<string, ModelGovernancePolicyInput>;
};

function clipGovernanceText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let cut = text.slice(0, maxLen);
  if (/[\ud800-\udbff]$/.test(cut)) {
    cut = cut.slice(0, -1);
  }
  return cut.trimEnd();
}

export function sanitizeModelGovernanceText(raw: string, maxLen?: number): string {
  if (typeof raw !== 'string') return '';
  const clean = raw
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(FORBIDDEN_DOT_RE, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen)) return clean;
  return clipGovernanceText(clean, Math.floor(maxLen));
}

export function sanitizeGovernanceTier(raw: string): string {
  return sanitizeModelGovernanceText(raw, MAX_MODEL_TIER_LENGTH);
}

export function sanitizeGovernanceNote(raw: string): string {
  return sanitizeModelGovernanceText(raw, MAX_MODEL_NOTE_LENGTH);
}

function normalizePatternList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeTextMap(
  raw: unknown,
  sanitize: (value: string) => string,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.trim();
    if (!key) continue;
    const value = sanitize(rawValue);
    if (!value) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeModelGovernancePolicy(
  policy: ModelGovernancePolicyInput | null | undefined,
): ModelGovernancePolicy | undefined {
  if (!policy || typeof policy !== 'object') return undefined;
  const hiddenModels = normalizePatternList(policy.hiddenModels);
  const blockedModels = normalizePatternList(policy.blockedModels);
  const pinnedSource = policy.pinnedModels !== undefined ? policy.pinnedModels : policy.priority;
  const pinnedModels = normalizePatternList(pinnedSource);
  const modelTiers = normalizeTextMap(policy.modelTiers, sanitizeGovernanceTier);
  const modelNotes = normalizeTextMap(policy.modelNotes, sanitizeGovernanceNote);

  const normalized: ModelGovernancePolicy = {};
  if (hiddenModels) normalized.hiddenModels = hiddenModels;
  if (blockedModels) normalized.blockedModels = blockedModels;
  if (pinnedModels) normalized.pinnedModels = pinnedModels;
  if (modelTiers) normalized.modelTiers = modelTiers;
  if (modelNotes) normalized.modelNotes = modelNotes;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeModelGovernanceConfig(
  config: ModelGovernanceConfigInput | null | undefined,
): ModelGovernanceConfig | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const base = normalizeModelGovernancePolicy(config);
  const agents: Record<string, ModelGovernancePolicy> = {};
  if (config.agents && typeof config.agents === 'object' && !Array.isArray(config.agents)) {
    for (const [rawAgentId, rawPolicy] of Object.entries(config.agents)) {
      const agentId = rawAgentId.trim();
      if (!agentId) continue;
      const normalizedPolicy = normalizeModelGovernancePolicy(rawPolicy);
      if (normalizedPolicy) agents[agentId] = normalizedPolicy;
    }
  }
  const hasAgents = Object.keys(agents).length > 0;
  if (!base && !hasAgents) return undefined;
  return {
    ...(base ?? {}),
    ...(hasAgents ? { agents } : {}),
  };
}

/**
 * Read-only loader for the external `<dataDir>/model-governance.json` override.
 * Never creates directories or files and never writes to disk.
 */
export function loadExternalModelGovernance(
  dataDir: string,
  options?: { silent?: boolean },
): ModelGovernanceConfig | undefined {
  const filePath = path.join(dataDir, MODEL_GOVERNANCE_FILE);
  if (!existsSync(filePath)) return undefined;

  const warn = (message: string): void => {
    if (options?.silent) return;
    process.stderr.write(`[agent-commander] ${message}\n`);
  };

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    warn(
      `Failed to read ${MODEL_GOVERNANCE_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    warn(
      `Invalid JSON in ${MODEL_GOVERNANCE_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }

  const parsed = ModelGovernanceConfigSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    warn(`Invalid ${MODEL_GOVERNANCE_FILE} schema: ${issues}`);
    return undefined;
  }
  return normalizeModelGovernanceConfig(parsed.data);
}

export function getExternalModelGovernanceStamp(dataDir: string): string {
  try {
    const stat = statSync(path.join(dataDir, MODEL_GOVERNANCE_FILE));
    return `${Math.floor(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return 'none';
  }
}

function decodeGovernedOpaqueModelValue(value: string): { provider?: string; modelId: string } {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    try {
      const decoded = JSON.parse(trimmed) as unknown;
      if (Array.isArray(decoded) && decoded.length >= 2) {
        const provider = String(decoded[0] ?? '').trim();
        const modelId = String(decoded[1] ?? '').trim();
        if (provider && modelId) {
          return { provider, modelId };
        }
        if (modelId) {
          return { modelId };
        }
      }
    } catch {
      // Ignore malformed JSON and treat the value as a plain model identifier.
    }
  }
  return { modelId: trimmed };
}

function computeCompanionModelSlug(
  agentId: string,
  option: Pick<ModelOption, 'value' | 'name' | 'provider'>,
): { slug: string; suffix: string } {
  const { provider, modelId } = decodeGovernedOpaqueModelValue(option.value ?? '');
  const rawSuffix = provider ? `${provider}/${modelId}` : modelId;
  const cleanedSuffix = rawSuffix
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .replace(/::/g, '/')
    .replace(/\s+/g, '-')
    .replace(/^-+/, '');

  let candidate = `${agentId}/${cleanedSuffix || 'model'}`;
  if (candidate.length > 160) {
    const fallbackName = sanitizeModelGovernanceText(option.name ?? '', 80)
      .replace(/::/g, '/')
      .replace(/\s+/g, '-')
      .replace(/^-+/, '');
    candidate = `${agentId}/${fallbackName || 'model'}`.slice(0, 160);
  }
  const prefix = `${agentId}/`;
  const suffix = candidate.startsWith(prefix) ? candidate.slice(prefix.length) : cleanedSuffix;
  return { slug: candidate, suffix };
}

function pushUniqueKey(list: string[], value: string | undefined): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (!trimmed) return;
  const lower = trimmed.toLowerCase();
  if (list.some((existing) => existing.toLowerCase() === lower)) return;
  list.push(trimmed);
}

interface ModelMatchKeys {
  unprefixed: string[];
  full: string[];
}

function buildModelMatchKeys(
  agentId: string,
  option: Pick<ModelOption, 'value' | 'name' | 'provider'>,
): ModelMatchKeys {
  const rawValue = typeof option.value === 'string' ? option.value.trim() : '';
  const decoded = decodeGovernedOpaqueModelValue(rawValue);
  const explicitProvider = typeof option.provider === 'string' ? option.provider.trim() : '';
  const { slug, suffix } = computeCompanionModelSlug(agentId, option);

  const unprefixed: string[] = [];
  pushUniqueKey(unprefixed, rawValue);
  pushUniqueKey(unprefixed, decoded.modelId);
  if (decoded.provider && decoded.modelId) {
    pushUniqueKey(unprefixed, `${decoded.provider}/${decoded.modelId}`);
  }
  if (explicitProvider && decoded.modelId) {
    pushUniqueKey(unprefixed, `${explicitProvider}/${decoded.modelId}`);
  }
  pushUniqueKey(unprefixed, suffix);
  pushUniqueKey(unprefixed, option.name);

  const full = [...unprefixed];
  pushUniqueKey(full, slug);
  if (rawValue) pushUniqueKey(full, `${agentId}/${rawValue}`);
  return { unprefixed, full };
}

function buildRequestedModelMatchKeys(agentId: string, requestedModel: string): ModelMatchKeys {
  const raw = requestedModel.trim();
  const keys = buildModelMatchKeys(agentId, { value: raw, name: raw });
  const prefix = `${agentId}/`;
  if (raw.toLowerCase().startsWith(prefix.toLowerCase())) {
    const suffix = raw.slice(prefix.length).trim();
    if (suffix) {
      const suffixKeys = buildModelMatchKeys(agentId, { value: suffix, name: suffix });
      for (const key of suffixKeys.unprefixed) pushUniqueKey(keys.unprefixed, key);
      for (const key of suffixKeys.full) pushUniqueKey(keys.full, key);
    }
  }
  return keys;
}

/**
 * Anchored, case-insensitive simple glob matcher (`*` any sequence, `?` one char).
 * Iterative with single-star backtracking so it runs in polynomial time and can
 * never trigger regex catastrophic backtracking (zero ReDoS).
 */
function globMatchesModelPattern(pattern: string, candidate: string): boolean {
  const p = pattern.toLowerCase();
  const t = candidate.toLowerCase();
  let pIndex = 0;
  let tIndex = 0;
  let starIndex = -1;
  let nextTextIndex = 0;
  while (tIndex < t.length) {
    const pChar = p[pIndex];
    if (pIndex < p.length && (pChar === '?' || pChar === t[tIndex])) {
      pIndex += 1;
      tIndex += 1;
    } else if (pIndex < p.length && pChar === '*') {
      starIndex = pIndex;
      nextTextIndex = tIndex;
      pIndex += 1;
    } else if (starIndex !== -1) {
      pIndex = starIndex + 1;
      nextTextIndex += 1;
      tIndex = nextTextIndex;
    } else {
      return false;
    }
  }
  while (pIndex < p.length && p[pIndex] === '*') {
    pIndex += 1;
  }
  return pIndex === p.length;
}

function patternMatchesAnyCandidate(pattern: string, candidates: string[]): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_PATTERN_LENGTH) return false;
  return candidates.some((candidate) => globMatchesModelPattern(trimmed, candidate));
}

function patternMatchesModelKeys(
  agentId: string,
  pattern: string,
  keys: ModelMatchKeys,
): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_PATTERN_LENGTH) return false;
  if (patternMatchesAnyCandidate(trimmed, keys.full)) return true;
  const prefix = `${agentId}/`;
  if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    const remainder = trimmed.slice(prefix.length).trim();
    if (remainder && patternMatchesAnyCandidate(remainder, keys.unprefixed)) {
      return true;
    }
  }
  return false;
}

function hasGlobWildcard(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?');
}

function countNonWildcardChars(pattern: string): number {
  let count = 0;
  for (const ch of pattern) {
    if (ch !== '*' && ch !== '?') count += 1;
  }
  return count;
}

function findFirstMatchingPatternIndex(
  agentId: string,
  patterns: string[] | undefined,
  keys: ModelMatchKeys,
): number | undefined {
  if (!patterns?.length) return undefined;
  for (let index = 0; index < patterns.length; index += 1) {
    const rawPattern = patterns[index];
    if (typeof rawPattern !== 'string') continue;
    const pattern = rawPattern.trim();
    if (!pattern || pattern.length > MAX_MODEL_PATTERN_LENGTH) continue;
    if (patternMatchesModelKeys(agentId, pattern, keys)) return index;
  }
  return undefined;
}

function findGovernanceMapValue(
  agentId: string,
  option: Pick<ModelOption, 'value' | 'name' | 'provider'>,
  map: Record<string, string> | undefined,
): string | undefined {
  if (!map) return undefined;
  const keys = buildModelMatchKeys(agentId, option);
  let best:
    | { value: string; exact: boolean; specificity: number; key: string }
    | undefined;
  for (const [rawKey, rawValue] of Object.entries(map)) {
    if (typeof rawValue !== 'string') continue;
    const pattern = rawKey.trim();
    if (!pattern || pattern.length > MAX_MODEL_PATTERN_LENGTH) continue;
    if (!patternMatchesModelKeys(agentId, pattern, keys)) continue;
    const candidate = {
      value: rawValue,
      exact: !hasGlobWildcard(pattern),
      specificity: countNonWildcardChars(pattern),
      key: pattern,
    };
    if (
      !best ||
      (candidate.exact && !best.exact) ||
      (candidate.exact === best.exact &&
        (candidate.specificity > best.specificity ||
          (candidate.specificity === best.specificity &&
            candidate.key.localeCompare(best.key) < 0)))
    ) {
      best = candidate;
    }
  }
  return best?.value;
}

export function formatGovernanceDescription(
  baseDescription: string | undefined,
  tier: string | undefined,
  note: string | undefined,
  maxLen = 200,
): string | undefined {
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 0;
  if (limit <= 0) return undefined;

  const cleanTier = typeof tier === 'string' ? sanitizeGovernanceTier(tier) : '';
  const cleanNote = typeof note === 'string' ? sanitizeGovernanceNote(note) : '';
  const tag = cleanTier
    ? /^\[[^\]]+\]$/.test(cleanTier)
      ? cleanTier
      : `[${cleanTier}]`
    : '';

  let prefix = '';
  if (tag && cleanNote) {
    prefix = cleanNote.toLowerCase().startsWith(tag.toLowerCase())
      ? cleanNote
      : `${tag} ${cleanNote}`;
  } else if (tag) {
    prefix = tag;
  } else if (cleanNote) {
    prefix = cleanNote;
  }

  const cleanBase =
    typeof baseDescription === 'string'
      ? sanitizeModelGovernanceText(baseDescription)
      : '';
  if (!prefix && !cleanBase) return undefined;
  if (!prefix) return clipGovernanceText(cleanBase, limit) || undefined;
  if (!cleanBase) return clipGovernanceText(prefix, limit) || undefined;
  if (prefix.length >= limit) return clipGovernanceText(prefix, limit) || undefined;

  const baseBudget = limit - prefix.length - 3; // " | "
  if (baseBudget <= 0) return clipGovernanceText(prefix, limit) || undefined;
  const clippedBase = clipGovernanceText(cleanBase, baseBudget);
  if (!clippedBase) return clipGovernanceText(prefix, limit) || undefined;
  return `${prefix} | ${clippedBase}`;
}

export function applyModelGovernance(
  agentId: string,
  rawModels: ModelOption[],
  policy: ModelGovernancePolicy,
  options?: { includeHidden?: boolean; maxDescriptionLen?: number },
): { models: ModelOption[]; hiddenCount: number; blockedCount: number } {
  const includeHidden = options?.includeHidden === true;
  const maxDescriptionLen = options?.maxDescriptionLen ?? 200;
  const pinnedPatterns = policy.pinnedModels ?? [];
  let hiddenCount = 0;
  let blockedCount = 0;
  const keptPinned: Array<{ option: ModelOption; pinRank: number; originalIndex: number }> = [];
  const keptUnpinned: ModelOption[] = [];

  for (let index = 0; index < rawModels.length; index += 1) {
    const model = rawModels[index];
    if (!model) continue;
    const keys = buildModelMatchKeys(agentId, model);
    const blockedMatch = findFirstMatchingPatternIndex(agentId, policy.blockedModels, keys);
    const hiddenMatch = findFirstMatchingPatternIndex(agentId, policy.hiddenModels, keys);
    const isBlocked = blockedMatch !== undefined;
    const isHidden = isBlocked || hiddenMatch !== undefined;
    if (isBlocked) {
      blockedCount += 1;
    } else if (hiddenMatch !== undefined) {
      hiddenCount += 1;
    }
    if (!includeHidden && isHidden) continue;

    const pinRank = findFirstMatchingPatternIndex(agentId, pinnedPatterns, keys);
    const rawTier = findGovernanceMapValue(agentId, model, policy.modelTiers);
    const rawNote = findGovernanceMapValue(agentId, model, policy.modelNotes);
    const tier = rawTier ? sanitizeGovernanceTier(rawTier) : '';
    const note = rawNote ? sanitizeGovernanceNote(rawNote) : '';

    const next: ModelOption = { ...model };
    if (tier) next.tier = tier;
    else delete next.tier;
    if (note) next.note = note;
    else delete next.note;
    if (pinRank !== undefined) next.pinned = true;
    else delete next.pinned;
    if (isHidden) next.hidden = true;
    else delete next.hidden;
    if (isBlocked) next.blocked = true;
    else delete next.blocked;
    const governedDescription = formatGovernanceDescription(
      model.description,
      tier || undefined,
      note || undefined,
      maxDescriptionLen,
    );
    if (governedDescription !== undefined) next.description = governedDescription;
    else delete next.description;

    if (pinRank !== undefined) {
      keptPinned.push({ option: next, pinRank, originalIndex: index });
    } else {
      keptUnpinned.push(next);
    }
  }

  keptPinned.sort((a, b) => {
    if (a.pinRank !== b.pinRank) return a.pinRank - b.pinRank;
    return a.originalIndex - b.originalIndex;
  });

  return {
    models: [...keptPinned.map((entry) => entry.option), ...keptUnpinned],
    hiddenCount,
    blockedCount,
  };
}

function findMatchingRawModelOption(
  agentId: string,
  requestedModel: string,
  rawModels: ModelOption[] | undefined,
): ModelOption | undefined {
  if (!rawModels?.length) return undefined;
  const requested = requestedModel.trim();
  if (!requested) return undefined;
  const requestedKeys = buildRequestedModelMatchKeys(agentId, requested);
  const requestedCandidates = new Set(
    [...requestedKeys.unprefixed, ...requestedKeys.full].map((key) => key.toLowerCase()),
  );
  const requestedLower = requested.toLowerCase();
  for (const model of rawModels) {
    if (!model) continue;
    const optionKeys = buildModelMatchKeys(agentId, model);
    const optionCandidates = [...optionKeys.unprefixed, ...optionKeys.full];
    if (
      optionCandidates.some(
        (candidate) =>
          candidate.toLowerCase() === requestedLower ||
          requestedCandidates.has(candidate.toLowerCase()),
      )
    ) {
      return model;
    }
  }
  return undefined;
}

export function isModelBlockedByGovernance(
  agentId: string,
  requestedModel: string | undefined,
  policy: ModelGovernancePolicy,
  rawModels?: ModelOption[],
): { blocked: boolean; matchedPattern?: string } {
  const requested = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (!requested) return { blocked: false };

  const patterns = policy.blockedModels;
  if (!Array.isArray(patterns) || patterns.length === 0) return { blocked: false };

  const validPatterns: string[] = [];
  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string') continue;
    const pattern = rawPattern.trim();
    if (!pattern || pattern.length > MAX_MODEL_PATTERN_LENGTH) continue;
    validPatterns.push(pattern);
  }
  if (validPatterns.length === 0) return { blocked: false };

  const keySets: ModelMatchKeys[] = [buildRequestedModelMatchKeys(agentId, requested)];
  const matchedRaw = findMatchingRawModelOption(agentId, requested, rawModels);
  if (matchedRaw) {
    keySets.push(buildModelMatchKeys(agentId, matchedRaw));
  }

  for (const pattern of validPatterns) {
    if (keySets.some((keys) => patternMatchesModelKeys(agentId, pattern, keys))) {
      return { blocked: true, matchedPattern: pattern };
    }
  }
  return { blocked: false };
}

function lookupAgentPolicy(
  agents: Record<string, ModelGovernancePolicy> | undefined,
  agentId: string,
): ModelGovernancePolicy | undefined {
  if (!agents) return undefined;
  const direct = agents[agentId];
  if (direct) return direct;
  const lower = agentId.toLowerCase();
  for (const [key, value] of Object.entries(agents)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function normalizeConfigParts(config: ModelGovernanceConfigInput | undefined): {
  globalPolicy?: ModelGovernancePolicy;
  agents?: Record<string, ModelGovernancePolicy>;
} {
  const normalized = normalizeModelGovernanceConfig(config);
  if (!normalized) return {};
  const { agents, ...global } = normalized;
  return {
    ...(Object.keys(global).length > 0 ? { globalPolicy: global } : {}),
    ...(agents ? { agents } : {}),
  };
}

function mergePatternLists(lists: Array<string[] | undefined>): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeTextMaps(
  maps: Array<Record<string, string> | undefined>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const map of maps) {
    if (!map) continue;
    for (const [rawKey, rawValue] of Object.entries(map)) {
      if (typeof rawValue !== 'string') continue;
      const key = rawKey.trim();
      if (!key) continue;
      const lower = key.toLowerCase();
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === lower && existingKey !== key) {
          delete out[existingKey];
        }
      }
      out[key] = rawValue;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveEffectiveAgentGovernance(
  agentId: string,
  sources: {
    settingsGlobal?: ModelGovernanceConfig;
    agentConfig?: ModelGovernancePolicy;
    external?: ModelGovernanceConfig;
  },
): ModelGovernancePolicy {
  const settingsParts = normalizeConfigParts(sources.settingsGlobal);
  const externalParts = normalizeConfigParts(sources.external);
  const agentConfigPolicy = normalizeModelGovernancePolicy(sources.agentConfig);
  const settingsAgentPolicy = lookupAgentPolicy(settingsParts.agents, agentId);
  const externalAgentPolicy = lookupAgentPolicy(externalParts.agents, agentId);
  const settingsGlobalPolicy = settingsParts.globalPolicy;
  const externalGlobalPolicy = externalParts.globalPolicy;

  const arrayLayers = [
    agentConfigPolicy,
    settingsAgentPolicy,
    externalAgentPolicy,
    settingsGlobalPolicy,
    externalGlobalPolicy,
  ];
  const hiddenModels = mergePatternLists(arrayLayers.map((layer) => layer?.hiddenModels));
  const blockedModels = mergePatternLists(arrayLayers.map((layer) => layer?.blockedModels));
  const pinnedModels = mergePatternLists(arrayLayers.map((layer) => layer?.pinnedModels));

  const modelTiers = mergeTextMaps([
    externalGlobalPolicy?.modelTiers,
    settingsGlobalPolicy?.modelTiers,
    externalAgentPolicy?.modelTiers,
    settingsAgentPolicy?.modelTiers,
    agentConfigPolicy?.modelTiers,
  ]);
  const modelNotes = mergeTextMaps([
    externalGlobalPolicy?.modelNotes,
    settingsGlobalPolicy?.modelNotes,
    externalAgentPolicy?.modelNotes,
    settingsAgentPolicy?.modelNotes,
    agentConfigPolicy?.modelNotes,
  ]);

  const resolved: ModelGovernancePolicy = {};
  if (hiddenModels) resolved.hiddenModels = hiddenModels;
  if (blockedModels) resolved.blockedModels = blockedModels;
  if (pinnedModels) resolved.pinnedModels = pinnedModels;
  if (modelTiers) resolved.modelTiers = modelTiers;
  if (modelNotes) resolved.modelNotes = modelNotes;
  return resolved;
}
