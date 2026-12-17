import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  type AgentApp,
  type ClientConnection,
  type ClientContext,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type Stream,
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import type { AgentConfig, ModelOption, ReasoningOption, ToolActivity, UsageInfo } from '../../shared/types.js';
import { APP_VERSION } from '../../shared/version.js';
import {
  buildDshLlmOverlay,
  buildDshSandboxOverlay,
  type DshSandboxMode,
  isDshAcpCommand,
  isDshAgentConfig,
  resolveDshTargetProfile,
} from '../config/dsh-overlay.js';
import { prepareSpawnInvocation, resolveSpawnSpec } from '../config/presets.js';
import { killChildProcessTree } from '../process/kill-tree.js';
import type { AdapterImageArtifact, AdapterPermissionRequest } from './types.js';

export interface SessionListener {
  onText?: (chunk: string) => void;
  onThought?: (chunk: string) => void;
  onToolCall?: (activity: ToolActivity) => void;
  onToolResult?: (callId: string, status: 'completed' | 'failed', outputPreview?: string) => void;
  onImage?: (artifact: AdapterImageArtifact) => void;
  onUsage?: (usage: UsageInfo) => void;
  onConfigOptions?: (
    models: ModelOption[],
    currentModel?: string,
    reasoningOptions?: ReasoningOption[],
    currentReasoningEffort?: string,
  ) => void;
  onPermissionRequest: (
    request: AdapterPermissionRequest,
    signal: AbortSignal,
  ) => Promise<'allow' | 'deny' | 'cancelled'>;
}

interface CachedToolCall {
  toolCallId: string;
  title: string;
  name?: string;
  kind?: string;
  rawInput?: unknown;
}

export interface ParsedConfigOptions {
  models: ModelOption[];
  currentModel?: string;
  reasoningOptions: ReasoningOption[];
  currentReasoningEffort?: string;
}

export interface LegacyAcpSessionModels {
  availableModels?: Array<{
    modelId: string;
    name?: string;
    description?: string | null;
  }>;
  currentModelId?: string;
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function raceWithAbort<T>(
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

export function parseAcpConfigOptions(
  options?: SessionConfigOption[] | null,
  legacyModels?: LegacyAcpSessionModels | null,
): ParsedConfigOptions {
  const models: ModelOption[] = [];
  const reasoningOptions: ReasoningOption[] = [];
  let currentModel: string | undefined;
  let currentReasoningEffort: string | undefined;

  if (options) {
    for (const opt of options) {
      if (opt.type !== 'select') continue;

      if (opt.id === 'model' || opt.category === 'model') {
        currentModel = opt.currentValue;
        for (const item of opt.options) {
          if ('group' in item) {
            for (const entry of item.options) {
              models.push({
                value: entry.value,
                name: entry.name,
                provider: item.group,
                ...(entry.description ? { description: entry.description } : {}),
              });
            }
          } else {
            models.push({
              value: item.value,
              name: item.name,
              ...(item.description ? { description: item.description } : {}),
            });
          }
        }
      } else if (opt.id === 'reasoning_effort' || opt.category === 'thought_level') {
        currentReasoningEffort = opt.currentValue;
        for (const item of opt.options) {
          if ('group' in item) {
            for (const entry of item.options) {
              reasoningOptions.push({
                value: entry.value,
                name: entry.name,
                ...(entry.description ? { description: entry.description } : {}),
              });
            }
          } else {
            reasoningOptions.push({
              value: item.value,
              name: item.name,
              ...(item.description ? { description: item.description } : {}),
            });
          }
        }
      }
    }
  }

  if (models.length === 0 && legacyModels?.availableModels?.length) {
    for (const model of legacyModels.availableModels) {
      if (!model || typeof model.modelId !== 'string' || !model.modelId) {
        continue;
      }
      models.push({
        value: model.modelId,
        name: model.name || model.modelId,
        ...(model.description ? { description: model.description } : {}),
      });
    }
    currentModel = legacyModels.currentModelId;
  }

  return {
    models,
    currentModel,
    reasoningOptions,
    currentReasoningEffort,
  };
}

function extractImagesFromContentBlock(
  block: unknown,
): Array<{ mimeType: string; dataBase64: string }> {
  if (!block || typeof block !== 'object') return [];
  const record = block as Record<string, unknown>;
  if (record.type === 'content' && record.content) {
    return extractImagesFromContentBlock(record.content);
  }
  if (record.type === 'image') {
    const directMime =
      typeof record.mimeType === 'string'
        ? record.mimeType
        : typeof record.mediaType === 'string'
          ? record.mediaType
          : undefined;
    if (typeof record.data === 'string' && record.data.trim() && directMime?.trim()) {
      return [{ mimeType: directMime.trim(), dataBase64: record.data.trim() }];
    }
    const source =
      record.source && typeof record.source === 'object'
        ? (record.source as Record<string, unknown>)
        : undefined;
    if (
      source &&
      source.type === 'base64' &&
      typeof source.data === 'string' &&
      source.data.trim() &&
      typeof source.media_type === 'string' &&
      source.media_type.trim()
    ) {
      return [{ mimeType: source.media_type.trim(), dataBase64: source.data.trim() }];
    }
  }
  return [];
}

function extractTextFromContentBlock(block: unknown): string {
  if (!block || typeof block !== 'object') return '';
  const record = block as Record<string, unknown>;
  if (record.type === 'text' && typeof record.text === 'string') {
    return record.text;
  }
  if (record.type === 'resource_link' && typeof record.uri === 'string') {
    return `[resource_link ${String(record.name ?? '')} ${record.uri}]`;
  }
  if (record.type === 'content' && record.content) {
    return extractTextFromContentBlock(record.content);
  }
  return '';
}

function extractToolResultPreview(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    const text = extractTextFromContentBlock(item);
    if (text) {
      parts.push(text);
    } else if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'diff') {
      const diffItem = item as Record<string, unknown>;
      parts.push(`[diff ${String(diffItem.path ?? '')}]`);
    } else {
      const images = extractImagesFromContentBlock(item);
      for (const img of images) {
        parts.push(`[image ${img.mimeType}]`);
      }
    }
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join('\n').trim();
  return joined.length > 600 ? `${joined.slice(0, 597)}...` : joined;
}

export type AcpTransportFactory = () => Promise<{ stream?: Stream; agentApp?: AgentApp }>;

export interface AcpLaunchProfile {
  dshPermissionMode?: DshSandboxMode;
  dshAdditionalWritableRoots?: string[];
  workspaceRootFallback?: string;
}

export class AcpClientManager {
  private connection: ClientConnection | undefined;
  private child: ChildProcessWithoutNullStreams | undefined;
  private initResponse: InitializeResponse | undefined;
  private connectingPromise: Promise<ClientContext> | undefined;
  private readonly sessionListeners = new Map<string, SessionListener>();
  private readonly toolCallsBySession = new Map<string, Map<string, CachedToolCall>>();
  private readonly activeSessions = new Set<string>();
  private readonly stderrLines: string[] = [];
  private disposed = false;
  private activeOverlayHash: string | undefined;

