# Agent Commander

English | [简体中文](./README.zh-CN.md)

An MCP server/app shipped as an **Antigravity plugin** and a **Qoder / Qoder CN plugin**. It orchestrates external coding agents (DeepSeek Harness / DSH, Qoder Desktop, Qoder CLI, Claude Code, Codex, Gemini CLI, CodeBuddy, Qwen Code, Kimi CLI, Cursor Agent, GitHub Copilot CLI, OpenCode, Kiro, Junie, Goose, Auggie, Mistral Vibe, Cline, Factory Droid, Amp, Devin, OpenHands, Aider, Continue, Crush, Trae Agent, and more — 43 built-in presets including ACP, CLI, and an internal host subagent) from the host agent as commander, with tiered permissions, Git worktree isolation, multi-node workflow orchestration, and a unified control panel.

## Key Features

- **ACP & CLI Adapters**: Persistent Agent Client Protocol (ACP) JSON-RPC stdio sessions (with `session/resume` and `session/load` fallback) plus multi-dialect NDJSON (`dsh`, `claude`, `codex`, `gemini`, `opencode`, `generic`) headless CLI execution with tier-mapped CLI permission flags and `fallbackCommands` alias resolution.
- **Internal Host Subagents (Orchestrator Mode)**: Built-in `antigravity-subagent` preset (protocol `host`) routes tasks back to the Commander host's own built-in subagents via `invoke_subagent`. `dispatch_task({ agentId: "antigravity-subagent", ... })` and workflow nodes with that `agentId` return a `HOST HANDOFF REQUIRED` block (suggested `TypeName`/`Model`/`cwd` + exact prompt); the Commander executes it and reports the real final report via `complete_host_task`. Worktree isolation, diff review, merge, retries, workflows, and pending-handoff waits work identically to external agents, and host tasks consume no external token quota. Supported Antigravity host models: `Gemini Neon`, `Gemini Carbon`, `Gemini Helium`, `Gemini Hydrogen` with `Low`–`XHigh` reasoning effort mapping (`Gemini Carbon` caps at `High`), plus `Orchestrator (Neon)`, `Orchestrator (Carbon)`, and `inherit` (follow the main session model).
- **Antigravity CLI Presets (`agy`)**: `antigravity-acp` (`agy acp` over native ACP JSON-RPC stdio) and `antigravity-cli` (headless `agy -p` with `--model`, `--effort`, `--mode` / `--dangerously-skip-permissions` permission mapping, disabled by default). Both require a one-time interactive sign-in by running `agy` in a terminal first.
- **Built-in Agent Presets (43 total)**:
  - **Internal host subagent**:
    - `antigravity-subagent` — Runs the task with Antigravity's own built-in subagents (`invoke_subagent`: `self` / `research` / `browser`), Orchestrator-style (`complete_host_task`). Host models: `Gemini Neon` / `Gemini Carbon` / `Gemini Helium` / `Gemini Hydrogen` (`Low`–`XHigh` reasoning effort mapping; `Gemini Carbon` up to `High`), `Orchestrator (Neon)` / `Orchestrator (Carbon)`, and `inherit`.
  - **Locally verified on real runtimes**:
    - `dsh` — DeepSeek Harness over persistent ACP (`dsh --profile acp`, default)
    - `dsh-headless` — DeepSeek Harness one-shot CLI fallback (`--profile headless --json`, disabled by default)
    - `qoder-desktop` — Qoder Desktop / Qoder CN Desktop bundled ACP runtime (`--acp`)
    - `qoder-cli` — Qoder CLI / Qoder CN CLI (`qodercli --acp`, fallback `qoderclicn --acp`)
  - **Preset per official specifications (verified with mock subprocess & protocol unit tests; community hardware feedback welcome)**:
    - **ACP presets**:
      - `antigravity-acp` — Antigravity CLI native ACP (`agy acp`; one-time interactive `agy` sign-in required)
      - `claude-acp` — Claude Code ACP (`claude-code-acp`, fallback alias `claude-agent-acp`)
      - `codex-acp` — OpenAI Codex ACP (`codex-acp`)
      - `gemini-acp` — Google Gemini CLI native ACP (`gemini --acp`; legacy `--experimental-acp`)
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
    - **Standalone headless CLI presets**:
      - `claude-cli` — Claude Code native headless CLI (`claude -p --output-format stream-json --verbose`, `--resume`, `--permission-mode`)
      - `codex-cli` — OpenAI Codex native headless CLI (`codex --ask-for-approval never --sandbox ... exec --json`, `exec resume`)
      - `gemini-cli` — Google Gemini CLI headless `stream-json` (`gemini -p --output-format stream-json`, `--resume`, `--approval-mode`)
      - `amp-cli` — Sourcegraph Amp headless CLI (`amp --execute --stream-json`, `threads continue` resume)
      - `aider-cli` — Aider one-shot headless CLI (`aider --message --yes-always --no-auto-commits`)
      - `continue-cli` — Continue CLI `cn` headless mode (`cn -p --silent`)
      - `crush-cli` — Charm Crush headless CLI (`crush run --session`)
      - `trae-cli` — Trae Agent headless CLI (`trae-cli run`)
    - **Headless CLI fallback presets (10 total, disabled by default alongside their enabled ACP counterparts)**:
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
  - Plus custom ACP/CLI agent registration via the control panel UI.
