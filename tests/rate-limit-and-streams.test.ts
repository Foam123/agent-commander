import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliAdapter, MAX_CLI_STDERR_CHARS } from '../src/server/adapters/cli-adapter.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import { killChildProcessTree } from '../src/server/process/kill-tree.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import { classifyUpstreamRateLimit } from '../src/server/tasks/rate-limit.js';
import {
  classifyNodeFailure,
  decideNextAttempt,
  fallbackTargetKey,
} from '../src/server/workflows/resilience.js';
import type { AgentConfig, TaskRecord } from '../src/shared/types.js';

const tempDirs: string[] = [];
const managers: TaskManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) {
    managers.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('classifyUpstreamRateLimit', () => {
  it('returns undefined for empty and unrelated errors', () => {
    expect(classifyUpstreamRateLimit(undefined)).toBeUndefined();
    expect(classifyUpstreamRateLimit('')).toBeUndefined();
    expect(classifyUpstreamRateLimit('plain runtime failure')).toBeUndefined();
  });

  it('classifies hard quota exhaustion before transient patterns', () => {
    const hardErrors = [
      'insufficient_quota: You exceeded your current quota',
      'billing hard limit reached for project',
      'Your credit balance is too low to access the API',
      'Quota exceeded for agent codex (daily)',
      'Request rejected: enforcement=block',
      'Individual quota reached for account',
      'Resets in 5h',
      'daily token limit exceeded',
      'monthly cost limit exceeded',
      'HTTP 429 insufficient_quota',
    ];
    for (const message of hardErrors) {
      const result = classifyUpstreamRateLimit(message);
      expect(result, message).toMatchObject({
        kind: 'hard_quota_exhausted',
      });
      expect(result?.retryAfterMs, message).toBeUndefined();
      expect(result?.summary, message).toContain('hard_quota_exhausted');
    }
  });

  it('classifies transient rate limits and parses clamped retry delays', () => {
    const defaultResult = classifyUpstreamRateLimit('HTTP 429 Too Many Requests');
    expect(defaultResult).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 15_000,
    });
    expect(defaultResult?.summary).toContain('transient_rate_limit');

    expect(
      classifyUpstreamRateLimit('stream_error: rate_limit_error from upstream'),
    ).toMatchObject({ kind: 'transient_rate_limit', retryAfterMs: 15_000 });
    expect(classifyUpstreamRateLimit('error: tpm_limited')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 15_000,
    });
    expect(classifyUpstreamRateLimit('rpm_limited; wait 20s')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 15_000,
    });
    expect(classifyUpstreamRateLimit('RESOURCE_EXHAUSTED: try later')).toMatchObject({
      kind: 'transient_rate_limit',
    });
    expect(classifyUpstreamRateLimit('Rate limit exceeded')).toMatchObject({
      kind: 'transient_rate_limit',
    });

    expect(classifyUpstreamRateLimit('Rate limit exceeded. Retry-After: 30')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 30_000,
    });
    expect(classifyUpstreamRateLimit('429 retry-after=1')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 2_000,
    });
    expect(classifyUpstreamRateLimit('429 retry in 1.5s')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 2_000,
    });
    expect(classifyUpstreamRateLimit('429 retry in 500ms')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 2_000,
    });
    expect(classifyUpstreamRateLimit('429 retry in 45s')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 45_000,
    });
    expect(classifyUpstreamRateLimit('429 retry in 500 seconds')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 120_000,
    });
    expect(classifyUpstreamRateLimit('429 resets in 25s')).toMatchObject({
      kind: 'transient_rate_limit',
      retryAfterMs: 25_000,
    });
  });
});

