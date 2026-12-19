import type { ModelOption, ReasoningOption } from './types.js';

export const HOST_MODELS: ModelOption[] = [
  { value: 'inherit', name: 'Inherit (跟随当前主会话模型)', provider: 'Default' },
  { value: 'Gemini Neon', name: 'Gemini Neon', provider: 'Gemini' },
  { value: 'Gemini Carbon', name: 'Gemini Carbon', provider: 'Gemini' },
  { value: 'Gemini Helium', name: 'Gemini Helium', provider: 'Gemini' },
  { value: 'Gemini Hydrogen', name: 'Gemini Hydrogen', provider: 'Gemini' },
  { value: 'Orchestrator (Neon)', name: 'Orchestrator (Neon)', provider: 'Orchestrator' },
  { value: 'Orchestrator (Carbon)', name: 'Orchestrator (Carbon)', provider: 'Orchestrator' },
];

export type HostGeminiFamily = 'Gemini Neon' | 'Gemini Carbon' | 'Gemini Helium' | 'Gemini Hydrogen';

export type HostReasoningEffort = 'Low' | 'Medium' | 'High' | 'XHigh';

const HOST_GEMINI_FAMILIES: HostGeminiFamily[] = [
  'Gemini Neon',
  'Gemini Carbon',
  'Gemini Helium',
  'Gemini Hydrogen',
];

const HOST_REASONING_EFFORTS: HostReasoningEffort[] = ['Low', 'Medium', 'High', 'XHigh'];

const HOST_GEMINI_MODEL_PATTERN =
  /^Gemini\s+(Neon|Carbon|Helium|Hydrogen)(?:\s*\(\s*(Low|Medium|High|XHigh)\s*\))?$/i;

function canonicalHostFamily(value: string): HostGeminiFamily | undefined {
  const normalized = value.trim().replace(/\s+/g, ' ').toLowerCase();
  return HOST_GEMINI_FAMILIES.find((family) => family.toLowerCase() === normalized);
}

function canonicalHostEffort(value?: string): HostReasoningEffort | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  return HOST_REASONING_EFFORTS.find((effort) => effort.toLowerCase() === normalized);
}

function clampHostEffort(
  family: HostGeminiFamily,
  effort: HostReasoningEffort,
): HostReasoningEffort {
  if (family === 'Gemini Carbon' && effort === 'XHigh') return 'High';
  return effort;
}

export function hostReasoningEffortsForFamily(family: HostGeminiFamily): HostReasoningEffort[] {
  return family === 'Gemini Carbon' ? ['Low', 'Medium', 'High'] : ['Low', 'Medium', 'High', 'XHigh'];
}

export function parseHostGeminiModel(
  model?: string,
): { family: HostGeminiFamily; effort?: HostReasoningEffort } | undefined {
  if (!model) return undefined;
  const match = HOST_GEMINI_MODEL_PATTERN.exec(model.trim());
  if (!match) return undefined;
  const family = canonicalHostFamily(`Gemini ${match[1]}`);
  if (!family) return undefined;
  const effort = canonicalHostEffort(match[2]);
  return effort ? { family, effort } : { family };
}

export function hostReasoningStateForModel(model?: string): {
  options: ReasoningOption[];
  current?: HostReasoningEffort;
} {
  const parsed = parseHostGeminiModel(model);
  if (!parsed) return { options: [] };
  const options = hostReasoningEffortsForFamily(parsed.family).map((value) => ({
    value,
    name: value,
  }));
  const fallback: HostReasoningEffort =
    parsed.family === 'Gemini Carbon' ? 'Medium' : 'High';
  const current = parsed.effort ? clampHostEffort(parsed.family, parsed.effort) : fallback;
  return { options, current };
}

export function hostReasoningOptionsForModel(model?: string): ReasoningOption[] {
  return hostReasoningStateForModel(model).options;
}

export function resolveHostModel(model?: string, reasoningEffort?: string): string {
  if (!model) return 'inherit';
  const trimmed = model.trim();
  if (!trimmed || trimmed.toLowerCase() === 'inherit') return 'inherit';
  const parsed = parseHostGeminiModel(trimmed);
  if (!parsed) return trimmed;

  const allowed = hostReasoningEffortsForFamily(parsed.family);
  const explicitEffort = canonicalHostEffort(reasoningEffort);
  const resolvedExplicit = explicitEffort
    ? allowed.includes(explicitEffort)
      ? explicitEffort
      : clampHostEffort(parsed.family, explicitEffort)
    : undefined;
  const embeddedEffort = parsed.effort ? clampHostEffort(parsed.family, parsed.effort) : undefined;
  const defaultEffort: HostReasoningEffort =
    parsed.family === 'Gemini Carbon' ? 'Medium' : 'High';
  const effort = resolvedExplicit && allowed.includes(resolvedExplicit)
    ? resolvedExplicit
    : embeddedEffort && allowed.includes(embeddedEffort)
      ? embeddedEffort
      : defaultEffort;
  return `${parsed.family} (${effort})`;
}
