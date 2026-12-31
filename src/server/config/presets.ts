import { constants as fsConstants, existsSync, statSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentConfig } from '../../shared/types.js';
import {
  discoverQoderDesktopRuntime,
  isQoderDesktopCommand,
} from './qoder-discovery.js';

export const BUILTIN_AGENT_PRESETS: AgentConfig[] = [
  // DeepSeek Harness (ACP) — verified locally (`dsh --profile acp`)
  {
    id: 'dsh',
    name: 'DeepSeek Harness (DSH)',
    description: 'Local DeepSeek Harness over persistent ACP JSON-RPC stdio (--profile acp), with native Computer Use (cua_run_code) and vision support.',
    protocol: 'acp',
    command: 'dsh',
    args: ['--profile', 'acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'verified',
    capabilities: ['computer-use', 'vision'],
  },
  // Internal host subagents (Orchestrator mode) — tasks are handed back to the Commander host
  {
    id: 'antigravity-subagent',
    name: 'Antigravity Subagent (Host)',
    description:
      'Runs the task with the Commander host\'s own built-in subagents (Antigravity invoke_subagent: self / research / browser), Orchestrator-style. The task is handed back to the Commander, which executes it and reports via complete_host_task. Worktree isolation, diff review, merge, retries and workflows work as for external agents.',
    protocol: 'host',
    command: 'host',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'verified',
    capabilities: ['browser'],
  },
  // DeepSeek Harness Headless CLI — verified locally (`dsh --profile headless --json -`)
  {
    id: 'dsh-headless',
    name: 'DSH Headless CLI',
    description: 'DeepSeek Harness one-shot CLI fallback (--profile headless --json).',
    protocol: 'cli',
    command: 'dsh',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'verified',
    cliOptions: {
      promptVia: 'stdin',
      argsTemplate: ['--profile', 'headless', '--json', '-'],
      resumeArgsTemplate: ['--profile', 'headless', '--json', '--session-id', '{{sessionId}}', '-'],
      outputFormat: 'ndjson',
      ndjsonDialect: 'dsh',
      sessionIdField: 'sessionId',
    },
  },
  // Qoder / Qoder CN Desktop (ACP) — verified locally via qoder-discovery
  {
    id: 'qoder-desktop',
    name: 'Qoder Desktop (ACP)',
    description: 'Local Qoder / Qoder CN Desktop bundled runtime over persistent ACP (--acp).',
    protocol: 'acp',
    command: 'qoder-desktop',
    args: ['--acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'verified',
  },
  // Qoder CLI / Qoder CN CLI (ACP) — verified per official CLI flags (`qodercli` / `qoderclicn --acp`)
  {
    id: 'qoder-cli',
    name: 'Qoder CLI (ACP)',
    description: 'Standalone Qoder CLI / Qoder CLI CN over persistent ACP (qodercli / qoderclicn --acp).',
    protocol: 'acp',
    command: 'qodercli',
    fallbackCommands: ['qoderclicn'],
    args: ['--acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'verified',
  },
  // Claude Code ACP adapter — preset per official ACP wrapper (`claude-code-acp`)
  {
    id: 'claude-acp',
    name: 'Claude Code (ACP)',
    description: 'Claude Code ACP adapter if installed on PATH.',
    protocol: 'acp',
    command: 'claude-code-acp',
    fallbackCommands: ['claude-agent-acp'],
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Claude Code native headless CLI — preset per official docs (`claude -p --output-format stream-json --verbose`, `--resume`, `--permission-mode`)
  {
    id: 'claude-cli',
    name: 'Claude Code (CLI)',
    description: 'Anthropic Claude Code native headless stream-json mode with session resume and permission mapping.',
    protocol: 'cli',
    command: 'claude',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'stdin',
      argsTemplate: [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      resumeArgsTemplate: [
        '-p',
        '--resume',
        '{{sessionId}}',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'claude',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--permission-mode', 'plan'],
        'workspace-write': ['--permission-mode', 'acceptEdits'],
        'workspace-exec': ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'],
        'full-access': ['--permission-mode', 'bypassPermissions'],
      },
    },
  },
  // OpenAI Codex ACP adapter — preset per official ACP wrapper (`codex-acp`)
  {
    id: 'codex-acp',
    name: 'OpenAI Codex (ACP)',
    description: 'OpenAI Codex ACP adapter if installed on PATH.',
    protocol: 'acp',
    command: 'codex-acp',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // OpenAI Codex native headless CLI — preset per openai/codex docs (global `--ask-for-approval` / `--sandbox` precede `exec` and `exec resume`)
  {
    id: 'codex-cli',
    name: 'OpenAI Codex (CLI)',
    description: 'OpenAI Codex native headless mode (codex exec --json / exec resume) with sandbox and approval flags.',
    protocol: 'cli',
    command: 'codex',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'stdin',
      argsTemplate: [
        '--ask-for-approval',
        'never',
        '{{permissionArgs}}',
        'exec',
        '--json',
        '--skip-git-repo-check',
        '--model',
        '{{model}}',
        '-c',
        'model_reasoning_effort={{reasoningEffort}}',
        '-',
      ],
      resumeArgsTemplate: [
        '--ask-for-approval',
        'never',
        '{{permissionArgs}}',
        'exec',
        'resume',
        '--json',
        '--skip-git-repo-check',
        '--model',
        '{{model}}',
        '-c',
        'model_reasoning_effort={{reasoningEffort}}',
        '{{sessionId}}',
        '-',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'codex',
      sessionIdField: 'thread_id',
      permissionArgs: {
        'read-only': ['--sandbox', 'read-only'],
        'workspace-write': ['--sandbox', 'workspace-write'],
        'workspace-exec': ['--sandbox', 'workspace-write'],
        'full-access': ['--sandbox', 'danger-full-access'],
      },
    },
  },
  // Google Gemini CLI native ACP — preset per geminicli.com docs (`gemini --acp`; legacy `--experimental-acp`)
  {
    id: 'gemini-acp',
    name: 'Gemini CLI (ACP)',
    description: 'Google Gemini CLI over native ACP JSON-RPC stdio (gemini --acp; legacy versions may use --experimental-acp).',
    protocol: 'acp',
    command: 'gemini',
    args: ['--acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Google Gemini CLI headless CLI — upgraded per geminicli.com docs (`-p`, `--output-format stream-json`, `--resume`, `--approval-mode`)
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI headless stream-json mode with session resume and approval tiers.',
    protocol: 'cli',
    command: 'gemini',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      resumeArgsTemplate: [
        '--resume',
        '{{sessionId}}',
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'gemini',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--approval-mode', 'plan'],
        'workspace-write': ['--approval-mode', 'auto_edit'],
        'workspace-exec': ['--approval-mode', 'auto_edit'],
        'full-access': ['--approval-mode', 'yolo'],
      },
    },
  },
  // Antigravity CLI (agy) native ACP — one-time interactive sign-in required (`agy`)
  {
    id: 'antigravity-acp',
    name: 'Antigravity CLI (ACP)',
    description:
      'Antigravity CLI (agy) over native ACP JSON-RPC stdio (agy acp). Requires a one-time interactive sign-in by running `agy` in a terminal first.',
    protocol: 'acp',
    command: 'agy',
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Antigravity CLI (agy) headless — disabled fallback alongside enabled Antigravity ACP preset
  {
    id: 'antigravity-cli',
    name: 'Antigravity CLI (Headless)',
    description:
      'Antigravity CLI headless mode (agy -p) with model, effort and permission mapping. Requires a one-time interactive sign-in by running `agy` in a terminal first.',
    protocol: 'cli',
    command: 'agy',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '-p',
        '{{prompt}}',
        '--model',
        '{{model}}',
        '--effort',
        '{{reasoningEffort}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'text',
      permissionArgs: {
        'read-only': ['--mode', 'plan'],
        'workspace-write': ['--mode', 'accept-edits'],
        'workspace-exec': ['--mode', 'accept-edits'],
        'full-access': ['--dangerously-skip-permissions'],
      },
    },
  },
  // Tencent CodeBuddy Code native ACP — preset per @tencent-ai/codebuddy-code docs (`codebuddy --acp`)
  {
    id: 'codebuddy-acp',
    name: 'CodeBuddy Code (ACP)',
    description: 'Tencent CodeBuddy Code CLI over native ACP JSON-RPC stdio (codebuddy --acp).',
    protocol: 'acp',
    command: 'codebuddy',
    args: ['--acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Alibaba Qwen Code native ACP — preset per QwenLM/qwen-code docs (`qwen --acp`; legacy `--experimental-acp`)
  {
    id: 'qwen-acp',
    name: 'Qwen Code (ACP)',
    description: 'Alibaba Qwen Code CLI over native ACP JSON-RPC stdio (qwen --acp; legacy versions may use --experimental-acp).',
    protocol: 'acp',
    command: 'qwen',
    args: ['--acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Moonshot AI Kimi Code CLI native ACP — preset per MoonshotAI/kimi-cli docs (`kimi acp`)
  {
    id: 'kimi-acp',
    name: 'Kimi Code CLI (ACP)',
    description: 'Moonshot AI Kimi Code CLI over native ACP JSON-RPC stdio (kimi acp).',
    protocol: 'acp',
    command: 'kimi',
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Cursor Agent CLI native ACP — preset per cursor.com/docs/cli (`cursor-agent acp` with `agent` alias fallback)
  {
    id: 'cursor-acp',
    name: 'Cursor Agent (ACP)',
    description: 'Cursor Agent CLI over native ACP JSON-RPC stdio (cursor-agent acp / agent acp).',
    protocol: 'acp',
    command: 'cursor-agent',
    fallbackCommands: ['agent'],
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // GitHub Copilot CLI native ACP — preset per GitHub Copilot CLI ACP docs (`copilot --acp --stdio`)
  {
    id: 'copilot-acp',
    name: 'GitHub Copilot CLI (ACP)',
    description: 'GitHub Copilot CLI over native ACP JSON-RPC stdio (copilot --acp --stdio).',
    protocol: 'acp',
    command: 'copilot',
    args: ['--acp', '--stdio'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // OpenCode native ACP — preset per OpenCode docs (`opencode acp`)
  {
    id: 'opencode-acp',
    name: 'OpenCode (ACP)',
    description: 'OpenCode agent running in ACP mode (`opencode acp`).',
    protocol: 'acp',
    command: 'opencode',
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // AWS Kiro CLI native ACP — preset per Kiro CLI docs (`kiro-cli acp`)
  {
    id: 'kiro-acp',
    name: 'Kiro CLI (ACP)',
    description: 'AWS Kiro CLI over native ACP JSON-RPC stdio (kiro-cli acp).',
    protocol: 'acp',
    command: 'kiro-cli',
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // JetBrains Junie CLI native ACP — preset per Junie docs (`junie --acp true`)
  {
    id: 'junie-acp',
    name: 'JetBrains Junie (ACP)',
    description: 'JetBrains Junie CLI over native ACP JSON-RPC stdio (junie --acp true).',
    protocol: 'acp',
    command: 'junie',
    args: ['--acp', 'true'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Block Goose native ACP — preset per Goose docs (`goose acp`)
  {
    id: 'goose-acp',
    name: 'Block Goose (ACP)',
    description: 'Block Goose open-source agent over native ACP JSON-RPC stdio (goose acp).',
    protocol: 'acp',
    command: 'goose',
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Augment Auggie CLI native ACP — preset per Auggie docs (`auggie --acp`)
  {
    id: 'auggie-acp',
    name: 'Augment Auggie (ACP)',
    description: 'Augment Code Auggie CLI over native ACP JSON-RPC stdio (auggie --acp).',
    protocol: 'acp',
    command: 'auggie',
    args: ['--acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Mistral Vibe ACP adapter — preset per Mistral Vibe docs (`vibe-acp`)
  {
    id: 'vibe-acp',
    name: 'Mistral Vibe (ACP)',
    description: 'Mistral Vibe coding agent over native ACP JSON-RPC stdio (vibe-acp).',
    protocol: 'acp',
    command: 'vibe-acp',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Cline CLI native ACP — preset per Cline CLI docs (`cline --acp`)
  {
    id: 'cline-acp',
    name: 'Cline CLI (ACP)',
    description: 'Cline CLI over native ACP JSON-RPC stdio (cline --acp).',
    protocol: 'acp',
    command: 'cline',
    args: ['--acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Factory Droid native ACP — preset per Droid docs (`droid exec --output-format acp`)
  {
    id: 'droid-acp',
    name: 'Factory Droid (ACP)',
    description: 'Factory Droid CLI over native ACP JSON-RPC stdio (droid exec --output-format acp).',
    protocol: 'acp',
    command: 'droid',
    args: ['exec', '--output-format', 'acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Sourcegraph Amp ACP adapter — preset per Amp docs (`amp-acp`)
  {
    id: 'amp-acp',
    name: 'Sourcegraph Amp (ACP)',
    description: 'Sourcegraph Amp ACP adapter over JSON-RPC stdio (amp-acp).',
    protocol: 'acp',
    command: 'amp-acp',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Cognition Devin CLI native ACP — preset per Devin CLI docs (`devin acp`)
  {
    id: 'devin-acp',
    name: 'Devin CLI (ACP)',
    description: 'Cognition Devin CLI over native ACP JSON-RPC stdio (devin acp).',
    protocol: 'acp',
    command: 'devin',
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // OpenHands CLI native ACP — preset per OpenHands docs (`openhands acp`)
  {
    id: 'openhands-acp',
    name: 'OpenHands CLI (ACP)',
    description: 'OpenHands CLI over native ACP JSON-RPC stdio (openhands acp).',
    protocol: 'acp',
    command: 'openhands',
    args: ['acp'],
    enabled: true,
    builtin: true,
    verificationTier: 'acp-standard',
  },
  // Sourcegraph Amp headless CLI — preset per Amp docs (`amp --execute --stream-json`)
  {
    id: 'amp-cli',
    name: 'Sourcegraph Amp (CLI)',
    description: 'Sourcegraph Amp headless CLI stream-json mode (amp --execute --stream-json) with thread resume.',
    protocol: 'cli',
    command: 'amp',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'stdin',
      argsTemplate: ['--execute', '--stream-json', '{{permissionArgs}}'],
      resumeArgsTemplate: [
        'threads',
        'continue',
        '{{sessionId}}',
        '--execute',
        '--stream-json',
        '{{permissionArgs}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'claude',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': [],
        'workspace-write': [],
        'workspace-exec': [],
        'full-access': ['--dangerously-allow-all'],
      },
    },
  },
  // Aider headless CLI — preset per Aider docs (`aider --message ... --yes-always`)
  {
    id: 'aider-cli',
    name: 'Aider (CLI)',
    description: 'Aider one-shot headless CLI (aider --message --yes-always) with model and chat-mode flags.',
    protocol: 'cli',
    command: 'aider',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '--message',
        '{{prompt}}',
        '--yes-always',
        '--no-auto-commits',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'text',
      permissionArgs: {
        'read-only': ['--chat-mode', 'ask'],
        'workspace-write': [],
        'workspace-exec': [],
        'full-access': [],
      },
    },
  },
  // Continue CLI (`cn`) headless mode — preset per Continue docs (`cn -p --silent`)
  {
    id: 'continue-cli',
    name: 'Continue CLI (cn)',
    description: 'Continue CLI (cn) headless mode (cn -p --silent) with tiered tool permission flags.',
    protocol: 'cli',
    command: 'cn',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: ['-p', '{{prompt}}', '--silent', '--model', '{{model}}', '{{permissionArgs}}'],
      outputFormat: 'text',
      permissionArgs: {
        'read-only': ['--readonly'],
        'workspace-write': ['--allow', 'Write', '--allow', 'Edit'],
        'workspace-exec': ['--allow', 'Write', '--allow', 'Edit', '--allow', 'Bash'],
        'full-access': ['--auto'],
      },
    },
  },
  // Charm Crush headless CLI — preset per Crush docs (`crush run --session`)
  {
    id: 'crush-cli',
    name: 'Charm Crush (CLI)',
    description: 'Charm Crush headless CLI (crush run) with session resume and permission flags.',
    protocol: 'cli',
    command: 'crush',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: ['run', '{{permissionArgs}}', '{{prompt}}'],
      resumeArgsTemplate: ['run', '--session', '{{sessionId}}', '{{permissionArgs}}', '{{prompt}}'],
      outputFormat: 'text',
      permissionArgs: {
        'read-only': [],
        'workspace-write': ['--yolo'],
        'workspace-exec': ['--yolo'],
        'full-access': ['--sysadmin'],
      },
    },
  },
  // Trae Agent headless CLI — preset per Trae Agent docs (`trae-cli run`)
  {
    id: 'trae-cli',
    name: 'Trae Agent (CLI)',
    description: 'Trae Agent headless CLI (trae-cli run) with working directory and model selection.',
    protocol: 'cli',
    command: 'trae-cli',
    args: [],
    enabled: true,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        'run',
        '{{prompt}}',
        '--working-dir',
        '{{cwd}}',
        '--model',
        '{{model}}',
      ],
      outputFormat: 'text',
    },
  },
  // OpenCode native headless CLI — disabled fallback alongside enabled OpenCode ACP preset
  {
    id: 'opencode-cli',
    name: 'OpenCode (CLI)',
    description: 'OpenCode native headless CLI fallback (opencode run --format json), disabled by default alongside OpenCode ACP.',
    protocol: 'cli',
    command: 'opencode',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: ['run', '--format', 'json', '--model', '{{model}}', '{{prompt}}'],
      resumeArgsTemplate: [
        'run',
        '--format',
        'json',
        '--session',
        '{{sessionId}}',
        '--model',
        '{{model}}',
        '{{prompt}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'opencode',
      sessionIdField: 'sessionID',
    },
  },
  // Qwen Code headless CLI — disabled fallback alongside enabled Qwen ACP preset
  {
    id: 'qwen-cli',
    name: 'Qwen Code (CLI)',
    description: 'Qwen Code headless stream-json CLI fallback (qwen -p --output-format stream-json), disabled by default alongside Qwen ACP.',
    protocol: 'cli',
    command: 'qwen',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      resumeArgsTemplate: [
        '--resume',
        '{{sessionId}}',
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'gemini',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--approval-mode', 'plan'],
        'workspace-write': ['--approval-mode', 'auto-edit'],
        'workspace-exec': ['--approval-mode', 'auto-edit'],
        'full-access': ['--approval-mode', 'yolo'],
      },
    },
  },
  // Kimi Code CLI headless mode — disabled fallback alongside enabled Kimi ACP preset
  {
    id: 'kimi-cli',
    name: 'Kimi Code CLI (Headless)',
    description: 'Kimi Code CLI headless stream-json fallback (kimi -p --output-format stream-json), disabled by default alongside Kimi ACP.',
    protocol: 'cli',
    command: 'kimi',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      resumeArgsTemplate: [
        '--session',
        '{{sessionId}}',
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'generic',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--plan'],
        'workspace-write': ['--yolo'],
        'workspace-exec': ['--yolo'],
        'full-access': ['--auto'],
      },
    },
  },
  // Cursor Agent headless CLI — disabled fallback alongside enabled Cursor ACP preset
  {
    id: 'cursor-cli',
    name: 'Cursor Agent (CLI)',
    description: 'Cursor Agent headless stream-json CLI fallback (cursor-agent -p --output-format stream-json), disabled by default alongside Cursor ACP.',
    protocol: 'cli',
    command: 'cursor-agent',
    fallbackCommands: ['agent'],
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
        '{{prompt}}',
      ],
      resumeArgsTemplate: [
        '-p',
        '--resume',
        '{{sessionId}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
        '{{prompt}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'claude',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--mode', 'ask'],
        'workspace-write': ['--force'],
        'workspace-exec': ['--force'],
        'full-access': ['--force'],
      },
    },
  },
  // GitHub Copilot CLI headless mode — disabled fallback alongside enabled Copilot ACP preset
  {
    id: 'copilot-cli',
    name: 'GitHub Copilot CLI (Headless)',
    description: 'GitHub Copilot CLI headless mode fallback (copilot -p), disabled by default alongside Copilot ACP.',
    protocol: 'cli',
    command: 'copilot',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: ['-p', '{{prompt}}', '--model', '{{model}}', '{{permissionArgs}}'],
      outputFormat: 'text',
      permissionArgs: {
        'read-only': [],
        'workspace-write': ['--allow-all-tools'],
        'workspace-exec': ['--allow-all-tools'],
        'full-access': ['--allow-all'],
      },
    },
  },
  // CodeBuddy Code headless CLI — disabled fallback alongside enabled CodeBuddy ACP preset
  {
    id: 'codebuddy-cli',
    name: 'CodeBuddy Code (CLI)',
    description: 'CodeBuddy Code headless stream-json CLI fallback (codebuddy -p --output-format stream-json), disabled by default alongside CodeBuddy ACP.',
    protocol: 'cli',
    command: 'codebuddy',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '-p',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
        '{{prompt}}',
      ],
      resumeArgsTemplate: [
        '-p',
        '--resume',
        '{{sessionId}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
        '{{prompt}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'claude',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--permission-mode', 'plan'],
        'workspace-write': ['--permission-mode', 'acceptEdits'],
        'workspace-exec': ['--permission-mode', 'acceptEdits'],
        'full-access': ['--permission-mode', 'bypassPermissions'],
      },
    },
  },
  // Qoder CLI headless mode — disabled fallback alongside enabled Qoder CLI ACP preset
  {
    id: 'qoder-cli-headless',
    name: 'Qoder CLI (Headless)',
    description: 'Qoder CLI headless stream-json fallback (qodercli -p --output-format stream-json), disabled by default alongside Qoder CLI ACP.',
    protocol: 'cli',
    command: 'qodercli',
    fallbackCommands: ['qoderclicn'],
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: ['-p', '{{prompt}}', '--output-format', 'stream-json', '{{permissionArgs}}'],
      outputFormat: 'ndjson',
      ndjsonDialect: 'generic',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': [],
        'workspace-write': ['--yolo'],
        'workspace-exec': ['--yolo'],
        'full-access': ['--yolo'],
      },
    },
  },
  // Factory Droid headless CLI — disabled fallback alongside enabled Droid ACP preset
  {
    id: 'droid-cli',
    name: 'Factory Droid (CLI)',
    description: 'Factory Droid headless stream-json CLI fallback (droid exec --output-format stream-json), disabled by default alongside Droid ACP.',
    protocol: 'cli',
    command: 'droid',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        'exec',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
        '{{prompt}}',
      ],
      resumeArgsTemplate: [
        'exec',
        '--output-format',
        'stream-json',
        '--session-id',
        '{{sessionId}}',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
        '{{prompt}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'generic',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': [],
        'workspace-write': ['--auto', 'low'],
        'workspace-exec': ['--auto', 'medium'],
        'full-access': ['--auto', 'high'],
      },
    },
  },
  // OpenHands headless CLI — disabled fallback alongside enabled OpenHands ACP preset
  {
    id: 'openhands-cli',
    name: 'OpenHands (CLI)',
    description: 'OpenHands headless JSON CLI fallback (openhands --headless --json), disabled by default alongside OpenHands ACP.',
    protocol: 'cli',
    command: 'openhands',
    args: [],
    enabled: false,
    builtin: true,
    verificationTier: 'experimental',
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: ['--headless', '--json', '--exit-without-confirmation', '-t', '{{prompt}}'],
      outputFormat: 'ndjson',
      ndjsonDialect: 'generic',
    },
  },
];

export interface SpawnSpec {
  executable: string;
  args: string[];
  env?: Record<string, string>;
  resolvedFrom?: string;
}

export interface CommandDetectionResult {
  installed: boolean;
  resolvedExecutable?: string;
}

export interface WindowsCmdShimParseOptions {
  existsSync?: (path: string) => boolean;
  isFile?: (path: string) => boolean;
  nodeExecutable?: string;
}

export interface ParsedWindowsCmdShim {
  kind: 'executable' | 'node-script';
  executable: string;
  prefixArgs: string[];
  suffixArgs: string[];
  env?: Record<string, string>;
  scriptPath?: string;
}

export interface PrepareSpawnInvocationOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  comSpec?: string;
}

export interface PreparedSpawnInvocation {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  shell: false;
  windowsVerbatimArguments?: boolean;
}

type CmdShimPathStyle = 'win32' | 'posix';

const UNRESOLVED_BATCH_VAR_RE = /%[^%\r\n]+%/;
const IGNORED_SHIM_ENV_KEYS = new Set(['dp0', '_prog', 'pathext', 'errorlevel', '_node']);
const NODE_SCRIPT_EXT_RE = /\.(?:[cm]?js)$/i;
const NODE_FLAGS_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--conditions',
  '-C',
  '--input-type',
  '--inspect-port',
  '--title',
  '--watch-path',
  '--test-reporter',
  '--test-reporter-destination',
  '--experimental-config-file',
]);
const CMD_FALLBACK_FORBIDDEN_CHAR_RE = /[\r\n\0]/;
const CMD_FALLBACK_META_RE = /([()!%^&"`<>|])/g;

function detectCmdShimPathStyle(dir: string): CmdShimPathStyle {
  return /^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith('\\\\') || dir.includes('\\')
    ? 'win32'
    : 'posix';
}

function cmdShimDirWithTrailingSeparator(dir: string, style: CmdShimPathStyle): string {
  if (style === 'win32') {
    const normalized = path.win32.normalize(dir);
    return normalized.endsWith('\\') ? normalized : `${normalized}\\`;
  }
  const normalized = path.posix.normalize(dir.replace(/\\/g, '/'));
  return normalized.endsWith('/') ? normalized : `${normalized}/`;
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function normalizeExpandedDp0Token(expanded: string, style: CmdShimPathStyle): string {
  if (style === 'win32') {
    const eqIndex = expanded.indexOf('=');
    if (eqIndex >= 0) {
      const prefix = expanded.slice(0, eqIndex + 1);
      const value = expanded.slice(eqIndex + 1);
      if (isWindowsAbsolutePath(value)) {
        return `${prefix}${path.win32.normalize(value)}`;
      }
    }
    if (isWindowsAbsolutePath(expanded)) {
      return path.win32.normalize(expanded);
    }
    return expanded.replace(/\\{2,}/g, '\\');
  }
  const eqIndex = expanded.indexOf('=');
  if (eqIndex >= 0) {
    const prefix = expanded.slice(0, eqIndex + 1);
    const value = expanded.slice(eqIndex + 1);
    if (value.startsWith('/')) {
      return `${prefix}${path.posix.normalize(value)}`;
    }
  }
  if (expanded.startsWith('/')) {
    return path.posix.normalize(expanded);
  }
  return expanded.replace(/\/{2,}/g, '/');
}

function expandCmdShimToken(raw: string, dp0: string, style: CmdShimPathStyle): string {
  if (!/%~dp0|%dp0%/i.test(raw)) {
    return raw;
  }
  let expanded = raw.replace(/%~dp0/gi, dp0).replace(/%dp0%/gi, dp0);
  if (style === 'posix') {
    expanded = expanded.replace(/\\/g, '/');
  }
  return normalizeExpandedDp0Token(expanded, style);
}

function resolveCmdShimPath(token: string, cmdDir: string, style: CmdShimPathStyle): string {
  if (style === 'win32') {
    return path.win32.resolve(cmdDir, token);
  }
  return path.posix.resolve(cmdDir, token.replace(/\\/g, '/'));
}

function splitCmdSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if ((ch === '&' || ch === '|') && !inQuotes) {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

function stripCmdPrefixes(segment: string): string {
  let rest = segment.trim();
  for (;;) {
    const before = rest;
    rest = rest.replace(/^@\s*/, '');
    rest = rest.replace(/^call(?:\s+|$)/i, '');
    if (rest === before) {
      return rest.trim();
    }
  }
}

function tokenizeCmdShimLine(line: string): string[] | undefined {
  const tokens: string[] = [];
  let index = 0;
  while (index < line.length) {
    while (index < line.length && /\s/.test(line[index]!)) {
      index += 1;
    }
    if (index >= line.length) {
      break;
    }
    let token = '';
    let hasToken = false;
    while (index < line.length && !/\s/.test(line[index]!)) {
      if (line[index] === '"') {
        index += 1;
        while (index < line.length && line[index] !== '"') {
          token += line[index];
          index += 1;
        }
        if (index >= line.length) {
          return undefined;
        }
        index += 1;
        hasToken = true;
        continue;
      }
      token += line[index];
      index += 1;
      hasToken = true;
    }
    if (hasToken) {
      tokens.push(token);
    }
  }
  return tokens;
}

function hasUnquotedCmdRedirection(segment: string): boolean {
  let inQuotes = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (ch === '<' || ch === '>')) {
      return true;
    }
  }
  return false;
}

function updateCmdParenDepth(segment: string, depth: number): number {
  let inQuotes = false;
  let next = depth;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === '(') {
        next += 1;
      } else if (ch === ')') {
        next = Math.max(0, next - 1);
      }
    }
  }
  return next;
}

function parseCmdShimSetCommand(
  segment: string,
  dp0: string,
  style: CmdShimPathStyle,
): { key: string; value: string } | undefined {
  const trimmed = segment.trim();
  if (!/^set(?=\s|$)/i.test(trimmed)) {
    return undefined;
  }
  const rest = trimmed.slice(3).trimStart();
  if (!rest || /^\/[a-z]/i.test(rest)) {
    return undefined;
  }
  let assignment: string;
  if (rest.startsWith('"')) {
    const closing = rest.lastIndexOf('"');
    if (closing <= 0) {
      return undefined;
    }
    assignment = rest.slice(1, closing);
  } else {
    assignment = rest.trimEnd();
  }
  const eqIndex = assignment.indexOf('=');
  if (eqIndex <= 0) {
    return undefined;
  }
  const key = assignment.slice(0, eqIndex).trim();
  if (!key || /[\s"%]/.test(key)) {
    return undefined;
  }
  if (IGNORED_SHIM_ENV_KEYS.has(key.toLowerCase())) {
    return undefined;
  }
  const expandedValue = expandCmdShimToken(assignment.slice(eqIndex + 1), dp0, style);
  if (UNRESOLVED_BATCH_VAR_RE.test(expandedValue)) {
    return undefined;
  }
  return { key, value: expandedValue };
}

interface CmdShimInvocationContext {
  cmdDir: string;
  dp0: string;
  style: CmdShimPathStyle;
  nodeExecutable: string;
  fileExistsAsRegular: (filePath: string) => boolean;
}

function expandCmdShimArgs(
  rawArgs: string[],
  ctx: CmdShimInvocationContext,
): string[] | undefined {
  const expandedArgs: string[] = [];
  for (const raw of rawArgs) {
    const expanded = expandCmdShimToken(raw, ctx.dp0, ctx.style);
    if (UNRESOLVED_BATCH_VAR_RE.test(expanded)) {
      return undefined;
    }
    expandedArgs.push(expanded);
  }
  return expandedArgs;
}

function isGenericNodeShimCommand(rawExe: string): boolean {
  const trimmed = rawExe.trim();
  return /^%_prog%$/i.test(trimmed) || /^node(?:\.exe)?$/i.test(trimmed);
}

function parseNodeCmdShimInvocation(
  rawExe: string,
  expandedExe: string,
  rawArgs: string[],
  rawSuffix: string[],
  ctx: CmdShimInvocationContext,
): ParsedWindowsCmdShim | undefined {
  if (
    UNRESOLVED_BATCH_VAR_RE.test(expandedExe) &&
    !/^%_prog%$/i.test(rawExe.trim())
  ) {
    return undefined;
  }
  const expandedArgs = expandCmdShimArgs(rawArgs, ctx);
  const expandedSuffix = expandCmdShimArgs(rawSuffix, ctx);
  if (!expandedArgs || !expandedSuffix) {
    return undefined;
  }

  let scriptIndex = -1;
  let skipNext = false;
  for (let i = 0; i < expandedArgs.length; i += 1) {
    const token = expandedArgs[i]!;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token.startsWith('-')) {
      skipNext = NODE_FLAGS_WITH_VALUE.has(token);
      continue;
    }
    if (NODE_SCRIPT_EXT_RE.test(token)) {
      scriptIndex = i;
      break;
    }
    return undefined;
  }
  if (scriptIndex < 0) {
    return undefined;
  }
  const expandedScript = expandedArgs[scriptIndex]!;
  const scriptPath = resolveCmdShimPath(expandedScript, ctx.cmdDir, ctx.style);
  if (!NODE_SCRIPT_EXT_RE.test(scriptPath) || !ctx.fileExistsAsRegular(scriptPath)) {
    return undefined;
  }
  return {
    kind: 'node-script',
    executable: ctx.nodeExecutable,
    prefixArgs: [
      ...expandedArgs.slice(0, scriptIndex),
      scriptPath,
      ...expandedArgs.slice(scriptIndex + 1),
    ],
    suffixArgs: expandedSuffix,
    scriptPath,
  };
}

function parseCmdShimInvocation(
  segment: string,
  ctx: CmdShimInvocationContext,
): ParsedWindowsCmdShim | undefined {
  if (hasUnquotedCmdRedirection(segment)) {
    return undefined;
  }
  const tokens = tokenizeCmdShimLine(segment);
  if (!tokens || tokens.length === 0) {
    return undefined;
  }
  const splatIndex = tokens.indexOf('%*');
  if (splatIndex <= 0 || tokens.indexOf('%*', splatIndex + 1) !== -1) {
    return undefined;
  }
  const rawExe = tokens[0]!;
  const rawArgs = tokens.slice(1, splatIndex);
  const rawSuffix = tokens.slice(splatIndex + 1);
  const expandedExe = expandCmdShimToken(rawExe, ctx.dp0, ctx.style);

  if (isGenericNodeShimCommand(rawExe)) {
    return parseNodeCmdShimInvocation(rawExe, expandedExe, rawArgs, rawSuffix, ctx);
  }
  if (UNRESOLVED_BATCH_VAR_RE.test(expandedExe) || !/\.(?:exe|com)$/i.test(expandedExe)) {
    return undefined;
  }
  const exePath = resolveCmdShimPath(expandedExe, ctx.cmdDir, ctx.style);
  if (!/\.(?:exe|com)$/i.test(exePath) || !ctx.fileExistsAsRegular(exePath)) {
    return undefined;
  }
  const prefixArgs = expandCmdShimArgs(rawArgs, ctx);
  const suffixArgs = expandCmdShimArgs(rawSuffix, ctx);
  if (!prefixArgs || !suffixArgs) {
    return undefined;
  }
  return {
    kind: 'executable',
    executable: exePath,
    prefixArgs,
    suffixArgs,
  };
}

function defaultIsRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function parseWindowsCmdShimContent(
  content: string,
  cmdDir: string,
  options: WindowsCmdShimParseOptions = {},
): ParsedWindowsCmdShim | undefined {
  const style = detectCmdShimPathStyle(cmdDir);
  const dp0 = cmdShimDirWithTrailingSeparator(cmdDir, style);
  const checkExists = options.existsSync ?? existsSync;
  const checkIsFile =
    options.isFile ??
    (options.existsSync ? () => true : defaultIsRegularFile);
  const fileExistsAsRegular = (filePath: string): boolean =>
    checkExists(filePath) && checkIsFile(filePath);
  const ctx: CmdShimInvocationContext = {
    cmdDir,
    dp0,
    style,
    nodeExecutable: options.nodeExecutable ?? process.execPath,
    fileExistsAsRegular,
  };

  const env: Record<string, string> = {};
  let parenDepth = 0;
  for (const line of content.split(/\r\n|\n|\r/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine || /^(?:rem\b|::)/i.test(trimmedLine)) {
      continue;
    }
    for (const segment of splitCmdSegments(line)) {
      const topLevel = parenDepth === 0;
      const cleaned = stripCmdPrefixes(segment);
      if (cleaned) {
        const envAssignment = topLevel
          ? parseCmdShimSetCommand(cleaned, dp0, style)
          : undefined;
        if (envAssignment) {
          env[envAssignment.key] = envAssignment.value;
        } else if (cleaned.includes('%*')) {
          const parsed = parseCmdShimInvocation(cleaned, ctx);
          if (parsed) {
            return {
              ...parsed,
              ...(Object.keys(env).length > 0 ? { env: { ...env } } : {}),
            };
          }
        }
      }
      parenDepth = updateCmdParenDepth(segment, parenDepth);
    }
  }
  return undefined;
}

function dirnameForCmdShimPath(cmdPath: string): string {
  if (/^[A-Za-z]:[\\/]/.test(cmdPath) || cmdPath.includes('\\')) {
    return path.win32.dirname(cmdPath);
  }
  return path.dirname(cmdPath);
}

export async function resolveWindowsCmdShim(
  cmdPath: string,
): Promise<ParsedWindowsCmdShim | undefined> {
  if (!/\.(?:cmd|bat)$/i.test(cmdPath)) {
    return undefined;
  }
  try {
    const content = await readFile(cmdPath, 'utf8');
    return parseWindowsCmdShimContent(content, dirnameForCmdShimPath(cmdPath));
  } catch {
    return undefined;
  }
}

function assertCmdFallbackTokenSafe(token: string): void {
  if (CMD_FALLBACK_FORBIDDEN_CHAR_RE.test(token)) {
    throw new Error(
      'Refusing to spawn Windows .cmd/.bat fallback with raw CR/LF/NUL characters in command line.',
    );
  }
}

function quoteCmdFallbackExecutable(token: string): string {
  assertCmdFallbackTokenSafe(token);
  return `"${token}"`;
}

function quoteCmdFallbackArgument(arg: string): string {
  assertCmdFallbackTokenSafe(arg);
  // C-runtime backslash/quote escaping, then double caret-escape cmd.exe
  // metacharacters because batch files parse %* a second time.
  let quoted = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  quoted = `"${quoted}"`;
  quoted = quoted.replace(CMD_FALLBACK_META_RE, '^$1');
  return quoted.replace(CMD_FALLBACK_META_RE, '^$1');
}

function mergeEnvCaseInsensitive(
  target: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv | undefined,
): void {
  if (!source) {
    return;
  }
  for (const [key, value] of Object.entries(source)) {
    const lowerKey = key.toLowerCase();
    for (const existingKey of Object.keys(target)) {
      if (existingKey !== key && existingKey.toLowerCase() === lowerKey) {
        delete target[existingKey];
      }
    }
    target[key] = value;
  }
}

export function prepareSpawnInvocation(
  spec: SpawnSpec,
  options: PrepareSpawnInvocationOptions = {},
): PreparedSpawnInvocation {
  const platform = options.platform ?? process.platform;
  let env: NodeJS.ProcessEnv;
  if (platform === 'win32') {
    env = {};
    mergeEnvCaseInsensitive(env, process.env);
    mergeEnvCaseInsensitive(env, spec.env);
    mergeEnvCaseInsensitive(env, options.env);
  } else {
    env = {
      ...process.env,
      ...(spec.env ?? {}),
      ...(options.env ?? {}),
    };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(spec.executable)) {
    const comSpec = options.comSpec || process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    const commandLine = [
      quoteCmdFallbackExecutable(spec.executable),
      ...spec.args.map((arg) => quoteCmdFallbackArgument(arg)),
    ].join(' ');
    return {
      executable: comSpec,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      env,
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return {
    executable: spec.executable,
    args: [...spec.args],
    env,
    shell: false,
  };
}

const JS_SCRIPT_FILE_PATTERN = /\.(?:mjs|cjs|js)$/i;

async function isFileExecutable(filePath: string): Promise<boolean> {
  if (!defaultIsRegularFile(filePath)) {
    return false;
  }
  try {
    if (JS_SCRIPT_FILE_PATTERN.test(filePath)) {
      await access(
        filePath,
        process.platform === 'win32' ? fsConstants.F_OK : fsConstants.R_OK,
      );
      return true;
    }
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getCandidateExtensions(command: string): string[] {
  if (process.platform !== 'win32') {
    return [''];
  }
  if (path.extname(command)) {
    return [''];
  }
  const pathext = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  const parsed = pathext
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  const preferred = ['.EXE', '.CMD', '.BAT', '.COM'];
  return [
    ...preferred.filter((ext) => parsed.some((p) => p.toUpperCase() === ext)),
    ...parsed.filter((p) => !preferred.includes(p.toUpperCase())),
  ];
}

export async function findExecutableOnPath(command: string): Promise<string | undefined> {
  const trimmed = command.trim();
  if (!trimmed) {
    return undefined;
  }

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed);
  const extensions = getCandidateExtensions(trimmed);

  if (hasSeparator) {
    const resolved = path.resolve(trimmed);
    for (const ext of extensions) {
      const candidate =
        !ext || resolved.toLowerCase().endsWith(ext.toLowerCase()) ? resolved : `${resolved}${ext}`;
      if (existsSync(candidate) && (await isFileExecutable(candidate))) {
        return candidate;
      }
    }
    return undefined;
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(
        dir,
        ext && !trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? `${trimmed}${ext}` : trimmed,
      );
      if (existsSync(candidate) && (await isFileExecutable(candidate))) {
        return candidate;
      }
    }
  }

  return undefined;
}

/**
 * Resolve npm `.cmd` shims on Windows directly to `node <entry.js>` so child
 * processes run without cmd.exe shell framing or orphan process leaks.
 */
export async function resolveNpmCmdShim(cmdPath: string): Promise<string | undefined> {
  const parsed = await resolveWindowsCmdShim(cmdPath);
  return parsed?.kind === 'node-script' ? parsed.scriptPath : undefined;
}

async function resolveDetectedCommandExecutable(found: string): Promise<string> {
  const parsed = await resolveWindowsCmdShim(found);
  if (!parsed) {
    return found;
  }
  if (parsed.kind === 'node-script' && parsed.scriptPath) {
    return parsed.scriptPath;
  }
  return parsed.executable;
}

async function resolveFallbackExecutable(
  command: string,
  fallbackCommands?: string[],
): Promise<string | undefined> {
  const primaryLower = command.trim().toLowerCase();
  const candidates: string[] = [];
  const seen = new Set<string>([primaryLower]);

  const pushCandidate = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    candidates.push(trimmed);
  };

  for (const alias of fallbackCommands ?? []) {
    pushCandidate(alias);
  }
  if (primaryLower === 'qodercli') {
    pushCandidate('qoderclicn');
  }

  for (const candidate of candidates) {
    const resolved = await findExecutableOnPath(candidate);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

export async function detectCommand(
  command: string,
  fallbackCommands?: string[],
): Promise<CommandDetectionResult> {
  const found = await findExecutableOnPath(command);
  if (found) {
    return {
      installed: true,
      resolvedExecutable: await resolveDetectedCommandExecutable(found),
    };
  }

  if (isQoderDesktopCommand(command)) {
    const discovered = await discoverQoderDesktopRuntime();
    if (discovered) {
      return {
        installed: true,
        resolvedExecutable: discovered.runtimePath,
      };
    }
  }

  const fallback = await resolveFallbackExecutable(command, fallbackCommands);
  if (fallback) {
    return {
      installed: true,
      resolvedExecutable: await resolveDetectedCommandExecutable(fallback),
    };
  }

  return { installed: false };
}

function hasConfigDirArg(args: string[]): boolean {
  return args.some((arg) => arg === '--config-dir' || arg.startsWith('--config-dir='));
}

export async function resolveSpawnSpec(
  command: string,
  args: string[],
  fallbackCommands?: string[],
): Promise<SpawnSpec> {
  const found = await findExecutableOnPath(command);

  if (!found && isQoderDesktopCommand(command)) {
    const discovered = await discoverQoderDesktopRuntime();
    if (discovered) {
      const finalArgs = [...args];
      if (discovered.configDir && !hasConfigDirArg(finalArgs)) {
        finalArgs.push('--config-dir', discovered.configDir);
      }
      return {
        executable: process.execPath,
        args: [discovered.runtimePath, ...finalArgs],
        resolvedFrom: discovered.source,
      };
    }
  }

  const resolved = found ?? (await resolveFallbackExecutable(command, fallbackCommands));
  if (!resolved) {
    throw new Error(
      `Command not found on PATH: ${command}${
        fallbackCommands?.length ? ` (fallbacks: ${fallbackCommands.join(', ')})` : ''
      }`,
    );
  }
  const parsedShim = await resolveWindowsCmdShim(resolved);
  if (parsedShim) {
    return {
      executable: parsedShim.executable,
      args: [...parsedShim.prefixArgs, ...args, ...parsedShim.suffixArgs],
      ...(parsedShim.env ? { env: { ...parsedShim.env } } : {}),
      resolvedFrom: resolved,
    };
  }
  if (/\.(?:mjs|cjs|js)$/i.test(resolved)) {
    return {
      executable: process.execPath,
      args: [resolved, ...args],
    };
  }
  return {
    executable: resolved,
    args: [...args],
  };
}
