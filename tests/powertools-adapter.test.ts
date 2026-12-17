import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import type { AgentConfig, UsageLedgerEntry } from '../src/shared/types.js';
import {
  formatAgentShortLabel,
  type NdjsonEvent,
} from '../src/powertools-mod/adapter-protocol.js';
import {
  runExecAction,
  runExportAction,
  runProbeAction,
  runResetUsageAction,
  runStatsAction,
  toCompanionUsage,
} from '../src/powertools-mod/adapter-runner.js';
import {
  loadReadOnlyAgentConfigs,
  resolveReadOnlyCommanderDataDir,
  sortAgentsByCompanionPriority,
} from '../src/powertools-mod/session-store.js';
import { readFileSync } from 'node:fs';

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
  entries: Array<Record<string, unknown>>,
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
