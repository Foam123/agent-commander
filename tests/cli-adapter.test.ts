import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliAdapter } from '../src/server/adapters/cli-adapter.js';
import {
  BUILTIN_AGENT_PRESETS,
  detectCommand,
  resolveSpawnSpec,
} from '../src/server/config/presets.js';
import { ConfigStore } from '../src/server/config/store.js';
import type {
  AgentConfig,
  CliPermissionTier,
  ToolActivity,
  UsageInfo,
} from '../src/shared/types.js';

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  process.env[key] = value;
}

function getPreset(id: string): AgentConfig {
  const found = BUILTIN_AGENT_PRESETS.find((p) => p.id === id);
  if (!found) {
    throw new Error(`Missing built-in preset: ${id}`);
  }
  return structuredClone(found);
}

const NEW_CLI_PROMPT = 'hello world';
const NEW_CLI_MODEL = 'test-model';
const NEW_CLI_RESUME_SID = 'mock_sid_1';

type MockCliOutputMode = 'text' | 'claude' | 'gemini' | 'opencode' | 'generic';

interface NewCliPresetCase {
  id: string;
  outputMode: MockCliOutputMode;
  promptVia: 'arg' | 'stdin';
  mockSessionId?: string;
  expectedArgs: (cwd: string) => Record<CliPermissionTier, string[]>;
  resumeTier?: CliPermissionTier;
  resumeArgs?: (cwd: string) => string[];
}