  constructor(
    private readonly config: AgentConfig,
    private readonly transportFactory?: AcpTransportFactory,
    private readonly dataDir?: string,
    private readonly launchProfile?: AcpLaunchProfile,
  ) {}

  async syncOverlayIfChanged(): Promise<boolean> {
    if (this.transportFactory || !this.dataDir || !isDshAcpCommand(this.config)) {
      return false;
    }
    const overlay = await buildDshLlmOverlay({
      dataDir: this.dataDir,
      targetProfile: resolveDshTargetProfile(this.config.args),
    });
    if (this.activeOverlayHash === undefined) {
      this.activeOverlayHash = overlay.hash;
      return false;
    }
    if (overlay.hash === this.activeOverlayHash) {
      return false;
    }
    this.activeOverlayHash = overlay.hash;
    if (!this.isConnected()) {
      return true;
    }
    if (this.activeSessions.size === 0) {
      await this.resetConnection();
      return true;
    }
    return false;
  }

  isConnected(): boolean {
    return this.connection !== undefined && !this.disposed;
  }

  hasActiveSession(sessionId: string): boolean {
    return this.activeSessions.has(sessionId) && this.isConnected();
  }

  hasActiveSessions(): boolean {
    return this.activeSessions.size > 0;
  }

  markSessionActive(sessionId: string): void {
    this.activeSessions.add(sessionId);
  }

  markSessionClosed(sessionId: string): void {
    this.activeSessions.delete(sessionId);
    this.toolCallsBySession.delete(sessionId);
  }