describe('killChildProcessTree', () => {
  it('no-ops when the child has no pid or has already exited', async () => {
    const withoutPid = {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    } as unknown as ChildProcess;
    await killChildProcessTree(withoutPid);
    expect(withoutPid.kill).not.toHaveBeenCalled();

    const exited = {
      pid: 4242,
      exitCode: 0,
      signalCode: null,
      kill: vi.fn(),
    } as unknown as ChildProcess;
    await killChildProcessTree(exited, { graceMs: 100 });
    expect(exited.kill).not.toHaveBeenCalled();

    const signalled = {
      pid: 4242,
      exitCode: null,
      signalCode: 'SIGTERM',
      kill: vi.fn(),
    } as unknown as ChildProcess;
    await killChildProcessTree(signalled);
    expect(signalled.kill).not.toHaveBeenCalled();
  });

  it('terminates a real child process and resolves after it exits', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    await killChildProcessTree(child, { graceMs: 200 });
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it('escalates to SIGKILL on POSIX when a child ignores SIGTERM', async () => {
    if (process.platform === 'win32') return;
    const child = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    await killChildProcessTree(child, { graceMs: 100 });
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });
});

describe('CliAdapter stream decoding and stderr cap', () => {
  it('reconstructs multi-byte UTF-8 JSON split across stdout chunks', async () => {
    const dir = await makeTempDir('ac-utf8-out-');
    const scriptPath = path.join(dir, 'utf8-stream.mjs');
    await writeFile(
      scriptPath,
      `
const payload = JSON.stringify({ type: 'final', sessionId: 'utf8_ses', text: '中文🎉内容' }) + '\\n';
const buf = Buffer.from(payload, 'utf8');
const marker = Buffer.from('中', 'utf8');
const cut = buf.indexOf(marker) + 1;
process.stdout.write(buf.subarray(0, cut));
setTimeout(() => process.stdout.write(buf.subarray(cut)), 20);
`,
      'utf8',
    );
    const cfg: AgentConfig = {
      id: 'mock-utf8-out',
      name: 'Mock UTF8 Out',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'stdin',
        argsTemplate: [],
        outputFormat: 'ndjson',
      },
    };
    const adapter = new CliAdapter(cfg);
    const res = await adapter.runTurn(
      { cwd: dir, prompt: 'go' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res.outputText).toBe('中文🎉内容');
    expect(res.sessionId).toBe('utf8_ses');
  });

  it('reconstructs multi-byte UTF-8 text output split across stdout chunks', async () => {
    const dir = await makeTempDir('ac-utf8-text-');
    const scriptPath = path.join(dir, 'utf8-text.mjs');
    await writeFile(
      scriptPath,
      `
const buf = Buffer.from('你好🎉世界', 'utf8');
const cut = buf.indexOf(Buffer.from('🎉', 'utf8')) + 2;
process.stdout.write(buf.subarray(0, cut));
setTimeout(() => process.stdout.write(buf.subarray(cut)), 20);
`,
      'utf8',
    );
    const cfg: AgentConfig = {
      id: 'mock-utf8-text',
      name: 'Mock UTF8 Text',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'stdin',
        argsTemplate: [],
        outputFormat: 'text',
      },
    };
    const adapter = new CliAdapter(cfg);
    const deltas: string[] = [];
    const res = await adapter.runTurn(
      { cwd: dir, prompt: 'go' },
      {
        onText: (text) => deltas.push(text),
        onPermissionRequest: async () => 'allow',
      },
    );
    expect(res.outputText).toBe('你好🎉世界');
    expect(deltas.join('')).toBe('你好🎉世界');
  });

  it('reconstructs split UTF-8 stderr and includes it in the exit error', async () => {
    const dir = await makeTempDir('ac-utf8-err-');
    const scriptPath = path.join(dir, 'utf8-err.mjs');
    await writeFile(
      scriptPath,
      `
const buf = Buffer.from('中文错误信息\\n', 'utf8');
process.stderr.write(buf.subarray(0, 1));
setTimeout(() => {
  process.stderr.write(buf.subarray(1));
  process.exit(1);
}, 20);
`,
      'utf8',
    );
    const cfg: AgentConfig = {
      id: 'mock-utf8-err',
      name: 'Mock UTF8 Err',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'stdin',
        argsTemplate: [],
        outputFormat: 'text',
      },
    };
    const adapter = new CliAdapter(cfg);
    await expect(
      adapter.runTurn(
        { cwd: dir, prompt: 'go' },
        { onPermissionRequest: async () => 'allow' },
      ),
    ).rejects.toThrow(/中文错误信息/);
  });

  it('caps accumulated stderr while keeping a truncated marker and the latest tail', async () => {
    expect(MAX_CLI_STDERR_CHARS).toBe(64_000);
    const dir = await makeTempDir('ac-stderr-cap-');
    const scriptPath = path.join(dir, 'big-stderr.mjs');
    await writeFile(
      scriptPath,
      `
process.stderr.write('BEGIN_STDERR\\n');
const chunk = 'x'.repeat(10_000);
for (let i = 0; i < 10; i += 1) {
  process.stderr.write(chunk);
}
process.stderr.write('\\nEND_STDERR\\n');
process.exit(1);
`,
      'utf8',
    );
    const cfg: AgentConfig = {
      id: 'mock-big-stderr',
      name: 'Mock Big Stderr',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'stdin',
        argsTemplate: [],
        outputFormat: 'text',
      },
    };
    const adapter = new CliAdapter(cfg);
    let errorMessage = '';
    try {
      await adapter.runTurn(
        { cwd: dir, prompt: 'go' },
        { onPermissionRequest: async () => 'allow' },
      );
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    expect(errorMessage).toContain('...[stderr truncated]...');
    expect(errorMessage).toContain('END_STDERR');
    expect(errorMessage).not.toContain('BEGIN_STDERR');
    expect(errorMessage.length).toBeLessThan(MAX_CLI_STDERR_CHARS + 1_000);
  });
});