const NEW_CLI_PRESET_CASES: NewCliPresetCase[] = [
  {
    id: 'amp-cli',
    outputMode: 'claude',
    promptVia: 'stdin',
    mockSessionId: 'mock_claude_ses',
    expectedArgs: () => ({
      'read-only': ['--execute', '--stream-json'],
      'workspace-write': ['--execute', '--stream-json'],
      'workspace-exec': ['--execute', '--stream-json'],
      'full-access': ['--execute', '--stream-json', '--dangerously-allow-all'],
    }),
    resumeTier: 'workspace-exec',
    resumeArgs: () => [
      'threads',
      'continue',
      NEW_CLI_RESUME_SID,
      '--execute',
      '--stream-json',
    ],
  },
  {
    id: 'aider-cli',
    outputMode: 'text',
    promptVia: 'arg',
    expectedArgs: () => ({
      'read-only': [
        '--message',
        NEW_CLI_PROMPT,
        '--yes-always',
        '--no-auto-commits',
        '--model',
        NEW_CLI_MODEL,
        '--chat-mode',
        'ask',
      ],
      'workspace-write': [
        '--message',
        NEW_CLI_PROMPT,
        '--yes-always',
        '--no-auto-commits',
        '--model',
        NEW_CLI_MODEL,
      ],
      'workspace-exec': [
        '--message',
        NEW_CLI_PROMPT,
        '--yes-always',
        '--no-auto-commits',
        '--model',
        NEW_CLI_MODEL,
      ],
      'full-access': [
        '--message',
        NEW_CLI_PROMPT,
        '--yes-always',
        '--no-auto-commits',
        '--model',
        NEW_CLI_MODEL,
      ],
    }),
  },
  {
    id: 'continue-cli',
    outputMode: 'text',
    promptVia: 'arg',
    expectedArgs: () => ({
      'read-only': ['-p', NEW_CLI_PROMPT, '--silent', '--model', NEW_CLI_MODEL, '--readonly'],
      'workspace-write': [
        '-p',
        NEW_CLI_PROMPT,
        '--silent',
        '--model',
        NEW_CLI_MODEL,
        '--allow',
        'Write',
        '--allow',
        'Edit',
      ],
      'workspace-exec': [
        '-p',
        NEW_CLI_PROMPT,
        '--silent',
        '--model',
        NEW_CLI_MODEL,
        '--allow',
        'Write',
        '--allow',
        'Edit',
        '--allow',
        'Bash',
      ],
      'full-access': ['-p', NEW_CLI_PROMPT, '--silent', '--model', NEW_CLI_MODEL, '--auto'],
    }),
  },
  {
    id: 'crush-cli',
    outputMode: 'text',
    promptVia: 'arg',
    expectedArgs: () => ({
      'read-only': ['run', NEW_CLI_PROMPT],
      'workspace-write': ['run', '--yolo', NEW_CLI_PROMPT],
      'workspace-exec': ['run', '--yolo', NEW_CLI_PROMPT],
      'full-access': ['run', '--sysadmin', NEW_CLI_PROMPT],
    }),
    resumeArgs: () => ['run', '--session', NEW_CLI_RESUME_SID, '--yolo', NEW_CLI_PROMPT],
  },
  {
    id: 'trae-cli',
    outputMode: 'text',
    promptVia: 'arg',
    expectedArgs: (cwd) => ({
      'read-only': [
        'run',
        NEW_CLI_PROMPT,
        '--working-dir',
        cwd,
        '--model',
        NEW_CLI_MODEL,
      ],
      'workspace-write': [
        'run',
        NEW_CLI_PROMPT,
        '--working-dir',
        cwd,
        '--model',
        NEW_CLI_MODEL,
      ],
      'workspace-exec': [
        'run',
        NEW_CLI_PROMPT,
        '--working-dir',
        cwd,
        '--model',
        NEW_CLI_MODEL,
      ],
      'full-access': [
        'run',
        NEW_CLI_PROMPT,
        '--working-dir',
        cwd,
        '--model',
        NEW_CLI_MODEL,
      ],
    }),
  },
  {
    id: 'opencode-cli',
    outputMode: 'opencode',
    promptVia: 'arg',
    mockSessionId: 'mock_opencode_ses',
    expectedArgs: () => ({
      'read-only': ['run', '--format', 'json', '--model', NEW_CLI_MODEL, NEW_CLI_PROMPT],
      'workspace-write': ['run', '--format', 'json', '--model', NEW_CLI_MODEL, NEW_CLI_PROMPT],
      'workspace-exec': ['run', '--format', 'json', '--model', NEW_CLI_MODEL, NEW_CLI_PROMPT],
      'full-access': ['run', '--format', 'json', '--model', NEW_CLI_MODEL, NEW_CLI_PROMPT],
    }),
    resumeArgs: () => [
      'run',
      '--format',
      'json',
      '--session',
      NEW_CLI_RESUME_SID,
      '--model',
      NEW_CLI_MODEL,
      NEW_CLI_PROMPT,
    ],
  },
  {
    id: 'qwen-cli',
    outputMode: 'gemini',
    promptVia: 'arg',
    mockSessionId: 'mock_gemini_ses',
    expectedArgs: () => ({
      'read-only': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--approval-mode',
        'plan',
      ],
      'workspace-write': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--approval-mode',
        'auto-edit',
      ],
      'workspace-exec': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--approval-mode',
        'auto-edit',
      ],
      'full-access': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--approval-mode',
        'yolo',
      ],
    }),
    resumeArgs: () => [
      '--resume',
      NEW_CLI_RESUME_SID,
      '-p',
      NEW_CLI_PROMPT,
      '--output-format',
      'stream-json',
      '--model',
      NEW_CLI_MODEL,
      '--approval-mode',
      'auto-edit',
    ],
  },
  {
    id: 'kimi-cli',
    outputMode: 'generic',
    promptVia: 'arg',
    mockSessionId: 'mock_generic_ses',
    expectedArgs: () => ({
      'read-only': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--plan',
      ],
      'workspace-write': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--yolo',
      ],
      'workspace-exec': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--yolo',
      ],
      'full-access': [
        '-p',
        NEW_CLI_PROMPT,
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--auto',
      ],
    }),
    resumeArgs: () => [
      '--session',
      NEW_CLI_RESUME_SID,
      '-p',
      NEW_CLI_PROMPT,
      '--output-format',
      'stream-json',
      '--model',
      NEW_CLI_MODEL,
      '--yolo',
    ],
  },
  {
    id: 'cursor-cli',
    outputMode: 'claude',
    promptVia: 'arg',
    mockSessionId: 'mock_claude_ses',
    expectedArgs: () => ({
      'read-only': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--mode',
        'ask',
        NEW_CLI_PROMPT,
      ],
      'workspace-write': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--force',
        NEW_CLI_PROMPT,
      ],
      'workspace-exec': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--force',
        NEW_CLI_PROMPT,
      ],
      'full-access': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--force',
        NEW_CLI_PROMPT,
      ],
    }),
    resumeArgs: () => [
      '-p',
      '--resume',
      NEW_CLI_RESUME_SID,
      '--output-format',
      'stream-json',
      '--model',
      NEW_CLI_MODEL,
      '--force',
      NEW_CLI_PROMPT,
    ],
  },
  {
    id: 'copilot-cli',
    outputMode: 'text',
    promptVia: 'arg',
    expectedArgs: () => ({
      'read-only': ['-p', NEW_CLI_PROMPT, '--model', NEW_CLI_MODEL],
      'workspace-write': [
        '-p',
        NEW_CLI_PROMPT,
        '--model',
        NEW_CLI_MODEL,
        '--allow-all-tools',
      ],
      'workspace-exec': [
        '-p',
        NEW_CLI_PROMPT,
        '--model',
        NEW_CLI_MODEL,
        '--allow-all-tools',
      ],
      'full-access': ['-p', NEW_CLI_PROMPT, '--model', NEW_CLI_MODEL, '--allow-all'],
    }),
  },
  {
    id: 'codebuddy-cli',
    outputMode: 'claude',
    promptVia: 'arg',
    mockSessionId: 'mock_claude_ses',
    expectedArgs: () => ({
      'read-only': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--permission-mode',
        'plan',
        NEW_CLI_PROMPT,
      ],
      'workspace-write': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--permission-mode',
        'acceptEdits',
        NEW_CLI_PROMPT,
      ],
      'workspace-exec': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--permission-mode',
        'acceptEdits',
        NEW_CLI_PROMPT,
      ],
      'full-access': [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--permission-mode',
        'bypassPermissions',
        NEW_CLI_PROMPT,
      ],
    }),
    resumeArgs: () => [
      '-p',
      '--resume',
      NEW_CLI_RESUME_SID,
      '--output-format',
      'stream-json',
      '--model',
      NEW_CLI_MODEL,
      '--permission-mode',
      'acceptEdits',
      NEW_CLI_PROMPT,
    ],
  },
  {
    id: 'qoder-cli-headless',
    outputMode: 'generic',
    promptVia: 'arg',
    mockSessionId: 'mock_generic_ses',
    expectedArgs: () => ({
      'read-only': ['-p', NEW_CLI_PROMPT, '--output-format', 'stream-json'],
      'workspace-write': ['-p', NEW_CLI_PROMPT, '--output-format', 'stream-json', '--yolo'],
      'workspace-exec': ['-p', NEW_CLI_PROMPT, '--output-format', 'stream-json', '--yolo'],
      'full-access': ['-p', NEW_CLI_PROMPT, '--output-format', 'stream-json', '--yolo'],
    }),
  },
  {
    id: 'droid-cli',
    outputMode: 'generic',
    promptVia: 'arg',
    mockSessionId: 'mock_generic_ses',
    expectedArgs: () => ({
      'read-only': [
        'exec',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        NEW_CLI_PROMPT,
      ],
      'workspace-write': [
        'exec',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--auto',
        'low',
        NEW_CLI_PROMPT,
      ],
      'workspace-exec': [
        'exec',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--auto',
        'medium',
        NEW_CLI_PROMPT,
      ],
      'full-access': [
        'exec',
        '--output-format',
        'stream-json',
        '--model',
        NEW_CLI_MODEL,
        '--auto',
        'high',
        NEW_CLI_PROMPT,
      ],
    }),
    resumeArgs: () => [
      'exec',
      '--output-format',
      'stream-json',
      '--session-id',
      NEW_CLI_RESUME_SID,
      '--model',
      NEW_CLI_MODEL,
      '--auto',
      'low',
      NEW_CLI_PROMPT,
    ],
  },
  {
    id: 'openhands-cli',
    outputMode: 'generic',
    promptVia: 'arg',
    mockSessionId: 'mock_generic_ses',
    expectedArgs: () => ({
      'read-only': [
        '--headless',
        '--json',
        '--exit-without-confirmation',
        '-t',
        NEW_CLI_PROMPT,
      ],
      'workspace-write': [
        '--headless',
        '--json',
        '--exit-without-confirmation',
        '-t',
        NEW_CLI_PROMPT,
      ],
      'workspace-exec': [
        '--headless',
        '--json',
        '--exit-without-confirmation',
        '-t',
        NEW_CLI_PROMPT,
      ],
      'full-access': [
        '--headless',
        '--json',
        '--exit-without-confirmation',
        '-t',
        NEW_CLI_PROMPT,
      ],
    }),
  },
];

