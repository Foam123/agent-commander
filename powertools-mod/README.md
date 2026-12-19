# Agent Commander ACP Bridge (`agy-powertools-mods-agent-commander`)

[中文说明](#中文说明) | [English Guide](#english-guide)

---

## 中文说明

这是 [Agent Commander](https://github.com/buguoshixc/agent-commander) 为 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools) 提供的**官方伴生子智能体适配器（Companion Subagent Adapter Protocol v1）**。

通过它，你可以在 **Agy Powertools** 的原生子智能体模型选择器与官方 MCP（`external_list_workers` / `external_ask` / `external_worker_run`）中直接调度本机已安装且启用的全部外部编码 Agent（策略 B：凡 `PATH` 探测命中且启用的预设均开放给 Powertools；内置 42 个 ACP / CLI 预设），包括：

- **本机原生实机验证（4 个）**：**DeepSeek Harness (`dsh`；无头回退 `dsh-headless` 默认禁用)**、**Qoder Desktop / Qoder CN (`qoder-desktop`)**、**Qoder CLI (`qoder-cli`，别名回退 `qoderclicn`)**
- **按官方规范预置（Mock 测试覆盖，欢迎社区反馈）**：
  - **原版 ACP 预设（9 个）**：**Claude Code (`claude-acp`，别名回退 `claude-agent-acp`)**、**OpenAI Codex (`codex-acp`)**、**Google Gemini CLI (`gemini-acp`)**、**腾讯 CodeBuddy (`codebuddy-acp`)**、**阿里 Qwen Code (`qwen-acp`)**、**月之暗面 Kimi CLI (`kimi-acp`)**、**Cursor Agent (`cursor-acp`，别名回退 `agent`)**、**GitHub Copilot CLI (`copilot-acp`)**、**OpenCode (`opencode-acp`)**
  - **新增 ACP 预设（11 个）**：**AWS Kiro CLI (`kiro-acp`)**、**JetBrains Junie (`junie-acp`)**、**Block Goose (`goose-acp`)**、**Augment Auggie (`auggie-acp`)**、**Mistral Vibe (`vibe-acp`)**、**Cline (`cline-acp`)**、**Factory Droid (`droid-acp`)**、**Sourcegraph Amp (`amp-acp`)**、**Cognition Devin (`devin-acp`)**、**OpenHands (`openhands-acp`)**、**Antigravity CLI (`antigravity-acp`，命令 `agy`，需先在终端运行一次 `agy` 完成登录)**
  - **独立无头 CLI 预设（原版 3 个 + 新增 5 个）**：**Claude Code (`claude-cli`)**、**OpenAI Codex (`codex-cli`)**、**Google Gemini CLI (`gemini-cli`)**；**Sourcegraph Amp (`amp-cli`)**、**Aider (`aider-cli`)**、**Continue (`continue-cli`)**、**Charm Crush (`crush-cli`)**、**Trae Agent (`trae-cli`)**
  - **无头 CLI 回退预设（10 个，默认禁用，与已启用的对应 ACP 预设并存）**：`opencode-cli`、`qwen-cli`、`kimi-cli`、`cursor-cli`、`copilot-cli`、`codebuddy-cli`、`qoder-cli-headless`、`droid-cli`、`openhands-cli`、`antigravity-cli`
- **宿主交接预设（不从外部启动）**：`antigravity-subagent`（`protocol: host`）专用于 Agent Commander MCP 宿主交接（Orchestrator 模式），不会作为外部子智能体进程暴露给 Powertools。

自动复用 Powertools 的原生流式抽屉、用量统计与 `beta.21` 零轮询唤醒能力（冷启动 `probe` 采用有界并发 + 缓存，确保在 4000ms 上限内返回）。

### 强烈建议：搭配安装完全体 Agent Commander 插件

本伴生插件只负责把外部 Agent 桥接进 Agy Powertools；**强烈建议**同时在 Antigravity 中并排安装完整版 [Agent Commander](https://github.com/buguoshixc/agent-commander) MCP 插件，以获得完整能力：

- **完整可视化控制面板与单 Agent 默认模型/推理强度配置**：在完全体插件的「Agent 与模型」面板中，可为每个 Agent 卡片或编辑表单独立配置默认模型与默认推理强度，以及配额与计价；本伴生插件会自动只读同步这些配置，在 Powertools 中调用 `<agent>/default` 时直接生效。
- **Git Worktree 隔离 + Diff 审查与三路/选择性合并**：并行任务互不覆盖主工作区，可视化审阅统一 Diff 并安全合并或丢弃。
- **高危操作交互审批弹窗**：越界写入与危险命令暂停并弹出交互式审批。
- **多任务工作流编排**：支持 DAG、Maker-Checker、Best-of-N Arena、Map-Reduce、双层并发池、故障回退链与断点恢复。
- **内部宿主子代理（Orchestrator 模式）**：内置 `antigravity-subagent`（支持 `Gemini Neon` / `Gemini Carbon` / `Gemini Helium` / `Gemini Hydrogen` 及其推理强度映射，以及 `Orchestrator (Neon)` / `Orchestrator (Carbon)` / `inherit`），将任务路由回 Antigravity 内置子代理。
- **和平共存**：与本伴生插件及 `agy-powertools` 互不冲突，并排安装即可同时享受 Powertools 原生子智能体入口与完全体插件的全部能力。安装方式见[主仓库安装指引](https://github.com/buguoshixc/agent-commander#方式一让-agent-一键安装推荐)（或运行 `npm run install:plugin`）。

### 安装与启用

1. 从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agy-powertools-mods-agent-commander-<version>.zip` 与对应的 `.sha256` 文件校验哈希后，将压缩包内容（扁平根目录，直接包含 `plugin.json` 与 `dist/adapter.mjs`）解压**到** `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/`（或从源码仓库执行 `npm install` 后运行 `npm run install:powertools`）。
2. 打开 Antigravity，进入 **Powertools -> 设置 -> 高级功能 -> 插件的插件**。
3. 在 `Agent Commander ACP Bridge` 卡片弹窗中手动开启 **「启用为子智能体后端」**。
4. 在子智能体模型选择器左侧栏即可看到 `Agent Commander (ACP)` 及本机已安装的 Agent 模型（如 `dsh/default`、`qoder-desktop/default`）。
5. 可选：在终端执行 `node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup` 提前预热 ACP 模型列表缓存。

### 隐私、路径与安全声明

- **不修改客户端与 Powertools 本体**：不触碰 `app.asar`，不写入或修改 `~/.gemini/config/plugins/agy-powertools/`，不读取 Powertools 配置文件或系统凭据管理器/钥匙串。
- **本地读写路径披露**：
  - 只读（可选）：优先读取 `~/.gemini/antigravity/plugin_data/agent-commander/config.json`，不存在时回退至 `~/.gemini/config/plugin-data/agent-commander/config.json`（两处均兼容旧版 `settings.json`）；用于只读同步用户自定义 Agent 列表、启用状态与 `quotas`，以及每个 Agent 的 `defaultModel` / `defaultReasoningEffort`（在 `<agent>/default` 调用与 ACP 探测时自动生效）。
  - 读写（仅本伴生插件私有目录）：`~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`（保存 `probe-cache.json` 模型缓存与 `sessions.json` 会话映射；`ephemeral: true` 调用时严格零落盘）。
- **子进程与联网范围**：仅以 `shell: false` 启动用户本机已安装且显式启用的 ACP/CLI 程序（如 `dsh`、`qodercli`、`claude`、`codex`、`gemini`、`codebuddy`、`qwen`、`kimi`、`cursor-agent`/`agent`、`copilot`、`opencode`、`agy`、`kiro-cli`、`junie`、`goose`、`auggie`、`vibe-acp`、`cline`、`droid`、`amp`、`devin`、`openhands`、`aider`、`cn`、`crush`、`trae-cli`）；本插件自身**不发起任何隐式外连、远程下载或热更新**。
- **无头权限边界**：忠实遵循 Powertools 钳制后的 4 档权限（`read-only` / `workspace-write` / `workspace-exec` / `full-access`）；在非 `full-access` 下对工作区外写入、敏感路径（`.env`、`.ssh`、`.git/hooks`、`~/.gemini/antigravity` 等）与高危命令一律硬拒绝。

### 用量、配额与本地账本

- **只读同步本地配额与定价**：从 Agent Commander 的 `config.json` 只读同步 `quotas`（日/月 Token 与成本上限、RPM/TPM、预警阈值、`warn`/`block` 执行模式，以及可选的本地估算定价 `pricing`），绝不回写或修改该配置。
- **私有用量账本**：每次非临时调用会把 Token、成本（上报值或本地定价估算）、首字延迟（TTFT）与输出速度仅追加到伴生插件私有目录的 `usage-ledger.jsonl`（`~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`）；`ephemeral: true` 调用仍严格零落盘。
- **命令行工具**（`node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs <command>`）：
  - `warmup`：预热模型探测缓存。
  - `stats [--range today|7d|30d|all] [--agent <id>]`：以 JSON 输出用量与配额统计。
  - `export [--format json|csv] [--range today|7d|30d|all] [--agent <id>]`：以原始 JSON 或 CSV 导出过滤后的账本。
  - `reset-usage [--agent <id>] [--before <timestamp>]`（别名 `reset`）：清理账本条目并输出 `{ ok, removed, remaining }`。

### 彻底卸载

在 **Powertools -> 设置 -> 高级功能 -> 插件的插件** 关闭信任开关，然后删除以下两个目录即可（或在源码仓库执行 `npm run uninstall:powertools`）：

- `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/`
- `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`（可选清理缓存）

---

## English Guide

This is the official **Companion Subagent Adapter Protocol v1** package for [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools), maintained by [Agent Commander](https://github.com/buguoshixc/agent-commander).

It bridges all locally installed, enabled external coding agents (Strategy B: any preset detected on `PATH` and enabled is exposed to Powertools; 42 built-in ACP/CLI presets) into Agy Powertools Subagents (`mod:agent-commander::*`) and official MCP tools (`external_list_workers`, `external_ask`, `external_worker_run`):

- **Locally verified on real runtimes (4)**: **DeepSeek Harness (`dsh`; headless fallback `dsh-headless` disabled by default)**, **Qoder Desktop / Qoder CN (`qoder-desktop`)**, **Qoder CLI (`qoder-cli`, fallback `qoderclicn`)**
- **Preset per official specifications (mock-tested; community feedback welcome)**:
  - **Original ACP presets (9)**: **Claude Code (`claude-acp`, fallback alias `claude-agent-acp`)**, **OpenAI Codex (`codex-acp`)**, **Google Gemini CLI (`gemini-acp`)**, **CodeBuddy (`codebuddy-acp`)**, **Qwen Code (`qwen-acp`)**, **Kimi CLI (`kimi-acp`)**, **Cursor Agent (`cursor-acp`, fallback `agent`)**, **GitHub Copilot CLI (`copilot-acp`)**, **OpenCode (`opencode-acp`)**
  - **New ACP presets (11)**: **AWS Kiro CLI (`kiro-acp`)**, **JetBrains Junie (`junie-acp`)**, **Block Goose (`goose-acp`)**, **Augment Auggie (`auggie-acp`)**, **Mistral Vibe (`vibe-acp`)**, **Cline (`cline-acp`)**, **Factory Droid (`droid-acp`)**, **Sourcegraph Amp (`amp-acp`)**, **Cognition Devin (`devin-acp`)**, **OpenHands (`openhands-acp`)**, **Antigravity CLI (`antigravity-acp`, command `agy`; requires a one-time interactive sign-in by running `agy` in a terminal first)**
  - **Standalone headless CLI presets (3 original + 5 new)**: **Claude Code (`claude-cli`)**, **OpenAI Codex (`codex-cli`)**, **Google Gemini CLI (`gemini-cli`)**; **Sourcegraph Amp (`amp-cli`)**, **Aider (`aider-cli`)**, **Continue (`continue-cli`)**, **Charm Crush (`crush-cli`)**, **Trae Agent (`trae-cli`)**
  - **Headless CLI fallback presets (10, disabled by default alongside their enabled ACP counterparts)**: `opencode-cli`, `qwen-cli`, `kimi-cli`, `cursor-cli`, `copilot-cli`, `codebuddy-cli`, `qoder-cli-headless`, `droid-cli`, `openhands-cli`, `antigravity-cli`
- **Host handoff preset (never spawned externally)**: `antigravity-subagent` (`protocol: host`) is for Agent Commander MCP host handoffs (Orchestrator mode) and is not exposed to Powertools as an external subagent process.

### Recommended: Install the Full Agent Commander Plugin

This companion mod only bridges external agents into Agy Powertools. We **strongly recommend** installing the full standalone [Agent Commander](https://github.com/buguoshixc/agent-commander) MCP plugin side-by-side in Antigravity for the complete experience:

- **Full visual control panel & per-agent default model/reasoning settings**: The full plugin's **Agents & Models** tab lets you configure a default model and default reasoning effort independently per agent card or edit form, plus quotas and pricing; this companion mod syncs those settings read-only so they take effect immediately on `<agent>/default` calls from Powertools.
- **Git Worktree isolation + diff review and 3-way/selective merge**: Parallel tasks never overwrite the main workspace; review unified diffs visually and merge or discard safely.
- **Interactive high-risk approval prompts**: Out-of-bounds writes and dangerous commands pause with an interactive approval dialog.
- **Multi-task workflow orchestration**: DAG, Maker-Checker, Best-of-N Arena, Map-Reduce, dual concurrency pools, fallback chains, and breakpoint recovery.
- **Internal host subagents (Orchestrator mode)**: Built-in `antigravity-subagent` (supporting `Gemini Neon` / `Gemini Carbon` / `Gemini Helium` / `Gemini Hydrogen` with their reasoning-effort mapping, plus `Orchestrator (Neon)` / `Orchestrator (Carbon)` / `inherit`) routes tasks back to Antigravity's built-in subagents.
- **Peaceful coexistence**: Does not conflict with this companion mod or `agy-powertools`; install both side-by-side to keep Powertools' native subagent entry point and gain the full plugin's complete capabilities. See the [main repository installation guide](https://github.com/buguoshixc/agent-commander#option-1-install-via-antigravity-agent-recommended) (or run `npm run install:plugin`).

### Installation & Activation

1. Download `agy-powertools-mods-agent-commander-<version>.zip` and its `.sha256` checksum from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest), verify the SHA-256 hash, and extract the flat archive contents directly **into** `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` (or run `npm install` and `npm run install:powertools` from source).
2. In Antigravity, open **Powertools -> Settings -> Advanced -> Companion Plugins**.
3. Open `Agent Commander ACP Bridge` and toggle **Enable as Subagent Backend**.
4. Select `Agent Commander (ACP)` in the Subagent model picker.
5. Optional: run `node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup` in a terminal to pre-warm the ACP model list cache.

### Runtime & Security Disclosure

- **Zero tampering**: Never modifies `app.asar`, never edits files inside `agy-powertools/`, and never reads Powertools settings or OS keyring credentials.
- **Local paths**:
  - Read-only (optional): prefers `~/.gemini/antigravity/plugin_data/agent-commander/config.json`, falling back to `~/.gemini/config/plugin-data/agent-commander/config.json` (with legacy `settings.json` fallback in either directory); read-only syncs custom agent presets, enabled flags, `quotas`, and per-agent `defaultModel` / `defaultReasoningEffort` (honored automatically on `<agent>/default` turns and ACP probing).
  - Read/write (private mod data only): `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/` (`probe-cache.json` and `sessions.json`; zero disk writes when `ephemeral: true`).
- **Process & network scope**: Spawns only locally installed, enabled ACP/CLI executables (such as `agy`, `dsh`, `qodercli`) with `shell: false`. Performs zero remote code downloads or hidden outbound connections of its own.
- **Uninstall**: Disable the adapter toggle in Powertools Settings and delete `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` (and optionally `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`).

### Usage, Quotas & Local Ledger

- **Read-only quota sync**: Reads `quotas` (daily/monthly token and cost limits, RPM/TPM, warning thresholds, `warn`/`block` enforcement, and optional local pricing) from Agent Commander's `config.json` without ever writing back.
- **Private usage ledger**: Non-ephemeral turns append tokens, reported or locally estimated cost, TTFT, and output speed only to `usage-ledger.jsonl` inside the companion mod's private data directory (`~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`); `ephemeral: true` calls still perform zero disk writes.
- **CLI commands** (`node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs <command>`):
  - `warmup`: pre-warm the ACP model list cache.
  - `stats [--range today|7d|30d|all] [--agent <id>]`: print usage and quota statistics as JSON.
  - `export [--format json|csv] [--range today|7d|30d|all] [--agent <id>]`: print raw filtered ledger JSON or CSV.
  - `reset-usage [--agent <id>] [--before <timestamp>]` (alias `reset`): clear matching ledger entries and print `{ ok, removed, remaining }`.
