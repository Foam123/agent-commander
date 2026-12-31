import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type {
  AgentConfig,
  CliAdapterOptions,
  CliNdjsonDialect,
  CliPermissionTier,
  CostInfo,
  UsageInfo,
} from '../../shared/types.js';
import {
  detectCommand,
  prepareSpawnInvocation,
  resolveSpawnSpec,
} from '../config/presets.js';
import { killChildProcessTree } from '../process/kill-tree.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from './types.js';

export const PROBE_CACHE_HEALTHY_TTL_MS = 300_000;
export const PROBE_CACHE_NEGATIVE_TTL_MS = 600_000;
export const MAX_CLI_STDERR_CHARS = 64_000;
const STDERR_TRUNCATED_MARKER = '...[stderr truncated]...\n';

function resolvePermissionArgs(
  cliOptions: CliAdapterOptions,
  permission?: CliPermissionTier,
): string[] {
  if (!permission || !cliOptions.permissionArgs) {
    return [];
  }
  const direct = cliOptions.permissionArgs[permission];
  if (direct) {
    return [...direct];
  }
  if (permission === 'workspace-exec' && cliOptions.permissionArgs['workspace-write']) {
    return [...cliOptions.permissionArgs['workspace-write']];
  }
  return [];
}

function renderTemplateArgs(
  template: string[],
  vars: Record<string, string | undefined>,
  permissionArgs: string[] = [],
): string[] {
  const rendered: string[] = [];
  let usedPermissionPlaceholder = false;
  for (const token of template) {
    if (token === '{{permissionArgs}}') {
      usedPermissionPlaceholder = true;
      if (permissionArgs.length > 0) {
        rendered.push(...permissionArgs);
      }
      continue;
    }
    // Drop flag pairs whose placeholder resolves empty (e.g. optional --model {{model}})
    const matches = [...token.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)];
    if (matches.length > 0 && matches.every((m) => !vars[m[1] ?? ''])) {
      if (rendered.length > 0 && /^--?[a-zA-Z0-9_-]+$/.test(rendered[rendered.length - 1] ?? '')) {
        rendered.pop();
      }
      continue;
    }
    const replaced = token.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_all, key: string) => vars[key] ?? '');
    rendered.push(replaced);
  }
  if (!usedPermissionPlaceholder && permissionArgs.length > 0) {
    if (rendered.length > 0 && rendered[rendered.length - 1] === '-') {
      rendered.splice(rendered.length - 1, 0, ...permissionArgs);
    } else {
      rendered.push(...permissionArgs);
    }
  }
  return rendered;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function pickFiniteNumber(rec: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = asFiniteNumber(rec[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function extractThoughtTokens(rec: Record<string, unknown>): number | undefined {
  const direct = pickFiniteNumber(rec, [
    'thought_tokens',
    'thoughtTokens',
    'reasoning_tokens',
    'reasoningTokens',
    'thinking_tokens',
    'thinkingTokens',
  ]);
  if (direct !== undefined) return direct;
  const details = asRecord(rec.output_tokens_details) ?? asRecord(rec.outputTokensDetails);
  return details
    ? pickFiniteNumber(details, ['reasoning_tokens', 'reasoningTokens', 'thought_tokens'])
    : undefined;
}

function extractCachedWriteTokens(rec: Record<string, unknown>): number | undefined {
  return pickFiniteNumber(rec, [
    'cache_creation_input_tokens',
    'cached_write_tokens',
    'cachedWriteTokens',
    'cache_write_input_tokens',
  ]);
}

function extractCostInfo(rec: Record<string, unknown>): CostInfo | undefined {
  const costRec = asRecord(rec.cost);
  if (costRec) {
    const amount = asFiniteNumber(costRec.amount);
    const currency = typeof costRec.currency === 'string' ? costRec.currency.trim() : '';
    if (amount !== undefined && currency) {
      const estimated = typeof costRec.estimated === 'boolean' ? costRec.estimated : undefined;
      return {
        amount,
        currency,
        ...(estimated !== undefined ? { estimated } : {}),
      };
    }
  }
  const totalCostUsd = pickFiniteNumber(rec, ['total_cost_usd', 'totalCostUsd']);
  if (totalCostUsd !== undefined) {
    return { amount: totalCostUsd, currency: 'USD' };
  }
  return undefined;
}

function truncatePreview(text: string, maxLen = 600): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 3)}...` : trimmed;
}

function previewValueToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  const rec = asRecord(value);
  if (rec && typeof rec.message === 'string') return rec.message;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function extractImagesFromBlocks(
  content: unknown,
): Array<{ mimeType: string; dataBase64: string }> {
  const items = Array.isArray(content) ? content : content ? [content] : [];
  const out: Array<{ mimeType: string; dataBase64: string }> = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === 'content' && rec.content) {
      out.push(...extractImagesFromBlocks(rec.content));
      continue;
    }
    if (rec.type === 'image') {
      const directMime =
        typeof rec.mimeType === 'string'
          ? rec.mimeType
          : typeof rec.mediaType === 'string'
            ? rec.mediaType
            : undefined;
      if (typeof rec.data === 'string' && rec.data.trim() && directMime?.trim()) {
        out.push({ mimeType: directMime.trim(), dataBase64: rec.data.trim() });
        continue;
      }
      const source = asRecord(rec.source);
      if (
        source &&
        source.type === 'base64' &&
        typeof source.data === 'string' &&
        source.data.trim() &&
        typeof source.media_type === 'string' &&
        source.media_type.trim()
      ) {
        out.push({ mimeType: source.media_type.trim(), dataBase64: source.data.trim() });
      }
    }
  }
  return out;
}

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    if ((rec.type === 'text' || rec.type === 'output_text' || !rec.type) && typeof rec.text === 'string') {
      parts.push(rec.text);
    }
  }
  return parts.join('');
}

function extractContextWindowFromModelUsage(modelUsage: unknown): number {
  const rec = asRecord(modelUsage);
  if (!rec) return 0;
  let maxWindow = 0;
  for (const entry of Object.values(rec)) {
    const entryRec = asRecord(entry);
    const cw = asFiniteNumber(entryRec?.contextWindow ?? entryRec?.context_window);
    if (cw && cw > maxWindow) {
      maxWindow = cw;
    }
  }
  return maxWindow;
}

function extractClaudeUsage(rawUsage: unknown, modelUsage?: unknown): UsageInfo | undefined {
  const rec = asRecord(rawUsage);
  if (!rec) return undefined;
  const input = asFiniteNumber(rec.input_tokens) ?? 0;
  const cacheCreation = asFiniteNumber(rec.cache_creation_input_tokens) ?? 0;
  const cacheRead = asFiniteNumber(rec.cache_read_input_tokens) ?? 0;
  const output = asFiniteNumber(rec.output_tokens) ?? 0;
  const inputTokens = input + cacheCreation;
  const used = inputTokens + cacheRead + output;
  if (used === 0 && input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) {
    return undefined;
  }
  const size = extractContextWindowFromModelUsage(modelUsage);
  const totalTokens = pickFiniteNumber(rec, ['total_tokens', 'totalTokens']) ?? used;
  const cachedWriteTokens = extractCachedWriteTokens(rec);
  const thoughtTokens = extractThoughtTokens(rec);
  const cost = extractCostInfo(rec);
  return {
    used,
    size,
    totalTokens,
    inputTokens,
    outputTokens: output,
    cachedInputTokens: cacheRead,
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cost ? { cost } : {}),
  };
}

function extractCodexUsage(rawUsage: unknown): UsageInfo | undefined {
  const rec = asRecord(rawUsage);
  if (!rec) return undefined;
  const inputTokens = asFiniteNumber(rec.input_tokens) ?? 0;
  const cachedInputTokens = asFiniteNumber(rec.cached_input_tokens) ?? 0;
  const outputTokens = asFiniteNumber(rec.output_tokens) ?? 0;
  const totalTokens = asFiniteNumber(rec.total_tokens) ?? inputTokens + outputTokens;
  const used = totalTokens;
  if (used === 0 && inputTokens === 0 && outputTokens === 0) {
    return undefined;
  }
  const cachedWriteTokens = extractCachedWriteTokens(rec);
  const thoughtTokens = extractThoughtTokens(rec);
  const cost = extractCostInfo(rec);
  return {
    used,
    size: 0,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cost ? { cost } : {}),
  };
}

function extractGeminiUsage(rawStats: unknown): UsageInfo | undefined {
  const rec = asRecord(rawStats);
  if (!rec) return undefined;
  const inputTokens = asFiniteNumber(rec.input_tokens) ?? asFiniteNumber(rec.prompt_tokens) ?? 0;
  const outputTokens = asFiniteNumber(rec.output_tokens) ?? asFiniteNumber(rec.candidates_tokens) ?? 0;
  const cachedInputTokens = asFiniteNumber(rec.cached) ?? asFiniteNumber(rec.cached_tokens) ?? 0;
  const totalTokens = asFiniteNumber(rec.total_tokens) ?? inputTokens + outputTokens;
  const used = totalTokens;
  if (used === 0 && inputTokens === 0 && outputTokens === 0) {
    return undefined;
  }
  const size = asFiniteNumber(rec.context_window) ?? 0;
  const cachedWriteTokens = extractCachedWriteTokens(rec);
  const thoughtTokens = extractThoughtTokens(rec);
  const cost = extractCostInfo(rec);
  return {
    used,
    size,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cost ? { cost } : {}),
  };
}

function extractGenericUsage(rawUsage: unknown): UsageInfo | undefined {
  const rec = asRecord(rawUsage);
  if (!rec) return undefined;
  const directUsed = asFiniteNumber(rec.used);
  const directSize = asFiniteNumber(rec.size);
  if (directUsed !== undefined) {
    const totalTokens = pickFiniteNumber(rec, ['totalTokens', 'total_tokens']) ?? directUsed;
    const inputTokens = pickFiniteNumber(rec, ['inputTokens', 'input_tokens']);
    const outputTokens = pickFiniteNumber(rec, ['outputTokens', 'output_tokens']);
    const cachedInputTokens = pickFiniteNumber(rec, [
      'cachedInputTokens',
      'cached_input_tokens',
      'cachedReadTokens',
      'cache_read_input_tokens',
    ]);
    const cachedWriteTokens = extractCachedWriteTokens(rec);
    const thoughtTokens = extractThoughtTokens(rec);
    const cost = extractCostInfo(rec);
    return {
      used: directUsed,
      size: directSize ?? 0,
      totalTokens,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
      ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
      ...(cost ? { cost } : {}),
    };
  }
  return extractClaudeUsage(rec) ?? extractCodexUsage(rec) ?? extractGeminiUsage(rec);
}

interface NdjsonParseState {
  resolvedSessionId: string;
  outputText: string;
  thoughtSummary: string;
  finalTextFromNdjson?: string;
  latestUsage?: UsageInfo;
  ndjsonError?: string;
  streamedAssistantDeltas: boolean;
  streamedThinkingDeltas: boolean;
  sawGeminiDelta: boolean;
  startedToolCalls: Set<string>;
  toolNamesByCallId: Map<string, string>;
  completedItemIds: Set<string>;
  apiDurationMs?: number;
}

interface NdjsonDispatchContext {
  dialect: CliNdjsonDialect;
  cliOptions: CliAdapterOptions;
  state: NdjsonParseState;
  callbacks: AdapterTurnCallbacks;
  updateSessionId: (sid: string) => void;
  appendText: (chunk: string) => void;
  appendThought: (chunk: string) => void;
  emitUsage: (usage: UsageInfo) => void;
}

function handleDshNdjsonEvent(evt: Record<string, unknown>, ctx: NdjsonDispatchContext): void {
  const type = typeof evt.type === 'string' ? evt.type : '';
  const { cliOptions, state, callbacks } = ctx;
  if (type === 'session') {
    const sidField = cliOptions.sessionIdField ?? 'sessionId';
    const sid = evt[sidField] ?? evt.sessionId;
    if (typeof sid === 'string' && sid) {
      ctx.updateSessionId(sid);
    }
  } else if (type === 'text') {
    const delta =
      typeof evt.delta === 'string'
        ? evt.delta
        : typeof evt.text === 'string'
          ? evt.text
          : '';
    if (delta) {
      ctx.appendText(delta);
    }
  } else if (type === 'thinking') {
    const delta =
      typeof evt.delta === 'string'
        ? evt.delta
        : typeof evt.text === 'string'
          ? evt.text
          : '';
    if (delta) {
      ctx.appendThought(delta);
    }
  } else if (type === 'tool_call') {
    const callId = String(evt.callId ?? evt.id ?? randomUUID());
    const title = String(evt.tool ?? evt.name ?? 'tool');
    state.toolNamesByCallId.set(callId, title);
    callbacks.onToolCall?.({
      callId,
      title,
      status: 'in_progress',
      rawInput: evt.arguments,
      startedAt: Date.now(),
    });
  } else if (type === 'tool_result') {
    const callId = String(evt.callId ?? evt.id ?? '');
    const exitCode = typeof evt.exitCode === 'number' ? evt.exitCode : 0;
    const isErr = Boolean(evt.error) || exitCode !== 0;
    const images = extractImagesFromBlocks(evt.content ?? evt.images);
    const toolName = state.toolNamesByCallId.get(callId);
    for (const img of images) {
      callbacks.onImage?.({
        mimeType: img.mimeType,
        dataBase64: img.dataBase64,
        source: 'tool_result',
        ...(callId ? { toolCallId: callId } : {}),
        ...(toolName ? { toolName } : {}),
      });
    }
    const preview =
      typeof evt.output === 'string'
        ? evt.output
        : evt.error
          ? JSON.stringify(evt.error)
          : images.length > 0
            ? images.map((img) => `[image ${img.mimeType}]`).join('\n')
            : undefined;
    callbacks.onToolResult?.(callId, isErr ? 'failed' : 'completed', preview);
  } else if (type === 'usage') {
    const usage = extractGenericUsage(evt);
    if (usage) ctx.emitUsage(usage);
  } else if (type === 'final') {
    if (typeof evt.text === 'string') {
      state.finalTextFromNdjson = evt.text;
    }
    const sidField = cliOptions.sessionIdField ?? 'sessionId';
    const sid = evt[sidField] ?? evt.sessionId;
    if (typeof sid === 'string' && sid) {
      ctx.updateSessionId(sid);
    }
    const usage = extractGenericUsage(evt.usage);
    if (usage) ctx.emitUsage(usage);
  } else if (type === 'error') {
    state.ndjsonError = typeof evt.message === 'string' ? evt.message : JSON.stringify(evt);
  }
}

function handleClaudeNdjsonEvent(evt: Record<string, unknown>, ctx: NdjsonDispatchContext): void {
  const { cliOptions, state, callbacks } = ctx;
  const sidField = cliOptions.sessionIdField ?? 'session_id';
  const maybeSid = evt[sidField] ?? evt.session_id;
  if (typeof maybeSid === 'string' && maybeSid) {
    ctx.updateSessionId(maybeSid);
  }

  const type = typeof evt.type === 'string' ? evt.type : '';
  if (type === 'stream_event') {
    const streamEv = asRecord(evt.event);
    const streamType = typeof streamEv?.type === 'string' ? streamEv.type : '';
    if (streamType === 'message_start') {
      state.streamedAssistantDeltas = false;
      state.streamedThinkingDeltas = false;
    } else if (streamType === 'content_block_delta') {
      const delta = asRecord(streamEv?.delta);
      const deltaType = typeof delta?.type === 'string' ? delta.type : '';
      if (deltaType === 'text_delta' && typeof delta?.text === 'string' && delta.text) {
        state.streamedAssistantDeltas = true;
        ctx.appendText(delta.text);
      } else if (deltaType === 'thinking_delta' && typeof delta?.thinking === 'string' && delta.thinking) {
        state.streamedThinkingDeltas = true;
        ctx.appendThought(delta.thinking);
      }
    }
    return;
  }

  if (type === 'assistant') {
    const message = asRecord(evt.message);
    const blocks = Array.isArray(message?.content) ? message.content : [];
    for (const rawBlock of blocks) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        if (!state.streamedAssistantDeltas) {
          const prefix =
            state.outputText && !/\s$/.test(state.outputText) && !/^\s/.test(block.text) ? '\n' : '';
          ctx.appendText(`${prefix}${block.text}`);
        }
      } else if (block.type === 'thinking') {
        const thought =
          typeof block.thinking === 'string'
            ? block.thinking
            : typeof block.text === 'string'
              ? block.text
              : '';
        if (thought && !state.streamedThinkingDeltas) {
          const prefix =
            state.thoughtSummary && !/\s$/.test(state.thoughtSummary) && !/^\s/.test(thought) ? '\n' : '';
          ctx.appendThought(`${prefix}${thought}`);
        }
      } else if (block.type === 'tool_use') {
        const callId = String(block.id ?? randomUUID());
        const title = String(block.name ?? 'tool');
        state.startedToolCalls.add(callId);
        state.toolNamesByCallId.set(callId, title);
        callbacks.onToolCall?.({
          callId,
          title,
          status: 'in_progress',
          rawInput: block.input,
          startedAt: Date.now(),
        });
      } else if (block.type === 'image') {
        for (const img of extractImagesFromBlocks(block)) {
          callbacks.onImage?.({
            mimeType: img.mimeType,
            dataBase64: img.dataBase64,
            source: 'assistant_message',
          });
        }
      }
    }
    state.streamedAssistantDeltas = false;
    state.streamedThinkingDeltas = false;
    const msgUsage = extractClaudeUsage(message?.usage);
    if (msgUsage) {
      ctx.emitUsage(msgUsage);
    }
    return;
  }

  if (type === 'user') {
    const message = asRecord(evt.message);
    const blocks = Array.isArray(message?.content) ? message.content : [];
    for (const rawBlock of blocks) {
      const block = asRecord(rawBlock);
      if (!block || block.type !== 'tool_result') continue;
      const callId = String(block.tool_use_id ?? block.id ?? '');
      const isErr = Boolean(block.is_error);
      const images = extractImagesFromBlocks(block.content);
      const toolName = state.toolNamesByCallId.get(callId);
      for (const img of images) {
        callbacks.onImage?.({
          mimeType: img.mimeType,
          dataBase64: img.dataBase64,
          source: 'tool_result',
          ...(callId ? { toolCallId: callId } : {}),
          ...(toolName ? { toolName } : {}),
        });
      }
      const textPreview = extractTextFromBlocks(block.content);
      const imageSuffix = images.map((img) => `[image ${img.mimeType}]`).join('\n');
      const preview = truncatePreview([textPreview, imageSuffix].filter(Boolean).join('\n'));
      callbacks.onToolResult?.(callId, isErr ? 'failed' : 'completed', preview || undefined);
    }
    return;
  }

  if (type === 'result') {
    const apiDurationMs = asFiniteNumber(evt.duration_api_ms);
    if (apiDurationMs !== undefined) {
      state.apiDurationMs = apiDurationMs;
    }
    const resultUsage = extractClaudeUsage(evt.usage, evt.modelUsage);
    if (resultUsage) {
      const outerCost = extractCostInfo(evt);
      if (outerCost) {
        resultUsage.cost = outerCost;
      }
      ctx.emitUsage(resultUsage);
    }
    const subtype = typeof evt.subtype === 'string' ? evt.subtype : '';
    if (evt.is_error === true || subtype.startsWith('error')) {
      const errorsArr = Array.isArray(evt.errors)
        ? evt.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('; ')
        : '';
      const errObj = asRecord(evt.error);
      state.ndjsonError =
        (typeof evt.result === 'string' && evt.result) ||
        errorsArr ||
        (typeof errObj?.message === 'string' ? errObj.message : '') ||
        `Claude CLI failed (${subtype || 'error'})`;
    } else if (typeof evt.result === 'string' && evt.result) {
      state.finalTextFromNdjson = evt.result;
      if (!state.outputText) {
        ctx.appendText(evt.result);
      }
    }
    return;
  }

  if (type === 'error') {
    const errObj = asRecord(evt.error);
    state.ndjsonError =
      typeof evt.message === 'string'
        ? evt.message
        : typeof errObj?.message === 'string'
          ? errObj.message
          : JSON.stringify(evt);
  }
}

function buildCodexToolMeta(item: Record<string, unknown>): {
  isTool: boolean;
  title: string;
  rawInput: unknown;
} {
  const itemType = typeof item.type === 'string' ? item.type : '';
  if (itemType === 'command_execution') {
    return {
      isTool: true,
      title: 'bash',
      rawInput: item.command !== undefined ? { command: item.command } : undefined,
    };
  }
  if (itemType === 'file_change') {
    const paths = Array.isArray(item.changes)
      ? item.changes
          .map((c) => asRecord(c)?.path)
          .filter((p): p is string => typeof p === 'string' && Boolean(p))
      : [];
    return {
      isTool: true,
      title: 'file_change',
      rawInput: { paths },
    };
  }
  if (itemType === 'mcp_tool_call') {
    return {
      isTool: true,
      title: String(item.tool ?? item.server ?? 'mcp_tool'),
      rawInput: item.arguments,
    };
  }
  if (itemType === 'web_search') {
    return {
      isTool: true,
      title: 'web_search',
      rawInput: item.query !== undefined ? { query: item.query } : undefined,
    };
  }
  return { isTool: false, title: itemType || 'tool', rawInput: undefined };
}

function handleCodexNdjsonEvent(evt: Record<string, unknown>, ctx: NdjsonDispatchContext): void {
  const { cliOptions, state, callbacks } = ctx;
  const type = typeof evt.type === 'string' ? evt.type : '';

  if (type === 'thread.started') {
    const sidField = cliOptions.sessionIdField ?? 'thread_id';
    const sid = evt[sidField] ?? evt.thread_id;
    if (typeof sid === 'string' && sid) {
      ctx.updateSessionId(sid);
    }
    return;
  }

  if (type === 'item.started' || type === 'item.completed') {
    const item = asRecord(evt.item);
    if (!item) return;
    const itemId = String(item.id ?? randomUUID());
    const itemType = typeof item.type === 'string' ? item.type : '';
    const toolMeta = buildCodexToolMeta(item);

    if (type === 'item.started') {
      if (toolMeta.isTool) {
        state.startedToolCalls.add(itemId);
        callbacks.onToolCall?.({
          callId: itemId,
          title: toolMeta.title,
          status: 'in_progress',
          rawInput: toolMeta.rawInput,
          startedAt: Date.now(),
        });
      }
      return;
    }

    if (state.completedItemIds.has(itemId)) {
      return;
    }
    state.completedItemIds.add(itemId);

    if (itemType === 'agent_message') {
      const text =
        typeof item.text === 'string' ? item.text : extractTextFromBlocks(item.content);
      if (text) {
        const prefix =
          state.outputText && !/\s$/.test(state.outputText) && !/^\s/.test(text) ? '\n' : '';
        ctx.appendText(`${prefix}${text}`);
      }
      return;
    }

    if (itemType === 'reasoning') {
      const text =
        typeof item.text === 'string' ? item.text : extractTextFromBlocks(item.content);
      if (text) {
        const prefix =
          state.thoughtSummary && !/\s$/.test(state.thoughtSummary) && !/^\s/.test(text) ? '\n' : '';
        ctx.appendThought(`${prefix}${text}`);
      }
      return;
    }

    if (toolMeta.isTool) {
      if (!state.startedToolCalls.has(itemId)) {
        state.startedToolCalls.add(itemId);
        callbacks.onToolCall?.({
          callId: itemId,
          title: toolMeta.title,
          status: 'in_progress',
          rawInput: toolMeta.rawInput,
          startedAt: Date.now(),
        });
      }

      const exitCode = asFiniteNumber(item.exit_code);
      const isErr =
        item.status === 'failed' ||
        (exitCode !== undefined && exitCode !== 0) ||
        Boolean(item.error);

      let preview = '';
      if (itemType === 'command_execution') {
        preview = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      } else if (itemType === 'file_change' && Array.isArray(item.changes)) {
        preview = item.changes
          .map((c) => {
            const cr = asRecord(c);
            return cr ? `${String(cr.kind ?? 'modify')}:${String(cr.path ?? '')}` : '';
          })
          .filter(Boolean)
          .join(', ');
      } else if (typeof item.result === 'string') {
        preview = item.result;
      } else if (item.error) {
        preview = typeof item.error === 'string' ? item.error : JSON.stringify(item.error);
      }

      callbacks.onToolResult?.(
        itemId,
        isErr ? 'failed' : 'completed',
        truncatePreview(preview) || undefined,
      );
    }
    return;
  }

  if (type === 'turn.completed') {
    const usage = extractCodexUsage(evt.usage);
    if (usage) {
      ctx.emitUsage(usage);
    }
    return;
  }

  if (type === 'turn.failed' || type === 'error') {
    const errObj = asRecord(evt.error);
    state.ndjsonError =
      typeof evt.message === 'string'
        ? evt.message
        : typeof errObj?.message === 'string'
          ? errObj.message
          : JSON.stringify(evt);
  }
}

function handleGeminiNdjsonEvent(evt: Record<string, unknown>, ctx: NdjsonDispatchContext): void {
  const { cliOptions, state, callbacks } = ctx;
  const type = typeof evt.type === 'string' ? evt.type : '';

  if (type === 'init') {
    const sidField = cliOptions.sessionIdField ?? 'session_id';
    const sid = evt[sidField] ?? evt.session_id;
    if (typeof sid === 'string' && sid) {
      ctx.updateSessionId(sid);
    }
    return;
  }

  if (type === 'message') {
    const role = typeof evt.role === 'string' ? evt.role.toLowerCase() : 'assistant';
    if (role === 'user') {
      return;
    }
    const content =
      typeof evt.content === 'string' ? evt.content : extractTextFromBlocks(evt.content);
    if (!content) return;
    if (evt.delta === true) {
      state.sawGeminiDelta = true;
      ctx.appendText(content);
    } else if (!state.sawGeminiDelta) {
      ctx.appendText(content);
    } else {
      state.finalTextFromNdjson = content;
    }
    return;
  }

  if (type === 'thinking' || type === 'thought') {
    const delta =
      typeof evt.content === 'string'
        ? evt.content
        : typeof evt.delta === 'string'
          ? evt.delta
          : typeof evt.text === 'string'
            ? evt.text
            : '';
    if (delta) {
      ctx.appendThought(delta);
    }
    return;
  }

  if (type === 'tool_use') {
    const callId = String(evt.tool_id ?? evt.id ?? randomUUID());
    const title = String(evt.tool_name ?? evt.name ?? 'tool');
    callbacks.onToolCall?.({
      callId,
      title,
      status: 'in_progress',
      rawInput: evt.parameters ?? evt.arguments ?? evt.input,
      startedAt: Date.now(),
    });
    return;
  }

  if (type === 'tool_result') {
    const callId = String(evt.tool_id ?? evt.id ?? '');
    const statusStr = typeof evt.status === 'string' ? evt.status.toLowerCase() : '';
    const isErr = statusStr === 'error' || statusStr === 'failed' || Boolean(evt.error);
    const rawPreview =
      typeof evt.output === 'string'
        ? evt.output
        : evt.error
          ? typeof evt.error === 'string'
            ? evt.error
            : JSON.stringify(evt.error)
          : '';
    callbacks.onToolResult?.(
      callId,
      isErr ? 'failed' : 'completed',
      truncatePreview(rawPreview) || undefined,
    );
    return;
  }

  if (type === 'error') {
    const severity = typeof evt.severity === 'string' ? evt.severity.toLowerCase() : '';
    if (severity !== 'warning') {
      state.ndjsonError = typeof evt.message === 'string' ? evt.message : JSON.stringify(evt);
    }
    return;
  }

  if (type === 'result') {
    const usage = extractGeminiUsage(evt.stats ?? evt.usage);
    if (usage) {
      ctx.emitUsage(usage);
    }
    const statusStr = typeof evt.status === 'string' ? evt.status.toLowerCase() : '';
    if (statusStr === 'error') {
      const errObj = asRecord(evt.error);
      state.ndjsonError =
        typeof errObj?.message === 'string'
          ? errObj.message
          : typeof evt.message === 'string'
            ? evt.message
            : JSON.stringify(evt.error ?? evt);
    } else if (typeof evt.response === 'string' && evt.response) {
      state.finalTextFromNdjson = evt.response;
      if (!state.outputText) {
        ctx.appendText(evt.response);
      }
    }
  }
}

function handleOpenCodeNdjsonEvent(evt: Record<string, unknown>, ctx: NdjsonDispatchContext): void {
  const { cliOptions, state, callbacks } = ctx;
  const type = typeof evt.type === 'string' ? evt.type : '';
  const part = asRecord(evt.part);

  const sidField = cliOptions.sessionIdField ?? 'sessionID';
  const sid = evt[sidField] ?? evt.sessionID ?? part?.sessionID;
  if (typeof sid === 'string' && sid) {
    ctx.updateSessionId(sid);
  }

  if (type === 'step_start') {
    return;
  }

  if (type === 'text') {
    const text =
      typeof part?.text === 'string'
        ? part.text
        : typeof evt.text === 'string'
          ? evt.text
          : typeof evt.delta === 'string'
            ? evt.delta
            : '';
    if (text) {
      const prefix =
        state.outputText && !/\s$/.test(state.outputText) && !/^\s/.test(text) ? '\n' : '';
      ctx.appendText(`${prefix}${text}`);
    }
    return;
  }

  if (type === 'reasoning' || type === 'thinking') {
    const thought =
      typeof part?.text === 'string'
        ? part.text
        : typeof evt.text === 'string'
          ? evt.text
          : typeof evt.delta === 'string'
            ? evt.delta
            : '';
    if (thought) {
      const prefix =
        state.thoughtSummary && !/\s$/.test(state.thoughtSummary) && !/^\s/.test(thought) ? '\n' : '';
      ctx.appendThought(`${prefix}${thought}`);
    }
    return;
  }

  if (type === 'tool_use') {
    if (!part) return;
    const callId = String(part.callID ?? part.id ?? randomUUID());
    const stateObj = asRecord(part.state);
    const title = String(part.tool ?? stateObj?.title ?? 'tool');
    const rawInput = stateObj?.input;
    if (!state.startedToolCalls.has(callId)) {
      state.startedToolCalls.add(callId);
      callbacks.onToolCall?.({
        callId,
        title,
        status: 'in_progress',
        rawInput,
        startedAt: Date.now(),
      });
    }
    const status =
      typeof stateObj?.status === 'string' ? stateObj.status.toLowerCase() : '';
    if (status === 'completed' || status === 'error' || status === 'failed') {
      const isErr = status === 'error' || status === 'failed';
      const rawPreview = isErr
        ? previewValueToString(stateObj?.error) || previewValueToString(stateObj?.output)
        : previewValueToString(stateObj?.output) || previewValueToString(stateObj?.error);
      callbacks.onToolResult?.(
        callId,
        isErr ? 'failed' : 'completed',
        truncatePreview(rawPreview) || undefined,
      );
    }
    return;
  }

  if (type === 'step_finish') {
    const tokens = asRecord(part?.tokens);
    const input = asFiniteNumber(tokens?.input) ?? 0;
    const output = asFiniteNumber(tokens?.output) ?? 0;
    const reasoning = asFiniteNumber(tokens?.reasoning);
    const cache = asRecord(tokens?.cache);
    const cacheRead = asFiniteNumber(cache?.read);
    const cacheWrite = asFiniteNumber(cache?.write);
    const costAmount = asFiniteNumber(part?.cost);
    const totalTokens =
      input + output + (reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    const hasTokenUsage =
      input > 0 ||
      output > 0 ||
      (reasoning ?? 0) > 0 ||
      (cacheRead ?? 0) > 0 ||
      (cacheWrite ?? 0) > 0;
    if (hasTokenUsage || costAmount !== undefined) {
      ctx.emitUsage({
        used: totalTokens,
        size: 0,
        totalTokens,
        inputTokens: input,
        outputTokens: output,
        ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cachedWriteTokens: cacheWrite } : {}),
        ...(reasoning !== undefined ? { thoughtTokens: reasoning } : {}),
        ...(costAmount !== undefined
          ? { cost: { amount: costAmount, currency: 'USD' } }
          : {}),
      });
    }
    return;
  }

  if (type === 'error') {
    const errObj = asRecord(evt.error);
    const partError = part?.error;
    const partErrRec = asRecord(partError);
    state.ndjsonError =
      typeof evt.message === 'string'
        ? evt.message
        : typeof errObj?.message === 'string'
          ? errObj.message
          : typeof partError === 'string'
            ? partError
            : typeof partErrRec?.message === 'string'
              ? partErrRec.message
              : JSON.stringify(evt);
  }
}

function handleGenericNdjsonEvent(evt: Record<string, unknown>, ctx: NdjsonDispatchContext): void {
  const sidField = ctx.cliOptions.sessionIdField;
  const sid =
    (sidField ? evt[sidField] : undefined) ??
    evt.sessionId ??
    evt.session_id ??
    evt.sessionID ??
    evt.thread_id;
  if (typeof sid === 'string' && sid) {
    ctx.updateSessionId(sid);
  }

  const type = typeof evt.type === 'string' ? evt.type : '';
  if (type === 'stream_event' || type === 'assistant' || type === 'user') {
    handleClaudeNdjsonEvent(evt, ctx);
    return;
  }
  if (
    type === 'thread.started' ||
    type === 'item.started' ||
    type === 'item.completed' ||
    type === 'turn.completed' ||
    type === 'turn.failed'
  ) {
    handleCodexNdjsonEvent(evt, ctx);
    return;
  }
  if (
    type === 'step_start' ||
    type === 'step_finish' ||
    ((type === 'text' || type === 'tool_use' || type === 'reasoning') && asRecord(evt.part))
  ) {
    handleOpenCodeNdjsonEvent(evt, ctx);
    return;
  }
  if (type === 'init' || type === 'message' || type === 'tool_use' || type === 'result') {
    handleGeminiNdjsonEvent(evt, ctx);
    return;
  }
  handleDshNdjsonEvent(evt, ctx);
}

function dispatchNdjsonEvent(evt: Record<string, unknown>, ctx: NdjsonDispatchContext): void {
  switch (ctx.dialect) {
    case 'claude':
      handleClaudeNdjsonEvent(evt, ctx);
      break;
    case 'codex':
      handleCodexNdjsonEvent(evt, ctx);
      break;
    case 'gemini':
      handleGeminiNdjsonEvent(evt, ctx);
      break;
    case 'opencode':
      handleOpenCodeNdjsonEvent(evt, ctx);
      break;
    case 'generic':
      handleGenericNdjsonEvent(evt, ctx);
      break;
    case 'dsh':
    default:
      handleDshNdjsonEvent(evt, ctx);
      break;
  }
}

export class CliAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private readonly activeProcesses = new Map<string, ChildProcessWithoutNullStreams>();
  private readonly cancelledSessions = new Set<string>();
  private cachedProbe: AdapterProbeResult | undefined;
  private lastDetected: { installed: boolean; resolvedExecutable?: string } | undefined;

  constructor(config: AgentConfig) {
    this.config = config;
  }

  isConnected(): boolean {
    return this.activeProcesses.size > 0;
  }

  hasFreshProbeCache(preferredModelOrNow?: string | number, now = Date.now()): boolean {
    const timestamp = typeof preferredModelOrNow === 'number' ? preferredModelOrNow : now;
    if (!this.cachedProbe) return false;
    const ttl =
      this.cachedProbe.installed && !this.cachedProbe.error
        ? PROBE_CACHE_HEALTHY_TTL_MS
        : PROBE_CACHE_NEGATIVE_TTL_MS;
    return timestamp - this.cachedProbe.probedAt < ttl;
  }

  getCachedProbe(): AdapterProbeResult | undefined {
    return this.cachedProbe;
  }

  getKnownInstallInfo(): { installed: boolean; resolvedExecutable?: string } | undefined {
    return this.lastDetected;
  }

  async detectInstalled(): Promise<{ installed: boolean; resolvedExecutable?: string }> {
    const detection = await detectCommand(this.config.command, this.config.fallbackCommands);
    this.lastDetected = {
      installed: detection.installed,
      ...(detection.resolvedExecutable !== undefined
        ? { resolvedExecutable: detection.resolvedExecutable }
        : {}),
    };
    return this.lastDetected;
  }

  async probe(_cwd?: string, force = false): Promise<AdapterProbeResult> {
    const now = Date.now();
    if (!force && this.hasFreshProbeCache(undefined, now) && this.cachedProbe) {
      return {
        ...this.cachedProbe,
        connected: this.isConnected(),
      };
    }
    const detection = await this.detectInstalled();
    this.cachedProbe = {
      installed: detection.installed,
      resolvedExecutable: detection.resolvedExecutable,
      connected: this.isConnected(),
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
    return this.cachedProbe;
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    const cliOptions: CliAdapterOptions = this.config.cliOptions ?? {
      promptVia: 'stdin',
      argsTemplate: [],
      outputFormat: 'text',
    };

    const sessionId = request.sessionId ?? `cli-${randomUUID()}`;
    const template =
      request.sessionId && cliOptions.resumeArgsTemplate
        ? cliOptions.resumeArgsTemplate
        : cliOptions.argsTemplate;

    const absCwd = path.resolve(request.cwd);
    const permissionArgs = resolvePermissionArgs(cliOptions, request.permission);
    const renderedArgs = renderTemplateArgs(
      template,
      {
        prompt: request.prompt,
        cwd: absCwd,
        model: request.model,
        reasoningEffort: request.reasoningEffort,
        sessionId: request.sessionId ?? sessionId,
      },
      permissionArgs,
    );

    const fullArgs = [...this.config.args, ...renderedArgs];
    const spec = await resolveSpawnSpec(
      this.config.command,
      fullArgs,
      this.config.fallbackCommands,
    );

    callbacks.onSessionCreated?.(sessionId);

    const prepared = prepareSpawnInvocation(spec, { env: this.config.env });
    const child = spawn(prepared.executable, prepared.args, {
      cwd: absCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: prepared.shell,
      windowsHide: true,
      env: prepared.env,
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    this.activeProcesses.set(sessionId, child);
    this.cancelledSessions.delete(sessionId);

    if (cliOptions.promptVia === 'stdin') {
      child.stdin.write(request.prompt);
    }
    child.stdin.end();

    const state: NdjsonParseState = {
      resolvedSessionId: sessionId,
      outputText: '',
      thoughtSummary: '',
      streamedAssistantDeltas: false,
      streamedThinkingDeltas: false,
      sawGeminiDelta: false,
      startedToolCalls: new Set(),
      toolNamesByCallId: new Map(),
      completedItemIds: new Set(),
    };
    let stderrText = '';
    let stopReason = 'end_turn';
    let stdoutCarry = '';
    const stderrDecoder = new StringDecoder('utf8');
    const stdoutDecoder = new StringDecoder('utf8');
    const appendStderr = (text: string): void => {
      if (!text) return;
      stderrText += text;
      if (stderrText.length > MAX_CLI_STDERR_CHARS) {
        const keep = MAX_CLI_STDERR_CHARS - STDERR_TRUNCATED_MARKER.length;
        stderrText = `${STDERR_TRUNCATED_MARKER}${stderrText.slice(-keep)}`;
      }
    };

    const ndjsonCtx: NdjsonDispatchContext = {
      dialect: cliOptions.ndjsonDialect ?? 'dsh',
      cliOptions,
      state,
      callbacks,
      updateSessionId: (sid) => {
        if (!sid || sid === state.resolvedSessionId) return;
        state.resolvedSessionId = sid;
        this.activeProcesses.set(state.resolvedSessionId, child);
        callbacks.onSessionCreated?.(state.resolvedSessionId);
      },
      appendText: (chunk) => {
        state.outputText += chunk;
        callbacks.onText?.(chunk);
      },
      appendThought: (chunk) => {
        state.thoughtSummary += chunk;
        callbacks.onThought?.(chunk);
      },
      emitUsage: (usage) => {
        state.latestUsage = usage;
        callbacks.onUsage?.(usage);
      },
    };

    child.stderr.on('data', (chunk: Buffer) => {
      appendStderr(stderrDecoder.write(chunk));
    });

    const processLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const evt = asRecord(parsed);
        if (!evt) {
          ndjsonCtx.appendText(`${line}\n`);
          return;
        }
        dispatchNdjsonEvent(evt, ndjsonCtx);
      } catch {
        ndjsonCtx.appendText(`${line}\n`);
      }
    };

    const handleStdoutText = (text: string): void => {
      if (!text) return;
      if (cliOptions.outputFormat === 'ndjson') {
        const combined = stdoutCarry + text;
        const lines = combined.split(/\r?\n/);
        stdoutCarry = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      } else {
        state.outputText += text;
        callbacks.onText?.(text);
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      handleStdoutText(stdoutDecoder.write(chunk));
    });

    let stdoutFlushed = false;
    const flushStdout = (): void => {
      if (stdoutFlushed) return;
      stdoutFlushed = true;
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) {
        handleStdoutText(stdoutTail);
      }
    };
    let stderrFlushed = false;
    const flushStderr = (): void => {
      if (stderrFlushed) return;
      stderrFlushed = true;
      appendStderr(stderrDecoder.end());
    };
    child.stdout.once('end', flushStdout);
    child.stderr.once('end', flushStderr);

    const exitCode = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    }).finally(() => {
      this.activeProcesses.delete(sessionId);
      this.activeProcesses.delete(state.resolvedSessionId);
    });

    flushStdout();
    flushStderr();

    if (cliOptions.outputFormat === 'ndjson' && stdoutCarry.trim()) {
      processLine(stdoutCarry);
    }

    if (
      this.cancelledSessions.has(sessionId) ||
      this.cancelledSessions.has(state.resolvedSessionId)
    ) {
      stopReason = 'cancelled';
    } else if (state.ndjsonError) {
      throw new Error(state.ndjsonError);
    } else if (exitCode !== 0) {
      throw new Error(
        `CLI agent "${this.config.id}" exited with code ${exitCode}${
          stderrText.trim() ? `: ${stderrText.trim()}` : ''
        }`,
      );
    }

    const finalText = (state.finalTextFromNdjson ?? state.outputText).trim();
    return {
      sessionId: state.resolvedSessionId,
      stopReason,
      outputText: finalText,
      ...(state.thoughtSummary.trim() ? { thoughtSummary: state.thoughtSummary.trim() } : {}),
      ...(state.latestUsage ? { usage: state.latestUsage } : {}),
      ...(state.apiDurationMs !== undefined ? { apiDurationMs: state.apiDurationMs } : {}),
    };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledSessions.add(sessionId);
    const child = this.activeProcesses.get(sessionId);
    if (child) {
      await killChildProcessTree(child);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.cancel(sessionId);
  }

  async dispose(): Promise<void> {
    const procs = [...new Set(this.activeProcesses.values())];
    this.activeProcesses.clear();
    await Promise.all(procs.map((p) => killChildProcessTree(p)));
  }
}