const NEW_CLI_MOCK_SCRIPT = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.MOCK_OUTPUT || 'text';
const stdin = fs.readFileSync(0, 'utf8');
const summary = 'ARGS:' + args.join('|') + (stdin ? ' STDIN:' + stdin : '');
if (mode === 'text') {
  console.log(summary);
} else if (mode === 'claude') {
  console.log(JSON.stringify({ type: 'assistant', session_id: 'mock_claude_ses', message: { content: [{ type: 'text', text: summary }] } }));
} else if (mode === 'gemini') {
  console.log(JSON.stringify({ type: 'init', session_id: 'mock_gemini_ses', model: 'test-model' }));
  console.log(JSON.stringify({ type: 'message', role: 'assistant', content: summary, delta: true }));
} else if (mode === 'opencode') {
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'mock_opencode_ses', part: { type: 'step-start' } }));
  console.log(JSON.stringify({ type: 'text', part: { text: summary } }));
  console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 80, output: 20 }, cost: 0.001 } }));
} else if (mode === 'generic') {
  console.log(JSON.stringify({ type: 'final', session_id: 'mock_generic_ses', text: summary, usage: { used: 60, totalTokens: 60, inputTokens: 45, outputTokens: 15 } }));
}
`;

async function writeOpenCodeDialectMock(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'mock-opencode-dialect.mjs');
  await writeFile(
    scriptPath,
    `
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
if (prompt === 'FAIL') {
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'oc_err_1', part: { type: 'step-start' } }));
  console.log(JSON.stringify({ type: 'error', error: { message: 'OpenCode provider rate limited' } }));
  process.exit(0);
}
const sessionIdx = args.indexOf('--session');
const sid = sessionIdx >= 0 ? args[sessionIdx + 1] : 'oc_ses_1';
console.log(JSON.stringify({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } }));
console.log(JSON.stringify({ type: 'reasoning', part: { text: 'Inspecting files' } }));
console.log(JSON.stringify({ type: 'tool_use', part: { callID: 'call_ok', tool: 'read', state: { status: 'in_progress', input: { path: 'a.ts' } } } }));
console.log(JSON.stringify({ type: 'tool_use', part: { callID: 'call_ok', tool: 'read', state: { status: 'completed', input: { path: 'a.ts' }, output: 'file contents' } } }));
console.log(JSON.stringify({ type: 'tool_use', part: { callID: 'call_err', tool: 'bash', state: { status: 'in_progress', input: { command: 'false' } } } }));
console.log(JSON.stringify({ type: 'tool_use', part: { callID: 'call_err', tool: 'bash', state: { status: 'error', error: { message: 'exit 1' } } } }));
console.log(JSON.stringify({ type: 'text', part: { text: 'OPENCODE:' + args.join('|') } }));
console.log(JSON.stringify({ type: 'text', part: { text: ' PROMPT:' + prompt } }));
console.log(JSON.stringify({
  type: 'step_finish',
  part: {
    tokens: { input: 400, output: 60, reasoning: 15, cache: { read: 100, write: 20 } },
    cost: 0.0042
  }
}));
`,
    'utf8',
  );
  return scriptPath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
});

describe('CliAdapter', () => {
  it('executes mock ndjson CLI via stdin, parses events, and supports resume', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-cli.mjs');
    await writeFile(
      scriptPath,
      `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, 'utf8').trim();
const resumeIdx = args.indexOf('--session-id');
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : 'ses_cli_1';
console.log(JSON.stringify({ type: 'session', sessionId }));
console.log(JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'read', arguments: { path: 'a.txt' } }));
console.log(JSON.stringify({ type: 'tool_result', callId: 'c1', output: 'ok', exitCode: 0 }));
console.log(JSON.stringify({ type: 'text', delta: 'Echo: ' + stdinText }));
console.log(JSON.stringify({ type: 'final', sessionId, text: 'Final: ' + stdinText }));
`,
      'utf8',
    );

    const cfg: AgentConfig = {
      id: 'mock-cli',
      name: 'Mock CLI',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'stdin',
        argsTemplate: ['--json'],
        resumeArgsTemplate: ['--json', '--session-id', '{{sessionId}}'],
        outputFormat: 'ndjson',
      },
    };

    const adapter = new CliAdapter(cfg);
    const toolEvents: string[] = [];
    const res1 = await adapter.runTurn(
      { cwd: dir, prompt: 'hello world' },
      {
        onToolCall: (act) => toolEvents.push(`call:${act.title}`),
        onToolResult: (id, status) => toolEvents.push(`res:${id}:${status}`),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(res1.sessionId).toBe('ses_cli_1');
    expect(res1.outputText).toBe('Final: hello world');
    expect(toolEvents).toEqual(['call:read', 'res:c1:completed']);

    const res2 = await adapter.runTurn(
      { cwd: dir, prompt: 'round 2', sessionId: 'ses_cli_1' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res2.sessionId).toBe('ses_cli_1');
    expect(res2.outputText).toBe('Final: round 2');
  });

  it('executes plain text CLI via argument template and handles cancellation', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-text-cli.mjs');
    await writeFile(
      scriptPath,
      `
