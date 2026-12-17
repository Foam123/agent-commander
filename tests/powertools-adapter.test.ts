import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliAdapter } from '../src/server/adapters/cli-adapter.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { BUILTIN_AGENT_PRESETS } from '../src/server/config/presets.js';
import type {
  AgentConfig,
  AgentQuotaConfig,
  ModelOption,
  UsageLedgerEntry,
} from '../src/shared/types.js';
import {
  formatAgentShortLabel,
  type NdjsonEvent,
} from '../src/powertools-mod/adapter-protocol.js';
import {
  DEFAULT_PROBE_BUDGET_MS,
  runExecAction,
  runExportAction,
  runProbeAction,
  runQuotaAction,
  runResetUsageAction,
  runStatsAction,
  toCompanionUsage,
} from '../src/powertools-mod/adapter-runner.js';
import {
  loadReadOnlyAgentConfigs,
  ProbeCacheStore,
  resolveReadOnlyCommanderDataDir,
  sortAgentsByCompanionPriority,
} from '../src/powertools-mod/session-store.js';
import type { QuotaResponse } from '../src/powertools-mod/adapter-protocol.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUOTA_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const QUOTA_FORBIDDEN_DOTS_RE = /[\u00b7\u2022\u2027\u30fb]/u;

function makeQuotaEntry(
  overrides: Partial<UsageLedgerEntry> & Pick<UsageLedgerEntry, 'id' | 'agentId' | 'timestamp'>,
): UsageLedgerEntry {
  return {
    agentName: overrides.agentId,
    status: 'completed',
    startedAt: overrides.timestamp - 1000,
    durationMs: 1000,
    activeDurationMs: 1000,
    approvalWaitMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    outputChars: 0,
    ...overrides,
  };
}

