import type {
  AgentConfig,
  CliPermissionTier,
  HostHandoff,
  ModelOption,
  ReasoningOption,
  ToolActivity,
  UsageInfo,
} from '../../shared/types.js';

export interface AdapterPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface AdapterPermissionRequest {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  kind?: string;
  rawInput?: unknown;
  options: AdapterPermissionOption[];
}

export interface AdapterImageArtifact {
  mimeType: string;
  dataBase64: string;
  source: 'tool_result' | 'assistant_message';
  toolCallId?: string;
  toolName?: string;
}

export interface AdapterTurnCallbacks {
  onSessionCreated?: (sessionId: string) => void;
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
  onHostHandoff?: (handoff: HostHandoff) => void;
}

export interface AdapterTurnRequest {
  cwd: string;
  prompt: string;
  sessionId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: CliPermissionTier;
  additionalDirectories?: string[];
  taskId?: string;
}

export interface AdapterTurnResult {
  sessionId: string;
  stopReason: string;
  outputText: string;
  thoughtSummary?: string;
  usage?: UsageInfo;
  models?: ModelOption[];
  currentModel?: string;
  reasoningOptions?: ReasoningOption[];
  currentReasoningEffort?: string;
  apiDurationMs?: number;
}

export interface AdapterProbeResult {
  installed: boolean;
  resolvedExecutable?: string;
  connected: boolean;
  models: ModelOption[];
  currentModel?: string;
  reasoningOptions: ReasoningOption[];
  currentReasoningEffort?: string;
  error?: string;
  probedAt: number;
}

export interface ExternalAgentAdapter {
  readonly config: AgentConfig;
  isConnected(): boolean;
  probe(
    cwd?: string,
    force?: boolean,
    preferredModel?: string,
    signal?: AbortSignal,
  ): Promise<AdapterProbeResult>;
  hasFreshProbeCache?(preferredModel?: string): boolean;
  getCachedProbe?(): AdapterProbeResult | undefined;
  getKnownInstallInfo?(): { installed: boolean; resolvedExecutable?: string } | undefined;
  detectInstalled?(): Promise<{ installed: boolean; resolvedExecutable?: string }>;
  runTurn(request: AdapterTurnRequest, callbacks: AdapterTurnCallbacks): Promise<AdapterTurnResult>;
  cancel(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
}