interface ScriptedKeyedAdapterState {
  gates: Map<string, () => void>;
  prompts: string[];
}

class ScriptedKeyedAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private readonly state: ScriptedKeyedAdapterState;

  constructor(config: AgentConfig, state: ScriptedKeyedAdapterState) {
    this.config = config;
    this.state = state;
  }

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.state.prompts.push(request.prompt);
    const sessionId =
      request.sessionId ??
      (request.prompt.startsWith('HARD_QUOTA') ? 'ses_hard_quota' : 'ses_rate_limit');
    callbacks.onSessionCreated?.(sessionId);
    if (request.prompt.startsWith('RATE_429')) {
      throw new Error('HTTP 429 Too Many Requests (Retry-After: 30)');
    }
    if (request.prompt.startsWith('HARD_QUOTA')) {
      throw new Error('Quota exceeded for agent dsh (enforcement=block): daily token limit');
    }
    if (request.prompt.startsWith('GATE_')) {
      await new Promise<void>((resolve) => {
        this.state.gates.set(request.prompt, resolve);
      });
    }
    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `ok:${request.prompt}`,
    };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

async function createRateLimitHarness(options?: {
  rpmBackoffEnabled?: boolean;
  rpmBackoffMaxWaitMs?: number;
}) {
  const dataDir = await makeTempDir('ac-rl-data-');
  const workspaceDir = await makeTempDir('ac-rl-ws-');
  const store = new ConfigStore(dataDir, { companionSignalPath: null });
  await store.load();
  await store.updateSettings({
    autoWorktree: false,
    defaultPermission: 'full-access',
    scheduling: {
      maxConcurrentTasks: 4,
      perAgentMaxConcurrency: { dsh: 4 },
      rpmBackoffEnabled: options?.rpmBackoffEnabled ?? false,
      rpmBackoffMaxWaitMs: options?.rpmBackoffMaxWaitMs ?? 65_000,
    },
  });
  const state: ScriptedKeyedAdapterState = { gates: new Map(), prompts: [] };
  const adapter = new ScriptedKeyedAdapter(store.getAgent('dsh')!, state);
  const registry = {
    getAdapter: (id: string) => {
      if (id !== 'dsh') throw new Error(`Unknown adapter: ${id}`);
      return adapter;
    },
    listRuntimeInfo: async () => [],
    getProbeRevision: () => 0,
  } as unknown as AdapterRegistry;
  const manager = new TaskManager(store, registry);
  await manager.load();
  managers.push(manager);
  return { dataDir, workspaceDir, store, manager, adapter, registry, state };
}