const args = process.argv.slice(2);
if (args.includes('SLEEP')) {
  setTimeout(() => console.log('late'), 5000);
} else {
  console.log('TEXT:' + args.join('|'));
}
`,
      'utf8',
    );

    const cfg: AgentConfig = {
      id: 'mock-text',
      name: 'Mock Text CLI',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'arg',
        argsTemplate: ['-p', '{{prompt}}', '--model', '{{model}}'],
        outputFormat: 'text',
      },
    };

    const adapter = new CliAdapter(cfg);
    const res = await adapter.runTurn(
      { cwd: dir, prompt: 'ping' },
      { onPermissionRequest: async () => 'allow' },
    );
    // Notice --model should be omitted when model is undefined!
    expect(res.outputText).toBe('TEXT:-p|ping');

    let sid = '';
    const slowPromise = adapter.runTurn(
      { cwd: dir, prompt: 'SLEEP' },
      {
        onSessionCreated: (s) => {
          sid = s;
        },
        onPermissionRequest: async () => 'allow',
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    await adapter.cancel(sid);
    const cancelled = await slowPromise;
    expect(cancelled.stopReason).toBe('cancelled');
  });

  it('extracts extended generic usage fields including thought/cache-write tokens and cost', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-generic.mjs');
    await writeFile(
      scriptPath,
      `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({
  type: 'final',
  text: 'generic ok',
  usage: {
    used: 100,
    size: 1000,
    totalTokens: 100,
    inputTokens: 60,
    outputTokens: 30,
    cachedInputTokens: 10,
    cachedWriteTokens: 7,
    thoughtTokens: 5,
    cost: { amount: 0.01, currency: 'EUR', estimated: true }
  }
}));
`,
      'utf8',
    );

    const adapter = new CliAdapter({
      id: 'mock-generic',
      name: 'Mock Generic CLI',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'stdin',
        argsTemplate: [],
        outputFormat: 'ndjson',
        ndjsonDialect: 'generic',
      },
    });

    const res = await adapter.runTurn(
      { cwd: dir, prompt: 'hello' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res.outputText).toBe('generic ok');
    expect(res.usage).toEqual({
      used: 100,
      size: 1000,
      totalTokens: 100,
      inputTokens: 60,
      outputTokens: 30,
      cachedInputTokens: 10,
      cachedWriteTokens: 7,
      thoughtTokens: 5,
      cost: { amount: 0.01, currency: 'EUR', estimated: true },
    });
  });

  it('supports Claude Code stream-json dialect, session resume, permission flags, stream dedupe, and errors', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-claude.mjs');
    await writeFile(
      scriptPath,
      `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, 'utf8').trim();

if (stdinText === 'FAIL') {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    session_id: 'claude_err_1',
    errors: ['Permission denied by headless policy']
  }));
  process.exit(0);
}

const resumeIdx = args.indexOf('--resume');
const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : 'claude_ses_1';

