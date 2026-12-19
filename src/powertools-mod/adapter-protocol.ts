import path from 'node:path';
import type { AgentConfig, ModelOption, ReasoningOption } from '../shared/types.js';
import { type CompanionPermissionTier, extractTargetPaths } from '../server/permissions/policy.js';

export const COMPANION_PROTOCOL_VERSION = 1;
export const COMPANION_MAX_MODELS = 128;
export const COMPANION_MAX_THINKING_CHARS = 24 * 1024;
export const COMPANION_MAX_DIAGNOSTIC_CHARS = 4000;

export const ALLOWED_COMPANION_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

export type CompanionEffort = (typeof ALLOWED_COMPANION_EFFORTS)[number];

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const FORBIDDEN_DOT_RE = /\s*[\u00b7\u2022\u2027\u30fb]\s*/g;
const COMPACT_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

export interface ProbeRequest {
  protocolVersion?: number;
  action?: string;
  adapterId?: string;
  modId?: string;
}

export interface ProbeModelEntry {
  model: string;
  displayName?: string;
  description?: string;
  contextWindow?: number;
  supportedEfforts?: string[];
  defaultEffort?: string;
}

export interface ProbeResponse {
  available: boolean;
  version?: string;
  defaultModel?: string;
  defaultEffort?: string;
  models?: ProbeModelEntry[];
  error?: string;
}

export interface RunRequest {
  protocolVersion?: number;
  action?: string;
  adapterId?: string;
  modId?: string;
  prompt?: string;
  systemPrompt?: string;
  cwd?: string;
  permission?: CompanionPermissionTier;
  model?: string;
  reasoningEffort?: string;
  sessionId?: string;
  ephemeral?: boolean;
}

export type NdjsonEvent =
  | {
      type: 'init';
      sessionId?: string;
      model?: string;
      contextWindow?: number;
    }
  | {
      type: 'phase';
      phase: 'starting' | 'thinking' | 'tool' | 'answering' | 'finishing';
    }
  | {
      type: 'thinking';
      text: string;
    }
  | {
      type: 'tool_start';
      id: string;
      name: string;
      path?: string;
    }
  | {
      type: 'tool_end';
      id: string;
      ok: boolean;
      path?: string;
      added?: number;
      removed?: number;
      output?: string;
    }
  | {
      type: 'delta';
      text: string;
    }
  | {
      type: 'usage';
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens: number;
      totalTokens: number;
      contextWindow?: number;
    }
  | {
      type: 'done';
      text: string;
      sessionId?: string;
      model?: string;
      resumeCommand?: string;
      usage?: {
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens: number;
        totalTokens: number;
      };
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };

export function sanitizeCompanionLabel(raw: string, maxLen = 160): string {
  if (typeof raw !== 'string') return '';
  const clean = raw
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(FORBIDDEN_DOT_RE, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? clean.slice(0, maxLen).trimEnd() : clean;
}

export function isValidCompanionModelSlug(slug: string): boolean {
  if (typeof slug !== 'string') return false;
  const trimmed = slug.trim();
  return (
    Boolean(trimmed) &&
    trimmed.length <= 160 &&
    trimmed !== 'default' &&
    !trimmed.startsWith('-') &&
    !trimmed.includes('::') &&
    !CONTROL_CHARS_RE.test(slug)
  );
}

export function isValidCompanionSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === 'string' &&
    COMPACT_SESSION_ID_RE.test(sessionId) &&
    !CONTROL_CHARS_RE.test(sessionId)
  );
}

export function normalizeCompanionEfforts(options: ReasoningOption[]): string[] {
  const allowed = new Set<string>(ALLOWED_COMPANION_EFFORTS);
  const out: string[] = [];
  for (const opt of options) {
    const val = opt.value.trim().toLowerCase();
    if (allowed.has(val) && !out.includes(val)) {
      out.push(val);
    }
  }
  return out;
}