describe('TaskManager rate-limit cooldown', () => {
  it('sets a cooldown after a transient 429 failure, queues siblings via rpm_backoff, and clears on success/dispose', async () => {
    const { workspaceDir, manager, state } = await createRateLimitHarness({
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 65_000,
    });
    const cooldownMap = (
      manager as unknown as { rateLimitCooldownUntil: Map<string, number> }
    ).rateLimitCooldownUntil;

    const gated = await manager.dispatchTask({
      prompt: 'GATE_OK',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 0,
    });
    expect(gated.status).toBe('running');
    await sleep(20);
    expect(state.gates.has('GATE_OK')).toBe(true);

    const failed = await manager.dispatchTask({
      prompt: 'RATE_429',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 5000,
    });
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('429');
    const until = cooldownMap.get('dsh');
    expect(until).toBeTypeOf('number');
    expect(until!).toBeGreaterThan(Date.now() + 20_000);

    const queued = await manager.dispatchTask({
      prompt: 'PROBE_QUEUED',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 80,
    });
    expect(queued.status).toBe('queued');
    expect(queued.queueReason).toBe('rpm_backoff');
    await manager.cancelTask(queued.taskId);

    state.gates.get('GATE_OK')?.();
    const finishedGate = await manager.waitTask(gated.taskId, 5000);
    expect(finishedGate.status).toBe('completed');
    expect(cooldownMap.has('dsh')).toBe(false);

    const afterSuccess = await manager.dispatchTask({
      prompt: 'AFTER_SUCCESS',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 5000,
    });
    expect(afterSuccess.status).toBe('completed');

    cooldownMap.set('dsh', Date.now() + 30_000);
    manager.dispose();
    expect(cooldownMap.size).toBe(0);
    managers.splice(managers.indexOf(manager), 1);
  });

  it('does not set a cooldown when rpmBackoffEnabled is false', async () => {
    const { workspaceDir, manager } = await createRateLimitHarness({
      rpmBackoffEnabled: false,
    });
    const cooldownMap = (
      manager as unknown as { rateLimitCooldownUntil: Map<string, number> }
    ).rateLimitCooldownUntil;
    const failed = await manager.dispatchTask({
      prompt: 'RATE_429',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 5000,
    });
    expect(failed.status).toBe('failed');
    expect(cooldownMap.size).toBe(0);
  });

  it('clamps cooldown to rpmBackoffMaxWaitMs below 1000ms without rejecting queued siblings', async () => {
    const { workspaceDir, manager } = await createRateLimitHarness({
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 500,
    });
    const cooldownMap = (
      manager as unknown as { rateLimitCooldownUntil: Map<string, number> }
    ).rateLimitCooldownUntil;
    const failed = await manager.dispatchTask({
      prompt: 'RATE_429',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 5000,
    });
    expect(failed.status).toBe('failed');
    const until = cooldownMap.get('dsh');
    expect(until).toBeTypeOf('number');
    expect(until!).toBeGreaterThan(failed.completedAt!);
    expect(until! - failed.completedAt!).toBeLessThanOrEqual(500);

    const queued = await manager.dispatchTask({
      prompt: 'PROBE_500',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 60,
    });
    expect(queued.status).toBe('queued');
    expect(queued.queueReason).toBe('rpm_backoff');
    expect(queued.error).toBeUndefined();
    await manager.cancelTask(queued.taskId);
  });
});