function runAdapterEntryCli(
  args: string[],
  stdinText: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0]!, args.slice(1), {
      cwd: REPO_ROOT,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill failures after timeout.
      }
      reject(new Error(`Adapter CLI timed out after ${timeoutMs}ms. stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function makeAgent(id: string, name: string, protocol: 'acp' | 'cli' = 'acp'): AgentConfig {
  return {
    id,
    name,
    protocol,
    command: id,
    args: [],
    enabled: true,
    builtin: true,
  };
}

function readLedgerEntries(dataDir: string): UsageLedgerEntry[] {
  const ledgerPath = path.join(dataDir, 'usage-ledger.jsonl');
  if (!existsSync(ledgerPath)) return [];
  return readFileSync(ledgerPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as UsageLedgerEntry);
}

async function writeLedgerLines(
  dataDir: string,
  entries: Array<Record<string, unknown> | UsageLedgerEntry>,
): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, 'usage-ledger.jsonl'),
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
}

class MockAdapter implements ExternalAgentAdapter {
  disposed = false;
  cancelledSessionId: string | undefined;

  constructor(
    public readonly config: AgentConfig,
    private readonly handlers: {
      probe?: (
        cwd?: string,
        force?: boolean,
        preferredModel?: string,
      ) => Promise<AdapterProbeResult>;
      runTurn?: (req: AdapterTurnRequest, cb: AdapterTurnCallbacks) => Promise<AdapterTurnResult>;
    } = {},
  ) {}

  isConnected(): boolean {
    return !this.disposed;
  }

  async probe(
    cwd?: string,
    force?: boolean,
    preferredModel?: string,
  ): Promise<AdapterProbeResult> {
    if (this.handlers.probe) {
      return await this.handlers.probe(cwd, force, preferredModel);
    }
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(req: AdapterTurnRequest, cb: AdapterTurnCallbacks): Promise<AdapterTurnResult> {
    if (this.handlers.runTurn) {
      return await this.handlers.runTurn(req, cb);
    }
    return {
      sessionId: req.sessionId ?? 'raw-default',
      stopReason: 'end_turn',
      outputText: 'ok',
    };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledSessionId = sessionId;
  }

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

describe('Powertools Companion Adapter', () => {
  let tempDir: string;
  let dataDir: string;
  let commanderDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'ac-mod-test-'));
    dataDir = path.join(tempDir, 'mod-data');
    commanderDir = path.join(tempDir, 'commander-data');
    workspaceDir = path.join(tempDir, 'workspace');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('probes installed agents, maps DSH JSON models without middle dots, labels ACP adapters, and caches results', async () => {
    let dshProbeCount = 0;
    const agents = [
      makeAgent('dsh', 'DeepSeek Harness (DSH)'),
      makeAgent('qoder-desktop', 'Qoder Desktop (ACP)'),
      makeAgent('claude-acp', 'Claude Code (ACP)'),
    ];

    const deps = {
      dataDir,
      agentCommanderDataDir: commanderDir,
      maxLiveProbes: 3,
      loadCatalog: () => ({ agents, defaultAgentId: 'dsh' }),
      detectCommandFn: async (cmd: string) => ({
        installed: cmd === 'dsh' || cmd === 'qoder-desktop' || cmd === 'claude-acp',
        resolvedExecutable: `/usr/bin/${cmd}`,
      }),
      createAdapter: (cfg: AgentConfig) => {
        if (cfg.id === 'dsh') {
          return new MockAdapter(cfg, {
            probe: async () => {
              dshProbeCount += 1;
              return {
                installed: true,
                connected: true,
                models: [
                  {
                    value: '["deepseek-official","deepseek-flash"]',
                    name: 'deepseek-flash',
                    provider: 'deepseek-official',
                  },
                ],
                currentModel: '["deepseek-official","deepseek-flash"]',
                reasoningOptions: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
                currentReasoningEffort: 'high',
                probedAt: Date.now(),
              };
            },
          });
        }
        if (cfg.id === 'qoder-desktop') {
          return new MockAdapter(cfg, {
            probe: async () => ({
              installed: true,
              connected: true,
              models: [],
              reasoningOptions: [],
              error: 'Qoder ACP 已连接，但尚未完成登录鉴权',
              probedAt: Date.now(),
            }),
          });
        }
        return new MockAdapter(cfg, {
          probe: async () => ({
            installed: true,
            connected: true,
            models: [{ value: 'claude-sonnet', name: 'Sonnet' }],
            reasoningOptions: [],
            probedAt: Date.now(),
          }),
        });
      },
    };

    const res1 = await runProbeAction({ protocolVersion: 1, action: 'probe' }, deps);
    expect(res1.available).toBe(true);
    expect(res1.defaultModel).toBe('dsh/default');
    expect(dshProbeCount).toBe(1);

    const slugs = (res1.models ?? []).map((m) => m.model);
    expect(slugs).toContain('dsh/default');
    expect(slugs).toContain('dsh/deepseek-official/deepseek-flash');
    expect(slugs).toContain('qoder-desktop/default');
    expect(slugs).toContain('claude-acp/default');
    expect(slugs).toContain('claude-acp/claude-sonnet');

    const claudeEntry = res1.models?.find((m) => m.model === 'claude-acp/default');
    expect(claudeEntry?.displayName).toContain('Claude Code (ACP)');

    for (const entry of res1.models ?? []) {
      expect(entry.model).not.toContain('::');
      expect(entry.model.startsWith('-')).toBe(false);
      expect(entry.displayName ?? '').not.toMatch(/[·•‧・]/);
    }

    // Second probe hits cache instead of re-probing live ACP
    const res2 = await runProbeAction({ protocolVersion: 1, action: 'probe' }, deps);
    expect(res2.available).toBe(true);
    expect(dshProbeCount).toBe(1);
    expect(res2.models?.some((m) => m.model === 'dsh/deepseek-official/deepseek-flash')).toBe(true);
  });

  it('bounds slow live probes without hanging and returns available=false when PATH has no agents', async () => {
    let createdAdapter: MockAdapter | undefined;
    const slowRes = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        probeBudgetMs: 100,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        createAdapter: (cfg) => {
          createdAdapter = new MockAdapter(cfg, {
            probe: async () => await new Promise(() => {}),
          });
          return createdAdapter;
        },
      },
    );

    expect(slowRes.available).toBe(true);
    expect(slowRes.models?.map((m) => m.model)).toEqual(['dsh/default']);
    expect(createdAdapter?.disposed).toBe(true);

    const emptyRes = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: false }),
      },
    );
    expect(emptyRes.available).toBe(false);
    expect(emptyRes.error).toBeTruthy();
  });

  it('uses the higher default probe budget and falls back to stale healthy cached models on live timeout', async () => {
    expect(DEFAULT_PROBE_BUDGET_MS).toBe(8000);

    const cache = new ProbeCacheStore(dataDir);
    await cache.setMany([
      {
        agentId: 'dsh',
        installed: true,
        resolvedExecutable: '/usr/bin/dsh',
        models: [{ value: 'cached-model', name: 'Cached Model' }],
        reasoningOptions: [],
        probedAt: 1_000,
      },
    ]);

    const res = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        probeBudgetMs: 50,
        now: () => 10_000_000,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DeepSeek Harness (DSH)')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            probe: async () => await new Promise(() => {}),
          }),
      },
    );

    expect(res.available).toBe(true);
    expect(res.models?.some((m) => m.model === 'dsh/cached-model')).toBe(true);
  });

  it('coalesces thought chunks, streams NDJSON events with relative tool paths, and resumes persisted sessions', async () => {
    const events: NdjsonEvent[] = [];
    const seenPrompts: string[] = [];
    const seenSessionIds: Array<string | undefined> = [];
    let activeAdapter: MockAdapter | undefined;

    const deps = {
      dataDir,
      loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
      detectCommandFn: async () => ({ installed: true }),
      emit: (ev: NdjsonEvent) => events.push(ev),
      createAdapter: (cfg: AgentConfig) => {
        activeAdapter = new MockAdapter(cfg, {
          runTurn: async (req, cb) => {
            seenPrompts.push(req.prompt);
            seenSessionIds.push(req.sessionId);

            if (!req.sessionId) {
              cb.onSessionCreated?.('raw-acp-sess-1');
              cb.onConfigOptions?.(
                [{ value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' }],
                '["deepseek-official","deepseek-flash"]',
              );
              cb.onThought?.('step 1 ');
              cb.onThought?.('step 2');
              cb.onToolCall?.({
                callId: 't1',
                title: 'edit_file',
                status: 'in_progress',
                rawInput: { path: path.join(workspaceDir, 'src', 'app.ts') },
                startedAt: Date.now(),
              });
              cb.onToolResult?.('t1', 'completed', 'ok');
              cb.onThought?.('after tool');
              cb.onText?.('Hello ');
              cb.onText?.('world');
              cb.onUsage?.({ used: 1500, size: 128000 });
              return {
                sessionId: 'raw-acp-sess-1',
                stopReason: 'end_turn',
                outputText: 'Hello world',
                models: [{ value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' }],
                currentModel: '["deepseek-official","deepseek-flash"]',
                usage: { used: 1500, size: 128000 },
              };
            }

            cb.onSessionCreated?.(req.sessionId);
            cb.onText?.('Follow-up done');
            return {
              sessionId: req.sessionId,
              stopReason: 'end_turn',
              outputText: 'Follow-up done',
            };
          },
        });
        return activeAdapter;
      },
    };

    const turn1 = await runExecAction(
      {
        action: 'run',
        prompt: 'Implement feature',
        systemPrompt: 'System guide',
        cwd: workspaceDir,
        permission: 'workspace-write',
        model: 'dsh/deepseek-official/deepseek-flash',
      },
      deps,
    );

    expect(turn1.ok).toBe(true);
    expect(turn1.exitCode).toBe(0);
    expect(activeAdapter?.disposed).toBe(true);
    expect(seenPrompts[0]).toContain('System guide');
    expect(seenPrompts[0]).toContain('Implement feature');

    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'init',
      'phase',
      'thinking',
      'tool_start',
      'tool_end',
      'thinking',
      'delta',
      'delta',
      'usage',
      'done',
    ]);

    const initEv = events[0] as Extract<NdjsonEvent, { type: 'init' }>;
    expect(initEv.sessionId).toMatch(/^ac_[0-9a-f]{16}$/);
    const toolStartEv = events.find((e) => e.type === 'tool_start') as Extract<
      NdjsonEvent,
      { type: 'tool_start' }
    >;
    expect(toolStartEv.path).toBe('src/app.ts');

    const thinkingEvents = events.filter((e) => e.type === 'thinking') as Array<
      Extract<NdjsonEvent, { type: 'thinking' }>
    >;
    expect(thinkingEvents.map((e) => e.text)).toEqual(['step 1 step 2', 'after tool']);

    const doneEv = events[events.length - 1] as Extract<NdjsonEvent, { type: 'done' }>;
    expect(doneEv.model).toBe('dsh/deepseek-official/deepseek-flash');
    expect(doneEv.sessionId).toBe(initEv.sessionId);

    // Turn 2 resume should resolve rawSessionId and NOT re-prepend systemPrompt
    events.length = 0;
    const turn2 = await runExecAction(
      {
        action: 'run',
        prompt: 'Now add tests',
        systemPrompt: 'System guide',
        cwd: workspaceDir,
        sessionId: doneEv.sessionId,
      },
      deps,
    );
    expect(turn2.ok).toBe(true);
    expect(seenSessionIds[1]).toBe('raw-acp-sess-1');
    expect(seenPrompts[1]).toBe('Now add tests');
  });

  it('enforces headless 4-tier permissions inside onPermissionRequest', async () => {
    const decisions: Array<'allow' | 'deny' | 'cancelled'> = [];

    for (const [tier, toolName, rawInput, expected] of [
      ['read-only', 'write_file', { path: path.join(workspaceDir, 'a.ts') }, 'deny'],
      ['workspace-write', 'write_file', { path: path.join(workspaceDir, 'a.ts') }, 'allow'],
      ['workspace-write', 'bash', { command: 'npm test' }, 'deny'],
      ['workspace-write', 'write_file', { path: path.join(workspaceDir, '.env') }, 'deny'],
      ['workspace-exec', 'bash', { command: 'npm test' }, 'allow'],
      ['workspace-exec', 'bash', { command: 'git push origin main' }, 'deny'],
      ['full-access', 'custom_tool', { command: 'npm test' }, 'allow'],
    ] as const) {
      await runExecAction(
        { action: 'run', prompt: 'check perm', cwd: workspaceDir, permission: tier },
        {
          dataDir,
          loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
          detectCommandFn: async () => ({ installed: true }),
          emit: () => {},
          createAdapter: (cfg) =>
            new MockAdapter(cfg, {
              runTurn: async (_req, cb) => {
                const res = await cb.onPermissionRequest(
                  {
                    sessionId: 'raw-1',
                    toolCallId: 'c1',
                    toolName,
                    rawInput,
                    options: [],
                  },
                  new AbortController().signal,
                );
                decisions.push(res);
                return { sessionId: 'raw-1', stopReason: 'end_turn', outputText: 'ok' };
              },
            }),
        },
      );
      expect(decisions[decisions.length - 1]).toBe(expected);
    }
  });

  it('fails with permission-denied instead of an empty done when ask->deny ends without output', async () => {
    for (const stopReason of ['end_turn', 'refusal'] as const) {
      const events: NdjsonEvent[] = [];
      const denialDir = path.join(tempDir, `permission-denied-${stopReason}`);
      const res = await runExecAction(
        { action: 'run', prompt: 'run tests', cwd: workspaceDir, permission: 'workspace-write' },
        {
          dataDir: denialDir,
          loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
          detectCommandFn: async () => ({ installed: true }),
          emit: (ev) => events.push(ev),
          createAdapter: (cfg) =>
            new MockAdapter(cfg, {
              runTurn: async (_req, cb) => {
                cb.onSessionCreated?.('raw-denied-1');
                cb.onToolCall?.({
                  callId: 'call_denied_1',
                  title: 'Run tests',
                  kind: 'execute',
                  status: 'in_progress',
                  rawInput: { command: 'npm test' },
                  startedAt: Date.now(),
                });
                const decision = await cb.onPermissionRequest(
                  {
                    sessionId: 'raw-denied-1',
                    toolCallId: 'call_denied_1',
                    toolName: 'bash',
                    kind: 'execute',
                    rawInput: { command: 'npm test' },
                    options: [],
                  },
                  new AbortController().signal,
                );
                expect(decision).toBe('deny');
                return {
                  sessionId: 'raw-denied-1',
                  stopReason,
                  outputText: '',
                  usage: {
                    used: 800,
                    size: 128000,
                    totalTokens: 900,
                    inputTokens: 700,
                    outputTokens: 200,
                    cachedInputTokens: 0,
                  },
                  apiDurationMs: 450,
                };
              },
            }),
        },
      );

      expect(res, stopReason).toEqual({ ok: false, exitCode: 1 });
      expect(events.some((ev) => ev.type === 'done'), stopReason).toBe(false);

      const errorEv = events.find(
        (ev): ev is Extract<NdjsonEvent, { type: 'error' }> => ev.type === 'error',
      );
      expect(errorEv, stopReason).toBeDefined();
      expect(errorEv?.code).toBe('permission-denied');
      expect(errorEv?.message).toContain('当前伴生权限 (workspace-write) 不允许执行非只读终端命令');
      expect(errorEv?.message).toContain('bash: npm test');
      expect(errorEv?.message).toContain('workspace-write');
      expect(errorEv?.message).toContain('workspace-exec');
      expect(errorEv?.message).toContain('full-access');

      const toolEnd = events.find(
        (ev): ev is Extract<NdjsonEvent, { type: 'tool_end' }> =>
          ev.type === 'tool_end' && ev.id === 'call_denied_1',
      );
      expect(toolEnd, stopReason).toBeDefined();
      expect(toolEnd?.ok).toBe(false);
      expect(toolEnd?.output).toContain('当前伴生权限 (workspace-write) 不允许执行非只读终端命令');
      expect(toolEnd?.output).toContain('bash: npm test');

      const entries = readLedgerEntries(denialDir);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.status).toBe('failed');
      expect(entries[0]?.totalTokens).toBe(900);
      expect(entries[0]?.inputTokens).toBe(700);
      expect(entries[0]?.outputTokens).toBe(200);
    }
  });

  it('allows workspace-write cd + read/search commands and version checks with stderr redirection', async () => {
    const decisions: Array<'allow' | 'deny' | 'cancelled'> = [];
    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      {
        action: 'run',
        prompt: 'inspect workspace',
        cwd: workspaceDir,
        permission: 'workspace-write',
      },
      {
        dataDir: path.join(tempDir, 'workspace-write-safe-cmds'),
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              const commands = [
                `cd "${workspaceDir}" && rg TODO src 2>&1`,
                'mvn -v 2>&1',
              ];
              for (const [index, command] of commands.entries()) {
                const decision = await cb.onPermissionRequest(
                  {
                    sessionId: 'raw-safe-1',
                    toolCallId: `call_safe_${index}`,
                    toolName: 'bash',
                    kind: 'execute',
                    rawInput: { command },
                    options: [],
                  },
                  new AbortController().signal,
                );
                decisions.push(decision);
              }
              return {
                sessionId: 'raw-safe-1',
                stopReason: 'end_turn',
                outputText: 'safe commands allowed',
              };
            },
          }),
      },
    );

    expect(res).toEqual({ ok: true, exitCode: 0 });
    expect(decisions).toEqual(['allow', 'allow']);
    expect(events.some((ev) => ev.type === 'done')).toBe(true);
    expect(events.some((ev) => ev.type === 'error')).toBe(false);
  });

  it('keeps normal done completion when the agent recovers with output after a denied permission', async () => {
    const events: NdjsonEvent[] = [];
    const ledgerDir = path.join(tempDir, 'permission-denied-recovery');
    const res = await runExecAction(
      { action: 'run', prompt: 'recover', cwd: workspaceDir, permission: 'workspace-write' },
      {
        dataDir: ledgerDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-recover-1');
              cb.onToolCall?.({
                callId: 'call_recover_1',
                title: 'Run tests',
                kind: 'execute',
                status: 'in_progress',
                rawInput: { command: 'npm test' },
                startedAt: Date.now(),
              });
              const decision = await cb.onPermissionRequest(
                {
                  sessionId: 'raw-recover-1',
                  toolCallId: 'call_recover_1',
                  toolName: 'bash',
                  kind: 'execute',
                  rawInput: { command: 'npm test' },
                  options: [],
                },
                new AbortController().signal,
              );
              expect(decision).toBe('deny');
              cb.onToolResult?.('call_recover_1', 'failed', '');
              cb.onText?.('Recovered without running tests.');
              return {
                sessionId: 'raw-recover-1',
                stopReason: 'end_turn',
                outputText: 'Recovered without running tests.',
              };
            },
          }),
      },
    );

    expect(res).toEqual({ ok: true, exitCode: 0 });
    expect(events.some((ev) => ev.type === 'done')).toBe(true);
    expect(events.some((ev) => ev.type === 'error')).toBe(false);

    const toolEnd = events.find(
      (ev): ev is Extract<NdjsonEvent, { type: 'tool_end' }> =>
        ev.type === 'tool_end' && ev.id === 'call_recover_1',
    );
    expect(toolEnd?.ok).toBe(false);
    expect(toolEnd?.output).toContain('当前伴生权限 (workspace-write) 不允许执行非只读终端命令');
    expect(readLedgerEntries(ledgerDir)[0]?.status).toBe('completed');
  });

  it('fails fast on unknown sessionId and resume-unsupported errors without creating new sessions', async () => {
    let runTurnCalled = false;
    const events: NdjsonEvent[] = [];

    const badRes = await runExecAction(
      { action: 'run', prompt: 'continue', cwd: workspaceDir, sessionId: 'ac_missing_1234' },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async () => {
              runTurnCalled = true;
              return { sessionId: 'x', stopReason: 'end_turn', outputText: '' };
            },
          }),
      },
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.exitCode).toBe(1);
    expect(runTurnCalled).toBe(false);
    expect(events[0]).toMatchObject({ type: 'error', code: 'invalid-session-id' });

    const seedEvents: NdjsonEvent[] = [];
    let callCount = 0;
    const deps = {
      dataDir,
      loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
      detectCommandFn: async () => ({ installed: true }),
      emit: (ev: NdjsonEvent) => seedEvents.push(ev),
      createAdapter: (cfg: AgentConfig) =>
        new MockAdapter(cfg, {
          runTurn: async (req) => {
            callCount += 1;
            if (callCount === 1) {
              return { sessionId: 'raw-1', stopReason: 'end_turn', outputText: 'turn1' };
            }
            throw new Error(`ACP agent "dsh" does not support session/resume for ${req.sessionId}`);
          },
        }),
    };
    await runExecAction({ action: 'run', prompt: 't1', cwd: workspaceDir }, deps);
    const done1 = seedEvents.find((e) => e.type === 'done') as Extract<NdjsonEvent, { type: 'done' }>;
    seedEvents.length = 0;
    const resumeErr = await runExecAction(
      { action: 'run', prompt: 't2', cwd: workspaceDir, sessionId: done1.sessionId },
      deps,
    );
    expect(resumeErr.ok).toBe(false);
    expect(resumeErr.exitCode).toBe(1);
    expect(seedEvents[0]).toMatchObject({ type: 'error', code: 'resume-unsupported' });
  });

  it('writes zero session or cache files when ephemeral=true and omits sessionId', async () => {
    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      { action: 'run', prompt: 'ephemeral check', cwd: workspaceDir, ephemeral: true },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-ephemeral-1');
              cb.onText?.('secret');
              return {
                sessionId: 'raw-ephemeral-1',
                stopReason: 'end_turn',
                outputText: 'secret',
                models: [{ value: 'm1', name: 'm1' }],
              };
            },
          }),
      },
    );

    expect(res.ok).toBe(true);
    expect(existsSync(path.join(dataDir, 'sessions.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'probe-cache.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'usage-ledger.jsonl'))).toBe(false);
    const initEv = events.find((e) => e.type === 'init') as Extract<NdjsonEvent, { type: 'init' }>;
    const doneEv = events.find((e) => e.type === 'done') as Extract<NdjsonEvent, { type: 'done' }>;
    expect(initEv.sessionId).toBeUndefined();
    expect(doneEv.sessionId).toBeUndefined();
    expect(doneEv.resumeCommand).toBeUndefined();
  });

  it('cancels and disposes adapter on AbortSignal', async () => {
    const controller = new AbortController();
    const events: NdjsonEvent[] = [];
    let adapterRef: MockAdapter | undefined;

    const runPromise = runExecAction(
      { action: 'run', prompt: 'long task', cwd: workspaceDir },
      {
        dataDir,
        signal: controller.signal,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) => {
          adapterRef = new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-abort-1');
              controller.abort('terminated');
              const err = new Error('Operation aborted');
              err.name = 'AbortError';
              throw err;
            },
          });
          return adapterRef;
        },
      },
    );

    const res = await runPromise;
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(adapterRef?.cancelledSessionId).toBe('raw-abort-1');
    expect(adapterRef?.disposed).toBe(true);
    expect(events.some((e) => e.type === 'error' && e.code === 'ABORT_ERR')).toBe(true);
  });

  it('exposes all new ACP and CLI presets under Strategy B with priority order, zero middle dots, and fallbackCommands forwarding', async () => {
    const sorted = sortAgentsByCompanionPriority(BUILTIN_AGENT_PRESETS.map((p) => structuredClone(p)));
    const expectedIds = [
      'dsh',
      'qoder-desktop',
      'qoder-cli',
      'gemini-acp',
      'codebuddy-acp',
      'qwen-acp',
      'kimi-acp',
      'cursor-acp',
      'copilot-acp',
      'opencode-acp',
      'claude-acp',
      'claude-cli',
      'codex-acp',
      'codex-cli',
      'gemini-cli',
      'dsh-headless',
      'kiro-acp',
      'junie-acp',
      'goose-acp',
      'auggie-acp',
      'vibe-acp',
      'cline-acp',
      'droid-acp',
      'amp-acp',
      'devin-acp',
      'openhands-acp',
      'amp-cli',
      'aider-cli',
      'continue-cli',
      'crush-cli',
      'antigravity-subagent',
      'trae-cli',
      'opencode-cli',
      'qwen-cli',
      'kimi-cli',
      'cursor-cli',
      'copilot-cli',
      'codebuddy-cli',
      'qoder-cli-headless',
      'droid-cli',
      'openhands-cli',
      'antigravity-acp',
      'antigravity-cli',
    ];
    expect(expectedIds).toHaveLength(43);
    expect(sorted.map((a) => a.id)).toEqual(expectedIds);

    const seenDetections: Array<{ command: string; fallbackCommands?: string[] }> = [];
    const probeRes = await runProbeAction(
      { protocolVersion: 1, action: 'probe' },
      {
        dataDir,
        maxLiveProbes: 2,
        loadCatalog: () => ({ agents: sorted, defaultAgentId: 'dsh' }),
        detectCommandFn: async (cmd, fallbackCommands) => {
          seenDetections.push({ command: cmd, fallbackCommands });
          return { installed: true, resolvedExecutable: `/mock/${cmd}` };
        },
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            probe: async () => ({
              installed: true,
              connected: true,
              models: [{ value: `${cfg.id}-default`, name: `${cfg.id} model` }],
              reasoningOptions: [],
              probedAt: Date.now(),
            }),
          }),
      },
    );

    expect(probeRes.available).toBe(true);
    const slugs = (probeRes.models ?? []).map((m) => m.model);
    const enabledIds = [
      'dsh',
      'qoder-desktop',
      'qoder-cli',
      'gemini-acp',
      'codebuddy-acp',
      'qwen-acp',
      'kimi-acp',
      'cursor-acp',
      'copilot-acp',
      'claude-acp',
      'claude-cli',
      'codex-acp',
      'codex-cli',
      'gemini-cli',
      'kiro-acp',
      'junie-acp',
      'goose-acp',
      'auggie-acp',
      'vibe-acp',
      'cline-acp',
      'droid-acp',
      'amp-acp',
      'devin-acp',
      'openhands-acp',
      'amp-cli',
      'aider-cli',
      'continue-cli',
      'crush-cli',
      'antigravity-acp',
      'trae-cli',
    ];
    for (const id of enabledIds) {
      expect(slugs).toContain(`${id}/default`);
    }
    // Host-protocol presets run via Agent Commander MCP host handoffs, never as external processes
    expect(slugs).not.toContain('antigravity-subagent/default');
    expect(seenDetections.some((d) => d.command === 'host')).toBe(false);
    const agAcpEntry = probeRes.models?.find((m) => m.model === 'antigravity-acp/default');
    expect(agAcpEntry?.displayName).toContain('Antigravity (ACP)');
    // Disabled fallback presets must not be exposed until the user enables them
    for (const id of [
      'dsh-headless',
      'opencode-cli',
      'qwen-cli',
      'kimi-cli',
      'cursor-cli',
      'copilot-cli',
      'codebuddy-cli',
      'qoder-cli-headless',
      'droid-cli',
      'openhands-cli',
      'antigravity-cli',
    ]) {
      expect(slugs).not.toContain(`${id}/default`);
    }

    for (const entry of probeRes.models ?? []) {
      expect(entry.displayName ?? '').not.toMatch(/[\u00b7\u2022\u2027\u30fb]/);
      expect(entry.description ?? '').not.toMatch(/[\u00b7\u2022\u2027\u30fb]/);
    }

    const cursorCall = seenDetections.find((d) => d.command === 'cursor-agent');
    expect(cursorCall?.fallbackCommands).toEqual(['agent']);
    const claudeCall = seenDetections.find((d) => d.command === 'claude-code-acp');
    expect(claudeCall?.fallbackCommands).toEqual(['claude-agent-acp']);
    const qoderCall = seenDetections.find((d) => d.command === 'qodercli');
    expect(qoderCall?.fallbackCommands).toEqual(['qoderclicn']);

    const emptyRes = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        loadCatalog: () => ({ agents: sorted, defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: false }),
      },
    );
    expect(emptyRes.available).toBe(false);
    expect(emptyRes.error ?? '').not.toMatch(/[\u00b7\u2022\u2027\u30fb]/);
  });

  it('formats short labels for all 26 newly added ACP and CLI presets', () => {
    const expectedLabels: Record<string, string> = {
      'kiro-acp': 'Kiro CLI (ACP)',
      'junie-acp': 'Junie (ACP)',
      'goose-acp': 'Goose (ACP)',
      'auggie-acp': 'Auggie (ACP)',
      'vibe-acp': 'Vibe (ACP)',
      'cline-acp': 'Cline (ACP)',
      'droid-acp': 'Droid (ACP)',
      'amp-acp': 'Amp (ACP)',
      'devin-acp': 'Devin (ACP)',
      'openhands-acp': 'OpenHands (ACP)',
      'antigravity-acp': 'Antigravity (ACP)',
      'amp-cli': 'Amp CLI',
      'aider-cli': 'Aider CLI',
      'continue-cli': 'Continue CLI',
      'crush-cli': 'Crush CLI',
      'trae-cli': 'Trae CLI',
      'opencode-cli': 'OpenCode CLI',
      'qwen-cli': 'Qwen Code CLI',
      'kimi-cli': 'Kimi Code CLI',
      'cursor-cli': 'Cursor Agent CLI',
      'copilot-cli': 'Copilot CLI',
      'codebuddy-cli': 'CodeBuddy CLI',
      'qoder-cli-headless': 'Qoder CLI (Headless)',
      'droid-cli': 'Droid CLI',
      'openhands-cli': 'OpenHands CLI',
      'antigravity-cli': 'Antigravity CLI',
    };
    expect(Object.keys(expectedLabels)).toHaveLength(26);
    const byId = new Map(BUILTIN_AGENT_PRESETS.map((p) => [p.id, p]));
    for (const [id, label] of Object.entries(expectedLabels)) {
      const preset = byId.get(id);
      expect(preset, id).toBeDefined();
      const actual = formatAgentShortLabel(preset!);
      expect(actual, id).toBe(label);
      expect(actual).not.toMatch(/[\u00b7\u2022\u2027\u30fb\u0000-\u001f\u007f-\u009f]/);
    }
  });

  it('rejects host-protocol agents in run action with unsupported-protocol before detection or spawn', async () => {
    const hostPreset = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'antigravity-subagent');
    expect(hostPreset?.protocol).toBe('host');

    let detectCalls = 0;
    let adapterCreated = false;
    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      {
        action: 'run',
        prompt: 'delegate to host',
        cwd: workspaceDir,
        model: 'antigravity-subagent/default',
      },
      {
        dataDir,
        loadCatalog: () => ({
          agents: [makeAgent('dsh', 'DSH'), structuredClone(hostPreset!)],
          defaultAgentId: 'dsh',
        }),
        detectCommandFn: async () => {
          detectCalls += 1;
          return { installed: true };
        },
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) => {
          adapterCreated = true;
          return new MockAdapter(cfg);
        },
      },
    );

    expect(res).toEqual({ ok: false, exitCode: 1 });
    expect(detectCalls).toBe(0);
    expect(adapterCreated).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', code: 'unsupported-protocol' });
    const errorEv = events[0] as Extract<NdjsonEvent, { type: 'error' }>;
    expect(errorEv.message).toContain('antigravity-subagent');
    expect(errorEv.message).toContain('host handoffs');
  });

  it('forwards Powertools 4-tier permissions into CliAdapter subprocesses, reports split usage, and keeps ephemeral zero-disk', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(workspaceDir, { recursive: true });
    const scriptPath = path.join(tempDir, 'mock-pt-codex.mjs');
    await writeFile(
      scriptPath,
      `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, 'utf8').trim();
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_pt_1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ARGS:' + args.join('|') + ' PROMPT:' + stdinText } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 30 } }));
`,
      'utf8',
    );

    const codexPreset = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'codex-cli')!;
    const mockCodexCfg: AgentConfig = {
      ...structuredClone(codexPreset),
      command: process.execPath,
      args: [scriptPath],
    };

    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      {
        action: 'run',
        prompt: 'audit code',
        cwd: workspaceDir,
        permission: 'read-only',
        model: 'codex-cli/default',
        ephemeral: true,
      },
      {
        dataDir,
        loadCatalog: () => ({ agents: [mockCodexCfg], defaultAgentId: 'codex-cli' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) => new CliAdapter(cfg),
      },
    );

    expect(res.ok).toBe(true);
    expect(existsSync(path.join(dataDir, 'sessions.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'probe-cache.json'))).toBe(false);

    const doneEv = events.find((e) => e.type === 'done') as Extract<NdjsonEvent, { type: 'done' }>;
    expect(doneEv.text).toContain('--ask-for-approval|never|--sandbox|read-only|exec|--json');
    expect(doneEv.usage).toEqual({
      inputTokens: 200,
      outputTokens: 30,
      cachedInputTokens: 50,
      totalTokens: 230,
    });
  });

  it('loads valid quotas read-only from config.json and ignores invalid or mismatched entries', async () => {
    await mkdir(commanderDir, { recursive: true });
    await writeFile(
      path.join(commanderDir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'dsh',
        agents: [],
        quotas: {
          dsh: {
            agentId: 'dsh',
            dailyTokenLimit: 100000,
            monthlyCostLimit: 12.5,
            warnThresholdPct: 80,
            enforcement: 'warn',
            pricing: {
              currency: 'USD',
              inputPerMillion: 1,
              outputPerMillion: 2,
              cachedInputPerMillion: 0.1,
            },
          },
          'claude-acp': {
            agentId: 'claude-acp',
            rpmLimit: 5,
            tpmLimit: 1000,
            enforcement: 'block',
          },
          missingEnforcement: {
            agentId: 'missingEnforcement',
            dailyTokenLimit: 1000,
          },
          mismatch: {
            agentId: 'someone-else',
            dailyTokenLimit: 1000,
            enforcement: 'warn',
          },
          negative: {
            agentId: 'negative',
            dailyTokenLimit: -1,
            enforcement: 'warn',
          },
        },
      }),
      'utf8',
    );

    const catalog = loadReadOnlyAgentConfigs({ agentCommanderDataDir: commanderDir });
    expect(Object.keys(catalog.quotas ?? {}).sort()).toEqual(['claude-acp', 'dsh']);
    expect(catalog.quotas?.dsh).toEqual({
      agentId: 'dsh',
      dailyTokenLimit: 100000,
      monthlyCostLimit: 12.5,
      warnThresholdPct: 80,
      enforcement: 'warn',
      pricing: {
        currency: 'USD',
        inputPerMillion: 1,
        outputPerMillion: 2,
        cachedInputPerMillion: 0.1,
      },
    });
    expect(catalog.quotas?.['claude-acp']).toEqual({
      agentId: 'claude-acp',
      rpmLimit: 5,
      tpmLimit: 1000,
      enforcement: 'block',
    });
    expect(catalog.quotas?.missingEnforcement).toBeUndefined();
    expect(catalog.quotas?.mismatch).toBeUndefined();
    expect(catalog.quotas?.negative).toBeUndefined();
  });

  it('toCompanionUsage prefers reported totalTokens while preserving context window', () => {
    expect(
      toCompanionUsage({
        used: 1200,
        size: 128000,
        totalTokens: 5000,
        inputTokens: 3000,
        outputTokens: 1500,
        cachedInputTokens: 500,
      }),
    ).toEqual({
      inputTokens: 3000,
      outputTokens: 1500,
      cachedInputTokens: 500,
      totalTokens: 5000,
      contextWindow: 128000,
    });
    expect(toCompanionUsage({ used: 900, size: 4096 })).toEqual({
      inputTokens: 900,
      outputTokens: 0,
      cachedInputTokens: 0,
      totalTokens: 900,
      contextWindow: 4096,
    });
    expect(
      toCompanionUsage({ used: 0, size: 0, inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 2,
      totalTokens: 17,
    });
  });

  it('records tokens, reported cost, TTFT, and output speed in the companion usage ledger', async () => {
    const ledgerDir = path.join(tempDir, 'exec-ledger');
    let clock = Date.now();
    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      { action: 'run', prompt: 'measure speed', cwd: workspaceDir },
      {
        dataDir: ledgerDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        now: () => clock,
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              clock += 500;
              cb.onText?.('Hello');
              cb.onThought?.(' think');
              clock += 1000;
              cb.onText?.(' world');
              clock += 500;
              return {
                sessionId: 'raw-ledger-1',
                stopReason: 'end_turn',
                outputText: 'Hello world',
                usage: {
                  used: 1200,
                  size: 128000,
                  totalTokens: 1500,
                  inputTokens: 1000,
                  outputTokens: 40,
                  cachedInputTokens: 60,
                  cost: { amount: 0.0123, currency: 'USD' },
                },
                apiDurationMs: 900,
              };
            },
          }),
      },
    );

    expect(res).toEqual({ ok: true, exitCode: 0 });
    const entries = readLedgerEntries(ledgerDir);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.agentId).toBe('dsh');
    expect(entry.agentName).toBe('DSH');
    expect(entry.status).toBe('completed');
    expect(entry.taskId).toMatch(/^tsk_[0-9a-f]{8}$/);
    expect(entry.sessionId).toMatch(/^ac_[0-9a-f]{16}$/);
    expect(entry.inputTokens).toBe(1000);
    expect(entry.outputTokens).toBe(40);
    expect(entry.cachedInputTokens).toBe(60);
    expect(entry.totalTokens).toBe(1500);
    expect(entry.contextUsed).toBe(1200);
    expect(entry.contextSize).toBe(128000);
    expect(entry.durationMs).toBe(2000);
    expect(entry.activeDurationMs).toBe(2000);
    expect(entry.approvalWaitMs).toBe(0);
    expect(entry.ttftMs).toBe(500);
    expect(entry.outputChars).toBe(17);
    expect(entry.outputTokensPerSec).toBe(40);
    expect(entry.charsPerSec).toBe(17);
    expect(entry.costAmount).toBe(0.0123);
    expect(entry.costCurrency).toBe('USD');
    expect(entry.costEstimated).toBeUndefined();

    const doneEv = events.find((e) => e.type === 'done') as Extract<
      NdjsonEvent,
      { type: 'done' }
    >;
    expect(doneEv.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 40,
      cachedInputTokens: 60,
      totalTokens: 1500,
    });
  });

  it('records locally estimated cost from quota pricing when no reported cost is present', async () => {
    const ledgerDir = path.join(tempDir, 'pricing-ledger');
    const res = await runExecAction(
      { action: 'run', prompt: 'estimate cost', cwd: workspaceDir },
      {
        dataDir: ledgerDir,
        now: () => Date.now(),
        loadCatalog: () => ({
          agents: [makeAgent('dsh', 'DSH')],
          defaultAgentId: 'dsh',
          quotas: {
            dsh: {
              agentId: 'dsh',
              enforcement: 'warn',
              pricing: {
                currency: 'CNY',
                inputPerMillion: 2,
                outputPerMillion: 4,
                cachedInputPerMillion: 1,
              },
            },
          },
        }),
        detectCommandFn: async () => ({ installed: true }),
        emit: () => {},
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (req, cb) => {
              cb.onText?.('priced');
              return {
                sessionId: req.sessionId ?? 'raw-priced-1',
                stopReason: 'end_turn',
                outputText: 'priced',
                usage: {
                  used: 0,
                  size: 0,
                  totalTokens: 300,
                  inputTokens: 100,
                  outputTokens: 50,
                  cachedInputTokens: 20,
                },
              };
            },
          }),
      },
    );

    expect(res).toEqual({ ok: true, exitCode: 0 });
    const entries = readLedgerEntries(ledgerDir);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.inputTokens).toBe(100);
    expect(entry.outputTokens).toBe(50);
    expect(entry.cachedInputTokens).toBe(20);
    expect(entry.totalTokens).toBe(300);
    expect(entry.costCurrency).toBe('CNY');
    expect(entry.costEstimated).toBe(true);
    expect(entry.costAmount).toBeCloseTo(420 / 1_000_000, 12);
  });

  it('writes zero files for ephemeral runs even with usage, cost, and quota pricing', async () => {
    const ephemeralDir = path.join(tempDir, 'ephemeral-ledger');
    const res = await runExecAction(
      { action: 'run', prompt: 'ephemeral ledger', cwd: workspaceDir, ephemeral: true },
      {
        dataDir: ephemeralDir,
        loadCatalog: () => ({
          agents: [makeAgent('dsh', 'DSH')],
          defaultAgentId: 'dsh',
          quotas: {
            dsh: {
              agentId: 'dsh',
              enforcement: 'warn',
              pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 },
            },
          },
        }),
        detectCommandFn: async () => ({ installed: true }),
        emit: () => {},
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (req, cb) => {
              cb.onSessionCreated?.(req.sessionId ?? 'raw-ephemeral-ledger');
              cb.onText?.('secret');
              cb.onUsage?.({
                used: 100,
                size: 0,
                totalTokens: 100,
                inputTokens: 80,
                outputTokens: 20,
                cost: { amount: 0.01, currency: 'USD' },
              });
              return {
                sessionId: 'raw-ephemeral-ledger',
                stopReason: 'end_turn',
                outputText: 'secret',
                usage: {
                  used: 100,
                  size: 0,
                  totalTokens: 100,
                  inputTokens: 80,
                  outputTokens: 20,
                  cost: { amount: 0.01, currency: 'USD' },
                },
              };
            },
          }),
      },
    );

    expect(res).toEqual({ ok: true, exitCode: 0 });
    expect(existsSync(ephemeralDir)).toBe(false);
    expect(existsSync(path.join(ephemeralDir, 'usage-ledger.jsonl'))).toBe(false);
    expect(existsSync(path.join(ephemeralDir, 'sessions.json'))).toBe(false);
    expect(existsSync(path.join(ephemeralDir, 'probe-cache.json'))).toBe(false);
  });

  it('blocks execution with quota-exceeded when enforcement=block and allows warn enforcement', async () => {
    const fixedNow = Date.now();
    const seedEntry = {
      id: 'led_seed',
      agentId: 'dsh',
      agentName: 'DSH',
      status: 'completed',
      timestamp: fixedNow,
      startedAt: fixedNow - 1000,
      durationMs: 1000,
      activeDurationMs: 1000,
      approvalWaitMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 1500,
      outputChars: 10,
    };
    const blockDir = path.join(tempDir, 'quota-block');
    await writeLedgerLines(blockDir, [seedEntry]);
    let blockAdapterCreated = false;
    let blockRunTurnCalled = false;
    const blockEvents: NdjsonEvent[] = [];
    const blockRes = await runExecAction(
      { action: 'run', prompt: 'should block', cwd: workspaceDir },
      {
        dataDir: blockDir,
        now: () => fixedNow,
        loadCatalog: () => ({
          agents: [makeAgent('dsh', 'DSH')],
          defaultAgentId: 'dsh',
          quotas: {
            dsh: { agentId: 'dsh', dailyTokenLimit: 1000, enforcement: 'block' },
          },
        }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => blockEvents.push(ev),
        createAdapter: (cfg) => {
          blockAdapterCreated = true;
          return new MockAdapter(cfg, {
            runTurn: async () => {
              blockRunTurnCalled = true;
              return { sessionId: 'raw-block', stopReason: 'end_turn', outputText: 'nope' };
            },
          });
        },
      },
    );

    expect(blockRes).toEqual({ ok: false, exitCode: 1 });
    expect(blockAdapterCreated).toBe(false);
    expect(blockRunTurnCalled).toBe(false);
    expect(blockEvents[0]).toMatchObject({ type: 'error', code: 'quota-exceeded' });
    const blockError = blockEvents[0] as Extract<NdjsonEvent, { type: 'error' }>;
    expect(blockError.message).toContain('Quota exceeded for agent "dsh" (enforcement=block)');
    expect(blockError.message).not.toMatch(/[\u00b7\u2022\u2027\u30fb\u0000-\u001f\u007f-\u009f]/);
    expect(readLedgerEntries(blockDir)).toHaveLength(1);

    const warnDir = path.join(tempDir, 'quota-warn');
    await writeLedgerLines(warnDir, [seedEntry]);
    let warnRunTurnCalled = false;
    const warnRes = await runExecAction(
      { action: 'run', prompt: 'warn only', cwd: workspaceDir },
      {
        dataDir: warnDir,
        now: () => fixedNow,
        loadCatalog: () => ({
          agents: [makeAgent('dsh', 'DSH')],
          defaultAgentId: 'dsh',
          quotas: {
            dsh: { agentId: 'dsh', dailyTokenLimit: 1000, enforcement: 'warn' },
          },
        }),
        detectCommandFn: async () => ({ installed: true }),
        emit: () => {},
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async () => {
              warnRunTurnCalled = true;
              return { sessionId: 'raw-warn', stopReason: 'end_turn', outputText: 'ran' };
            },
          }),
      },
    );

    expect(warnRes).toEqual({ ok: true, exitCode: 0 });
    expect(warnRunTurnCalled).toBe(true);
    expect(readLedgerEntries(warnDir)).toHaveLength(2);
  });

  it('includes sanitized quota warning and blocked hints in probe descriptions', async () => {
    const fixedNow = Date.now();
    const probeLedgerDir = path.join(tempDir, 'probe-quota');
    const seedEntry = {
      agentName: 'Agent',
      status: 'completed',
      startedAt: fixedNow - 1000,
      durationMs: 1000,
      activeDurationMs: 1000,
      approvalWaitMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      outputChars: 5,
      timestamp: fixedNow,
    };
    await writeLedgerLines(probeLedgerDir, [
      { ...seedEntry, id: 'led_probe_1', agentId: 'dsh', totalTokens: 900 },
      { ...seedEntry, id: 'led_probe_2', agentId: 'claude-acp', totalTokens: 1200 },
    ]);
    const dshAgent: AgentConfig = {
      ...makeAgent('dsh', 'DSH'),
      description: 'Desc\u00b7with\u0007control',
    };
    const claudeAgent: AgentConfig = {
      ...makeAgent('claude-acp', 'Claude'),
      description: 'Claude\u2022desc',
    };
    const res = await runProbeAction(
      { action: 'probe' },
      {
        dataDir: probeLedgerDir,
        maxLiveProbes: 0,
        now: () => fixedNow,
        loadCatalog: () => ({
          agents: [dshAgent, claudeAgent],
          defaultAgentId: 'dsh',
          quotas: {
            dsh: {
              agentId: 'dsh',
              dailyTokenLimit: 1000,
              warnThresholdPct: 80,
              enforcement: 'warn',
            },
            'claude-acp': {
              agentId: 'claude-acp',
              dailyTokenLimit: 1000,
              enforcement: 'block',
            },
          },
        }),
        detectCommandFn: async () => ({ installed: true }),
      },
    );

    expect(res.available).toBe(true);
    const dshEntry = res.models?.find((m) => m.model === 'dsh/default');
    const claudeEntry = res.models?.find((m) => m.model === 'claude-acp/default');
    expect(dshEntry?.description).toContain('[Quota Warning:');
    expect(dshEntry?.description).toContain('Daily token');
    expect(claudeEntry?.description).toContain('[Quota Blocked:');
    for (const entry of res.models ?? []) {
      expect(entry.displayName ?? '').not.toMatch(
        /[\u00b7\u2022\u2027\u30fb\u0000-\u001f\u007f-\u009f]/,
      );
      expect(entry.description ?? '').not.toMatch(
        /[\u00b7\u2022\u2027\u30fb\u0000-\u001f\u007f-\u009f]/,
      );
    }
  });

  it('provides stats, JSON/CSV export, and reset helper actions over the companion ledger', async () => {
    const fixedNow = Date.now();
    const actionDir = path.join(tempDir, 'usage-actions');
    const baseEntry = {
      agentName: 'DSH',
      model: 'dsh/default',
      status: 'completed',
      startedAt: fixedNow - 3000,
      durationMs: 1000,
      activeDurationMs: 1000,
      approvalWaitMs: 0,
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 20,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 170,
      outputChars: 12,
      costAmount: 0.01,
      costCurrency: 'USD',
    };
    await writeLedgerLines(actionDir, [
      {
        ...baseEntry,
        id: 'led_a1',
        taskId: 'tsk_a1',
        sessionId: 'ac_a1',
        agentId: 'dsh',
        timestamp: fixedNow - 3000,
      },
      {
        ...baseEntry,
        id: 'led_a2',
        taskId: 'tsk_a2',
        sessionId: 'ac_a2',
        agentId: 'dsh',
        timestamp: fixedNow - 2000,
        inputTokens: 130,
        outputTokens: 50,
        cachedInputTokens: 20,
        totalTokens: 200,
      },
      {
        ...baseEntry,
        id: 'led_a3',
        taskId: 'tsk_a3',
        sessionId: 'ac_a3',
        agentId: 'claude-acp',
        agentName: 'Claude',
        timestamp: fixedNow - 1000,
        totalTokens: 300,
      },
    ]);
    const catalog = {
      agents: [makeAgent('dsh', 'DSH'), makeAgent('claude-acp', 'Claude')],
      defaultAgentId: 'dsh',
      quotas: {
        dsh: {
          agentId: 'dsh',
          dailyTokenLimit: 100000,
          enforcement: 'warn' as const,
        },
      },
    };

    const stats = await runStatsAction(
      { range: 'all' },
      { dataDir: actionDir, loadCatalog: () => catalog, now: () => fixedNow },
    );
    expect(stats.range).toBe('all');
    expect(stats.ledgerCount).toBe(3);
    expect(stats.totals.totalTasks).toBe(3);
    expect(stats.totals.totalTokens).toBe(170 + 200 + 300);
    const dshStats = stats.byAgent.find((agent) => agent.agentId === 'dsh');
    expect(dshStats?.totalTasks).toBe(2);
    expect(dshStats?.totalTokens).toBe(370);
    expect(dshStats?.quotaStatus.level).toBe('ok');

    const filteredStats = await runStatsAction(
      { range: 'all', agentId: 'dsh' },
      { dataDir: actionDir, loadCatalog: () => catalog, now: () => fixedNow },
    );
    expect(filteredStats.ledgerCount).toBe(2);
    expect(filteredStats.byAgent).toHaveLength(1);

    const exportJson = await runExportAction(
      { format: 'json', range: 'all' },
      { dataDir: actionDir },
    );
    const exported = JSON.parse(exportJson) as UsageLedgerEntry[];
    expect(exported).toHaveLength(3);
    expect(exported.map((entry) => entry.id)).toEqual(['led_a1', 'led_a2', 'led_a3']);
    const exportDshJson = JSON.parse(
      await runExportAction(
        { format: 'json', range: 'all', agentId: 'dsh' },
        { dataDir: actionDir },
      ),
    ) as UsageLedgerEntry[];
    expect(exportDshJson).toHaveLength(2);
    const exportCsv = await runExportAction(
      { format: 'csv', range: 'all' },
      { dataDir: actionDir },
    );
    const csvLines = exportCsv.split(/\r?\n/);
    expect(csvLines[0]).toContain('id,taskId,sessionId,agentId');
    expect(csvLines).toHaveLength(4);
    expect(csvLines.some((line) => line.includes('led_a1'))).toBe(true);
    expect(csvLines.some((line) => line.includes('claude-acp'))).toBe(true);

    const statsAbsentDir = path.join(tempDir, 'usage-absent');
    const emptyStats = await runStatsAction(
      { range: 'all' },
      { dataDir: statsAbsentDir, loadCatalog: () => catalog, now: () => fixedNow },
    );
    expect(emptyStats.totals.totalTasks).toBe(0);
    expect(existsSync(path.join(statsAbsentDir, 'usage-ledger.jsonl'))).toBe(false);

    const resetOlder = await runResetUsageAction(
      { beforeTimestamp: fixedNow - 2500 },
      { dataDir: actionDir },
    );
    expect(resetOlder).toEqual({ removed: 1, remaining: 2 });
    const resetAgent = await runResetUsageAction(
      { agentId: 'dsh' },
      { dataDir: actionDir },
    );
    expect(resetAgent).toEqual({ removed: 1, remaining: 1 });
    const resetAll = await runResetUsageAction({}, { dataDir: actionDir });
    expect(resetAll).toEqual({ removed: 1, remaining: 0 });
    expect(readLedgerEntries(actionDir)).toEqual([]);

    const absentDir = path.join(tempDir, 'reset-absent');
    expect(await runResetUsageAction({}, { dataDir: absentDir })).toEqual({
      removed: 0,
      remaining: 0,
    });
    expect(existsSync(absentDir)).toBe(false);
  });

  it('loads read-only catalog from config.json (preferring over settings.json) and upgrades legacy gemini-cli', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(commanderDir, { recursive: true });
    await writeFile(
      path.join(commanderDir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'cursor-acp',
        agents: [
          {
            id: 'gemini-cli',
            name: 'Gemini CLI',
            description: 'Google Gemini CLI non-interactive mode fallback.',
            protocol: 'cli',
            command: 'gemini',
            args: [],
            enabled: false,
            cliOptions: {
              promptVia: 'arg',
              argsTemplate: ['-p', '{{prompt}}'],
              outputFormat: 'text',
            },
          },
        ],
      }),
      'utf8',
    );

    const catalog = loadReadOnlyAgentConfigs({ agentCommanderDataDir: commanderDir });
    expect(catalog.defaultAgentId).toBe('cursor-acp');
    const gemini = catalog.agents.find((a) => a.id === 'gemini-cli');
    expect(gemini?.enabled).toBe(false);
    expect(gemini?.cliOptions?.ndjsonDialect).toBe('gemini');
    expect(gemini?.cliOptions?.outputFormat).toBe('ndjson');
    expect(catalog.agents.find((a) => a.id === 'cursor-acp')?.fallbackCommands).toEqual(['agent']);
  });

  it('preserves per-agent defaults and migrates legacy top-level defaults onto defaultAgentId', async () => {
    await mkdir(commanderDir, { recursive: true });
    const configPath = path.join(commanderDir, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        defaultAgentId: 'claude-acp',
        defaultModel: '  legacy-model  ',
        defaultReasoningEffort: ' high ',
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude',
            protocol: 'acp',
            command: 'claude-code-acp',
            defaultModel: 'claude-sonnet',
            defaultReasoningEffort: 'low',
          },
          {
            id: 'codex-acp',
            name: 'Codex',
            protocol: 'acp',
            command: 'codex-acp',
          },
        ],
      }),
      'utf8',
    );

    const preserved = loadReadOnlyAgentConfigs({ agentCommanderDataDir: commanderDir });
    const claude = preserved.agents.find((a) => a.id === 'claude-acp');
    expect(claude?.defaultModel).toBe('claude-sonnet');
    expect(claude?.defaultReasoningEffort).toBe('low');
    expect(preserved.agents.find((a) => a.id === 'codex-acp')?.defaultModel).toBeUndefined();

    await writeFile(
      configPath,
      JSON.stringify({
        defaultAgentId: 'codex-acp',
        defaultModel: '  legacy-model  ',
        defaultReasoningEffort: ' high ',
        agents: [
          {
            id: 'codex-acp',
            name: 'Codex',
            protocol: 'acp',
            command: 'codex-acp',
          },
          {
            id: 'claude-acp',
            name: 'Claude',
            protocol: 'acp',
            command: 'claude-code-acp',
          },
        ],
      }),
      'utf8',
    );

    const migrated = loadReadOnlyAgentConfigs({ agentCommanderDataDir: commanderDir });
    const codex = migrated.agents.find((a) => a.id === 'codex-acp');
    expect(codex?.defaultModel).toBe('legacy-model');
    expect(codex?.defaultReasoningEffort).toBe('high');
    const otherClaude = migrated.agents.find((a) => a.id === 'claude-acp');
    expect(otherClaude?.defaultModel).toBeUndefined();
    expect(otherClaude?.defaultReasoningEffort).toBeUndefined();

    await writeFile(
      configPath,
      JSON.stringify({
        defaultAgentId: 'codex-acp',
        defaultModel: '   ',
        defaultReasoningEffort: '',
        agents: [],
      }),
      'utf8',
    );
    const blankLegacy = loadReadOnlyAgentConfigs({ agentCommanderDataDir: commanderDir });
    const blankCodex = blankLegacy.agents.find((a) => a.id === 'codex-acp');
    expect(blankCodex?.defaultModel).toBeUndefined();
    expect(blankCodex?.defaultReasoningEffort).toBeUndefined();
  });

  it('falls back to per-agent defaults for default model slugs and only inherits default effort for the agent default model', async () => {
    const seen: Array<{ model?: string; reasoningEffort?: string }> = [];
    const agent: AgentConfig = {
      ...makeAgent('custom-acp', 'Custom ACP'),
      defaultModel: 'gpt-5',
      defaultReasoningEffort: 'high',
    };
    const deps = {
      dataDir,
      loadCatalog: () => ({ agents: [agent], defaultAgentId: 'custom-acp' }),
      detectCommandFn: async () => ({ installed: true }),
      emit: () => {},
      createAdapter: (cfg: AgentConfig) =>
        new MockAdapter(cfg, {
          runTurn: async (req, cb) => {
            seen.push({ model: req.model, reasoningEffort: req.reasoningEffort });
            cb.onText?.('ok');
            return {
              sessionId: req.sessionId ?? 'raw-defaults-1',
              stopReason: 'end_turn',
              outputText: 'ok',
            };
          },
        }),
    };

    const defaultSlug = await runExecAction(
      { action: 'run', prompt: 'p1', cwd: workspaceDir, ephemeral: true, model: 'custom-acp/default' },
      deps,
    );
    expect(defaultSlug.ok).toBe(true);
    expect(seen[0]).toEqual({ model: 'gpt-5', reasoningEffort: 'high' });

    const explicitOtherModel = await runExecAction(
      {
        action: 'run',
        prompt: 'p2',
        cwd: workspaceDir,
        ephemeral: true,
        model: 'custom-acp/other-model',
      },
      deps,
    );
    expect(explicitOtherModel.ok).toBe(true);
    expect(seen[1]).toEqual({ model: 'other-model', reasoningEffort: undefined });

    const explicitOtherWithEffort = await runExecAction(
      {
        action: 'run',
        prompt: 'p3',
        cwd: workspaceDir,
        ephemeral: true,
        model: 'custom-acp/other-model',
        reasoningEffort: ' low ',
      },
      deps,
    );
    expect(explicitOtherWithEffort.ok).toBe(true);
    expect(seen[2]).toEqual({ model: 'other-model', reasoningEffort: 'low' });

    const explicitSameModel = await runExecAction(
      {
        action: 'run',
        prompt: 'p4',
        cwd: workspaceDir,
        ephemeral: true,
        model: 'custom-acp/gpt-5',
      },
      deps,
    );
    expect(explicitSameModel.ok).toBe(true);
    expect(seen[3]).toEqual({ model: 'gpt-5', reasoningEffort: 'high' });

    const explicitReasoningOverride = await runExecAction(
      {
        action: 'run',
        prompt: 'p5',
        cwd: workspaceDir,
        ephemeral: true,
        model: 'custom-acp/default',
        reasoningEffort: ' medium ',
      },
      deps,
    );
    expect(explicitReasoningOverride.ok).toBe(true);
    expect(seen[4]).toEqual({ model: 'gpt-5', reasoningEffort: 'medium' });
  });

  it('passes config.defaultModel to adapter.probe and reports config.defaultReasoningEffort as defaultEffort when supported', async () => {
    const probeArgs: Array<{
      cwd?: string;
      force?: boolean;
      preferredModel?: string;
    }> = [];
    const agent: AgentConfig = {
      ...makeAgent('claude-acp', 'Claude Code (ACP)'),
      defaultModel: 'claude-sonnet-4',
      defaultReasoningEffort: 'high',
    };
    const res = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        loadCatalog: () => ({ agents: [agent], defaultAgentId: 'claude-acp' }),
        detectCommandFn: async () => ({ installed: true }),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            probe: async (cwd, force, preferredModel) => {
              probeArgs.push({ cwd, force, preferredModel });
              return {
                installed: true,
                connected: true,
                models: [{ value: 'claude-sonnet-4', name: 'Sonnet 4' }],
                currentModel: 'claude-sonnet-4',
                reasoningOptions: [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
                currentReasoningEffort: 'low',
                probedAt: Date.now(),
              };
            },
          }),
      },
    );

    expect(res.available).toBe(true);
    expect(probeArgs).toEqual([{ cwd: undefined, force: true, preferredModel: 'claude-sonnet-4' }]);
    expect(res.models?.find((m) => m.model === 'claude-acp/default')?.defaultEffort).toBe('high');

    const unsupportedDir = path.join(tempDir, 'probe-unsupported-effort');
    const unsupported = await runProbeAction(
      { action: 'probe' },
      {
        dataDir: unsupportedDir,
        loadCatalog: () => ({
          agents: [{ ...agent, defaultReasoningEffort: 'max' }],
          defaultAgentId: 'claude-acp',
        }),
        detectCommandFn: async () => ({ installed: true }),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            probe: async () => ({
              installed: true,
              connected: true,
              models: [],
              reasoningOptions: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
              currentReasoningEffort: 'low',
              probedAt: Date.now(),
            }),
          }),
      },
    );
    expect(
      unsupported.models?.find((m) => m.model === 'claude-acp/default')?.defaultEffort,
    ).toBeUndefined();
  });

  it('prefers Antigravity plugin_data config.json over the legacy standalone path', async () => {
    const homeDir = path.join(tempDir, 'home');
    const antigravityDir = path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-commander',
    );
    const legacyDir = path.join(homeDir, '.gemini', 'config', 'plugin-data', 'agent-commander');
    await mkdir(antigravityDir, { recursive: true });
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      path.join(antigravityDir, 'config.json'),
      JSON.stringify({ defaultAgentId: 'cursor-acp', agents: [] }),
      'utf8',
    );
    await writeFile(
      path.join(legacyDir, 'config.json'),
      JSON.stringify({ defaultAgentId: 'claude-acp', agents: [] }),
      'utf8',
    );

    expect(resolveReadOnlyCommanderDataDir({}, homeDir)).toBe(antigravityDir);
    expect(loadReadOnlyAgentConfigs({ env: {}, homeDir }).defaultAgentId).toBe('cursor-acp');
  });

  it('falls back to the legacy standalone path when Antigravity plugin_data is missing or has no config file', async () => {
    const homeDir = path.join(tempDir, 'home');
    const antigravityDir = path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-commander',
    );
    const legacyDir = path.join(homeDir, '.gemini', 'config', 'plugin-data', 'agent-commander');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      path.join(legacyDir, 'config.json'),
      JSON.stringify({ defaultAgentId: 'claude-acp', agents: [] }),
      'utf8',
    );

    expect(resolveReadOnlyCommanderDataDir({}, homeDir)).toBe(legacyDir);
    expect(loadReadOnlyAgentConfigs({ env: {}, homeDir }).defaultAgentId).toBe('claude-acp');

    await mkdir(antigravityDir, { recursive: true });
    await writeFile(path.join(antigravityDir, 'unrelated.txt'), 'x', 'utf8');
    expect(resolveReadOnlyCommanderDataDir({}, homeDir)).toBe(legacyDir);
    expect(loadReadOnlyAgentConfigs({ env: {}, homeDir }).defaultAgentId).toBe('claude-acp');
  });

  it('defaults to the Antigravity plugin_data path when neither candidate has a config file', async () => {
    const homeDir = path.join(tempDir, 'home');
    const antigravityDir = path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-commander',
    );

    expect(resolveReadOnlyCommanderDataDir({}, homeDir)).toBe(antigravityDir);
    expect(loadReadOnlyAgentConfigs({ env: {}, homeDir }).defaultAgentId).toBe('dsh');
  });

  it('respects explicit AGENT_COMMANDER_DATA_DIR over both default paths', async () => {
    const homeDir = path.join(tempDir, 'home');
    const antigravityDir = path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-commander',
    );
    const legacyDir = path.join(homeDir, '.gemini', 'config', 'plugin-data', 'agent-commander');
    const explicitDir = path.join(tempDir, 'explicit-commander');
    for (const [dir, defaultAgentId] of [
      [antigravityDir, 'cursor-acp'],
      [legacyDir, 'claude-acp'],
      [explicitDir, 'gemini-acp'],
    ] as const) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'config.json'),
        JSON.stringify({ defaultAgentId, agents: [] }),
        'utf8',
      );
    }
    const env = { AGENT_COMMANDER_DATA_DIR: explicitDir };

    expect(resolveReadOnlyCommanderDataDir(env, homeDir)).toBe(path.resolve(explicitDir));
    expect(loadReadOnlyAgentConfigs({ env, homeDir }).defaultAgentId).toBe('gemini-acp');
  });

  it('emits throttled phase:thinking heartbeats during long reasoning streams', async () => {
    const events: NdjsonEvent[] = [];
    let clock = 1_000_000;
    const res = await runExecAction(
      { action: 'run', prompt: 'deep reasoning', cwd: workspaceDir },
      {
        dataDir,
        now: () => clock,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-think-1');
              clock += 4_000;
              cb.onThought?.('chunk 1 ');
              clock += 7_000; // 11s since onSessionCreated -> should emit heartbeat
              cb.onThought?.('chunk 2 ');
              clock += 5_000; // 5s since last heartbeat -> throttled
              cb.onThought?.('chunk 3 ');
              clock += 6_000; // 11s since last heartbeat -> should emit second heartbeat
              cb.onThought?.('chunk 4');
              cb.onText?.('final answer');
              return {
                sessionId: 'raw-think-1',
                stopReason: 'end_turn',
                outputText: 'final answer',
              };
            },
          }),
      },
    );

    expect(res.ok).toBe(true);
    const phaseThinkingEvents = events.filter(
      (e) => e.type === 'phase' && e.phase === 'thinking',
    );
    // 1 initial from onSessionCreated + 2 throttled heartbeats during onThought
    expect(phaseThinkingEvents.length).toBe(3);
    const thinkingFlushEvents = events.filter((e) => e.type === 'thinking');
    expect(thinkingFlushEvents.length).toBe(1);
  });

  it('persists session mapping on onSessionCreated so aborted/timed-out sessions can resume', async () => {
    const events: NdjsonEvent[] = [];
    let observedPublicId = '';
    const res1 = await runExecAction(
      { action: 'run', prompt: 'will abort mid-turn', cwd: workspaceDir },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => {
          events.push(ev);
          if (ev.type === 'init' && ev.sessionId) observedPublicId = ev.sessionId;
        },
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-early-save-1');
              throw new Error('simulated mid-turn failure');
            },
          }),
      },
    );

    expect(res1.ok).toBe(false);
    expect(observedPublicId).toMatch(/^ac_/);
    expect(existsSync(path.join(dataDir, 'sessions.json'))).toBe(true);

    let resumedRawId = '';
    const res2 = await runExecAction(
      { action: 'run', prompt: 'continue', cwd: workspaceDir, sessionId: observedPublicId },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: () => undefined,
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (req) => {
              resumedRawId = req.sessionId ?? '';
              return { sessionId: resumedRawId, stopReason: 'end_turn', outputText: 'resumed ok' };
            },
          }),
      },
    );
    expect(res2.ok).toBe(true);
    expect(resumedRawId).toBe('raw-early-save-1');
  });
});

describe('Powertools Companion Quota Protocol v1', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'ac-quota-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('declares capabilities.quota=true in subagent-adapter.json while preserving existing capabilities', () => {
    const manifestPath = path.join(REPO_ROOT, 'powertools-mod', 'subagent-adapter.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      schemaVersion?: unknown;
      id?: unknown;
      capabilities?: Record<string, unknown>;
    };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.id).toBe('agent-commander');
    const capabilities = manifest.capabilities ?? {};
    expect(capabilities.quota).toBe(true);
    expect(capabilities.streaming).toBe(true);
    expect(capabilities.resume).toBe(true);
    expect(capabilities.images).toBe(false);
    expect(capabilities.efforts).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(capabilities.permissions).toEqual([
      'read-only',
      'workspace-write',
      'workspace-exec',
      'full-access',
    ]);
  });

  it('returns { available: false } with zero disk writes and zero detection/adapter calls when quotas are absent or pricing-only', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    let detectCalls = 0;
    let adapterCalls = 0;
    const spyDeps = {
      detectCommandFn: async () => {
        detectCalls += 1;
        return { installed: true };
      },
      createAdapter: (cfg: AgentConfig) => {
        adapterCalls += 1;
        return new MockAdapter(cfg);
      },
      now: () => fixedNow,
    };

    // No quotas configured at all.
    const noQuotaDataDir = path.join(tempDir, 'no-quota-mod');
    const noQuotaCommanderDir = path.join(tempDir, 'no-quota-commander');
    const noQuotaRes = await runQuotaAction(
      {
        protocolVersion: 1,
        action: 'quota',
        adapterId: 'agent-commander',
        modId: 'agy-powertools-mods-agent-commander',
      },
      {
        dataDir: noQuotaDataDir,
        agentCommanderDataDir: noQuotaCommanderDir,
        loadCatalog: () => ({
          agents: [makeAgent('dsh', 'DSH')],
          defaultAgentId: 'dsh',
          quotas: {},
        }),
        ...spyDeps,
      },
    );
    expect(noQuotaRes).toEqual({ available: false });
    expect(existsSync(noQuotaDataDir)).toBe(false);
    expect(existsSync(noQuotaCommanderDir)).toBe(false);
    expect(detectCalls).toBe(0);
    expect(adapterCalls).toBe(0);

    // Only pricing configured (no numeric limits) in an existing config.json.
    const pricingCommanderDir = path.join(tempDir, 'pricing-only-commander');
    const pricingDataDir = path.join(tempDir, 'pricing-only-mod');
    await mkdir(pricingCommanderDir, { recursive: true });
    await writeFile(
      path.join(pricingCommanderDir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'dsh',
        agents: [],
        quotas: {
          dsh: {
            agentId: 'dsh',
            enforcement: 'warn',
            pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 },
          },
        },
      }),
      'utf8',
    );
    const pricingRes = await runQuotaAction(
      {
        protocolVersion: 1,
        action: 'quota',
        adapterId: 'agent-commander',
        modId: 'agy-powertools-mods-agent-commander',
      },
      {
        dataDir: pricingDataDir,
        agentCommanderDataDir: pricingCommanderDir,
        ...spyDeps,
      },
    );
    expect(pricingRes).toEqual({ available: false });
    expect(existsSync(pricingDataDir)).toBe(false);
    expect(await readdir(pricingCommanderDir)).toEqual(['config.json']);
    expect(detectCalls).toBe(0);
    expect(adapterCalls).toBe(0);
  });

  it('selects at most 4 pills across 5+ agents with critical > warning > ok and remainingFraction ascending, clamping fractions to [0,1]', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const entryTime = fixedNow - 5 * 60_000;
    const dataDir = path.join(tempDir, 'quota-priority');
    const expectedResetsAt = Math.floor(
      new Date(2025, 0, 16, 0, 0, 0, 0).getTime() / 1000,
    );
    await writeLedgerLines(dataDir, [
      makeQuotaEntry({ id: 'led_alpha', agentId: 'alpha', timestamp: entryTime, totalTokens: 100 }),
      makeQuotaEntry({ id: 'led_beta', agentId: 'beta', timestamp: entryTime, totalTokens: 850 }),
      makeQuotaEntry({ id: 'led_gamma', agentId: 'gamma', timestamp: entryTime, totalTokens: 1200 }),
      makeQuotaEntry({ id: 'led_delta', agentId: 'delta', timestamp: entryTime, totalTokens: 500 }),
      makeQuotaEntry({
        id: 'led_epsilon',
        agentId: 'epsilon',
        timestamp: entryTime,
        totalTokens: 925,
      }),
    ]);
    const agents = [
      makeAgent('alpha', 'Alpha'),
      makeAgent('beta', 'Beta'),
      makeAgent('gamma', 'Gamma'),
      makeAgent('delta', 'Delta'),
      makeAgent('epsilon', 'Epsilon'),
    ];
    const quotas: Record<string, AgentQuotaConfig> = {};
    for (const agent of agents) {
      quotas[agent.id] = {
        agentId: agent.id,
        dailyTokenLimit: 1000,
        enforcement: 'warn',
      };
    }

    const res = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        loadCatalog: () => ({ agents, defaultAgentId: 'alpha', quotas }),
        now: () => fixedNow,
      },
    );

    expect(res.available).toBe(true);
    expect(res.label).toBe('Agent Commander');
    expect(res.pills?.map((pill) => pill.id)).toEqual([
      'gamma-daily',
      'epsilon-daily',
      'beta-daily',
      'delta-daily',
    ]);
    expect(res.pills?.map((pill) => pill.tone)).toEqual([
      'critical',
      'warning',
      'warning',
      'ok',
    ]);
    expect(res.pills?.map((pill) => pill.remainingFraction)).toEqual([0, 0.075, 0.15, 0.5]);
    expect(res.pills?.map((pill) => pill.usedCredits)).toEqual([1200, 925, 850, 500]);
    expect(res.pills?.map((pill) => pill.totalCredits)).toEqual([1000, 1000, 1000, 1000]);
    expect(res.pills?.map((pill) => pill.window)).toEqual([
      'daily',
      'daily',
      'daily',
      'daily',
    ]);
    expect(res.pills?.map((pill) => pill.resetsAt)).toEqual([
      expectedResetsAt,
      expectedResetsAt,
      expectedResetsAt,
      expectedResetsAt,
    ]);
    expect(res.pills?.[0]?.detail).toBe('Gamma 今日已用 1.2K / 1K tokens');
    expect(res.pills?.[1]?.detail).toBe('Epsilon 今日已用 925 / 1K tokens');
    expect(res.pills?.[2]?.detail).toBe('Beta 今日已用 850 / 1K tokens');
    expect(res.pills?.[3]?.detail).toBe('Delta 今日已用 500 / 1K tokens');
    expect(res.pills?.some((pill) => pill.id.startsWith('alpha'))).toBe(false);
  });

  it('gives each agent one primary slot before filling remaining slots with secondary windows and computes exact daily/monthly reset times', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const todayEntryTime = fixedNow - 1000;
    const earlierMonthTime = new Date(2025, 0, 10, 12, 0, 0).getTime();
    const dataDir = path.join(tempDir, 'quota-secondary');
    const nextDayResetsAt = Math.floor(
      new Date(2025, 0, 16, 0, 0, 0, 0).getTime() / 1000,
    );
    const nextMonthResetsAt = Math.floor(
      new Date(2025, 1, 1, 0, 0, 0, 0).getTime() / 1000,
    );
    await writeLedgerLines(dataDir, [
      makeQuotaEntry({
        id: 'led_alpha_today',
        agentId: 'alpha',
        timestamp: todayEntryTime,
        totalTokens: 100,
        costAmount: 10,
        costCurrency: 'USD',
      }),
      makeQuotaEntry({
        id: 'led_alpha_month',
        agentId: 'alpha',
        timestamp: earlierMonthTime,
        totalTokens: 900,
        costAmount: 20,
        costCurrency: 'USD',
      }),
      makeQuotaEntry({
        id: 'led_beta_today',
        agentId: 'beta',
        timestamp: todayEntryTime,
        totalTokens: 950,
        costAmount: 50,
        costCurrency: 'USD',
      }),
      makeQuotaEntry({
        id: 'led_gamma_today',
        agentId: 'gamma',
        timestamp: todayEntryTime,
        totalTokens: 700,
      }),
    ]);
    const agents = [
      makeAgent('alpha', 'Alpha'),
      makeAgent('beta', 'Beta'),
      makeAgent('gamma', 'Gamma'),
    ];
    const quotas: Record<string, AgentQuotaConfig> = {
      alpha: {
        agentId: 'alpha',
        dailyTokenLimit: 1000,
        dailyCostLimit: 100,
        monthlyTokenLimit: 10000,
        monthlyCostLimit: 1000,
        rpmLimit: 10,
        tpmLimit: 50000,
        enforcement: 'warn',
      },
      beta: {
        agentId: 'beta',
        dailyTokenLimit: 1000,
        dailyCostLimit: 100,
        monthlyTokenLimit: 10000,
        monthlyCostLimit: 40,
        rpmLimit: 100,
        tpmLimit: 50000,
        enforcement: 'warn',
      },
      gamma: {
        agentId: 'gamma',
        dailyTokenLimit: 1000,
        enforcement: 'warn',
      },
    };

    const res = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        loadCatalog: () => ({ agents, defaultAgentId: 'alpha', quotas }),
        now: () => fixedNow,
      },
    );

    expect(res.available).toBe(true);
    // Primaries: beta monthly-cost (critical), gamma daily (ok 0.3), alpha daily (ok 0.9).
    // The single remaining slot goes to the best secondary, beta daily (warning 0.05),
    // even though beta daily-cost (ok 0.5) has a better fraction than alpha's primary.
    expect(res.pills?.map((pill) => pill.id)).toEqual([
      'beta-monthly-cost',
      'beta-daily',
      'gamma-daily',
      'alpha-daily',
    ]);
    expect(res.pills?.map((pill) => pill.window)).toEqual([
      'monthly',
      'daily',
      'daily',
      'daily',
    ]);
    expect(res.pills?.map((pill) => pill.tone)).toEqual([
      'critical',
      'warning',
      'ok',
      'ok',
    ]);
    expect(res.pills?.map((pill) => pill.remainingFraction)).toEqual([0, 0.05, 0.3, 0.9]);
    const monthlyPill = res.pills?.[0];
    expect(monthlyPill).toMatchObject({
      id: 'beta-monthly-cost',
      usedCredits: 50,
      totalCredits: 40,
      resetsAt: nextMonthResetsAt,
      detail: 'Beta 本月费用 $50.00 / $40.00 | RPM 1 | TPM 950',
    });
    const betaDaily = res.pills?.[1];
    expect(betaDaily).toMatchObject({
      id: 'beta-daily',
      usedCredits: 950,
      totalCredits: 1000,
      resetsAt: nextDayResetsAt,
      detail: 'Beta 今日已用 950 / 1K tokens | 费用 $50.00 | RPM 1 | TPM 950',
    });
    expect(res.pills?.[2]).toMatchObject({
      id: 'gamma-daily',
      usedCredits: 700,
      totalCredits: 1000,
      resetsAt: nextDayResetsAt,
      detail: 'Gamma 今日已用 700 / 1K tokens | RPM 1 | TPM 700',
    });
    expect(res.pills?.[3]).toMatchObject({
      id: 'alpha-daily',
      usedCredits: 100,
      totalCredits: 1000,
      resetsAt: nextDayResetsAt,
      detail: 'Alpha 今日已用 100 / 1K tokens | 费用 $10.00 | RPM 1 | TPM 100',
    });
    expect(res.pills?.some((pill) => pill.id === 'beta-daily-cost')).toBe(false);

    // Rolling RPM/TPM pills omit resetsAt and report remainingFraction=1 when unused.
    const rollingRes = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir: path.join(tempDir, 'quota-rolling-unused'),
        loadCatalog: () => ({
          agents: [makeAgent('rolling', 'Rolling')],
          defaultAgentId: 'rolling',
          quotas: {
            rolling: {
              agentId: 'rolling',
              rpmLimit: 10,
              tpmLimit: 2000,
              enforcement: 'warn',
            },
          },
        }),
        now: () => fixedNow,
      },
    );
    expect(rollingRes.available).toBe(true);
    expect(rollingRes.pills?.map((pill) => pill.id)).toEqual(['rolling-rpm', 'rolling-tpm']);
    expect(rollingRes.pills?.[0]).toMatchObject({
      id: 'rolling-rpm',
      window: 'rpm',
      remainingFraction: 1,
      usedCredits: 0,
      totalCredits: 10,
      tone: 'ok',
      detail: 'Rolling RPM 0 / 10',
    });
    expect('resetsAt' in (rollingRes.pills?.[0] ?? {})).toBe(false);
    expect(rollingRes.pills?.[1]).toMatchObject({
      id: 'rolling-tpm',
      window: 'tpm',
      remainingFraction: 1,
      usedCredits: 0,
      totalCredits: 2000,
      tone: 'ok',
      detail: 'Rolling TPM 0 / 2K',
    });
    expect('resetsAt' in (rollingRes.pills?.[1] ?? {})).toBe(false);
  });

  it('maps tones with custom warnThresholdPct', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const entryTime = fixedNow - 5 * 60_000;
    const dataDir = path.join(tempDir, 'quota-custom-threshold');
    await writeLedgerLines(dataDir, [
      makeQuotaEntry({
        id: 'led_warn',
        agentId: 'custom-warn',
        timestamp: entryTime,
        totalTokens: 60,
      }),
      makeQuotaEntry({
        id: 'led_ok',
        agentId: 'custom-ok',
        timestamp: entryTime,
        totalTokens: 90,
      }),
      makeQuotaEntry({
        id: 'led_edge',
        agentId: 'custom-boundary',
        timestamp: entryTime,
        totalTokens: 50,
      }),
    ]);
    const agents = [
      makeAgent('custom-warn', 'Warn'),
      makeAgent('custom-ok', 'Ok'),
      makeAgent('custom-boundary', 'Edge'),
    ];
    const res = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        loadCatalog: () => ({
          agents,
          defaultAgentId: 'custom-warn',
          quotas: {
            'custom-warn': {
              agentId: 'custom-warn',
              dailyTokenLimit: 100,
              warnThresholdPct: 50,
              enforcement: 'warn',
            },
            'custom-ok': {
              agentId: 'custom-ok',
              dailyTokenLimit: 100,
              warnThresholdPct: 95,
              enforcement: 'warn',
            },
            'custom-boundary': {
              agentId: 'custom-boundary',
              dailyTokenLimit: 100,
              warnThresholdPct: 50,
              enforcement: 'warn',
            },
          },
        }),
        now: () => fixedNow,
      },
    );
    expect(res.available).toBe(true);
    expect(res.pills?.map((pill) => pill.id)).toEqual([
      'custom-warn-daily',
      'custom-boundary-daily',
      'custom-ok-daily',
    ]);
    expect(res.pills?.map((pill) => pill.tone)).toEqual(['warning', 'warning', 'ok']);
    expect(res.pills?.map((pill) => pill.remainingFraction)).toEqual([0.4, 0.5, 0.1]);
    expect(res.pills?.map((pill) => pill.usedCredits)).toEqual([60, 50, 90]);
  });

  it('prefers today averages for monthly windows and falls back to current-month averages when today has none', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const earlierMonth = new Date(2025, 0, 10, 10, 0, 0).getTime();
    const todayEarlier = fixedNow - 5 * 60_000;
    const dataDir = path.join(tempDir, 'quota-monthly-averages');
    await writeLedgerLines(dataDir, [
      makeQuotaEntry({
        id: 'led_fallback_month',
        agentId: 'fallback',
        timestamp: earlierMonth,
        totalTokens: 1234,
        costAmount: 0.56,
        costCurrency: 'USD',
        outputTokensPerSec: 50.5,
        ttftMs: 1500,
      }),
      makeQuotaEntry({
        id: 'led_today_month',
        agentId: 'today-pref',
        timestamp: earlierMonth,
        totalTokens: 500,
        outputTokensPerSec: 10,
        ttftMs: 2000,
      }),
      makeQuotaEntry({
        id: 'led_today_today',
        agentId: 'today-pref',
        timestamp: todayEarlier,
        totalTokens: 500,
        costAmount: 1.5,
        costCurrency: 'CNY',
        outputTokensPerSec: 20.2,
        ttftMs: 250,
      }),
    ]);
    const res = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        loadCatalog: () => ({
          agents: [makeAgent('fallback', 'Fallback'), makeAgent('today-pref', 'TodayPref')],
          defaultAgentId: 'fallback',
          quotas: {
            fallback: {
              agentId: 'fallback',
              monthlyTokenLimit: 10000,
              enforcement: 'warn',
            },
            'today-pref': {
              agentId: 'today-pref',
              monthlyTokenLimit: 10000,
              enforcement: 'warn',
              pricing: { currency: 'CNY', inputPerMillion: 1, outputPerMillion: 1 },
            },
          },
        }),
        now: () => fixedNow,
      },
    );
    expect(res.available).toBe(true);
    expect(res.pills?.map((pill) => pill.id)).toEqual(['fallback-monthly', 'today-pref-monthly']);
    expect(res.pills?.[0]).toMatchObject({
      remainingFraction: 0.8766,
      tone: 'ok',
      window: 'monthly',
      detail: 'Fallback 本月已用 1.2K / 10K tokens | 费用 $0.56 | 均速 50.5 tok/s | TTFT 1.5s',
    });
    expect(res.pills?.[1]).toMatchObject({
      remainingFraction: 0.9,
      tone: 'ok',
      window: 'monthly',
      detail: 'TodayPref 本月已用 1K / 10K tokens | 费用 ¥1.50 | 均速 20.2 tok/s | TTFT 250ms',
    });
  });

  it('formats compact token counts and currency costs for all supported currencies', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const entryTime = fixedNow - 5 * 60_000;
    const dataDir = path.join(tempDir, 'quota-cost-format');
    await writeLedgerLines(dataDir, [
      makeQuotaEntry({
        id: 'led_usd',
        agentId: 'cost-usd',
        timestamp: entryTime,
        totalTokens: 100,
        costAmount: 1.24,
        costCurrency: 'USD',
      }),
      makeQuotaEntry({
        id: 'led_cny',
        agentId: 'cost-cny',
        timestamp: entryTime,
        totalTokens: 100,
        costAmount: 1.24,
        costCurrency: 'CNY',
      }),
      makeQuotaEntry({
        id: 'led_eur',
        agentId: 'cost-eur',
        timestamp: entryTime,
        totalTokens: 100,
        costAmount: 1.24,
        costCurrency: 'EUR',
      }),
      makeQuotaEntry({
        id: 'led_gbp',
        agentId: 'cost-gbp',
        timestamp: entryTime,
        totalTokens: 100,
        costAmount: 1.24,
        costCurrency: 'GBP',
      }),
      makeQuotaEntry({
        id: 'led_280k',
        agentId: 'tokens-280k',
        timestamp: entryTime,
        totalTokens: 280000,
      }),
      makeQuotaEntry({
        id: 'led_1m',
        agentId: 'tokens-million',
        timestamp: entryTime,
        totalTokens: 1500000,
      }),
    ]);
    const agents = [
      makeAgent('cost-usd', 'Usd'),
      makeAgent('cost-cny', 'Cny'),
      makeAgent('cost-eur', 'Eur'),
      makeAgent('cost-gbp', 'Gbp'),
      makeAgent('tokens-280k', 'Tok280k'),
      makeAgent('tokens-million', 'TokMillion'),
    ];
    const res = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        loadCatalog: () => ({
          agents,
          defaultAgentId: 'cost-usd',
          quotas: {
            'cost-usd': { agentId: 'cost-usd', dailyCostLimit: 5, enforcement: 'warn' },
            'cost-cny': {
              agentId: 'cost-cny',
              dailyCostLimit: 5,
              enforcement: 'warn',
              pricing: { currency: 'CNY', inputPerMillion: 1, outputPerMillion: 1 },
            },
            'cost-eur': {
              agentId: 'cost-eur',
              dailyCostLimit: 5,
              enforcement: 'warn',
              pricing: { currency: 'EUR', inputPerMillion: 1, outputPerMillion: 1 },
            },
            'cost-gbp': {
              agentId: 'cost-gbp',
              dailyCostLimit: 5,
              enforcement: 'warn',
              pricing: { currency: 'GBP', inputPerMillion: 1, outputPerMillion: 1 },
            },
            'tokens-280k': {
              agentId: 'tokens-280k',
              dailyTokenLimit: 280000,
              enforcement: 'warn',
            },
            'tokens-million': {
              agentId: 'tokens-million',
              dailyTokenLimit: 1000000,
              enforcement: 'warn',
            },
          },
        }),
        now: () => fixedNow,
      },
    );
    expect(res.available).toBe(true);
    // 6 agents -> top 4 primaries selected. Costs are ok with remaining 0.752 while token
    // quotas are critical (remaining 0), so both token pills plus the first two cost pills
    // win (companion priority orders tied custom agent ids alphabetically).
    expect(res.pills?.map((pill) => pill.id)).toEqual([
      'tokens-280k-daily',
      'tokens-million-daily',
      'cost-cny-daily-cost',
      'cost-eur-daily-cost',
    ]);
    expect(res.pills?.[0]?.detail).toBe('Tok280k 今日已用 280K / 280K tokens');
    expect(res.pills?.[1]?.detail).toBe('TokMillion 今日已用 1.5M / 1M tokens');
    expect(res.pills?.[2]?.detail).toBe('Cny 今日费用 ¥1.24 / ¥5.00');
    expect(res.pills?.[3]?.detail).toBe('Eur 今日费用 €1.24 / €5.00');

    const eurGbpRes = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        loadCatalog: () => ({
          agents: [
            makeAgent('cost-eur', 'Eur'),
            makeAgent('cost-gbp', 'Gbp'),
            makeAgent('cost-usd', 'Usd'),
          ],
          defaultAgentId: 'cost-eur',
          quotas: {
            'cost-eur': {
              agentId: 'cost-eur',
              dailyCostLimit: 5,
              enforcement: 'warn',
              pricing: { currency: 'EUR', inputPerMillion: 1, outputPerMillion: 1 },
            },
            'cost-gbp': {
              agentId: 'cost-gbp',
              dailyCostLimit: 5,
              enforcement: 'warn',
              pricing: { currency: 'GBP', inputPerMillion: 1, outputPerMillion: 1 },
            },
            'cost-usd': { agentId: 'cost-usd', dailyCostLimit: 5, enforcement: 'warn' },
          },
        }),
        now: () => fixedNow,
      },
    );
    expect(eurGbpRes.pills?.map((pill) => pill.id)).toEqual([
      'cost-eur-daily-cost',
      'cost-gbp-daily-cost',
      'cost-usd-daily-cost',
    ]);
    expect(eurGbpRes.pills?.[0]?.detail).toBe('Eur 今日费用 €1.24 / €5.00');
    expect(eurGbpRes.pills?.[1]?.detail).toBe('Gbp 今日费用 GBP 1.24 / GBP 5.00');
    expect(eurGbpRes.pills?.[2]?.detail).toBe('Usd 今日费用 $1.24 / $5.00');
  });

  it('enforces strict protocol redlines on adversarial names, long ids, control chars, and forbidden middle dots', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const entryTime = fixedNow - 5 * 60_000;
    const longId = `${'long-id-'.repeat(20)}\u0007\n·tail`;
    const evilId = 'evil\n\r\t\u0007·•‧・-id';
    const weirdCurrency = 'U\u0007SD·X';
    const dataDir = path.join(tempDir, 'quota-redline');
    await writeLedgerLines(dataDir, [
      makeQuotaEntry({
        id: 'led_long',
        agentId: longId,
        timestamp: entryTime,
        totalTokens: 900,
        costAmount: 4.5,
        costCurrency: weirdCurrency,
      }),
      makeQuotaEntry({
        id: 'led_evil',
        agentId: evilId,
        timestamp: entryTime,
        totalTokens: 800,
      }),
    ]);
    const evilName = 'Ad\u0007\n\r\t\u2028\u2029\u00b7\u2022\u2027\u30fbName';
    const longEmojiName = `${'🚀'.repeat(40)}\u009f\u007f·•`;
    const agents = [
      makeAgent(longId, longEmojiName),
      makeAgent(evilId, evilName),
    ];
    const allLimits = {
      dailyTokenLimit: 1000,
      monthlyTokenLimit: 10000,
      dailyCostLimit: 5,
      monthlyCostLimit: 50,
      rpmLimit: 10,
      tpmLimit: 2000,
      enforcement: 'warn' as const,
    };
    const res = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        loadCatalog: () => ({
          agents,
          defaultAgentId: longId,
          quotas: {
            [longId]: {
              ...allLimits,
              agentId: longId,
              pricing: { currency: weirdCurrency, inputPerMillion: 1, outputPerMillion: 1 },
            },
            [evilId]: { ...allLimits, agentId: evilId },
          },
        }),
        now: () => fixedNow,
      },
    );

    const serialized = JSON.stringify(res);
    expect(serialized.split(/\r?\n/).length).toBe(1);
    expect(serialized).not.toMatch(/[\u2028\u2029]/u);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(128 * 1024);
    expect(res.available).toBe(true);
    expect(typeof res.label).toBe('string');
    expect((res.label ?? '').length).toBeGreaterThan(0);
    expect((res.label ?? '').length).toBeLessThanOrEqual(40);
    expect(res.pills?.length).toBeGreaterThan(0);
    expect(res.pills?.length).toBeLessThanOrEqual(4);

    const seenIds = new Set<string>();
    for (const pill of res.pills ?? []) {
      expect(pill.id.length).toBeGreaterThan(0);
      expect(pill.id.length).toBeLessThanOrEqual(48);
      expect(seenIds.has(pill.id)).toBe(false);
      seenIds.add(pill.id);
      expect(pill.window.length).toBeGreaterThan(0);
      expect(pill.window.length).toBeLessThanOrEqual(16);
      expect(pill.label.length).toBeGreaterThan(0);
      expect(pill.label.length).toBeLessThanOrEqual(24);
      expect(pill.labelEn.length).toBeGreaterThan(0);
      expect(pill.labelEn.length).toBeLessThanOrEqual(24);
      expect(pill.detail.length).toBeGreaterThan(0);
      expect(pill.detail.length).toBeLessThanOrEqual(240);
      expect(pill.remainingFraction).toBeGreaterThanOrEqual(0);
      expect(pill.remainingFraction).toBeLessThanOrEqual(1);
      expect(Number.isFinite(pill.usedCredits)).toBe(true);
      expect(Number.isFinite(pill.totalCredits)).toBe(true);
      expect(['ok', 'warning', 'critical']).toContain(pill.tone);
      if (pill.resetsAt !== undefined) {
        expect(Number.isInteger(pill.resetsAt)).toBe(true);
      }
      for (const text of [pill.id, pill.window, pill.label, pill.labelEn, pill.detail]) {
        expect(text).not.toMatch(QUOTA_CONTROL_CHARS_RE);
        expect(text).not.toMatch(QUOTA_FORBIDDEN_DOTS_RE);
      }
    }
    // Truncated base ids collide for multiple windows of the long-id agent; uniqueness suffix applies.
    expect(res.pills?.some((pill) => /_2$/.test(pill.id))).toBe(true);
    expect(res.pills?.some((pill) => /_3$/.test(pill.id))).toBe(true);
  });

  it('end-to-end run -> quota reflects tokens, cost, speed, TTFT, RPM/TPM from the shared ledger without double-counting', async () => {
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    let clock = fixedNow;
    const dataDir = path.join(tempDir, 'e2e-mod');
    const commanderDir = path.join(tempDir, 'e2e-commander');
    await mkdir(commanderDir, { recursive: true });
    const quotaConfig: AgentQuotaConfig = {
      agentId: 'dsh',
      dailyTokenLimit: 3000,
      monthlyTokenLimit: 10000,
      dailyCostLimit: 5,
      monthlyCostLimit: 50,
      rpmLimit: 60,
      tpmLimit: 50000,
      warnThresholdPct: 80,
      enforcement: 'warn',
      pricing: {
        currency: 'USD',
        inputPerMillion: 1,
        outputPerMillion: 2,
        cachedInputPerMillion: 0.1,
      },
    };
    await writeFile(
      path.join(commanderDir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'dsh',
        agents: [],
        quotas: { dsh: quotaConfig },
      }),
      'utf8',
    );

    const events: NdjsonEvent[] = [];
    const runRes = await runExecAction(
      { action: 'run', prompt: 'measure quota', cwd: tempDir, permission: 'read-only' },
      {
        dataDir,
        agentCommanderDataDir: commanderDir,
        now: () => clock,
        detectCommandFn: async () => ({
          installed: true,
          resolvedExecutable: '/mock/dsh',
        }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-e2e-quota');
              clock += 200;
              cb.onText?.('Hello');
              clock += 1000;
              cb.onText?.(' world');
              clock += 300;
              return {
                sessionId: 'raw-e2e-quota',
                stopReason: 'end_turn',
                outputText: 'Hello world',
                usage: {
                  used: 1200,
                  size: 128000,
                  totalTokens: 1500,
                  inputTokens: 1000,
                  outputTokens: 40,
                  cachedInputTokens: 60,
                  cost: { amount: 1.25, currency: 'USD' },
                },
                apiDurationMs: 900,
              };
            },
          }),
      },
    );
    expect(runRes).toEqual({ ok: true, exitCode: 0 });

    const modEntries = readLedgerEntries(dataDir);
    const commanderEntries = readLedgerEntries(commanderDir);
    expect(modEntries).toHaveLength(1);
    expect(commanderEntries).toHaveLength(1);
    expect(modEntries[0]?.id).toBe(commanderEntries[0]?.id);
    expect(modEntries[0]).toEqual(commanderEntries[0]);
    expect(modEntries[0]).toMatchObject({
      agentId: 'dsh',
      totalTokens: 1500,
      costAmount: 1.25,
      costCurrency: 'USD',
      outputTokensPerSec: 40,
      ttftMs: 200,
    });

    const quotaNow = clock;
    const quotaRes = await runQuotaAction(
      {
        protocolVersion: 1,
        action: 'quota',
        adapterId: 'agent-commander',
        modId: 'agy-powertools-mods-agent-commander',
      },
      {
        dataDir,
        agentCommanderDataDir: commanderDir,
        now: () => quotaNow,
      },
    );

    expect(quotaRes.available).toBe(true);
    expect(quotaRes.pills?.map((pill) => pill.id)).toEqual([
      'dsh-daily',
      'dsh-daily-cost',
      'dsh-monthly',
      'dsh-tpm',
    ]);
    const nextDayResetsAt = Math.floor(
      new Date(2025, 0, 16, 0, 0, 0, 0).getTime() / 1000,
    );
    const nextMonthResetsAt = Math.floor(
      new Date(2025, 1, 1, 0, 0, 0, 0).getTime() / 1000,
    );
    const [daily, dailyCost, monthly, tpm] = quotaRes.pills ?? [];
    expect(daily).toMatchObject({
      id: 'dsh-daily',
      window: 'daily',
      usedCredits: 1500,
      totalCredits: 3000,
      remainingFraction: 0.5,
      tone: 'ok',
      resetsAt: nextDayResetsAt,
      detail:
        'DSH 今日已用 1.5K / 3K tokens | 费用 $1.25 | 均速 40.0 tok/s | TTFT 200ms | RPM 1 | TPM 1.5K',
    });
    expect(dailyCost).toMatchObject({
      id: 'dsh-daily-cost',
      window: 'daily',
      usedCredits: 1.25,
      totalCredits: 5,
      remainingFraction: 0.75,
      tone: 'ok',
      resetsAt: nextDayResetsAt,
      detail:
        'DSH 今日费用 $1.25 / $5.00 | 均速 40.0 tok/s | TTFT 200ms | RPM 1 | TPM 1.5K',
    });
    expect(monthly).toMatchObject({
      id: 'dsh-monthly',
      window: 'monthly',
      usedCredits: 1500,
      totalCredits: 10000,
      remainingFraction: 0.85,
      tone: 'ok',
      resetsAt: nextMonthResetsAt,
      detail:
        'DSH 本月已用 1.5K / 10K tokens | 费用 $1.25 | 均速 40.0 tok/s | TTFT 200ms | RPM 1 | TPM 1.5K',
    });
    expect(tpm).toMatchObject({
      id: 'dsh-tpm',
      window: 'tpm',
      usedCredits: 1500,
      totalCredits: 50000,
      remainingFraction: 0.97,
      tone: 'ok',
      detail: 'DSH TPM 1.5K / 50K | 费用 $1.25 | 均速 40.0 tok/s | TTFT 200ms | RPM 1',
    });
    expect('resetsAt' in (tpm ?? {})).toBe(false);
    // RPM/TPM are 1 / 1500 (not 2 / 3000) even though both ledger files carry the same entry.id.
    expect(daily?.detail).toContain('RPM 1 | TPM 1.5K');
  });

  it('writes zero files to both dataDir and agentCommanderDataDir for ephemeral runs even with quota configured', async () => {
    const commandDir = path.join(tempDir, 'ephemeral-commander');
    const dataDir = path.join(tempDir, 'ephemeral-mod');
    await mkdir(commandDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const configPath = path.join(commandDir, 'config.json');
    const configText = JSON.stringify({
      defaultAgentId: 'dsh',
      agents: [],
      quotas: {
        dsh: {
          agentId: 'dsh',
          dailyTokenLimit: 3000,
          dailyCostLimit: 5,
          rpmLimit: 60,
          tpmLimit: 50000,
          enforcement: 'warn',
        },
      },
    });
    await writeFile(configPath, configText, 'utf8');
    const fixedNow = new Date(2025, 0, 15, 12, 0, 0).getTime();
    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      { action: 'run', prompt: 'ephemeral quota', cwd: tempDir, ephemeral: true },
      {
        dataDir,
        agentCommanderDataDir: commandDir,
        now: () => fixedNow,
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-ephemeral-quota');
              cb.onText?.('ephemeral output');
              return {
                sessionId: 'raw-ephemeral-quota',
                stopReason: 'end_turn',
                outputText: 'ephemeral output',
                models: [{ value: 'mock-model', name: 'Mock' }],
                usage: {
                  used: 100,
                  size: 1000,
                  totalTokens: 100,
                  inputTokens: 80,
                  outputTokens: 20,
                  cost: { amount: 0.5, currency: 'USD' },
                },
              };
            },
          }),
      },
    );
    expect(res).toEqual({ ok: true, exitCode: 0 });
    expect(await readdir(dataDir)).toEqual([]);
    expect(await readdir(commandDir)).toEqual(['config.json']);
    expect(await readFile(configPath, 'utf8')).toBe(configText);
    expect(existsSync(path.join(dataDir, 'usage-ledger.jsonl'))).toBe(false);
    expect(existsSync(path.join(commandDir, 'usage-ledger.jsonl'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'sessions.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'probe-cache.json'))).toBe(false);

    const quotaRes = await runQuotaAction(
      { protocolVersion: 1, action: 'quota' },
      {
        dataDir,
        agentCommanderDataDir: commandDir,
        now: () => fixedNow + 1000,
      },
    );
    expect(quotaRes.available).toBe(true);
    expect(quotaRes.pills?.length).toBeGreaterThan(0);
    for (const pill of quotaRes.pills ?? []) {
      expect(pill.usedCredits).toBe(0);
      expect(pill.remainingFraction).toBe(1);
    }
  });

  it('applies model governance from config.json and model-governance.json in probe while keeping probe-cache raw and reflecting edits without re-probing', async () => {
    const govRoot = path.join(tempDir, 'gov-probe');
    const govDataDir = path.join(govRoot, 'mod-data');
    const govCommanderDir = path.join(govRoot, 'commander-data');
    await mkdir(govCommanderDir, { recursive: true });

    const writeConfig = async (overrides?: Record<string, unknown>) => {
      await writeFile(
        path.join(govCommanderDir, 'config.json'),
        JSON.stringify({
          defaultAgentId: 'dsh',
          agents: [makeAgent('dsh', 'DeepSeek Harness (DSH)'), makeAgent('claude-acp', 'Claude Code (ACP)')],
          modelGovernance: {
            hiddenModels: ['global-hidden'],
            pinnedModels: ['global-pin'],
            modelTiers: { 'gpt-5': 'premium' },
            modelNotes: { 'gpt-5': 'config note' },
            agents: {
              dsh: {
                hiddenModels: ['config-hidden'],
                modelTiers: { 'dsh-model': 'fast' },
                modelNotes: { 'dsh-model': 'config local note' },
              },
            },
          },
          ...overrides,
        }),
        'utf8',
      );
    };
    const writeExternalGovernance = async (payload: Record<string, unknown>) => {
      await writeFile(
        path.join(govCommanderDir, 'model-governance.json'),
        JSON.stringify(payload),
        'utf8',
      );
    };
    await writeConfig();
    await writeExternalGovernance({
      priority: ['ext-pin'],
      hiddenModels: ['ext-hidden'],
      modelTiers: { 'claude-sonnet': 'balanced' },
      modelNotes: { 'claude-sonnet': 'external note' },
      agents: {
        dsh: {
          pinnedModels: ['dsh-model'],
          blockedModels: ['ext-blocked'],
          hiddenModels: ['ext-agent-hidden'],
          modelTiers: { 'dsh-model': 'external-tier' },
          modelNotes: { 'dsh-model': 'external note' },
        },
      },
    });

    const dshModels: ModelOption[] = [
      { value: 'unpinned-safe', name: 'Unpinned Safe', provider: 'p', description: 'Safe base' },
      { value: 'dsh-model', name: 'DSH Model', provider: 'p', description: 'DSH base' },
      { value: 'config-hidden', name: 'Config Hidden' },
      { value: 'global-hidden', name: 'Global Hidden' },
      { value: 'ext-hidden', name: 'External Hidden' },
      { value: 'ext-agent-hidden', name: 'External Agent Hidden' },
      { value: 'ext-blocked', name: 'External Blocked' },
      { value: 'global-pin', name: 'Global Pin', provider: 'p', description: 'Pin base' },
      { value: 'ext-pin', name: 'Ext Pin', provider: 'p', description: 'Ext pin base' },
      { value: 'gpt-5', name: 'GPT-5', provider: 'openai', description: 'GPT base' },
    ];
    const claudeModels: ModelOption[] = [
      { value: 'claude-sonnet', name: 'Sonnet', provider: 'anthropic', description: 'Claude base' },
      { value: 'claude-other', name: 'Other', provider: 'anthropic', description: 'Other base' },
    ];
    let dshProbeCount = 0;
    let claudeProbeCount = 0;
    const deps = {
      dataDir: govDataDir,
      agentCommanderDataDir: govCommanderDir,
      maxLiveProbes: 2,
      detectCommandFn: async (cmd: string) => ({
        installed: cmd === 'dsh' || cmd === 'claude-acp',
        resolvedExecutable: `/usr/bin/${cmd}`,
      }),
      createAdapter: (cfg: AgentConfig) => {
        if (cfg.id === 'dsh') {
          return new MockAdapter(cfg, {
            probe: async () => {
              dshProbeCount += 1;
              return {
                installed: true,
                connected: true,
                models: dshModels,
                currentModel: 'unpinned-safe',
                reasoningOptions: [],
                probedAt: Date.now(),
              };
            },
          });
        }
        return new MockAdapter(cfg, {
          probe: async () => {
            claudeProbeCount += 1;
            return {
              installed: true,
              connected: true,
              models: claudeModels,
              currentModel: 'claude-sonnet',
              reasoningOptions: [],
              probedAt: Date.now(),
            };
          },
        });
      },
    };

    const res1 = await runProbeAction({ action: 'probe' }, deps);
    expect(res1.available).toBe(true);
    expect(dshProbeCount).toBe(1);
    expect(claudeProbeCount).toBe(1);

    const slugs1 = (res1.models ?? []).map((m) => m.model);
    expect(slugs1[0]).toBe('dsh/default');
    const dshSlugs1 = slugs1.filter((slug) => slug.startsWith('dsh/'));
    expect(dshSlugs1).toEqual([
      'dsh/default',
      'dsh/dsh-model',
      'dsh/global-pin',
      'dsh/ext-pin',
      'dsh/unpinned-safe',
      'dsh/gpt-5',
    ]);
    const entry1 = (slug: string) => res1.models?.find((m) => m.model === slug);
    expect(entry1('dsh/dsh-model')?.description).toBe(
      '[fast] config local note | DSH base',
    );
    expect(entry1('dsh/gpt-5')?.description).toBe('[premium] config note | GPT base');
    expect(entry1('claude-acp/claude-sonnet')?.description).toBe(
      '[balanced] external note | Claude base',
    );
    expect(entry1('dsh/unpinned-safe')?.description).toBe('Safe base');
    expect(entry1('dsh/ext-blocked')).toBeUndefined();

    const rawCachePath = path.join(govDataDir, 'probe-cache.json');
    const rawCacheAfterFirst = JSON.parse(await readFile(rawCachePath, 'utf8')) as Record<
      string,
      { models: ModelOption[] }
    >;
    expect(rawCacheAfterFirst.dsh?.models.map((m) => m.value)).toEqual(
      dshModels.map((m) => m.value),
    );
    expect(rawCacheAfterFirst.dsh?.models).toHaveLength(dshModels.length);
    expect(
      rawCacheAfterFirst.dsh?.models.every(
        (m) =>
          m.hidden === undefined &&
          m.blocked === undefined &&
          m.tier === undefined &&
          m.note === undefined,
      ),
    ).toBe(true);
    expect(rawCacheAfterFirst.dsh?.models.find((m) => m.value === 'dsh-model')?.description).toBe(
      'DSH base',
    );

    await writeExternalGovernance({
      priority: ['global-pin'],
      hiddenModels: ['dsh-model'],
      agents: {
        dsh: {
          blockedModels: ['ext-pin'],
          modelTiers: { 'gpt-5': 'ext-fast' },
          modelNotes: { 'gpt-5': 'ext updated note' },
        },
      },
    });
    const res2 = await runProbeAction({ action: 'probe' }, deps);
    expect(dshProbeCount).toBe(1);
    expect(claudeProbeCount).toBe(1);
    expect((res2.models ?? []).filter((m) => m.model.startsWith('dsh/')).map((m) => m.model)).toEqual([
      'dsh/default',
      'dsh/global-pin',
      'dsh/unpinned-safe',
      'dsh/ext-hidden',
      'dsh/ext-agent-hidden',
      'dsh/ext-blocked',
      'dsh/gpt-5',
    ]);
    const entry2 = (slug: string) => res2.models?.find((m) => m.model === slug);
    expect(entry2('dsh/gpt-5')?.description).toBe(
      '[ext-fast] ext updated note | GPT base',
    );
    expect(entry2('claude-acp/claude-sonnet')?.description).toBe('Claude base');
    expect(entry2('dsh/dsh-model')).toBeUndefined();
    expect(entry2('dsh/ext-pin')).toBeUndefined();

    await writeConfig({
      modelGovernance: {
        hiddenModels: ['gpt-5'],
        agents: {
          dsh: {
            modelTiers: { 'unpinned-safe': 'config-only' },
            modelNotes: { 'unpinned-safe': 'config note' },
          },
        },
      },
    });
    const res3 = await runProbeAction({ action: 'probe' }, deps);
    expect(dshProbeCount).toBe(1);
    expect(claudeProbeCount).toBe(1);
    const entry3 = (slug: string) => res3.models?.find((m) => m.model === slug);
    expect(entry3('dsh/unpinned-safe')?.description).toBe(
      '[config-only] config note | Safe base',
    );
    expect(entry3('dsh/config-hidden')).toBeDefined();
    expect(entry3('dsh/gpt-5')).toBeUndefined();
    expect(entry3('dsh/dsh-model')).toBeUndefined();

    const rawCacheAfterEdits = JSON.parse(await readFile(rawCachePath, 'utf8')) as Record<
      string,
      { models: ModelOption[] }
    >;
    expect(rawCacheAfterEdits.dsh?.models.map((m) => m.value)).toEqual(
      dshModels.map((m) => m.value),
    );
    expect(
      rawCacheAfterEdits.dsh?.models.every(
        (m) => m.hidden === undefined && m.blocked === undefined && m.tier === undefined,
      ),
    ).toBe(true);
  });

  it('rejects blockedModels in runExecAction with model-blocked while allowing explicit hiddenModels', async () => {
    const execRoot = path.join(tempDir, 'gov-exec');
    const execCommander = path.join(execRoot, 'commander');
    const execMod = path.join(execRoot, 'mod');
    const execWorkspace = path.join(execRoot, 'workspace');
    await mkdir(execCommander, { recursive: true });
    await mkdir(execWorkspace, { recursive: true });
    const dshAgent: AgentConfig = { ...makeAgent('dsh', 'DeepSeek Harness (DSH)'), defaultModel: 'ext-blocked' };
    await writeFile(
      path.join(execCommander, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'dsh',
        agents: [dshAgent],
        modelGovernance: {
          hiddenModels: ['hidden-model'],
          blockedModels: ['blocked-model'],
          agents: { dsh: { blockedModels: ['dsh-config-blocked'] } },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(execCommander, 'model-governance.json'),
      JSON.stringify({
        agents: { dsh: { blockedModels: ['ext-blocked', 'Friendly Blocked Name'] } },
      }),
      'utf8',
    );

    const blockedEvents: NdjsonEvent[] = [];
    let blockedAdapterCreated = 0;
    let blockedDetectCalls = 0;
    const blockedRes = await runExecAction(
      {
        action: 'run',
        prompt: 'try blocked',
        cwd: execWorkspace,
        model: 'dsh/blocked-model',
      },
      {
        dataDir: execMod,
        agentCommanderDataDir: execCommander,
        detectCommandFn: async () => {
          blockedDetectCalls += 1;
          return { installed: true };
        },
        createAdapter: (cfg) => {
          blockedAdapterCreated += 1;
          return new MockAdapter(cfg);
        },
        emit: (ev) => blockedEvents.push(ev),
      },
    );
    expect(blockedRes).toEqual({ ok: false, exitCode: 1 });
    const blockedError = blockedEvents.find((ev) => ev.type === 'error') as
      | Extract<NdjsonEvent, { type: 'error' }>
      | undefined;
    expect(blockedError?.code).toBe('model-blocked');
    expect(blockedError?.message).toContain('blocked-model');
    expect(blockedError?.message).toContain('dsh');
    expect(blockedAdapterCreated).toBe(0);
    expect(blockedDetectCalls).toBe(0);
    expect(existsSync(execMod)).toBe(false);
    expect(existsSync(path.join(execCommander, 'usage-ledger.jsonl'))).toBe(false);
    expect(existsSync(path.join(execCommander, 'sessions.json'))).toBe(false);

    // Default model explicitly configured and blocked is rejected when no model is requested.
    const defaultBlockedEvents: NdjsonEvent[] = [];
    let defaultBlockedAdapterCreated = 0;
    const defaultBlockedRes = await runExecAction(
      { action: 'run', prompt: 'try blocked default', cwd: execWorkspace },
      {
        dataDir: execMod,
        agentCommanderDataDir: execCommander,
        detectCommandFn: async () => ({ installed: true }),
        createAdapter: (cfg) => {
          defaultBlockedAdapterCreated += 1;
          return new MockAdapter(cfg);
        },
        emit: (ev) => defaultBlockedEvents.push(ev),
      },
    );
    expect(defaultBlockedRes).toEqual({ ok: false, exitCode: 1 });
    const defaultBlockedError = defaultBlockedEvents.find((ev) => ev.type === 'error') as
      | Extract<NdjsonEvent, { type: 'error' }>
      | undefined;
    expect(defaultBlockedError?.code).toBe('model-blocked');
    expect(defaultBlockedError?.message).toContain('ext-blocked');
    expect(defaultBlockedAdapterCreated).toBe(0);

    // Blocked via probe-cache raw model display name lookup.
    const cachedMod = path.join(execRoot, 'mod-cached');
    await mkdir(cachedMod, { recursive: true });
    await writeFile(
      path.join(cachedMod, 'probe-cache.json'),
      JSON.stringify({
        dsh: {
          agentId: 'dsh',
          installed: true,
          models: [{ value: 'raw-paid', name: 'Friendly Blocked Name' }],
          reasoningOptions: [],
          probedAt: Date.now(),
        },
      }),
      'utf8',
    );
    const cachedEvents: NdjsonEvent[] = [];
    let cachedAdapterCreated = 0;
    const cachedRes = await runExecAction(
      {
        action: 'run',
        prompt: 'try blocked cached display name',
        cwd: execWorkspace,
        model: 'dsh/raw-paid',
      },
      {
        dataDir: cachedMod,
        agentCommanderDataDir: execCommander,
        detectCommandFn: async () => ({ installed: true }),
        createAdapter: (cfg) => {
          cachedAdapterCreated += 1;
          return new MockAdapter(cfg);
        },
        emit: (ev) => cachedEvents.push(ev),
      },
    );
    expect(cachedRes).toEqual({ ok: false, exitCode: 1 });
    const cachedError = cachedEvents.find((ev) => ev.type === 'error') as
      | Extract<NdjsonEvent, { type: 'error' }>
      | undefined;
    expect(cachedError?.code).toBe('model-blocked');
    expect(cachedError?.message).toContain('Friendly Blocked Name');
    expect(cachedAdapterCreated).toBe(0);

    // Hidden-only model explicitly requested executes normally.
    const seenModels: Array<string | undefined> = [];
    let hiddenAdapterCreated = 0;
    const hiddenEvents: NdjsonEvent[] = [];
    const hiddenRes = await runExecAction(
      {
        action: 'run',
        prompt: 'run hidden model',
        cwd: execWorkspace,
        model: 'dsh/hidden-model',
        ephemeral: true,
      },
      {
        dataDir: execMod,
        agentCommanderDataDir: execCommander,
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => hiddenEvents.push(ev),
        createAdapter: (cfg) => {
          hiddenAdapterCreated += 1;
          return new MockAdapter(cfg, {
            runTurn: async (req, cb) => {
              seenModels.push(req.model);
              cb.onSessionCreated?.('raw-hidden-model');
              return {
                sessionId: 'raw-hidden-model',
                stopReason: 'end_turn',
                outputText: 'hidden model ok',
              };
            },
          });
        },
      },
    );
    expect(hiddenRes).toEqual({ ok: true, exitCode: 0 });
    expect(hiddenAdapterCreated).toBe(1);
    expect(seenModels).toEqual(['hidden-model']);
    expect(hiddenEvents.some((ev) => ev.type === 'error')).toBe(false);
    expect(hiddenEvents.some((ev) => ev.type === 'done')).toBe(true);
  });

  it('keeps read-only governance loading free of network requests and disk writes', async () => {
    const roRoot = path.join(tempDir, 'gov-readonly');
    const roCommander = path.join(roRoot, 'commander');
    const roMod = path.join(roRoot, 'mod');
    const roOnlyGovernance = path.join(roRoot, 'only-governance');
    const roWorkspace = path.join(roRoot, 'workspace');
    await mkdir(roCommander, { recursive: true });
    await mkdir(roMod, { recursive: true });
    await mkdir(roOnlyGovernance, { recursive: true });
    await mkdir(roWorkspace, { recursive: true });

    const configJson = JSON.stringify({
      defaultAgentId: 'dsh',
      agents: [makeAgent('dsh', 'DeepSeek Harness (DSH)')],
      modelGovernance: {
        hiddenModels: ['hidden-model'],
        pinnedModels: ['pinned-model'],
        modelTiers: { 'pinned-model': 'fast' },
        modelNotes: { 'pinned-model': 'readonly note' },
      },
    });
    const externalJson = JSON.stringify({
      blockedModels: ['external-blocked'],
      agents: { dsh: { pinnedModels: ['external-pinned'] } },
    });
    const probeCacheJson = JSON.stringify({
      dsh: {
        agentId: 'dsh',
        installed: true,
        models: [
          { value: 'hidden-model', name: 'Hidden' },
          { value: 'external-blocked', name: 'External Blocked' },
          { value: 'pinned-model', name: 'Pinned', description: 'Pinned base' },
          { value: 'external-pinned', name: 'External Pinned', description: 'Ext base' },
          { value: 'plain-model', name: 'Plain', description: 'Plain base' },
        ],
        reasoningOptions: [],
        probedAt: 1000,
      },
    });
    await writeFile(path.join(roCommander, 'config.json'), configJson, 'utf8');
    await writeFile(path.join(roCommander, 'model-governance.json'), externalJson, 'utf8');
    await writeFile(path.join(roMod, 'probe-cache.json'), probeCacheJson, 'utf8');

    const onlyGovJson = JSON.stringify({ hiddenModels: ['fallback-hidden'] });
    await writeFile(
      path.join(roOnlyGovernance, 'model-governance.json'),
      onlyGovJson,
      'utf8',
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('network access is forbidden in read-only governance tests');
    }) as typeof fetch;
    try {
      const catalog = loadReadOnlyAgentConfigs({ agentCommanderDataDir: roCommander });
      expect(catalog.modelGovernance?.hiddenModels).toEqual(['hidden-model']);
      expect(catalog.externalModelGovernance?.blockedModels).toEqual(['external-blocked']);

      const res = await runProbeAction(
        { action: 'probe' },
        {
          dataDir: roMod,
          agentCommanderDataDir: roCommander,
          now: () => 2000,
          detectCommandFn: async (cmd: string) => ({ installed: cmd === 'dsh' }),
          createAdapter: () => {
            throw new Error('live adapter must not be created when probe cache is fresh');
          },
        },
      );
      expect(res.available).toBe(true);
      const slugs = (res.models ?? []).map((m) => m.model);
      expect(slugs).toEqual([
        'dsh/default',
        'dsh/external-pinned',
        'dsh/pinned-model',
        'dsh/plain-model',
      ]);
      expect(res.models?.find((m) => m.model === 'dsh/pinned-model')?.description).toBe(
        '[fast] readonly note | Pinned base',
      );

      const onlyGovCatalog = loadReadOnlyAgentConfigs({
        agentCommanderDataDir: roOnlyGovernance,
      });
      expect(onlyGovCatalog.externalModelGovernance).toEqual({
        hiddenModels: ['fallback-hidden'],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(await readdir(roCommander)).toEqual(['config.json', 'model-governance.json']);
    expect(await readFile(path.join(roCommander, 'config.json'), 'utf8')).toBe(configJson);
    expect(await readFile(path.join(roCommander, 'model-governance.json'), 'utf8')).toBe(
      externalJson,
    );
    expect(await readdir(roMod)).toEqual(['probe-cache.json']);
    expect(await readFile(path.join(roMod, 'probe-cache.json'), 'utf8')).toBe(probeCacheJson);
    expect(await readdir(roOnlyGovernance)).toEqual(['model-governance.json']);
    expect(await readFile(path.join(roOnlyGovernance, 'model-governance.json'), 'utf8')).toBe(
      onlyGovJson,
    );
    expect(await readdir(roWorkspace)).toEqual([]);
  });

  it('runs the quota CLI via tsx adapter-entry with stdin JSON, exit 0, single-line JSON stdout, and zero extra logs', async () => {
    const cliRoot = path.join(tempDir, 'cli-quota');
    const cliHome = path.join(cliRoot, 'home');
    const cliModDir = path.join(cliRoot, 'mod');
    const cliCommanderDir = path.join(cliRoot, 'commander');
    await mkdir(cliCommanderDir, { recursive: true });
    await writeFile(
      path.join(cliCommanderDir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'dsh',
        agents: [],
        quotas: {
          dsh: {
            agentId: 'dsh',
            dailyTokenLimit: 1000,
            dailyCostLimit: 5,
            enforcement: 'warn',
            pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 },
          },
        },
      }),
      'utf8',
    );
    const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const entryPath = path.join(REPO_ROOT, 'src', 'powertools-mod', 'adapter-entry.ts');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGY_MOD_AGENT_COMMANDER_DATA_DIR: cliModDir,
      AGENT_COMMANDER_DATA_DIR: cliCommanderDir,
      HOME: cliHome,
      USERPROFILE: cliHome,
    };
    const payload = {
      protocolVersion: 1,
      action: 'quota',
      adapterId: 'agent-commander',
      modId: 'agy-powertools-mods-agent-commander',
    };
    const result = await runAdapterEntryCli(
      [process.execPath, tsxCli, entryPath, 'quota'],
      `${JSON.stringify(payload)}\n`,
      env,
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.endsWith('\n')).toBe(true);
    const lines = result.stdout.replace(/\r\n/g, '\n').trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as QuotaResponse;
    expect(parsed.available).toBe(true);
    expect(parsed.label).toBe('Agent Commander');
    expect(parsed.pills?.map((pill) => pill.id)).toEqual(['dsh-daily', 'dsh-daily-cost']);
    expect(parsed.pills?.[0]).toMatchObject({
      window: 'daily',
      usedCredits: 0,
      totalCredits: 1000,
      remainingFraction: 1,
      tone: 'ok',
      detail: 'DSH 今日已用 0 / 1K tokens',
    });
    expect(parsed.pills?.[1]).toMatchObject({
      window: 'daily',
      usedCredits: 0,
      totalCredits: 5,
      remainingFraction: 1,
      tone: 'ok',
      detail: 'DSH 今日费用 $0.00 / $5.00',
    });
    expect(existsSync(cliModDir)).toBe(false);
  });
});