export function formatAgentShortLabel(agent: Pick<AgentConfig, 'id' | 'name'>): string {
  switch (agent.id) {
    case 'dsh':
      return 'DSH';
    case 'dsh-headless':
      return 'DSH CLI';
    case 'qoder-desktop':
      return 'Qoder Desktop';
    case 'qoder-cli':
      return 'Qoder CLI';
    case 'claude-acp':
      return 'Claude Code (ACP)';
    case 'claude-cli':
      return 'Claude Code CLI';
    case 'codex-acp':
      return 'Codex (ACP)';
    case 'codex-cli':
      return 'Codex CLI';
    case 'gemini-acp':
      return 'Gemini CLI (ACP)';
    case 'gemini-cli':
      return 'Gemini CLI';
    case 'codebuddy-acp':
      return 'CodeBuddy (ACP)';
    case 'qwen-acp':
      return 'Qwen Code (ACP)';
    case 'kimi-acp':
      return 'Kimi CLI (ACP)';
    case 'cursor-acp':
      return 'Cursor Agent (ACP)';
    case 'copilot-acp':
      return 'Copilot CLI (ACP)';
    case 'opencode-acp':
      return 'OpenCode (ACP)';
    case 'kiro-acp':
      return 'Kiro CLI (ACP)';
    case 'junie-acp':
      return 'Junie (ACP)';
    case 'goose-acp':
      return 'Goose (ACP)';
    case 'auggie-acp':
      return 'Auggie (ACP)';
    case 'vibe-acp':
      return 'Vibe (ACP)';
    case 'cline-acp':
      return 'Cline (ACP)';
    case 'droid-acp':
      return 'Droid (ACP)';
    case 'amp-acp':
      return 'Amp (ACP)';
    case 'devin-acp':
      return 'Devin (ACP)';
    case 'openhands-acp':
      return 'OpenHands (ACP)';
    case 'antigravity-acp':
      return 'Antigravity (ACP)';
    case 'amp-cli':
      return 'Amp CLI';
    case 'aider-cli':
      return 'Aider CLI';
    case 'continue-cli':
      return 'Continue CLI';
    case 'crush-cli':
      return 'Crush CLI';
    case 'trae-cli':
      return 'Trae CLI';
    case 'opencode-cli':
      return 'OpenCode CLI';
    case 'qwen-cli':
      return 'Qwen Code CLI';
    case 'kimi-cli':
      return 'Kimi Code CLI';
    case 'cursor-cli':
      return 'Cursor Agent CLI';
    case 'copilot-cli':
      return 'Copilot CLI';
    case 'codebuddy-cli':
      return 'CodeBuddy CLI';
    case 'qoder-cli-headless':
      return 'Qoder CLI (Headless)';
    case 'droid-cli':
      return 'Droid CLI';
    case 'openhands-cli':
      return 'OpenHands CLI';
    case 'antigravity-cli':
      return 'Antigravity CLI';
    default:
      return sanitizeCompanionLabel(agent.name, 32) || agent.id;
  }
}

export function encodeAgentDefaultSlug(agentId: string): string {
  return `${agentId}/default`;
}

export function decodeOpaqueModelValue(value: string): { provider?: string; modelId: string } {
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
      // Ignore malformed JSON
    }
  }
  return { modelId: trimmed };
}

export function encodeAgentModelSlug(agentId: string, option: ModelOption): string {
  const { provider, modelId } = decodeOpaqueModelValue(option.value);
  const rawSuffix = provider ? `${provider}/${modelId}` : modelId;
  const cleanedSuffix = rawSuffix
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .replace(/::/g, '/')
    .replace(/\s+/g, '-')
    .replace(/^-+/, '');

  let candidate = `${agentId}/${cleanedSuffix || 'model'}`;
  if (candidate.length > 160) {
    const fallbackName = sanitizeCompanionLabel(option.name, 80)
      .replace(/::/g, '/')
      .replace(/\s+/g, '-')
      .replace(/^-+/, '');
    candidate = `${agentId}/${fallbackName || 'model'}`.slice(0, 160);
  }
  return candidate;
}

export interface ParsedTargetModel {
  agentId: string;
  model?: string;
}

export function parseCompanionTargetModel(
  modelSlug: string | undefined,
  knownAgentIds: string[],
  fallbackAgentId: string,
): ParsedTargetModel {
  const trimmed = typeof modelSlug === 'string' ? modelSlug.trim() : '';
  if (!trimmed || trimmed === 'default') {
    return { agentId: fallbackAgentId };
  }
  if (knownAgentIds.includes(trimmed)) {
    return { agentId: trimmed };
  }

  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx);
    const rest = trimmed.slice(slashIdx + 1).trim();
    if (knownAgentIds.includes(prefix)) {
      if (!rest || rest === 'default') {
        return { agentId: prefix };
      }
      return { agentId: prefix, model: rest };
    }
  }

  return { agentId: fallbackAgentId, model: trimmed };
}

export function extractWorkspaceRelativePath(cwd: string, rawInput: unknown): string {
  const absCwd = path.resolve(cwd);
  const candidates = extractTargetPaths(rawInput);
  for (const candidate of candidates) {
    if (!candidate || CONTROL_CHARS_RE.test(candidate)) continue;
    const absTarget = path.resolve(absCwd, candidate);
    const rel = path.relative(absCwd, absTarget).replaceAll('\\', '/');
    if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    return rel;
  }
  return '';
}