- **Tiered Permission & Approval Policy**: Supports `read-only`, `workspace-write`, and `full-access` modes. Out-of-bounds writes or high-risk shell commands pause with `waiting_approval` for explicit `allow` or `deny` confirmation; pending approvals can be resolved individually or in batches by `approvalIds` or `workflowId`.
- **Git Worktree Isolation & Diff Workflow**: Automatically creates per-task Git worktrees for write-capable tasks with configurable dirty policies (`dirtyPolicy`: `ask` / `snapshot-dirty` / `head` / `fail`), asset hydration (`copyFiles`, `symlinkDirs`, `setupCommands`), custom base refs/branches, and cross-task worktree reuse (`reuseFromTaskId`); supports parallel fan-out (`waitMs: 0`) with batch waiting (`wait_task({ taskIds, waitMode: "any" | "all" })`), unified diff inspection (`inspect_task_diff`), same-session rework (`sessionId`), multi-strategy integration (`merge_task`: `apply` / `merge_commit` / `squash` / `keep_branch`, selective `files`, `commitMessage`, `keepBranch`, `keepWorktree`), lifecycle governance (`manage_worktree`: `list` / `preflight` / `sync` / `prune`), and clean rollback (`discard_task`). `dispatch_task` also accepts optional `priority`, `timeoutMs`, and `worktreeOptions`.
- **Multi-Task Workflow Orchestration**: Keeps all 12 existing single-task tools 100% backward compatible, adds `complete_host_task` for host handoffs, and adds 4 model-visible workflow tools (17 model-visible tools total):
  - `dispatch_workflow` — dynamic DAGs (`nodes` with `dependsOn`) or high-level patterns (`pattern`: `dag` / `maker_checker` / `best_of_n` / `map_reduce`). Supports per-node `workspaceMode` (`isolated` / `inherit` / `integrate` / `none`), dependency prompt templates (`{{deps.<nodeId>.output}}`, `{{deps.<nodeId>.diffStat}}`, `{{deps.<nodeId>.changedFiles}}`, `{{deps.<nodeId>.diff}}`, `{{item.*}}`), `onNodeError` (`continue_independent` / `fail_fast` / `pause_for_commander`), workflow `budget` (`maxTotalTokens`, `maxTotalCost`, `maxDurationMs`, `onExceed`: `pause` / `warn`), and per-node `timeoutMs`, `maxRetries`, `fallbackChain`, `priority`, plus human gate nodes.
  - `wait_workflow` — event-driven waiting (`mode`: `any_event` / `all_done`, `waitMs`) that yields immediately on pending approvals, gate pauses, budget pauses, failures, or completion.
  - `manage_workflow` — unified runtime control (`action`: `status`, `add_nodes`, `approve_gate`, `retry_node`, `resume`, `pause`, `cancel`, `select_winner`, `spawn_conflict_resolver`, `prune_worktrees`).
  - `merge_workflow` — cross-branch conflict matrix pre-check (`dryRun: true`) and atomic staging merge (`dryRun: false`, `strategy`: `apply` / `merge_commit`, optional `verifyCommand`), keeping the main workspace untouched on conflict or test failure.
