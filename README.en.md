# Agent Commander

English | [简体中文](./README.md) | [QQ Group](#community)

An MCP server/app distributed in six forms — the **Antigravity full plugin**, the **Qoder / Qoder CN plugin**, the **Claude Code plugin**, the **OpenAI Codex plugin**, the **OpenCode plugin**, and the **Agy Powertools companion adapter**. It orchestrates external coding agents (DeepSeek Harness / DSH, Qoder Desktop, Qoder CLI, Claude Code, Codex, Gemini CLI, CodeBuddy, Qwen Code, Kimi CLI, Cursor Agent, GitHub Copilot CLI, OpenCode, Kiro, Junie, Goose, Auggie, Mistral Vibe, Cline, Factory Droid, Amp, Devin, OpenHands, Aider, Continue, Crush, Trae Agent, and more — 43 built-in presets including ACP, CLI, and an internal host subagent) from the host agent as commander, with tiered permissions, Git worktree isolation, multi-node workflow orchestration, and a unified control panel. On hosts without inline MCP App support (Claude Code, Codex, OpenCode), `open_commander_panel` automatically falls back to a token-protected **Localhost Web Control Panel** and returns its `panelUrl`.

> **Recommended: install the full plugin for the best experience.** If you use [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools), the companion adapter (`agy-powertools-mods-agent-commander`) works standalone, but installing the **full Agent Commander plugin** (alone or side-by-side) unlocks the complete visual control panel, per-agent default model/reasoning and quota management, Git Worktree diff review and merge, interactive high-risk approvals, multi-task workflows, and the `antigravity-subagent` internal host subagent (Orchestrator mode).

## Community

Welcome to join the Agent Commander QQ Group (Group ID: `172400725`) for usage tips, plugin setup, and feedback:

<img src="./docs/assets/qq-group-qrcode.jpg" alt="Agent Commander QQ Group QR Code (Group ID: 172400725)" width="220" />

## 30-Second Version Selection Guide

| Distribution | What's included | Rules & loading | Best for |
| --- | --- | --- | --- |
| **Antigravity full edition** (`plugin/`) | Full MCP Server + single-file Commander panel (`dist/ui/commander.html`) + Worktree / Workflow / Quota / Usage management | Slim always-loaded `AGENTS.md` (~15–25 lines) + on-demand `SKILL.md` | Antigravity IDE / App users who want full multi-agent orchestration |
| **Qoder / Qoder CN plugin** (`qoder-plugin/`) | Full MCP Server + Commander panel + on-demand `SKILL.md` and `/commander` slash command | **Zero always-loaded `AGENTS.md`** | Qoder Desktop / Qoder CN users |
| **Claude Code plugin** (`claude-plugin/`) | Full MCP Server + Localhost Web Control Panel fallback + on-demand `SKILL.md` and `/commander` command | **Zero always-loaded `CLAUDE.md` rules** | Claude Code users who want Web Control Panel fallback and multi-agent orchestration |
| **OpenAI Codex plugin** (`codex-plugin/`) | Full MCP Server + Localhost Web Control Panel fallback + on-demand `SKILL.md` + safe `config.toml` merge | **Zero always-loaded rules files** | OpenAI Codex users |
| **OpenCode plugin** (`opencode-plugin/`) | Full MCP Server + Localhost Web Control Panel fallback + on-demand `SKILL.md` and `/commander` command + JSON/JSONC config merge (v2 and `--legacy-schema`) | **Zero always-loaded rules files** | OpenCode users |
| **Agy Powertools companion** (`powertools-mod/`) | Lightweight Subagent Adapter (`dist/adapter.mjs`) + Companion Quota Protocol v1 + shared `usage-ledger.jsonl` sync with the full edition | **Zero rule injection**: no `AGENTS.md`, no `SKILL.md`, no `mcp_config.json` | Agy Powertools users who only need subagent routing and unified quota/usage pills without MCP tool or rule overhead |

> **Installation entry points**: Antigravity full edition: [Option 1: Install via Antigravity Agent (Recommended)](#option-1-install-via-antigravity-agent-recommended) and [Option 2: Manual Installation from Source](#option-2-manual-installation-from-source); Qoder / Qoder CN hosts: [Install as a Qoder / Qoder CN Plugin](#install-as-a-qoder--qoder-cn-plugin); Claude Code hosts: [Install as a Claude Code Plugin](#install-as-a-claude-code-plugin); Codex hosts: [Install as an OpenAI Codex Plugin](#install-as-an-openai-codex-plugin); OpenCode hosts: [Install as an OpenCode Plugin](#install-as-an-opencode-plugin); Agy Powertools users: [Install as an Agy Powertools Companion Mod](#install-as-an-agy-powertools-companion-mod).
>
> **Package notes**: `npm run build:release` builds all six platform packages and writes `agent-commander-antigravity-<version>.zip`, `agent-commander-qoder-<version>.zip`, `agent-commander-claude-code-<version>.zip`, `agent-commander-codex-<version>.zip`, `agent-commander-opencode-<version>.zip`, and `agy-powertools-mods-agent-commander-<version>.zip` under `dist/`. Every `.zip` has a matching `.zip.sha256` checksum file (`<hex>  <basename>` format; an integrity checksum only, not the plugin package), and `dist/release-manifest.json` lists every artifact, size, and SHA-256 digest. Antigravity can still be installed from source with `npm run install:plugin`. GitHub's `Source code (zip)` / `Source code (tar.gz)` snapshots omit the compiled `dist/` and are not needed for normal installation.

## Key Features

- **ACP & CLI Adapters**: Persistent Agent Client Protocol (ACP) JSON-RPC stdio sessions (with `session/resume` and `session/load` fallback) plus multi-dialect NDJSON (`dsh`, `claude`, `codex`, `gemini`, `opencode`, `generic`) headless CLI execution with tier-mapped CLI permission flags and `fallbackCommands` alias resolution.
- **Internal Host Subagents (Orchestrator Mode)**: Built-in `antigravity-subagent` preset (protocol `host`) routes tasks back to the Commander host's own built-in subagents via `invoke_subagent`. `dispatch_task({ agentId: "antigravity-subagent", ... })` and workflow nodes with that `agentId` return a `HOST HANDOFF REQUIRED` block (suggested `TypeName`/`Model`/`cwd` + exact prompt); the Commander executes it and reports the real final report via `complete_host_task`. **Advantage over the official Orchestrator mode**: each subtask runs in a **fresh, isolated subagent session**, so it **does not break or invalidate the main session's prompt cache**; the main session stays focused on planning, dispatch, and review without context pollution or repeated cache rebuilds, while naturally supporting parallel multi-subtask handoffs. Worktree isolation, diff review, merge, retries, workflows, and pending-handoff waits work identically to external agents, and host tasks consume no external token quota. Supported Antigravity host models: `Gemini Neon`, `Gemini Carbon`, `Gemini Helium`, `Gemini Hydrogen` with `Low`–`XHigh` reasoning effort mapping (`Gemini Carbon` caps at `High`), plus `Orchestrator (Neon)`, `Orchestrator (Carbon)`, and `inherit` (follow the main session model).
- **Antigravity CLI Presets (`agy`)**: `antigravity-acp` (`agy acp` over native ACP JSON-RPC stdio) and `antigravity-cli` (headless `agy -p` with `--model`, `--effort`, `--mode` / `--dangerously-skip-permissions` permission mapping, disabled by default). Both require a one-time interactive sign-in by running `agy` in a terminal first.
- **43 built-in agent presets, grouped by real-runtime verification**: 5 verified (`verified`), 20 standard ACP adapters (`acp-standard`), and 18 unverified/Community (`experimental`) presets covering the internal host subagent, ACP, standalone headless CLI, and headless CLI fallbacks; see [Preset Verification Tiers](#preset-verification-tiers).
- **Tiered Permission & Approval Policy**: Supports `read-only`, `workspace-write`, and `full-access` modes. Out-of-bounds writes or high-risk shell commands pause with `waiting_approval` for explicit `allow` or `deny` confirmation; pending approvals can be resolved individually or in batches by `approvalIds` or `workflowId`.
- **Upstream Rate-Limit Cooldown & Additional-Directory Parity**: On transient upstream limits (`429` / `tpm_limited` / `resource_exhausted`), failed tasks expose `rateLimitKind: "transient_rate_limit"` and the agent enters an `rpm_backoff` cooldown so queued tasks and workflow retries wait automatically (resuming the same `sessionId` reuses the warm prompt cache); hard quotas (`hard_quota_exhausted`) map to `hard_quota_blocked` for immediate failover. `additionalDirectories` now has full shell/exec and file boundary parity (`cd`, redirects, recursive delete) while still protecting allowed roots themselves and sensitive targets such as `.git` and `.env`.
- **Git Worktree Isolation & Diff Workflow**: Automatically creates per-task Git worktrees for write-capable tasks with configurable dirty policies (`dirtyPolicy`: `ask` / `snapshot-dirty` / `head` / `fail`), asset hydration (`copyFiles`, `symlinkDirs`, `setupCommands`), custom base refs/branches, and cross-task worktree reuse (`reuseFromTaskId`); supports parallel fan-out (`waitMs: 0`) with batch waiting (`wait_task({ taskIds, waitMode: "any" | "all" })`), unified diff inspection (`inspect_task_diff`), same-session rework (`sessionId`), multi-strategy integration (`merge_task`: `apply` / `merge_commit` / `squash` / `keep_branch`, selective `files`, `commitMessage`, `keepBranch`, `keepWorktree`), lifecycle governance (`manage_worktree`: `list` / `preflight` / `sync` / `prune`), and clean rollback (`discard_task`). `dispatch_task` also accepts optional `priority`, `timeoutMs`, and `worktreeOptions`.
- **Multi-Task Workflow Orchestration**: Switch via `toolProfile` between the default compact profile (`compact`, 10 core model-visible tools) and the full profile (`full`, all 17 legacy model-visible tools: 12 existing single-task tools + `complete_host_task` + 4 workflow tools, 100% backward compatible) — see [MCP Tools](#mcp-tools):
  - `dispatch_workflow` — dynamic DAGs (`nodes` with `dependsOn`) or high-level patterns (`pattern`: `dag` / `maker_checker` / `best_of_n` / `map_reduce`). Supports per-node `workspaceMode` (`isolated` / `inherit` / `integrate` / `none`), dependency prompt templates (`{{deps.<nodeId>.output}}`, `{{deps.<nodeId>.diffStat}}`, `{{deps.<nodeId>.changedFiles}}`, `{{deps.<nodeId>.diff}}`, `{{item.*}}`), `onNodeError` (`continue_independent` / `fail_fast` / `pause_for_commander`), workflow `budget` (`maxTotalTokens`, `maxTotalCost`, `maxDurationMs`, `onExceed`: `pause` / `warn`), and per-node `timeoutMs`, `maxRetries`, `fallbackChain`, `priority`, plus human gate nodes.
  - `wait_workflow` — event-driven waiting (`mode`: `any_event` / `all_done`, `waitMs`) that yields immediately on pending approvals, gate pauses, budget pauses, failures, or completion.
  - `manage_workflow` — unified runtime control (`action`: `status`, `add_nodes`, `approve_gate`, `retry_node`, `resume`, `pause`, `cancel`, `select_winner`, `spawn_conflict_resolver`, `prune_worktrees`).
  - `merge_workflow` — cross-branch conflict matrix pre-check (`dryRun: true`) and atomic staging merge (`dryRun: false`, `strategy`: `apply` / `merge_commit`, optional `verifyCommand`), keeping the main workspace untouched on conflict or test failure.
- **Scheduling, Resilience & Breakpoint Recovery**: Global + per-agent dual concurrency pools (`maxConcurrentTasks`, `perAgentMaxConcurrency`), a priority queue (rework and conflict-resolution nodes run at high priority), and rolling-window RPM soft backoff queuing. Failed workflow nodes retry in a clean worktree and then follow ordered `fallbackChain`s, auto-failing over on timeout, crash, or hard quota block — never on user-denied approval or explicit cancel. `workflows.json` preserves completed nodes and worktrees across server restarts, pausing interrupted workflows for `manage_workflow({ workflowId, action: "resume" })`, and `manage_workflow({ action: "prune_worktrees" })` garbage-collects orphan worktrees.
- **Split Task Persistence**: Task state is split into a `tasks-index.json` index, per-task `tasks/<taskId>.json` files, and a rolling archive, all written atomically; legacy `tasks.json` migrates automatically and losslessly.
- **Unified MCP App Control Panel & Localhost Web fallback**: Bundles into a single self-contained HTML UI (`dist/ui/commander.html`) launched via `open_commander_panel` to toggle commander mode, switch permission tiers, configure agents, and approve or merge tasks visually. Highlights include the scheduling pool bar, batch approval actions, Workflow cards with lightweight SVG DAG topology, Best-of-N Arena comparison and winner merge, conflict matrix pre-check and atomic merge, orphan worktree cleanup, and concurrency, fallback chain, and MCP tool profile configuration in the Agents tab. On Claude Code, Codex, and OpenCode hosts, the panel automatically runs as a token-protected **Localhost Web Control Panel** (`http://127.0.0.1:<port>/?token=...`) returned in `open_commander_panel`'s `structuredContent.panelUrl`.
- **Lean Tool Profile & Response Budgeting**: `toolProfile` defaults to `compact` (10 core model-visible tools), while `full` keeps all 17 legacy tools; `list_agents` returns only locally installed and enabled agents plus `unavailableCount`, and oversized `wait_task` / diff outputs truncate gracefully with `diffStat` and a Commander panel pointer.

## Preset Verification Tiers

All 43 built-in agent presets are grouped into three tiers by real-runtime verification coverage. Tiers describe verification coverage only; preset IDs and invocation stay unchanged.

> **Panel behavior**: In the Commander panel's **Agents** tab, `experimental` presets are collapsed by default under **未实机验证 / Community** (Unverified / Community); reveal them with one click or search by preset ID.

### Tier 1 · `verified` (Verified on real runtimes, 5)

Verified end-to-end on a real local runtime:

- `antigravity-subagent` — Runs tasks with Antigravity's built-in subagents (`invoke_subagent`: `self` / `research` / `browser`), Orchestrator-style (`complete_host_task`). Host models: `Gemini Neon` / `Gemini Carbon` / `Gemini Helium` / `Gemini Hydrogen` (`Low`–`XHigh` reasoning effort mapping; `Gemini Carbon` up to `High`), `Orchestrator (Neon)` / `Orchestrator (Carbon)`, and `inherit`.
- `dsh` — DeepSeek Harness over persistent ACP (`dsh --profile acp`, default)
- `dsh-headless` — DeepSeek Harness one-shot CLI fallback (`--profile headless --json`, disabled by default)
- `qoder-desktop` — Qoder Desktop / Qoder CN Desktop bundled ACP runtime (`--acp`)
- `qoder-cli` — Qoder CLI / Qoder CN CLI (`qodercli --acp`, fallback `qoderclicn --acp`)

### Tier 2 · `acp-standard` (Standard ACP protocol adapters, 20)

Generic adapters built to the standard ACP protocol; covered by mock-subprocess and protocol unit tests, but not individually verified on real local runtimes — community hardware feedback welcome:

- `claude-acp` — Claude Code ACP (`claude-code-acp`, fallback alias `claude-agent-acp`)
- `codex-acp` — OpenAI Codex ACP (`codex-acp`)
- `gemini-acp` — Google Gemini CLI native ACP (`gemini --acp`; legacy `--experimental-acp`)
- `antigravity-acp` — Antigravity CLI native ACP (`agy acp`; one-time interactive `agy` sign-in required)
- `codebuddy-acp` — Tencent CodeBuddy Code native ACP (`codebuddy --acp`)
- `qwen-acp` — Alibaba Qwen Code native ACP (`qwen --acp`; legacy `--experimental-acp`)
- `kimi-acp` — Moonshot AI Kimi Code CLI native ACP (`kimi acp`)
- `cursor-acp` — Cursor Agent CLI native ACP (`cursor-agent acp`, fallback `agent acp`)
- `copilot-acp` — GitHub Copilot CLI native ACP (`copilot --acp --stdio`)
- `opencode-acp` — OpenCode ACP (`opencode acp`)
- `kiro-acp` — AWS Kiro CLI native ACP (`kiro-cli acp`)
- `junie-acp` — JetBrains Junie CLI native ACP (`junie --acp true`)
- `goose-acp` — Block Goose native ACP (`goose acp`)
- `auggie-acp` — Augment Auggie CLI native ACP (`auggie --acp`)
- `vibe-acp` — Mistral Vibe ACP adapter (`vibe-acp`)
- `cline-acp` — Cline CLI native ACP (`cline --acp`)
- `droid-acp` — Factory Droid native ACP (`droid exec --output-format acp`)
- `amp-acp` — Sourcegraph Amp ACP adapter (`amp-acp`)
- `devin-acp` — Cognition Devin CLI native ACP (`devin acp`)
- `openhands-acp` — OpenHands CLI native ACP (`openhands acp`)

### Tier 3 · `experimental` (Unverified / Community, 18)

Community presets not individually verified on real local runtimes; specific CLI versions, flags, or sign-in flows may need adjustment.

#### Standalone headless CLI presets (8)

- `claude-cli` — Claude Code native headless CLI (`claude -p --output-format stream-json --verbose`, `--resume`, `--permission-mode`)
- `codex-cli` — OpenAI Codex native headless CLI (`codex --ask-for-approval never --sandbox ... exec --json`, `exec resume`)
- `gemini-cli` — Google Gemini CLI headless `stream-json` (`gemini -p --output-format stream-json`, `--resume`, `--approval-mode`)
- `amp-cli` — Sourcegraph Amp headless CLI (`amp --execute --stream-json`, `threads continue` resume)
- `aider-cli` — Aider one-shot headless CLI (`aider --message --yes-always --no-auto-commits`)
- `continue-cli` — Continue CLI `cn` headless mode (`cn -p --silent`)
- `crush-cli` — Charm Crush headless CLI (`crush run --session`)
- `trae-cli` — Trae Agent headless CLI (`trae-cli run`)

#### Headless CLI fallback presets (10, disabled by default alongside their enabled ACP counterparts)

- `antigravity-cli` — Antigravity CLI headless mode (`agy -p --model --effort --mode`, permission flags; one-time interactive `agy` sign-in required)
- `opencode-cli` — OpenCode headless CLI fallback (`opencode run --format json`, OpenCode NDJSON dialect)
- `qwen-cli` — Qwen Code headless `stream-json` fallback (`qwen -p --output-format stream-json`)
- `kimi-cli` — Kimi Code CLI headless `stream-json` fallback (`kimi -p --output-format stream-json`)
- `cursor-cli` — Cursor Agent headless `stream-json` fallback (`cursor-agent -p --output-format stream-json`)
- `copilot-cli` — GitHub Copilot CLI headless fallback (`copilot -p`)
- `codebuddy-cli` — CodeBuddy Code headless `stream-json` fallback (`codebuddy -p --output-format stream-json`)
- `qoder-cli-headless` — Qoder CLI headless `stream-json` fallback (`qodercli -p --output-format stream-json`)
- `droid-cli` — Factory Droid headless `stream-json` fallback (`droid exec --output-format stream-json`)
- `openhands-cli` — OpenHands headless JSON fallback (`openhands --headless --json`)

You can also register and edit custom ACP / CLI agents in the control panel.

## Local Model Governance

Local model governance curates local model lists and blocks specific models without editing agent definitions or clearing the probe cache:

- **Configuration sources**: global `settings.modelGovernance` and per-agent `agent.modelGovernance` in `config.json`, plus an optional read-only `<dataDir>/model-governance.json` (`<dataDir>` is the Agent Commander data directory, e.g. `~/.gemini/antigravity/plugin_data/agent-commander/`). The external file is loaded and merged read-only with **zero network requests and zero disk writes**, making it safe for external scripts; rules take effect immediately **without clearing `probe-cache.json`** (the probe cache keeps raw model lists and governance is applied at read time).
- **Rule fields**: `hiddenModels` (hidden from default lists but still runnable when explicitly requested), `blockedModels` (hidden and rejected with `model-blocked`), `pinnedModels` (pinned to the top in order), `modelTiers` (`model=tier`, e.g. `claude-opus-4-6=high`), and `modelNotes` (`model=note`, e.g. `claude-opus-4-6=AA:44 性价比主力`), with `*` / `?` wildcards and per-agent `agents` rules keyed by agent ID.
- **Control Panel UI**: Configure global rules in the **Global Model Governance（全局模型治理）** card in the Agents tab (saving preserves existing `modelGovernance.agents` entries in `config.json`), and per-agent rules in the collapsible **Model Governance（模型治理）** section of each agent edit form. Model pickers show `★`, `[tier]`, and notes; agent cards show `已隐藏 N` / `已拉黑 M` badges.
- **MCP access**: `list_agents({ includeHiddenModels: true })` returns hidden and blocked models with `hidden` / `blocked` flags; by default `list_agents` returns only visible models.

Example `<dataDir>/model-governance.json`:

```json
{
  "hiddenModels": ["*-paid", "claude-opus-4-6"],
  "blockedModels": ["*-preview"],
  "pinnedModels": ["claude-opus-4-6", "deepseek-reasoner"],
  "modelTiers": { "claude-opus-4-6": "high", "deepseek-reasoner": "balanced" },
  "modelNotes": { "claude-opus-4-6": "AA:44 性价比主力" },
  "agents": {
    "claude-acp": { "hiddenModels": ["claude-opus-4-6"] }
  }
}
```

## Installation

Choose a distribution from the [30-Second Version Selection Guide](#30-second-version-selection-guide) above, then follow the matching section below.

### Prerequisites

- **Node.js 22+** and **npm**
- **Git** (required for automatic worktree isolation, diff inspection, and merge workflows)
- **Antigravity**, **Qoder / Qoder CN**, **Claude Code**, **OpenAI Codex**, and/or **OpenCode** (pick the host matching your chosen distribution)
- At least one external coding agent available on `PATH` (for example `dsh`, `qodercli`, `claude`, `codex`, `gemini`, `codebuddy`, `qwen`, `kimi`, `cursor-agent` / `agent`, `copilot`, `opencode`, `kiro-cli`, `junie`, `goose`, `auggie`, `vibe-acp`, `cline`, `droid`, `amp`, `devin`, `openhands`, `aider`, `cn`, `crush`, or `trae-cli`)

### Option 1: Install via Antigravity Agent (Recommended)

Paste the following prompt directly into Antigravity chat (or any coding agent with terminal access) to automate downloading, building, and installing the plugin:

```text
Please install the Antigravity plugin "Agent Commander" from https://github.com/buguoshixc/agent-commander.git by following these steps:
1. Check that `git`, `node` (v22+), and `npm` are available on PATH. If anything is missing, stop and tell me what needs to be installed.
2. Clone https://github.com/buguoshixc/agent-commander.git into a temporary directory, run `npm install`, and run `npm run install:plugin` to build and install the self-contained plugin into `~/.gemini/config/plugins/agent-commander` without touching any persistent plugin data.
3. Verify that `plugin.json`, `mcp_config.json`, `dist/server/index.mjs`, and `dist/ui/commander.html` exist under `~/.gemini/config/plugins/agent-commander`, then remove the temporary clone directory.
4. Detect which external coding agents (`dsh`, `claude-code-acp`, `codex-acp`, `opencode`, `gemini`) are available on PATH and report them to me.
5. Do not hand-edit `~/.gemini/config/config.json`; guide me to enable Agent Commander on Antigravity's Customizations / Plugins page (or via `/plugin`).
```

> The installed directory (`~/.gemini/config/plugins/agent-commander`) is completely self-contained (bundled Node MCP server + single-file HTML UI), so keeping the cloned source repository afterward is optional.

### Option 2: Manual Installation from Source

```bash
git clone https://github.com/buguoshixc/agent-commander.git
cd agent-commander
npm install
npm run install:plugin
```

`npm run install:plugin` builds the server bundle (`dist/server/index.mjs`) and the single-file UI (`dist/ui/commander.html`) via `scripts/build.mjs`, then copies the plugin files into `~/.gemini/config/plugins/agent-commander` via `scripts/install-plugin.mjs`. Persistent settings, task state, and workflow state are stored separately under `~/.gemini/config/plugin-data/agent-commander` (or `${PLUGIN_DATA}` when launched by Antigravity); tasks are persisted as split files (`tasks-index.json` index, `tasks/<taskId>.json` details, and a rolling archive) with atomic writes, and legacy `tasks.json` migrates automatically and losslessly. Existing data is preserved across rebuilds and reinstalls.

### Enable in Antigravity

1. Open Antigravity's **Customizations / Plugins** page (or run `/plugin` in chat).
2. Locate **Agent Commander** (`agent-commander`) and ensure it is enabled. Plugin activation takes effect live without restarting.

### Install as a Qoder / Qoder CN Plugin

The repository ships a native Qoder plugin package in `qoder-plugin/` — manifest at `.qoder-plugin/plugin.json`, bundled MCP server declared in `.mcp.json` (`${QODER_PLUGIN_ROOT}/dist/server/index.mjs --host=qoder`), a `commander` skill, and a `/commander` command.

**Prebuilt Release ZIP (zero `npm install`)**: Download `agent-commander-qoder-<version>.zip` from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) (flat root with `.qoder-plugin/plugin.json`, `.mcp.json`, `dist/server/index.mjs`, and `dist/ui/commander.html`), unzip it, and run:

```bash
qoder plugins install <unzipped-dir>
# Qoder CN:
qoderclicn plugins install <unzipped-dir>
```

> This archive is only for installing Agent Commander **into Qoder / Qoder CN as the host IDE**. If you are calling Qoder from Antigravity as an external worker, you do not need this ZIP. The source-build commands below remain available for development or customized installs.

```bash
npm install
npm run install:qoder      # build + package + install (auto-detects the Qoder config dir)
npm run install:qoder:cn   # Qoder CN -> ~/.qoder-cn
npm run install:qoder:global
```

To only produce the package and archive, run `npm run build && npm run build:qoder`, which writes `dist/qoder-plugin/` and `dist/agent-commander-qoder-<version>.zip`.

The installer copies the package into `<config>/plugins/cache/local/agent-commander/<version>/`, registers `agent-commander@local` in `<config>/plugins/installed_plugins_v2.json` (keeping `version: 2` and every existing plugin), and sets `enabledPlugins["agent-commander@local"] = true` in `<config>/settings.json` (keeping every other key). It never writes `<config>/plugins/data/`, so task and config state survives upgrades.

```bash
node scripts/install-qoder-plugin.mjs --edition cn|global
node scripts/install-qoder-plugin.mjs --config-dir "/path/to/.qoder"
node scripts/install-qoder-plugin.mjs --dry-run
```

Config-directory precedence: `--config-dir` → `--edition cn` (`QODERCN_CONFIG_DIR` or `~/.qoder-cn`) / `--edition global` (`QODER_CONFIG_DIR` or `~/.qoder`) → auto-detect (`QODER_CONFIG_DIR` → `QODERCN_CONFIG_DIR` → `~/.qoder-cn` when it exists → `~/.qoder`).

Alternatively let the Qoder CLI install the built directory, or an unzipped release archive whose root contains `.qoder-plugin/plugin.json`:

```bash
npm run build && npm run build:qoder
qoder plugins install ./dist/qoder-plugin
# Qoder CN CLI:
qoderclicn plugins install ./dist/qoder-plugin
```

Subsequently run `/plugins reload` in the Qoder CLI (or start a new session / restart Qoder) and use `/commander`, or open the panel from **More → Agent Commander** (left sidebar) or **+ → Apps → Agent Commander** (session right sidebar). See [`qoder-plugin/README.md`](./qoder-plugin/README.md) for the Chinese-first guide.

### Install as a Claude Code Plugin

The repository ships a native Claude Code plugin package in `claude-plugin/`: manifest at `.claude-plugin/plugin.json`, bundled MCP server declared in `.mcp.json` (`${CLAUDE_PLUGIN_ROOT}/dist/server/index.mjs --host=claude`), an on-demand `agent-commander` skill, and a `/commander` command — with **zero always-loaded `CLAUDE.md` bloat**.

**Option 1: Load the unzipped directory directly (no global install)** — download `agent-commander-claude-code-<version>.zip` from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest), unzip it, and run:

```bash
claude --plugin-dir <unzipped-dir>
```

The ZIP root is the plugin root (`.claude-plugin/plugin.json`, `.mcp.json`, `skills/`, `commands/`, `scripts/install.mjs`, `dist/server/index.mjs`, and `dist/ui/commander.html`), so no `npm install` is required.

**Option 2: User-scope install (zero-dependency script inside the Release ZIP)**:

```bash
node scripts/install.mjs
node scripts/install.mjs --config-dir "/path/to/.claude" --claude-json "/path/to/.claude.json"
node scripts/install.mjs --dry-run     # print planned paths/JSON changes, write nothing
node scripts/install.mjs --uninstall   # remove MCP entry, plugin, skill, and command
node scripts/install.mjs --help
```

By default it copies the self-contained plugin into `<configDir>/plugins/agent-commander/`, installs `<configDir>/skills/agent-commander/SKILL.md` and `<configDir>/commands/commander.md`, and safely upserts `mcpServers.commander` in `~/.claude.json` (preserving every existing key and other MCP server). `<configDir>/plugins/data/` is never touched. The installer also prints a hint that you can run `claude --plugin-dir <unzipped-dir>` directly without a global install.

**Option 3: Project-scoped install**:

```bash
node scripts/install.mjs --project <project-dir>
node scripts/install.mjs --project <project-dir> --uninstall
```

This writes `<project>/.mcp.json` (merging `mcpServers.commander`), `<project>/.claude/skills/agent-commander/SKILL.md`, and `<project>/.claude/commands/commander.md`, and copies the runtime to `<project>/.claude/plugins/agent-commander/`.

Build and install from source:

```bash
npm install
npm run build:claude     # builds dist/claude-plugin/ and dist/agent-commander-claude-code-<version>.zip(.sha256)
npm run install:claude   # builds and invokes dist/claude-plugin/scripts/install.mjs
```

Use `/commander` or ask Claude Code directly to delegate work. Since Claude Code cannot render the embedded MCP App inline, `open_commander_panel` starts the **Localhost Web Control Panel** and returns its URL in `structuredContent.panelUrl` (`http://127.0.0.1:<port>/?token=...`) while attempting to open the default browser (disable with `AGENT_COMMANDER_NO_OPEN_BROWSER=1`). Paste the returned URL into a browser to use the full panel. The token is a local secret bound to `127.0.0.1` — never share it. See [`claude-plugin/README.md`](./claude-plugin/README.md) for the Chinese-first guide.

### Install as an OpenAI Codex Plugin

The repository ships a native Codex plugin package in `codex-plugin/`: manifest at `.codex-plugin/plugin.json`, bundled MCP server declared in `.mcp.json` (`${CODEX_PLUGIN_ROOT}/dist/server/index.mjs --host=codex`), and an on-demand `agent-commander` skill — with **zero always-loaded rules files**.

**Release ZIP install (zero-dependency script)** — download `agent-commander-codex-<version>.zip` from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest), unzip it, and run:

```bash
node scripts/install.mjs
node scripts/install.mjs --codex-home "/path/to/.codex"
node scripts/install.mjs --dry-run     # print planned paths/TOML block, write nothing
node scripts/install.mjs --uninstall   # remove commander TOML sections, plugin, and skill
node scripts/install.mjs --help
```

`<codexHome>` defaults to `CODEX_HOME` or `~/.codex`. The script copies the self-contained plugin into `<codexHome>/plugins/agent-commander/`, installs `<codexHome>/skills/agent-commander/SKILL.md`, and upserts `[mcp_servers.commander]` and `[mcp_servers.commander.env]` in `<codexHome>/config.toml`:

```toml
[mcp_servers.commander]
command = "node"
args = ["<CODEX_HOME>/plugins/agent-commander/dist/server/index.mjs", "--host=codex"]
startup_timeout_sec = 30
tool_timeout_sec = 180

[mcp_servers.commander.env]
NODE_USE_ENV_PROXY = "0"
```

It **preserves all existing TOML comments, top-level keys, and other `[sections]` intact**, uses forward slashes (`/`) in the TOML JS path to avoid Windows escaping issues, and never touches `<codexHome>/plugins/data/`.

You can also register the same MCP server manually with `codex mcp add`:

```bash
codex mcp add commander \
  --env NODE_USE_ENV_PROXY=0 \
  -- node /abs/path/to/agent-commander/dist/server/index.mjs --host=codex
```

Build and install from source:

```bash
npm install
npm run build:codex     # builds dist/codex-plugin/ and dist/agent-commander-codex-<version>.zip(.sha256)
npm run install:codex   # builds and invokes dist/codex-plugin/scripts/install.mjs
```

In Codex, `open_commander_panel` starts the **Localhost Web Control Panel** and returns a token-protected URL in `structuredContent.panelUrl` (`hostPlatform: "codex"`) while attempting to open the default browser; paste `panelUrl` into a browser if it does not open automatically. Never share the local token. See [`codex-plugin/README.md`](./codex-plugin/README.md) for the Chinese-first guide.

### Install as an OpenCode Plugin

The repository ships a native OpenCode plugin package in `opencode-plugin/`: metadata in `opencode-plugin.json`, a reference config snippet in `opencode.mcp.json` (strictly conforming to `https://opencode.ai/config.json` v2 schema under `mcp.servers.commander`), plus a skill and `/commander` command — with **zero always-loaded rules files**.

**Release ZIP install (zero-dependency script)** — download `agent-commander-opencode-<version>.zip` from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest), unzip it, and run:

```bash
node scripts/install.mjs
node scripts/install.mjs --config-dir "/path/to/opencode"
node scripts/install.mjs --project <project-dir>
node scripts/install.mjs --legacy-schema   # older OpenCode v1: flat mcp.commander, enabled: true, timeout: 180000
node scripts/install.mjs --dry-run         # print planned paths/JSON changes, write nothing
node scripts/install.mjs --uninstall       # remove config entry and installed files
node scripts/install.mjs --help
```

Config-dir precedence: `--config-dir` → `OPENCODE_CONFIG_DIR` → `$XDG_CONFIG_HOME/opencode` → `~/.config/opencode`. By default the script copies the self-contained plugin into `<configDir>/plugins/agent-commander/`, installs `<configDir>/skills/agent-commander/SKILL.md` and `<configDir>/commands/commander.md`, safely parses existing `<configDir>/opencode.json` (handling `//` and `/* */` comments outside strings plus trailing commas), merges the OpenCode v2 `mcp.servers.commander` entry (`disabled: false`, `timeout: { startup: 30000, execution: 180000 }`), preserves every other key, and writes atomically. `<configDir>/plugin-data/` is never touched.

`--project <project-dir>` writes `<project>/opencode.json`, `<project>/.opencode/skills/agent-commander/SKILL.md`, and `<project>/.opencode/commands/commander.md`, and copies the runtime to `<project>/.opencode/plugins/agent-commander/`. `--uninstall` removes the `commander` entry from `opencode.json` and deletes installed files while preserving other keys.

Build and install from source:

```bash
npm install
npm run build:opencode    # builds dist/opencode-plugin/ and dist/agent-commander-opencode-<version>.zip(.sha256)
npm run install:opencode  # builds and invokes dist/opencode-plugin/scripts/install.mjs
```

In OpenCode, `open_commander_panel` starts the **Localhost Web Control Panel** and returns a token-protected URL in `structuredContent.panelUrl` (`hostPlatform: "opencode"`); paste the returned URL into a browser for the full dashboard. Never share the local token. See [`opencode-plugin/README.md`](./opencode-plugin/README.md) for the Chinese-first guide.

### Install as an Agy Powertools Companion Mod

If you use [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools) (`v2.20.0-beta+`), you can install the standalone companion adapter (`agy-powertools-mods-agent-commander`) side-by-side in `~/.gemini/config/plugins/` to route `mod:agent-commander::*` calls across all locally detected and enabled ACP/CLI presets (all 42 built-in ACP/CLI presets: DSH, Qoder Desktop/CLI, Claude Code, Codex, Gemini CLI, CodeBuddy, Qwen Code, Kimi CLI, Cursor Agent, GitHub Copilot CLI, OpenCode, Kiro, Junie, Goose, Auggie, Mistral Vibe, Cline, Factory Droid, Amp, Devin, OpenHands, Aider, Continue, Crush, Trae Agent, and more) directly through Powertools' native Subagents UI and official MCP.

> **Strongly recommended: also install the full [Agent Commander](https://github.com/buguoshixc/agent-commander) plugin side-by-side.** The companion mod only bridges external agents into Powertools; installing the full plugin alongside it gives you the complete visual control panel, per-agent default model/reasoning and quota management (synced read-only to the companion mod), Git Worktree diff review and merge, interactive high-risk approvals, multi-task workflows, and the `antigravity-subagent` internal host subagent (Orchestrator mode). See [Option 1](#option-1-install-via-antigravity-agent-recommended) or [`powertools-mod/README.md`](./powertools-mod/README.md).

#### Option 1: Prebuilt Release ZIP (Recommended, zero `npm install`)

1. Download `agy-powertools-mods-agent-commander-<version>.zip` and `agy-powertools-mods-agent-commander-<version>.zip.sha256` (e.g., `0.12.1`) from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest).
2. Verify the SHA-256 checksum:
   ```powershell
   # Windows PowerShell
   Get-FileHash -Algorithm SHA256 .\agy-powertools-mods-agent-commander-0.12.1.zip
   Get-Content .\agy-powertools-mods-agent-commander-0.12.1.zip.sha256
   ```
   ```bash
   # Linux / macOS
   sha256sum -c agy-powertools-mods-agent-commander-0.12.1.zip.sha256
   # macOS fallback: shasum -a 256 -c agy-powertools-mods-agent-commander-0.12.1.zip.sha256
   ```
3. The archive has a **flat root** (it directly contains `plugin.json`, `subagent-adapter.json`, `LICENSE`, and `dist/adapter.mjs`), so extract its contents directly **into** `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` (not loosely into `~/.gemini/config/plugins/`).
4. Optional: pre-warm the ACP model probe cache:
   ```bash
   node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup
   ```

Or copy this prompt to an Agent to download, verify, and install the companion mod automatically:

```text
Please install the Agent Commander companion mod (agy-powertools-mods-agent-commander) from https://github.com/buguoshixc/agent-commander side-by-side with Agy Powertools:
1. Verify `node` (v22+) is available, then prefer downloading the latest `agy-powertools-mods-agent-commander-*.zip` and matching `*.zip.sha256` from https://github.com/buguoshixc/agent-commander/releases/latest.
2. Verify that the ZIP SHA-256 hash matches the `.sha256` file, then extract the archive directly into `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` (the ZIP root is the plugin root; do NOT modify `agy-powertools/`, `app.asar`, or `~/.gemini/config/config.json`). Only if the release download fails or the machine is offline, fall back to cloning https://github.com/buguoshixc/agent-commander.git to a temporary folder, running `npm install`, `npm run install:powertools`, and `npm run smoke:powertools`, then removing the temporary clone.
3. Verify `plugin.json`, `subagent-adapter.json`, `LICENSE`, and `dist/adapter.mjs` exist inside `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/`, and optionally run `node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup`.
4. Guide me to open Antigravity -> Powertools -> Settings -> Advanced -> Companion Plugins and toggle "Enable as Subagent Backend" on Agent Commander ACP Bridge.
```

#### Option 2: Build from Source

```bash
npm install
npm run install:powertools   # Builds dist/agy-powertools-mods-agent-commander/ and installs to ~/.gemini/config/plugins/
npm run smoke:powertools     # Optional: verify Companion Protocol v1 behavior
```

- **Coexistence**: Runs independently from both `agy-powertools` and full `agent-commander`. Contains no `rules/AGENTS.md` and never touches Powertools files or OS keyrings.
- **Companion Quota Protocol v1**: `subagent-adapter.json` declares `capabilities.quota: true` and supports the read-only `action: "quota"` (also `node .../dist/adapter.mjs quota`); it reads only local config and ledger data with **zero network requests and zero external child processes** (never detects commands or spawns ACP/CLI executables).
- **Shared usage ledger sync**: Non-ephemeral `run` turns write the companion private `usage-ledger.jsonl` and, when the full `agent-commander` data directory exists, mirror-append the exact same `entry.id` entry to `agent-commander/usage-ledger.jsonl`; merged reads deduplicate by `entry.id` and never double-count. `ephemeral: true` calls remain strictly zero-disk-write (neither written nor mirrored).
- **`#790` auto-refresh signal**: On quota edits/deletions or usage ledger resets, the full plugin writes a lightweight signal with non-sensitive metadata only (`schemaVersion`, `source`, `quotaRevision`, `quotaUpdatedAt`, `configuredAgents`; zero credentials/secrets/prompts) to `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/settings.json` so Powertools can auto-refresh quota displays.
- **Paths & Uninstall**: Read-only optional access to `~/.gemini/antigravity/plugin_data/agent-commander/config.json` and `usage-ledger.jsonl` (falling back to `~/.gemini/config/plugin-data/agent-commander/`, with legacy `settings.json` fallback in either directory); private cache, session mapping, ledger, and refresh signal live in `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`. Run `npm run uninstall:powertools` or delete those folders to uninstall cleanly. See [`powertools-mod/README.md`](./powertools-mod/README.md).

### Optional End-to-End Verification

If you have `dsh` installed locally, you can run the ACP smoke test from a local clone of this repository to verify probing, isolated worktree execution, diff inspection, and merging:

```bash
npm run smoke:dsh
```

The Qoder protocol surface (panel tool metadata, the `app_commander_settings` entrypoint, the self-contained MCP App resource, and the `qoder-desktop` / `qoder-cli` presets) is covered by a hermetic smoke test that spawns the packaged server against a temporary data directory:

```bash
npm run build && npm run build:qoder
npm run smoke:qoder
```

The Claude Code, Codex, and OpenCode package installer lifecycles (`--dry-run`, install, idempotent reinstall, uninstall, and data-directory protection) plus the packaged server and Localhost Web Control Panel are covered end-to-end by `smoke:hosts` (run after `npm run build:release`):

```bash
npm run build:release
npm run smoke:hosts
```

### Updating & Uninstalling

- **Update**: Re-run the Agent installation prompt above, or pull the latest changes in your local clone and re-run install (persistent plugin data is preserved):
  ```bash
  git pull
  npm install
  npm run install:plugin
  ```
- **Uninstall**: Disable or uninstall **Agent Commander** from Antigravity's Customizations / Plugins page (or remove `~/.gemini/config/plugins/agent-commander`).

## Usage

### 1. Open the Control Panel

You can open **Agent Commander** in any of three ways:

- Click **Agent Commander** in Antigravity's global sidebar.
- Add **Agent Commander** from the side-pane `+` menu (`aux_pane`).
- Ask Antigravity directly in chat (for example, `"Open Agent Commander panel and check installed external agents"`), which calls `open_commander_panel`.

In **Qoder / Qoder CN** the same MCP App is available through `/commander`, through **More → Agent Commander** in the left sidebar, or through **+ → Apps → Agent Commander** in the session right sidebar.

In **Claude Code / OpenAI Codex / OpenCode**, calling `open_commander_panel` starts the token-protected **Localhost Web Control Panel** and returns its URL in `structuredContent.panelUrl` (for example `http://127.0.0.1:<port>/?token=<hex>&tab=workers`) while attempting to open the default browser (disable with `AGENT_COMMANDER_NO_OPEN_BROWSER=1`). Paste the URL into a browser for the same full interactive dashboard; the token is a local `127.0.0.1` secret and must not be shared with untrusted parties.

### 2. Configure Commander Mode, Permissions & Models

In the control panel header and tabs:

- **Commander Mode** (`commanderEnabled`, enabled by default): When active, Antigravity focuses on planning, read-only codebase exploration, task decomposition, diff review, and reporting, while delegating implementation, refactoring, debugging, test authoring, and build/test commands to external agents via `dispatch_task`. Toggle it off anytime in the panel header to have Antigravity edit files directly.
- **Default Permission Tier** (`defaultPermission`, default `workspace-write`):
  - `read-only`: Auto-allows read and search tools; file writes and shell commands require approval.
  - `workspace-write`: Auto-allows reads and writes within the workspace; out-of-bounds writes and high-risk shell commands (such as `rm -rf`, `Remove-Item -Recurse`, `git push`, `git reset --hard`, `git clean -f`, `sudo`, global package installs, or piped remote scripts) pause with `waiting_approval`.
  - `full-access`: Auto-allows tool operations without pausing for approval.
- **Auto Worktree Isolation** (`autoWorktree`, enabled by default): Automatically runs write-capable tasks in isolated Git worktrees on temporary branches so parallel tasks do not collide in the main workspace.
- **Agents & Models Tab**:
  - Select the default external agent (`defaultAgentId`) plus its live-probed ACP model (grouped by provider) and reasoning effort; each Agent card and the Edit Agent form also support independent `defaultModel` and `defaultReasoningEffort` settings (preserved when switching `defaultAgentId`, with no cross-agent leakage).
  - Click **Refresh Probe** (`刷新探测`) to re-detect installed agents and live models.
  - Click **+ Register External Agent** (`+ 注册外部 Agent`) to add custom ACP (`JSON-RPC stdio`) or CLI subprocess agents (supporting `{{prompt}}`, `{{cwd}}`, `{{model}}`, and `{{sessionId}}` placeholders, `arg` or `stdin` prompt delivery, and `text` or `ndjson` output).
  - Configure scheduling and resilience: global concurrency (`maxConcurrentTasks`), per-agent concurrency (`perAgentMaxConcurrency`), RPM soft backoff (`rpmBackoffEnabled`, `rpmBackoffMaxWaitMs`), default task timeout, and per-agent ordered fallback chains (`fallbackChains`).

### 3. Typical Workflows in Antigravity Chat

- **Single-Task Delegation**: Ask Antigravity to implement, refactor, or test something (for example, `"Delegate a refactoring task to DSH and review its worktree diff"`). Antigravity inspects `list_agents`, dispatches via `dispatch_task`, collects long-running tasks via `wait_task` (default sync wait budget `120000` ms), reviews changes, and merges them.
- **Parallel Fan-Out**: Ask Antigravity to run independent subtasks concurrently (for example, `"Run two independent implementation subtasks in parallel using DSH"`). Workers launch asynchronously (`waitMs: 0`) in separate Git worktrees, Antigravity collects them in one call via `wait_task({ taskIds, waitMode: "any" | "all" })`, and merges sequentially so any conflicts are handled cleanly.
- **Multi-Task Workflows**: Ask for coordinated multi-step work (for example, `"Run a maker-checker workflow to fix auth retry logic and verify the tests"`, `"Benchmark three DSH/Qoder implementations of the cache layer and let me pick the winner"`, or `"Run a DAG that implements API and UI in parallel, integrates both, and pauses at a gate"`). Antigravity dispatches with `dispatch_workflow`, waits with `wait_workflow` (yielding on approvals, gates, budget pauses, failures, or completion), drives gates/winner selection/dynamic nodes via `manage_workflow`, and checks and lands changes with `merge_workflow` (`dryRun: true` conflict matrix, then atomic `apply` or `merge_commit` with optional `verifyCommand`).
- **Internal Host Subagent Handoff (Orchestrator Mode)**: Ask Antigravity to run a task with its own built-in subagents, e.g. `"Run this refactor with antigravity-subagent"` or use `agentId: "antigravity-subagent"` on a workflow node. `dispatch_task` / `wait_workflow` return a `HOST HANDOFF REQUIRED` block; Antigravity executes it with `invoke_subagent` and reports the real subagent report via `complete_host_task`, then reviews the worktree diff and merges as usual (or the workflow advances automatically).
- **Workflow Recovery & Cleanup**: After a server restart, completed workflow nodes and worktrees are preserved and interrupted workflows pause; Antigravity inspects them with `manage_workflow({ workflowId, action: "status" })` and resumes with `manage_workflow({ workflowId, action: "resume" })`. Leftover worktrees can be previewed and removed with `manage_workflow({ action: "prune_worktrees" })`.
- **High-Risk Permission Approvals**: When a worker triggers a gated action and enters `waiting_approval`, inspect the operation summary and reason, then click **Allow once** (`允许一次`) / **Deny** (`拒绝`) in the control panel or respond in chat (`resolve_approval`). For parallel workers, approvals can be allowed or denied individually or as a batch (`approvalIds` or `workflowId`).
- **Diff Review, Same-Session Rework, Merge & Discard**: In the **Workers** tab (`运行看板`) or via chat:
  - Click changed file chips to preview files in the auxiliary pane, or click **View Diff** (`查看 Diff`) to inspect the unified diff (`inspect_task_diff`).
  - Ask Antigravity for adjustments on the same `sessionId` to resume work inside the existing worktree.
  - Click **Merge to Main Workspace** (`merge_task`, using 3-way patch `apply` by default or `merge_commit`) once verified, or **Discard** (`discard_task`) to remove the worktree and temporary branch.

## MCP Tools

The server uses `toolProfile` to control the model-visible toolset: the default compact profile exposes 10 core tools, while the full profile keeps all 17 legacy model-visible tools (12 existing single-task tools + `complete_host_task` + 4 workflow tools). Panel-only operations are handled by app-only helper tools.

### Tool Profiles (`toolProfile`)

`toolProfile` defaults to `"compact"`.

| Profile | Model-visible tools | Notes |
| --- | --- | --- |
| `"compact"` (default) | **10** core tools: `list_agents`, `dispatch_task`, `wait_task`, `manage_task`, `dispatch_workflow`, `wait_workflow`, `manage_workflow`, `manage_worktree`, `resolve_approval`, `open_commander_panel` | Lean default context; covers task dispatch/waiting, workflows, worktrees, approvals, and panel access. |
| `"full"` | **17** legacy model-visible tools (see tool table below) | Keeps the full legacy toolset, 100% backward compatible. |

Switch live:

- **Commander panel**: **Agents** tab → runtime config → `MCP 工具集: 精简 (10) | 完整 (17)`.
- **`config.json`**: set `"toolProfile": "compact"` (default) or `"full"`.

### Response Budgeting & On-Demand Loading

- **Lean `list_agents` by default**: returns only locally installed and enabled agents plus `unavailableCount`; pass `includeUnavailable: true` to include unavailable agents and `includeUsage: true` for quota/usage data.
- **Graceful truncation for oversized output**: oversized `wait_task` and diff outputs are truncated gracefully with a `diffStat` summary and a pointer to the Commander panel instead of flooding the context.
- **On-demand rule loading**: the Antigravity full plugin keeps a slim always-loaded `AGENTS.md` (~15–25 lines) and loads `SKILL.md` on demand; Qoder, Claude Code, Codex, and OpenCode plugins have zero always-loaded rules files (no `AGENTS.md` / `CLAUDE.md` rule injection) and use on-demand `SKILL.md` (Qoder, Claude Code, and OpenCode also provide a `/commander` command); the Agy Powertools companion performs zero rule injection (no `AGENTS.md`, no `SKILL.md`, no `mcp_config.json`).

### Tool Reference (17 Legacy Tools in the `full` Profile)

The table below lists the 17 legacy model-visible tools preserved in the `full` profile. The `compact` profile uses the 10 core tools above; `manage_task` is its centralized task-management entry, and the other 9 tools are shared with `full`.

| Tool | Description |
| --- | --- |
| `list_agents` | Inspect commander status, default settings, active tasks, approvals, and live agent models/reasoning options; by default returns only locally installed and enabled agents plus `unavailableCount` (optional `includeUnavailable` / `includeUsage`). |
| `get_usage_stats` | Read-only usage, cost, speed/TTFT, live RPM/TPM, per-agent quota status, per-model breakdown, and 14-day series (`range`: `today` / `7d` / `30d` / `all`). |
| `dispatch_task` | Dispatch a task to an external agent or the host subagent (`agentId="antigravity-subagent"`) (or resume an existing `sessionId`), optionally running asynchronously (`waitMs: 0`) with optional `priority`, `timeoutMs`, and `worktreeOptions` (dirty policy, base ref/branch, reuse, asset hydration, setup commands). |
| `wait_task` | Wait for a running or resumed task, or batch-wait parallel tasks via `taskIds` with `waitMode` (`any` or `all`). |
| `get_task_status` | Query status and pending approvals for a specific task or all tracked tasks. |
| `cancel_task` | Cancel a running task. |
| `complete_host_task` | Submit a host handoff's result (`taskId`, `status`, `outputText` / `error`, optional `subagentConversationId`, `waitMs`) after running it with the host's own built-in subagent. |
| `resolve_approval` | Allow once or deny pending approval request(s) via `approvalId`, `approvalIds`, or all pending approvals of a `workflowId`. |
| `inspect_task_diff` | Review `changedFiles` and unified diff output for a task. |
| `merge_task` | Merge a completed worktree task into the main workspace (`apply` 3-way patch, `merge_commit`, `squash`, or `keep_branch`, with optional selective `files`, `commitMessage`, `keepBranch`, and `keepWorktree`). |
| `discard_task` | Discard a task's worktree changes and clean up the worktree. |
| `manage_worktree` | Inventory, zero-write preflight conflict check, sync (`rebase` / `merge`) or prune managed and orphan worktrees (`action`: `list` / `preflight` / `sync` / `prune`). |
| `open_commander_panel` | Open the Agent Commander control panel UI (`workers`, `agents`, or `usage` tab). |
| `dispatch_workflow` | Submit a dynamic DAG or collaboration pattern (`dag`, `maker_checker`, `best_of_n`, `map_reduce`) with `dependsOn`, `workspaceMode`, `promptTemplate`, `onNodeError`, `budget`, gates, and per-node `timeoutMs` / `maxRetries` / `fallbackChain` / `priority`. |
| `wait_workflow` | Event-driven workflow wait (`mode`: `all_done` or `any_event`, `waitMs`), yielding on approvals, gates, budget pauses, failures, or completion. |
| `manage_workflow` | Runtime workflow control: `status`, `add_nodes`, `approve_gate`, `retry_node`, `resume`, `pause`, `cancel`, `select_winner`, `spawn_conflict_resolver`, `prune_worktrees`. |
| `merge_workflow` | Conflict matrix pre-check (`dryRun: true`) and atomic staging merge (`dryRun: false`, `apply` or `merge_commit`, optional `verifyCommand`) into the main workspace. |

## Project Structure

```text
.
├── .github/workflows/ci.yml # GitHub Actions cross-platform CI (Ubuntu + Windows: version sync, typecheck, test, build, smoke)
├── plugin/                  # Antigravity plugin manifest, MCP config, rules, skill, and logo
│   ├── assets/logo.svg
│   ├── mcp_config.json
│   ├── plugin.json
│   ├── rules/AGENTS.md
│   └── skills/agent-commander/SKILL.md
├── qoder-plugin/            # Qoder / Qoder CN plugin sources (.qoder-plugin/plugin.json, .mcp.json, skill, command)
│   ├── .qoder-plugin/plugin.json
│   ├── .mcp.json
│   ├── assets/logo.svg
│   ├── commands/commander.md
│   ├── skills/agent-commander/SKILL.md
│   └── README.md
├── claude-plugin/           # Claude Code plugin sources (.claude-plugin/plugin.json, .mcp.json, skill, command, installer)
│   ├── .claude-plugin/plugin.json
│   ├── .mcp.json
│   ├── assets/logo.svg
│   ├── commands/commander.md
│   ├── skills/agent-commander/SKILL.md
│   ├── scripts/install.mjs
│   └── README.md
├── codex-plugin/            # OpenAI Codex plugin sources (.codex-plugin/plugin.json, .mcp.json, skill, installer)
│   ├── .codex-plugin/plugin.json
│   ├── .mcp.json
│   ├── assets/logo.svg
│   ├── skills/agent-commander/SKILL.md
│   ├── scripts/install.mjs
│   └── README.md
├── opencode-plugin/         # OpenCode plugin sources (opencode-plugin.json, opencode.mcp.json, skill, command, installer)
│   ├── opencode-plugin.json
│   ├── opencode.mcp.json
│   ├── assets/logo.svg
│   ├── commands/commander.md
│   ├── skills/agent-commander/SKILL.md
│   ├── scripts/install.mjs
│   └── README.md
├── powertools-mod/          # Agy Powertools Companion Mod sources (plugin.json, subagent-adapter.json)
│   ├── plugin.json
│   ├── subagent-adapter.json
│   └── README.md
├── docs/upstream/           # Upstream RFCs, registry submission draft, and zero-dep ESM prototype
├── scripts/                 # Build, plugin install, and ACP smoke test scripts
│   ├── lib/zip.mjs         # Pure-Node ZIP builder/verifier, SHA-256, skill and single-file UI validators
│   ├── build.mjs
│   ├── build-antigravity-plugin.mjs
│   ├── build-claude-plugin.mjs
│   ├── build-codex-plugin.mjs
│   ├── build-opencode-plugin.mjs
│   ├── build-powertools-mod.mjs
│   ├── build-qoder-plugin.mjs
│   ├── build-release.mjs
│   ├── install-claude-plugin.mjs
│   ├── install-codex-plugin.mjs
│   ├── install-opencode-plugin.mjs
│   ├── install-plugin.mjs
│   ├── install-powertools-mod.mjs
│   ├── install-qoder-plugin.mjs
│   ├── smoke-dsh.mjs
│   ├── smoke-hosts.mjs
│   ├── smoke-powertools.mjs
│   └── smoke-qoder.mjs
├── src/
│   ├── powertools-mod/      # Companion Subagent Adapter Protocol v1 implementation
│   ├── server/              # MCP server, ACP/CLI adapters, config store & presets, DSH overlay, Git worktree, policy, task manager
│   ├── shared/              # Shared TypeScript types
│   └── ui/                  # Control panel frontend (HTML, CSS, TS)
├── tests/                   # Vitest unit tests
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## Development Scripts

```bash
npm install
npm run check:version     # Verify all 10 version locations match package.json
npm run typecheck         # Run TypeScript type checks (tsc --noEmit)
npm test                  # Run unit tests (vitest run)
npm run build             # Build dist/server/index.mjs, dist/ui/commander.html, and Powertools adapter bundle
npm run build:antigravity # Assemble + validate dist/antigravity-plugin/ and the Antigravity ZIP archive
npm run build:claude      # Assemble + validate dist/claude-plugin/ and the Claude Code ZIP archive
npm run build:codex       # Assemble + validate dist/codex-plugin/ and the Codex ZIP archive
npm run build:opencode    # Assemble + validate dist/opencode-plugin/ and the OpenCode ZIP archive
npm run build:qoder       # Assemble + validate dist/qoder-plugin/ and the Qoder ZIP archive
npm run build:powertools  # Assemble + validate dist/agy-powertools-mods-agent-commander/ and ZIP archive
npm run build:release     # Build all 6 platform packages, every .zip.sha256, and dist/release-manifest.json
npm run install:plugin    # Build and install the Antigravity plugin to ~/.gemini/config/plugins/agent-commander
npm run install:claude    # Build and install the Claude Code plugin (forwards --config-dir / --project / --dry-run / --uninstall etc.)
npm run install:codex     # Build and install the Codex plugin (forwards --codex-home / --dry-run / --uninstall etc.)
npm run install:opencode  # Build and install the OpenCode plugin (forwards --config-dir / --project / --legacy-schema / --dry-run / --uninstall etc.)
npm run install:qoder     # Build and install the Qoder plugin (auto-detected config dir)
npm run install:qoder:cn  # Install into Qoder CN (~/.qoder-cn)
npm run install:qoder:global  # Install into Qoder (~/.qoder)
npm run install:powertools    # Build and install Agy Powertools Companion Mod (~/.gemini/config/plugins/)
npm run uninstall:powertools  # Remove installed Agy Powertools Companion Mod
npm run smoke:dsh         # Run end-to-end ACP smoke test against a local dsh installation
npm run smoke:hosts       # Run installer + MCP + Web Control Panel end-to-end smoke for Claude Code / Codex / OpenCode packages
npm run smoke:qoder       # Run the Qoder MCP Apps protocol smoke test against dist/qoder-plugin/
npm run smoke:powertools  # Run the Powertools Companion Adapter v1 smoke test
```