describe('MCP rate limit reporting and workflow resilience', () => {
  it('exposes rateLimitKind and Rate limit hint in wait_task summaries', async () => {
    const harness = await createRateLimitHarness({ rpmBackoffEnabled: false });
    const server = createCommanderMcpServer({
      configStore: harness.store,
      registry: harness.registry,
      taskManager: harness.manager,
      hostPlatform: 'antigravity',
      enableWebPanel: false,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'rate-limit-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const extractText = (content: unknown): string => {
      const blocks = content as Array<{ type: string; text?: string }>;
      return blocks.find((block) => block.type === 'text')?.text ?? '';
    };
    try {
      const dispatchTransient = await client.callTool({
        name: 'dispatch_task',
        arguments: {
          prompt: 'RATE_429',
          cwd: harness.workspaceDir,
          agentId: 'dsh',
          waitMs: 0,
        },
      });
      const transientId = String(
        (dispatchTransient.structuredContent as { taskId: string }).taskId,
      );
      const transientRes = await client.callTool({
        name: 'wait_task',
        arguments: { taskId: transientId, waitMs: 5000 },
      });
      const transientText = extractText(transientRes.content);
      expect(transientText).toContain('Rate limit hint:');
      expect(transientText).toContain('transient_rate_limit');
      expect(transientText).toContain('ses_rate_limit');
      expect(transientText.toLowerCase()).toContain('prompt cache');
      expect(transientRes.structuredContent).toMatchObject({
        status: 'failed',
        rateLimitKind: 'transient_rate_limit',
      });

      const dispatchHard = await client.callTool({
        name: 'dispatch_task',
        arguments: {
          prompt: 'HARD_QUOTA',
          cwd: harness.workspaceDir,
          agentId: 'dsh',
          waitMs: 0,
        },
      });
      const hardId = String((dispatchHard.structuredContent as { taskId: string }).taskId);
      const hardRes = await client.callTool({
        name: 'wait_task',
        arguments: { taskId: hardId, waitMs: 5000 },
      });
      const hardText = extractText(hardRes.content);
      expect(hardText).toContain('Rate limit hint:');
      expect(hardText).toContain('hard_quota_exhausted');
      expect(hardText.toLowerCase()).toMatch(/switch|another agent/);
      expect(hardRes.structuredContent).toMatchObject({
        status: 'failed',
        rateLimitKind: 'hard_quota_exhausted',
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('maps upstream rate limits to workflow failure kinds and retry decisions', () => {
    const transientTask: TaskRecord = {
      taskId: 't1',
      agentId: 'agent-a',
      agentName: 'Agent A',
      permission: 'workspace-write',
      prompt: 'work',
      requestedCwd: 'D:/repo',
      effectiveCwd: 'D:/repo',
      isolation: 'none',
      status: 'failed',
      error: 'HTTP 429 rate_limit_error: try again later',
      outputText: '',
      toolActivities: [],
      pendingApprovals: [],
      createdAt: 1,
      updatedAt: 1,
    };
    expect(classifyNodeFailure(transientTask)).toBe('rate_limited');
    expect(
      classifyNodeFailure({
        ...transientTask,
        error: 'Quota exceeded for agent agent-a (enforcement=block)',
      }),
    ).toBe('hard_quota_blocked');

    const target = { agentId: 'agent-a' };
    const retryDecision = decideNextAttempt({
      currentTarget: target,
      currentAttempt: 1,
      maxRetries: 2,
      failureKind: 'rate_limited',
      fallbackChain: [{ agentId: 'agent-b' }],
      triedKeys: new Set([fallbackTargetKey(target)]),
    });
    expect(retryDecision).toMatchObject({ action: 'retry_same', nextAttempt: 2 });
    expect(retryDecision.reason).toContain('Rate limit (rate_limited)');

    const fallbackDecision = decideNextAttempt({
      currentTarget: target,
      currentAttempt: 3,
      maxRetries: 2,
      failureKind: 'rate_limited',
      fallbackChain: [{ agentId: 'agent-b' }],
      triedKeys: new Set([fallbackTargetKey(target)]),
    });
    expect(fallbackDecision).toMatchObject({
      action: 'fallback',
      nextTarget: { agentId: 'agent-b' },
      nextAttempt: 4,
    });
    expect(fallbackDecision.reason).toContain('Rate limit (rate_limited)');
  });
});