- **Scheduling, Resilience & Breakpoint Recovery**: Global + per-agent dual concurrency pools (`maxConcurrentTasks`, `perAgentMaxConcurrency`), a priority queue (rework and conflict-resolution nodes run at high priority), and rolling-window RPM soft backoff queuing. Failed workflow nodes retry in a clean worktree and then follow ordered `fallbackChain`s, auto-failing over on timeout, crash, or hard quota block — never on user-denied approval or explicit cancel. `workflows.json` preserves completed nodes and worktrees across server restarts, pausing interrupted workflows for `manage_workflow({ workflowId, action: "resume" })`, and `manage_workflow({ action: "prune_worktrees" })` garbage-collects orphan worktrees.
- **Unified MCP App Control Panel**: Bundles into a single self-contained HTML UI (`dist/ui/commander.html`) launched via `open_commander_panel` to toggle commander mode, switch permission tiers, configure agents, and approve or merge tasks visually. Highlights include the scheduling pool bar, batch approval actions, Workflow cards with lightweight SVG DAG topology, Best-of-N Arena comparison and winner merge, conflict matrix pre-check and atomic merge, orphan worktree cleanup, and concurrency/fallback chain configuration in the Agents tab.

## Installation

### Which Package Should I Choose?

| Your situation | What to choose |
| --- | --- |
| **Antigravity + Agy Powertools users** | Download `agy-powertools-mods-agent-commander-<version>.zip` and the matching `*.zip.sha256` from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) (`.sha256` is a checksum file only, not a plugin package; used to verify ZIP integrity). See [Install as an Agy Powertools Companion Mod](#install-as-an-agy-powertools-companion-mod). |
| **Standalone Antigravity users** (without Powertools, or wanting the full control panel & MCP tools) | **Do NOT download any Release ZIP**; use [Option 1: Install via Antigravity Agent (Recommended)](#option-1-install-via-antigravity-agent-recommended) or build from source with `npm run install:plugin`. |
| **Qoder / Qoder CN host users** | Download `agent-commander-qoder-<version>.zip` from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest), unzip it, and run `qoder plugins install <unzipped-dir>` (or `qoderclicn plugins install <unzipped-dir>` for Qoder CN). **Note: if you are using Antigravity and only want to invoke Qoder as an external worker, you do NOT need this ZIP.** See [Install as a Qoder / Qoder CN Plugin](#install-as-a-qoder--qoder-cn-plugin). |
| `Source code (zip)` / `Source code (tar.gz)` | Auto-generated by GitHub with raw source only (no compiled `dist/`); normal installation does not need them. |

> In short: pick row 1 for the Agy Powertools companion mod, row 2 for standalone Antigravity use, and row 3 when installing Agent Commander into a Qoder host. The source snapshots are only for building it yourself.

### Prerequisites

- **Node.js 22+** and **npm**
- **Git** (required for automatic worktree isolation, diff inspection, and merge workflows)
- **Antigravity** and/or **Qoder / Qoder CN** (as the host IDE/runtime)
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

`npm run install:plugin` builds the server bundle (`dist/server/index.mjs`) and the single-file UI (`dist/ui/commander.html`) via `scripts/build.mjs`, then copies the plugin files into `~/.gemini/config/plugins/agent-commander` via `scripts/install-plugin.mjs`. Persistent settings and task state are stored separately under `~/.gemini/config/plugin-data/agent-commander` (or `${PLUGIN_DATA}` when launched by Antigravity) and are preserved across rebuilds.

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

### Install as an Agy Powertools Companion Mod

If you use [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools) (`v2.20.0-beta+`), you can install the standalone companion adapter (`agy-powertools-mods-agent-commander`) side-by-side in `~/.gemini/config/plugins/` to route `mod:agent-commander::*` calls across all locally detected and enabled ACP/CLI presets (all 42 built-in ACP/CLI presets: DSH, Qoder Desktop/CLI, Claude Code, Codex, Gemini CLI, CodeBuddy, Qwen Code, Kimi CLI, Cursor Agent, GitHub Copilot CLI, OpenCode, Kiro, Junie, Goose, Auggie, Mistral Vibe, Cline, Factory Droid, Amp, Devin, OpenHands, Aider, Continue, Crush, Trae Agent, and more) directly through Powertools' native Subagents UI and official MCP.

> **Strongly recommended: also install the full [Agent Commander](https://github.com/buguoshixc/agent-commander) plugin side-by-side.** The companion mod only bridges external agents into Powertools; installing the full plugin alongside it gives you the complete visual control panel, per-agent default model/reasoning and quota management (synced read-only to the companion mod), Git Worktree diff review and merge, interactive high-risk approvals, multi-task workflows, and the `antigravity-subagent` internal host subagent (Orchestrator mode). See [Option 1](#option-1-install-via-antigravity-agent-recommended) or [`powertools-mod/README.md`](./powertools-mod/README.md).

#### Option 1: Prebuilt Release ZIP (Recommended, zero `npm install`)

1. Download `agy-powertools-mods-agent-commander-<version>.zip` and `agy-powertools-mods-agent-commander-<version>.zip.sha256` (e.g., `0.5.1`) from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest).
2. Verify the SHA-256 checksum:
   ```powershell
   # Windows PowerShell
   Get-FileHash -Algorithm SHA256 .\agy-powertools-mods-agent-commander-0.5.1.zip
   Get-Content .\agy-powertools-mods-agent-commander-0.5.1.zip.sha256
   ```
   ```bash
   # Linux / macOS
   sha256sum -c agy-powertools-mods-agent-commander-0.5.1.zip.sha256
   # macOS fallback: shasum -a 256 -c agy-powertools-mods-agent-commander-0.5.1.zip.sha256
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
- **Paths & Uninstall**: Reads `~/.gemini/antigravity/plugin_data/agent-commander/config.json` (falling back to `~/.gemini/config/plugin-data/agent-commander/config.json`, with legacy `settings.json` fallback in either directory; read-only, optional) and stores its own cache/session mapping in `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`. Run `npm run uninstall:powertools` or delete those folders to uninstall cleanly. See [`powertools-mod/README.md`](./powertools-mod/README.md).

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

The server exposes 17 model-visible tools (12 existing single-task tools plus `complete_host_task` and 4 workflow tools); panel-only operations are handled by app-only helper tools.

| Tool | Description |
| --- | --- |
| `list_agents` | Inspect commander status, default settings, active tasks, approvals, and live agent models/reasoning options. |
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
├── powertools-mod/          # Agy Powertools Companion Mod sources (plugin.json, subagent-adapter.json)
│   ├── plugin.json
│   ├── subagent-adapter.json
│   └── README.md
├── docs/upstream/           # Upstream RFCs, registry submission draft, and zero-dep ESM prototype
├── scripts/                 # Build, plugin install, and ACP smoke test scripts
│   ├── build.mjs
│   ├── build-powertools-mod.mjs
│   ├── build-qoder-plugin.mjs
│   ├── install-plugin.mjs
│   ├── install-powertools-mod.mjs
│   ├── install-qoder-plugin.mjs
│   ├── smoke-dsh.mjs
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
npm run typecheck         # Run TypeScript type checks (tsc --noEmit)
npm test                  # Run unit tests (vitest run)
npm run build             # Build dist/server/index.mjs, dist/ui/commander.html, and Powertools adapter bundle
npm run build:qoder       # Assemble + validate dist/qoder-plugin/ and the Qoder ZIP archive
npm run build:powertools  # Assemble + validate dist/agy-powertools-mods-agent-commander/ and ZIP archive
npm run install:plugin    # Build and install the Antigravity plugin to ~/.gemini/config/plugins/agent-commander
npm run install:qoder     # Build and install the Qoder plugin (auto-detected config dir)
npm run install:qoder:cn  # Install into Qoder CN (~/.qoder-cn)
npm run install:qoder:global  # Install into Qoder (~/.qoder)
npm run install:powertools    # Build and install Agy Powertools Companion Mod (~/.gemini/config/plugins/)
npm run uninstall:powertools  # Remove installed Agy Powertools Companion Mod
npm run smoke:dsh         # Run end-to-end ACP smoke test against a local dsh installation
npm run smoke:qoder       # Run the Qoder MCP Apps protocol smoke test against dist/qoder-plugin/
npm run smoke:powertools  # Run the Powertools Companion Adapter v1 smoke test
```