console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-5' }));
if (stdinText === 'STREAM') {
  console.log(JSON.stringify({ type: 'stream_event', session_id: sid, event: { type: 'message_start' } }));
  console.log(JSON.stringify({ type: 'stream_event', session_id: sid, event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Deep ' } } }));
  console.log(JSON.stringify({ type: 'stream_event', session_id: sid, event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'thought' } } }));
  console.log(JSON.stringify({ type: 'stream_event', session_id: sid, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Part 1 ' } } }));
  console.log(JSON.stringify({ type: 'stream_event', session_id: sid, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Part 2' } } }));
  console.log(JSON.stringify({
    type: 'assistant',
    session_id: sid,
    message: {
      content: [
        { type: 'thinking', thinking: 'Deep thought' },
        { type: 'text', text: 'Part 1 Part 2' }
      ]
    }
  }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    result: 'Part 1 Part 2',
    usage: { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 25 },
    modelUsage: { 'claude-sonnet-4-5': { contextWindow: 200000 } }
  }));
  process.exit(0);
}

console.log(JSON.stringify({
  type: 'assistant',
  session_id: sid,
  message: {
    content: [
      { type: 'thinking', thinking: 'Inspecting workspace' },
      { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/index.ts' } }
    ]
  }
}));
console.log(JSON.stringify({
  type: 'user',
  session_id: sid,
  message: {
    content: [
      { type: 'tool_result', tool_use_id: 'tu_1', content: 'export const ok = true;', is_error: false }
    ]
  }
}));
console.log(JSON.stringify({
  type: 'assistant',
  session_id: sid,
  message: {
    content: [
      { type: 'text', text: 'ARGS:' + args.join('|') + ' PROMPT:' + stdinText }
    ]
  }
}));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: sid,
  result: 'ARGS:' + args.join('|') + ' PROMPT:' + stdinText,
  total_cost_usd: 0.0123,
  duration_api_ms: 4321,
  usage: { input_tokens: 300, cache_creation_input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 50, thought_tokens: 12 },
  modelUsage: { 'claude-sonnet-4-5': { contextWindow: 200000 } }
}));
`,
      'utf8',
    );

    const preset = getPreset('claude-cli');
    const cfg: AgentConfig = {
      ...preset,
      command: process.execPath,
      args: [scriptPath],
    };

    const adapter = new CliAdapter(cfg);
    const toolCalls: ToolActivity[] = [];
    const toolResults: Array<{ id: string; status: string; preview?: string }> = [];
    const usageEvents: UsageInfo[] = [];

    const res1 = await adapter.runTurn(
      { cwd: dir, prompt: 'check repo', permission: 'read-only', model: 'claude-sonnet-4-5' },
      {
        onToolCall: (t) => toolCalls.push(t),
        onToolResult: (id, status, preview) => toolResults.push({ id, status, preview }),
        onUsage: (u) => usageEvents.push(u),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(res1.sessionId).toBe('claude_ses_1');
    expect(res1.thoughtSummary).toBe('Inspecting workspace');
    expect(res1.outputText).toContain('--output-format|stream-json|--verbose|--model|claude-sonnet-4-5|--permission-mode|plan');
    expect(res1.outputText).toContain('PROMPT:check repo');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.title).toBe('Read');
    expect(toolResults).toEqual([
      { id: 'tu_1', status: 'completed', preview: 'export const ok = true;' },
    ]);
    expect(res1.usage).toEqual({
      used: 450,
      size: 200000,
      totalTokens: 450,
      inputTokens: 320,
      outputTokens: 50,
      cachedInputTokens: 80,
      cachedWriteTokens: 20,
      thoughtTokens: 12,
      cost: { amount: 0.0123, currency: 'USD' },
    });
    expect(usageEvents.at(-1)).toEqual(res1.usage);
    expect(res1.apiDurationMs).toBe(4321);

    // Resume + workspace-exec permission mapping
    const res2 = await adapter.runTurn(
      { cwd: dir, prompt: 'run tests', sessionId: 'claude_ses_1', permission: 'workspace-exec' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res2.sessionId).toBe('claude_ses_1');
    expect(res2.outputText).toContain('--resume|claude_ses_1');
    expect(res2.outputText).toContain('--permission-mode|acceptEdits|--allowedTools|Bash');

    // full-access permission mapping + stream_event dedupe
    const streamedChunks: string[] = [];
    const streamedThoughts: string[] = [];
    const resStream = await adapter.runTurn(
      { cwd: dir, prompt: 'STREAM', permission: 'full-access' },
      {
        onText: (c) => streamedChunks.push(c),
        onThought: (c) => streamedThoughts.push(c),
        onPermissionRequest: async () => 'allow',
      },
    );
    expect(streamedChunks.join('')).toBe('Part 1 Part 2');
    expect(streamedThoughts.join('')).toBe('Deep thought');
    expect(resStream.outputText).toBe('Part 1 Part 2');
    expect(resStream.thoughtSummary).toBe('Deep thought');

    // Error result handling
    await expect(
      adapter.runTurn(
        { cwd: dir, prompt: 'FAIL', permission: 'workspace-write' },
        { onPermissionRequest: async () => 'allow' },
      ),
    ).rejects.toThrow('Permission denied by headless policy');
  });

  it('supports OpenAI Codex exec --json, exec resume, flag placement before exec, reasoning, tools, and usage', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-codex.mjs');
    await writeFile(
      scriptPath,
      `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, 'utf8').trim();

if (stdinText === 'FAIL') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_fail' }));
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'Sandbox rejected command' } }));
  process.exit(0);
}

const isResume = args.includes('resume');
const execIdx = args.indexOf('exec');
const approvalIdx = args.indexOf('--ask-for-approval');
const sandboxIdx = args.indexOf('--sandbox');
if (approvalIdx < 0 || sandboxIdx < 0 || approvalIdx > execIdx || sandboxIdx > execIdx) {
  console.error('Invalid flag ordering: global flags must precede exec');
  process.exit(2);
}

const threadId = isResume ? args[args.indexOf('resume') + 4] || 'thr_unknown' : 'thr_codex_1';
const resumeSid = isResume ? args[args.length - 2] : undefined;
const effectiveTid = resumeSid && resumeSid !== '-' ? resumeSid : threadId;

console.log(JSON.stringify({ type: 'thread.started', thread_id: effectiveTid }));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'it_reason', type: 'reasoning', text: 'Planning patch' }
}));
console.log(JSON.stringify({
  type: 'item.started',
  item: { id: 'it_cmd', type: 'command_execution', command: 'npm test', status: 'in_progress' }
}));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'it_cmd', type: 'command_execution', command: 'npm test', exit_code: 0, aggregated_output: '65 passed', status: 'completed' }
}));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'it_file', type: 'file_change', status: 'completed', changes: [{ path: 'src/a.ts', kind: 'modify' }] }
}));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'it_msg', type: 'agent_message', text: 'CODEX:' + args.join('|') + ' STDIN:' + stdinText }
}));
console.log(JSON.stringify({
  type: 'turn.completed',
  usage: {
    input_tokens: 1200,
    cached_input_tokens: 300,
    output_tokens: 80,
    reasoning_tokens: 15,
    cost: { amount: 0.02, currency: 'USD' }
  }
}));
`,
      'utf8',
    );

    const preset = getPreset('codex-cli');
    const cfg: AgentConfig = {
      ...preset,
      command: process.execPath,
      args: [scriptPath],
    };

    const adapter = new CliAdapter(cfg);
    const toolCalls: ToolActivity[] = [];
    const toolResults: Array<{ id: string; status: string; preview?: string }> = [];

    const res1 = await adapter.runTurn(
      {
        cwd: dir,
        prompt: 'implement fix',
        permission: 'workspace-write',
        reasoningEffort: 'high',
      },
      {
        onToolCall: (t) => toolCalls.push(t),
        onToolResult: (id, status, preview) => toolResults.push({ id, status, preview }),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(res1.sessionId).toBe('thr_codex_1');
    expect(res1.thoughtSummary).toBe('Planning patch');
    expect(res1.outputText).toContain('--ask-for-approval|never|--sandbox|workspace-write|exec|--json');
    expect(res1.outputText).toContain('-c|model_reasoning_effort=high|-');
    expect(res1.outputText).toContain('STDIN:implement fix');
    expect(toolCalls.map((t) => t.title)).toEqual(['bash', 'file_change']);
    expect(toolResults).toEqual([
      { id: 'it_cmd', status: 'completed', preview: '65 passed' },
      { id: 'it_file', status: 'completed', preview: 'modify:src/a.ts' },
    ]);
    expect(res1.usage).toEqual({
      used: 1280,
      size: 0,
      totalTokens: 1280,
      inputTokens: 1200,
      outputTokens: 80,
      cachedInputTokens: 300,
      thoughtTokens: 15,
      cost: { amount: 0.02, currency: 'USD' },
    });

    // Resume + read-only + no reasoningEffort (must drop `-c` pair cleanly)
    const res2 = await adapter.runTurn(
      {
        cwd: dir,
        prompt: 'verify only',
        sessionId: 'thr_codex_1',
        permission: 'read-only',
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res2.sessionId).toBe('thr_codex_1');
    expect(res2.outputText).toContain('--ask-for-approval|never|--sandbox|read-only|exec|resume|--json');
    expect(res2.outputText).toContain('thr_codex_1|-');
    expect(res2.outputText).not.toContain('model_reasoning_effort');

    // full-access permission tier
    const res3 = await adapter.runTurn(
      { cwd: dir, prompt: 'full', permission: 'full-access' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res3.outputText).toContain('--sandbox|danger-full-access|exec');

    await expect(
      adapter.runTurn(
        { cwd: dir, prompt: 'FAIL', permission: 'workspace-write' },
        { onPermissionRequest: async () => 'allow' },
      ),
    ).rejects.toThrow('Sandbox rejected command');
  });

  it('supports upgraded Gemini CLI stream-json dialect, resume, warnings, stats, and approval-mode', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-gemini.mjs');
    await writeFile(
      scriptPath,
      `
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
const resumeIdx = args.indexOf('--resume');
const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : 'gem_ses_1';