  registerSessionListener(sessionId: string, listener: SessionListener): () => void {
    this.sessionListeners.set(sessionId, listener);
    return () => {
      if (this.sessionListeners.get(sessionId) === listener) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  getStderrTail(): string {
    return this.stderrLines.join('\n');
  }

  getInitializeResponse(): InitializeResponse | undefined {
    return this.initResponse;
  }

  async ensureConnected(signal?: AbortSignal): Promise<ClientContext> {
    if (this.disposed) {
      throw new Error(`ACP client for ${this.config.id} has been disposed.`);
    }
    const abortMessage = `ACP connection for ${this.config.id} was aborted.`;
    if (signal?.aborted) {
      throw createAbortError(abortMessage);
    }
    if (this.connection) {
      return this.connection.agent;
    }
    if (this.connectingPromise) {
      return await raceWithAbort(this.connectingPromise, signal, abortMessage);
    }

    const connecting = this.openConnection(signal);
    this.connectingPromise = connecting;
    const clearConnecting = (): void => {
      if (this.connectingPromise === connecting) {
        this.connectingPromise = undefined;
      }
    };
    let detachAbortClear: (() => void) | undefined;
    if (signal) {
      const onAbort = (): void => {
        clearConnecting();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      detachAbortClear = () => signal.removeEventListener('abort', onAbort);
    }
    connecting.then(
      () => {
        detachAbortClear?.();
        clearConnecting();
      },
      () => {
        detachAbortClear?.();
        clearConnecting();
      },
    );
    return await raceWithAbort(connecting, signal, abortMessage);
  }

  private async openConnection(signal?: AbortSignal): Promise<ClientContext> {
    const abortMessage = `ACP connection for ${this.config.id} was aborted.`;
    if (signal?.aborted) {
      throw createAbortError(abortMessage);
    }
    this.stderrLines.length = 0;

    const app = createAcpClientApp({ name: `agent-commander-${this.config.id}` })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.handleSessionUpdate(params);
      })
      .onRequest(methods.client.session.requestPermission, async ({ params, signal: reqSignal }) => {
        return await this.handlePermissionRequest(params, reqSignal);
      });

    let conn: ClientConnection;

    if (this.transportFactory) {
      const target = await raceWithAbort(this.transportFactory(), signal, abortMessage);
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      if (target.agentApp) {
        conn = app.connect(target.agentApp);
      } else if (target.stream) {
        conn = app.connect(target.stream);
      } else {
        throw new Error('transportFactory returned neither agentApp nor stream.');
      }
    } else {
      const isDsh = isDshAgentConfig(this.config);
      let launchArgs = [...this.config.args];
      if (this.dataDir && isDshAcpCommand(this.config)) {
        const overlay = await raceWithAbort(
          buildDshLlmOverlay({
            dataDir: this.dataDir,
            targetProfile: resolveDshTargetProfile(this.config.args),
          }),
          signal,
          abortMessage,
        );
        this.activeOverlayHash = overlay.hash;
        if (overlay.overlayPath) {
          launchArgs = [...launchArgs, '--patch', overlay.overlayPath];
        }
      }
      if (
        isDsh &&
        this.dataDir &&
        this.launchProfile?.dshAdditionalWritableRoots &&
        this.launchProfile.dshAdditionalWritableRoots.length > 0 &&
        this.launchProfile.dshPermissionMode !== 'danger-full-access'
      ) {
        const sandboxOverlay = await raceWithAbort(
          buildDshSandboxOverlay({
            dataDir: this.dataDir,
            mode: this.launchProfile.dshPermissionMode ?? 'workspace-write',
            additionalWritableRoots: this.launchProfile.dshAdditionalWritableRoots,
            workspaceRootFallback: this.launchProfile.workspaceRootFallback,
          }),
          signal,
          abortMessage,
        );
        launchArgs = [...launchArgs, '--patch', sandboxOverlay.overlayPath];
      }
      const spec = await raceWithAbort(
        resolveSpawnSpec(this.config.command, launchArgs, this.config.fallbackCommands),
        signal,
        abortMessage,
      );
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      const explicitPermissionMode = this.config.env?.DSH_PERMISSION_MODE;
      const permissionEnv: NodeJS.ProcessEnv = {};
      if (
        isDsh &&
        this.launchProfile?.dshPermissionMode &&
        (explicitPermissionMode === undefined || explicitPermissionMode === '')
      ) {
        permissionEnv.DSH_PERMISSION_MODE = this.launchProfile.dshPermissionMode;
      }
      const prepared = prepareSpawnInvocation(spec, {
        env: { ...(this.config.env ?? {}), ...permissionEnv },
      });
      const child = spawn(prepared.executable, prepared.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: prepared.shell,
        windowsHide: true,
        env: prepared.env,
        ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      this.child = child;

      const stderrDecoder = new StringDecoder('utf8');
      let stderrCarry = '';
      let stderrClosed = false;
      const consumeStderrText = (text: string): void => {
        if (!text) return;
        const combined = stderrCarry + text;
        const lines = combined.split(/\r?\n/);
        stderrCarry = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          this.stderrLines.push(line);
          if (this.stderrLines.length > 80) {
            this.stderrLines.shift();
          }
        }
      };
      const flushStderr = (final: boolean): void => {
        if (final) {
          if (stderrClosed) return;
          stderrClosed = true;
        }
        const remainder = stderrCarry + stderrDecoder.end();
        stderrCarry = '';
        const trimmed = remainder.replace(/\r$/, '');
        if (!trimmed.trim()) return;
        this.stderrLines.push(trimmed);
        if (this.stderrLines.length > 80) {
          this.stderrLines.shift();
        }
      };
      child.stderr.on('data', (chunk: Buffer) => {
        consumeStderrText(stderrDecoder.write(chunk));
      });
      child.stderr.once('end', () => flushStderr(true));
      child.once('close', () => flushStderr(true));

      child.on('exit', (code, sig) => {
        if (this.child === child) {
          this.cleanupConnectionState(
            `External ACP process ${this.config.id} exited (code=${String(code)}, signal=${String(sig)})`,
          );
        }
      });
      child.on('error', (err) => {
        this.stderrLines.push(`[spawn error] ${err.message}`);
      });

      const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      conn = app.connect(stream);
    }

    this.connection = conn;

    void conn.closed
      .catch(() => undefined)
      .then(() => {
        if (this.connection === conn) {
          this.cleanupConnectionState(`ACP connection closed for ${this.config.id}`);
        }
      });

    let abortListener: (() => void) | undefined;
    try {
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      if (signal) {
        abortListener = () => {
          if (!this.hasActiveSessions()) {
            void this.resetConnection(conn);
          }
        };
        signal.addEventListener('abort', abortListener, { once: true });
        if (signal.aborted) {
          abortListener();
        }
      }
      const init = await conn.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'agent-commander', version: APP_VERSION },
        },
        signal ? { cancellationSignal: signal } : undefined,
      );
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      this.initResponse = init;
      return conn.agent;
    } catch (error) {
      await this.resetConnection(conn);
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      const tail = this.getStderrTail();
      const suffix = tail ? `\n[stderr tail]\n${tail}` : '';
      throw new Error(
        `Failed to initialize ACP agent "${this.config.id}": ${
          error instanceof Error ? error.message : String(error)
        }${suffix}`,
      );
    } finally {
      if (signal && abortListener) {
        signal.removeEventListener('abort', abortListener);
      }
    }
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const sessionId = notification.sessionId;
    const update = notification.update;
    const listener = this.sessionListeners.get(sessionId);

    let sessionTools = this.toolCallsBySession.get(sessionId);
    if (!sessionTools) {
      sessionTools = new Map();
      this.toolCallsBySession.set(sessionId, sessionTools);
    }

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = extractTextFromContentBlock(update.content);
        if (text) listener?.onText?.(text);
        const images = extractImagesFromContentBlock(update.content);
        for (const image of images) {
          listener?.onImage?.({
            mimeType: image.mimeType,
            dataBase64: image.dataBase64,
            source: 'assistant_message',
          });
        }
        break;
      }
      case 'agent_thought_chunk': {
        const text = extractTextFromContentBlock(update.content);
        if (text) listener?.onThought?.(text);
        break;
      }
      case 'tool_call': {
        const toolName = update.name ?? update.title;
        sessionTools.set(update.toolCallId, {
          toolCallId: update.toolCallId,
          title: update.title,
          ...(update.name ? { name: update.name } : {}),
          ...(update.kind ? { kind: update.kind } : {}),
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        });
        listener?.onToolCall?.({
          callId: update.toolCallId,
          title: toolName,
          ...(update.kind ? { kind: update.kind } : {}),
          status:
            update.status === 'completed'
              ? 'completed'
              : update.status === 'failed'
                ? 'failed'
                : 'in_progress',
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          startedAt: Date.now(),
        });
        break;
      }
      case 'tool_call_update': {
        const cached = sessionTools.get(update.toolCallId);
        if (cached) {
          if (update.title) cached.title = update.title;
          if (update.kind) cached.kind = update.kind;
          if (update.rawInput !== undefined) cached.rawInput = update.rawInput;
        }
        if (Array.isArray(update.content) && listener?.onImage) {
          const toolName = cached?.name ?? cached?.title ?? update.title ?? undefined;
          for (const item of update.content) {
            const images = extractImagesFromContentBlock(item);
            for (const image of images) {
              listener.onImage({
                mimeType: image.mimeType,
                dataBase64: image.dataBase64,
                source: 'tool_result',
                toolCallId: update.toolCallId,
                ...(toolName ? { toolName } : {}),
              });
            }
          }
        }
        const status =
          update.status === 'failed'
            ? 'failed'
            : update.status === 'completed'
              ? 'completed'
              : undefined;
        if (status) {
          listener?.onToolResult?.(
            update.toolCallId,
            status,
            extractToolResultPreview(update.content),
          );
        }
        break;
      }
      case 'usage_update': {
        const rawUpdate = update as unknown as Record<string, unknown>;
        const meta =
          rawUpdate._meta && typeof rawUpdate._meta === 'object'
            ? (rawUpdate._meta as Record<string, unknown>)
            : undefined;
        const pickNum = (val: unknown): number | undefined =>
          typeof val === 'number' && Number.isFinite(val) ? val : undefined;
        const inputTokens = pickNum(rawUpdate.inputTokens) ?? pickNum(meta?.inputTokens);
        const outputTokens = pickNum(rawUpdate.outputTokens) ?? pickNum(meta?.outputTokens);
        const cachedInputTokens =
          pickNum(rawUpdate.cachedInputTokens) ??
          pickNum(rawUpdate.cachedReadTokens) ??
          pickNum(rawUpdate.cacheReadTokens) ??
          pickNum(meta?.cachedInputTokens) ??
          pickNum(meta?.cachedReadTokens) ??
          pickNum(meta?.cacheReadTokens);
        const rawCost = update.cost;
        const cost =
          rawCost &&
          typeof rawCost.amount === 'number' &&
          Number.isFinite(rawCost.amount) &&
          typeof rawCost.currency === 'string' &&
          rawCost.currency.trim()
            ? { amount: rawCost.amount, currency: rawCost.currency.trim() }
            : undefined;
        listener?.onUsage?.({
          used: update.used,
          size: update.size,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
          ...(cost ? { cost } : {}),
        });
        break;
      }
      case 'config_option_update': {
        const parsed = parseAcpConfigOptions(update.configOptions);
        listener?.onConfigOptions?.(
          parsed.models,
          parsed.currentModel,
          parsed.reasoningOptions,
          parsed.currentReasoningEffort,
        );
        break;
      }
      default:
        break;
    }
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const sessionTools = this.toolCallsBySession.get(params.sessionId);
    const cached = sessionTools?.get(params.toolCall.toolCallId);
    const rawToolCall = params.toolCall as { name?: string | null };
    const toolName =
      rawToolCall.name ??
      cached?.name ??
      params.toolCall.title ??
      cached?.title ??
      params.toolCall.toolCallId;
    const rawInput =
      params.toolCall.rawInput !== undefined ? params.toolCall.rawInput : cached?.rawInput;
    const kind = params.toolCall.kind ?? cached?.kind;

    const listener = this.sessionListeners.get(params.sessionId);
    if (!listener) {
      const rejectOpt =
        params.options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always') ??
        params.options[0];
      if (!rejectOpt) {
        return { outcome: { outcome: 'cancelled' } };
      }
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
    }

    const decision = await listener.onPermissionRequest(
      {
        sessionId: params.sessionId,
        toolCallId: params.toolCall.toolCallId,
        toolName,
        ...(kind ? { kind } : {}),
        ...(rawInput !== undefined ? { rawInput } : {}),
        options: params.options.map((o) => ({
          optionId: o.optionId,
          name: o.name,
          kind: o.kind,
        })),
      },
      signal,
    );

    if (decision === 'cancelled' || signal.aborted) {
      return { outcome: { outcome: 'cancelled' } };
    }

    if (decision === 'allow') {
      const allowOpt =
        params.options.find((o) => o.kind === 'allow_once') ??
        params.options.find((o) => o.kind === 'allow_always') ??
        params.options.find((o) => o.optionId.includes('allow'));
      if (allowOpt) {
        return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
      }
      return { outcome: { outcome: 'cancelled' } };
    }

    const rejectOpt =
      params.options.find((o) => o.kind === 'reject_once') ??
      params.options.find((o) => o.kind === 'reject_always') ??
      params.options.find((o) => o.optionId.includes('reject'));
    if (rejectOpt) {
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  private cleanupConnectionState(_reason: string): void {
    this.connection = undefined;
    this.initResponse = undefined;
    this.activeSessions.clear();
    this.toolCallsBySession.clear();
    this.child = undefined;
  }

  async resetConnection(expectedConnection?: ClientConnection): Promise<void> {
    if (expectedConnection !== undefined && this.connection !== expectedConnection) {
      return;
    }
    const conn = this.connection;
    const child = this.child;
    this.cleanupConnectionState('reset');

    if (conn) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      await killChildProcessTree(child, { graceMs: 1200 });
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.resetConnection();
    this.sessionListeners.clear();
  }
}