if (prompt === 'FAIL') {
  console.log(JSON.stringify({ type: 'init', session_id: sid, model: 'gemini-2.5-pro' }));
  console.log(JSON.stringify({ type: 'error', severity: 'error', message: 'Quota exceeded' }));
  process.exit(1);
}

console.log(JSON.stringify({ type: 'init', session_id: sid, model: 'gemini-2.5-pro' }));
console.log(JSON.stringify({ type: 'message', role: 'user', content: prompt }));
console.log(JSON.stringify({ type: 'tool_use', tool_id: 'gt_1', tool_name: 'read_file', parameters: { path: 'README.md' } }));
console.log(JSON.stringify({ type: 'tool_result', tool_id: 'gt_1', status: 'success', output: 'ok' }));
console.log(JSON.stringify({ type: 'error', severity: 'warning', message: 'Non-fatal notice' }));
console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'GEM:', delta: true }));
console.log(JSON.stringify({ type: 'message', role: 'assistant', content: args.join('|'), delta: true }));
console.log(JSON.stringify({
  type: 'result',
  status: 'success',
  stats: {
    total_tokens: 620,
    input_tokens: 500,
    output_tokens: 120,
    cached: 50,
    thought_tokens: 40,
    cached_write_tokens: 10,
    cost: { amount: 0.005, currency: 'USD' }
  }
}));
`,
      'utf8',
    );

    const preset = getPreset('gemini-cli');
    const cfg: AgentConfig = {
      ...preset,
      command: process.execPath,
      args: [scriptPath],
    };

    const adapter = new CliAdapter(cfg);
    const toolCalls: ToolActivity[] = [];
    const res1 = await adapter.runTurn(
      { cwd: dir, prompt: 'analyze', permission: 'read-only', model: 'gemini-2.5-pro' },
      {
        onToolCall: (t) => toolCalls.push(t),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(res1.sessionId).toBe('gem_ses_1');
    expect(res1.outputText.startsWith('GEM:')).toBe(true);
    expect(res1.outputText).not.toContain('analyzeGEM:');
    expect(res1.outputText).toContain('--approval-mode|plan');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.title).toBe('read_file');
    expect(res1.usage).toEqual({
      used: 620,
      size: 0,
      totalTokens: 620,
      inputTokens: 500,
      outputTokens: 120,
      cachedInputTokens: 50,
      cachedWriteTokens: 10,
      thoughtTokens: 40,
      cost: { amount: 0.005, currency: 'USD' },
    });

    const res2 = await adapter.runTurn(
      { cwd: dir, prompt: 'apply edit', sessionId: 'gem_ses_1', permission: 'full-access' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res2.outputText).toContain('--resume|gem_ses_1|-p|apply edit|--output-format|stream-json|--approval-mode|yolo');

    await expect(
      adapter.runTurn(
        { cwd: dir, prompt: 'FAIL', permission: 'workspace-write' },
        { onPermissionRequest: async () => 'allow' },
      ),
    ).rejects.toThrow('Quota exceeded');
  });

  it('resolves generic fallbackCommands aliases on PATH and executes via shim', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(binDir, { recursive: true });

    const targetJs = path.join(binDir, 'mock-cursor-alias.mjs');
    await writeFile(
      targetJs,
      `console.log('ALIAS:' + process.argv.slice(2).join('|'));\n`,
      'utf8',
    );

    if (process.platform === 'win32') {
      const cmdPath = path.join(binDir, 'agent.CMD');
      await writeFile(cmdPath, `@echo off\r\n"%_prog%" "%dp0%\\mock-cursor-alias.mjs" %*\r\n`, 'utf8');
      setEnv('PATHEXT', '.CMD;.EXE;.BAT;.COM');
    } else {
      const shPath = path.join(binDir, 'agent');
      await writeFile(shPath, `#!${process.execPath}\nimport './mock-cursor-alias.mjs';\n`, 'utf8');
      await chmod(shPath, 0o755);
    }

    setEnv('PATH', binDir);

    const detection = await detectCommand('cursor-agent', ['agent']);
    expect(detection.installed).toBe(true);
    expect(detection.resolvedExecutable).toBeTruthy();

    const spec = await resolveSpawnSpec('cursor-agent', ['acp'], ['agent']);
    expect(spec.args).toContain('acp');

    const adapter = new CliAdapter({
      id: 'cursor-cli-test',
      name: 'Cursor CLI Test',
      protocol: 'cli',
      command: 'cursor-agent',
      fallbackCommands: ['agent'],
      args: [],
      enabled: true,
      cliOptions: {
        promptVia: 'arg',
        argsTemplate: ['-p', '{{prompt}}'],
        outputFormat: 'text',
      },
    });
    const probe = await adapter.probe();
    expect(probe.installed).toBe(true);

    const res = await adapter.runTurn(
      { cwd: dir, prompt: 'hello' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res.outputText).toBe('ALIAS:-p|hello');
  });

  it('smoothly upgrades legacy stock v0.1.0 gemini-cli in ConfigStore while preserving customized configs', async () => {
    const dataDir1 = await makeTempDir();
    await writeFile(
      path.join(dataDir1, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        defaultPermission: 'workspace-write',
        defaultAgentId: 'dsh',
        autoWorktree: true,
        defaultWaitMs: 120000,
        agents: [
          {
            id: 'gemini-cli',
            name: 'Gemini CLI',
            description: 'Google Gemini CLI non-interactive mode fallback.',
            protocol: 'cli',
            command: 'gemini',
            args: [],
            enabled: false,
            builtin: true,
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

    const store1 = new ConfigStore(dataDir1);
    const loaded1 = await store1.load();
    expect(loaded1.agents.length).toBe(BUILTIN_AGENT_PRESETS.length);
    const upgradedGemini = loaded1.agents.find((a) => a.id === 'gemini-cli');
    expect(upgradedGemini?.enabled).toBe(false);
    expect(upgradedGemini?.cliOptions?.outputFormat).toBe('ndjson');
    expect(upgradedGemini?.cliOptions?.ndjsonDialect).toBe('gemini');
    expect(upgradedGemini?.cliOptions?.resumeArgsTemplate).toContain('--resume');
    expect(upgradedGemini?.cliOptions?.permissionArgs?.['read-only']).toEqual(['--approval-mode', 'plan']);

    // Custom user-edited gemini-cli must NOT be overwritten
    const dataDir2 = await makeTempDir();
    await writeFile(
      path.join(dataDir2, 'config.json'),
      JSON.stringify({
        agents: [
          {
            id: 'gemini-cli',
            name: 'My Custom Gemini',
            protocol: 'cli',
            command: 'gemini',
            args: [],
            enabled: true,
            cliOptions: {
              promptVia: 'arg',
              argsTemplate: ['-p', '{{prompt}}', '--yolo'],
              outputFormat: 'text',
            },
          },
        ],
      }),
      'utf8',
    );

    const store2 = new ConfigStore(dataDir2);
    const loaded2 = await store2.load();
    const customGemini = loaded2.agents.find((a) => a.id === 'gemini-cli');
    expect(customGemini?.name).toBe('My Custom Gemini');
    expect(customGemini?.cliOptions?.outputFormat).toBe('text');
    expect(customGemini?.cliOptions?.argsTemplate).toEqual(['-p', '{{prompt}}', '--yolo']);
  });

  it('supports OpenCode --format json NDJSON dialect with tools, reasoning, usage, cost, resume, and errors', async () => {
    const dir = await makeTempDir();
    const scriptPath = await writeOpenCodeDialectMock(dir);
    const preset = getPreset('opencode-cli');
    const adapter = new CliAdapter({
      ...preset,
      command: process.execPath,
      args: [scriptPath],
    });

    const toolCalls: ToolActivity[] = [];
    const toolResults: Array<{ id: string; status: string; preview?: string }> = [];
    const usageEvents: UsageInfo[] = [];
    const res1 = await adapter.runTurn(
      { cwd: dir, prompt: 'check repo', model: 'opencode/gpt-5', permission: 'read-only' },
      {
        onToolCall: (t) => toolCalls.push(t),
        onToolResult: (id, status, preview) => toolResults.push({ id, status, preview }),
        onUsage: (u) => usageEvents.push(u),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(res1.sessionId).toBe('oc_ses_1');
    expect(res1.thoughtSummary).toBe('Inspecting files');
    expect(res1.outputText).toBe(
      'OPENCODE:run|--format|json|--model|opencode/gpt-5|check repo PROMPT:check repo',
    );
    expect(toolCalls.map((t) => t.title)).toEqual(['read', 'bash']);
    expect(toolCalls.map((t) => t.rawInput)).toEqual([
      { path: 'a.ts' },
      { command: 'false' },
    ]);
    expect(toolResults).toEqual([
      { id: 'call_ok', status: 'completed', preview: 'file contents' },
      { id: 'call_err', status: 'failed', preview: 'exit 1' },
    ]);
    const expectedUsage: UsageInfo = {
      used: 595,
      size: 0,
      totalTokens: 595,
      inputTokens: 400,
      outputTokens: 60,
      cachedInputTokens: 100,
      cachedWriteTokens: 20,
      thoughtTokens: 15,
      cost: { amount: 0.0042, currency: 'USD' },
    };
    expect(res1.usage).toEqual(expectedUsage);
    expect(usageEvents.at(-1)).toEqual(expectedUsage);

    const res2 = await adapter.runTurn(
      {
        cwd: dir,
        prompt: 'check repo',
        model: 'opencode/gpt-5',
        sessionId: 'oc_ses_1',
        permission: 'read-only',
      },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res2.sessionId).toBe('oc_ses_1');
    expect(res2.outputText).toContain(
      'OPENCODE:run|--format|json|--session|oc_ses_1|--model|opencode/gpt-5|check repo',
    );

    await expect(
      adapter.runTurn(
        { cwd: dir, prompt: 'FAIL', model: 'opencode/gpt-5', permission: 'read-only' },
        { onPermissionRequest: async () => 'allow' },
      ),
    ).rejects.toThrow('OpenCode provider rate limited');
  });

  it('auto-routes OpenCode NDJSON events when ndjsonDialect is generic', async () => {
    const dir = await makeTempDir();
    const scriptPath = await writeOpenCodeDialectMock(dir);
    const preset = getPreset('opencode-cli');
    const adapter = new CliAdapter({
      ...preset,
      command: process.execPath,
      args: [scriptPath],
      cliOptions: {
        ...preset.cliOptions!,
        ndjsonDialect: 'generic',
      },
    });

    const toolCalls: ToolActivity[] = [];
    const toolResults: Array<{ id: string; status: string; preview?: string }> = [];
    const res = await adapter.runTurn(
      { cwd: dir, prompt: 'check repo', model: 'opencode/gpt-5', permission: 'read-only' },
      {
        onToolCall: (t) => toolCalls.push(t),
        onToolResult: (id, status, preview) => toolResults.push({ id, status, preview }),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(res.sessionId).toBe('oc_ses_1');
    expect(res.thoughtSummary).toBe('Inspecting files');
    expect(res.outputText).toBe(
      'OPENCODE:run|--format|json|--model|opencode/gpt-5|check repo PROMPT:check repo',
    );
    expect(toolCalls.map((t) => t.title)).toEqual(['read', 'bash']);
    expect(toolResults).toEqual([
      { id: 'call_ok', status: 'completed', preview: 'file contents' },
      { id: 'call_err', status: 'failed', preview: 'exit 1' },
    ]);
    expect(res.usage).toEqual({
      used: 595,
      size: 0,
      totalTokens: 595,
      inputTokens: 400,
      outputTokens: 60,
      cachedInputTokens: 100,
      cachedWriteTokens: 20,
      thoughtTokens: 15,
      cost: { amount: 0.0042, currency: 'USD' },
    });
  });

  it('registers all 14 new CLI presets with descriptions and default enabled states', () => {
    const standalone = ['amp-cli', 'aider-cli', 'continue-cli', 'crush-cli', 'trae-cli'];
    const headlessFallbacks = [
      'opencode-cli',
      'qwen-cli',
      'kimi-cli',
      'cursor-cli',
      'copilot-cli',
      'codebuddy-cli',
      'qoder-cli-headless',
      'droid-cli',
      'openhands-cli',
    ];
    expect([...standalone, ...headlessFallbacks]).toHaveLength(14);
    expect(NEW_CLI_PRESET_CASES.map((c) => c.id).sort()).toEqual(
      [...standalone, ...headlessFallbacks].sort(),
    );

    for (const id of [...standalone, ...headlessFallbacks]) {
      const preset = getPreset(id);
      expect(preset.protocol, id).toBe('cli');
      expect(preset.builtin, id).toBe(true);
      expect(preset.description, id).toBeTruthy();
      expect(preset.cliOptions, id).toBeDefined();
      expect(preset.enabled, id).toBe(standalone.includes(id));
    }
  });

  it.each(NEW_CLI_PRESET_CASES)(
    'renders args, maps permissions, resumes sessions, and executes mock subprocess for $id',
    async (testCase) => {
      const dir = await makeTempDir();
      const scriptPath = path.join(dir, 'mock-new-cli.mjs');
      await writeFile(scriptPath, NEW_CLI_MOCK_SCRIPT, 'utf8');

      const preset = getPreset(testCase.id);
      expect(preset.cliOptions?.promptVia).toBe(testCase.promptVia);
      const adapter = new CliAdapter({
        ...preset,
        command: process.execPath,
        args: [scriptPath],
        env: { ...(preset.env ?? {}), MOCK_OUTPUT: testCase.outputMode },
      });

      const absCwd = path.resolve(dir);
      const expectedByTier = testCase.expectedArgs(absCwd);
      const resumeTier = testCase.resumeTier ?? 'workspace-write';

      for (const tier of [
        'read-only',
        'workspace-write',
        'workspace-exec',
        'full-access',
      ] as const) {
        const res = await adapter.runTurn(
          { cwd: dir, prompt: NEW_CLI_PROMPT, model: NEW_CLI_MODEL, permission: tier },
          { onPermissionRequest: async () => 'allow' },
        );
        const expected = expectedByTier[tier];
        const expectedText =
          testCase.promptVia === 'stdin'
            ? `ARGS:${expected.join('|')} STDIN:${NEW_CLI_PROMPT}`
            : `ARGS:${expected.join('|')}`;
        expect(res.outputText, `${testCase.id} ${tier}`).toBe(expectedText);
        if (testCase.mockSessionId) {
          expect(res.sessionId, `${testCase.id} ${tier}`).toBe(testCase.mockSessionId);
        } else {
          expect(res.sessionId, `${testCase.id} ${tier}`).toMatch(/^cli-/);
        }
      }

      const resumeExpected = testCase.resumeArgs
        ? testCase.resumeArgs(absCwd)
        : expectedByTier[resumeTier];
      const resumeRes = await adapter.runTurn(
        {
          cwd: dir,
          prompt: NEW_CLI_PROMPT,
          model: NEW_CLI_MODEL,
          permission: resumeTier,
          sessionId: NEW_CLI_RESUME_SID,
        },
        { onPermissionRequest: async () => 'allow' },
      );
      const resumeText =
        testCase.promptVia === 'stdin'
          ? `ARGS:${resumeExpected.join('|')} STDIN:${NEW_CLI_PROMPT}`
          : `ARGS:${resumeExpected.join('|')}`;
      expect(resumeRes.outputText, `${testCase.id} resume`).toBe(resumeText);
      if (!testCase.resumeArgs && !testCase.mockSessionId) {
        expect(resumeRes.sessionId, `${testCase.id} resume`).toBe(NEW_CLI_RESUME_SID);
      }
    },
  );
});
