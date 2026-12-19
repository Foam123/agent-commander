# Agent Commander

[English](./README.md) | 简体中文

这是一个同时以 **Antigravity 插件**和 **Qoder / Qoder CN 插件**形式分发的 MCP 服务/应用：以宿主 Agent 作为**总指挥官（Commander）**，统筹并调度外部编码 Agent（DSH、Qoder 桌面端、Qoder CLI、Claude Code、Codex、Gemini CLI、CodeBuddy、Qwen Code、Kimi CLI、Cursor Agent、GitHub Copilot CLI、OpenCode、Kiro、Junie、Goose、Auggie、Mistral Vibe、Cline、Factory Droid、Amp、Devin、OpenHands、Aider、Continue、Crush、Trae Agent 等，内置 43 个 ACP / CLI / 宿主子代理预设），提供分级权限管控、Git Worktree 隔离、多节点工作流编排以及统一的可视化控制面板。

## 核心特性

- **ACP 与 CLI 双适配器**：支持基于 Agent Client Protocol（ACP）JSON-RPC stdio 的持久化会话（支持 `session/resume` 与 `session/load` 回退），并支持多方言 NDJSON（`dsh`、`claude`、`codex`、`gemini`、`opencode`、`generic`）无头 CLI、权限档位参数映射与 `fallbackCommands` 命令别名回退。
- **内部宿主子代理（Orchestrator 模式）**：内置 `antigravity-subagent` 预设（协议 `host`），可将任务交回指挥官宿主自身的内置子代理（`invoke_subagent`）执行。`dispatch_task({ agentId: "antigravity-subagent", ... })` 以及使用该 `agentId` 的工作流节点会返回 `HOST HANDOFF REQUIRED` 块（建议的 `TypeName`/`Model`/`cwd` 与完整提示词），指挥官执行后通过 `complete_host_task` 回报真实最终报告。Worktree 隔离、Diff 审查、合并、重试、工作流与待交接等待语义均与外部 Agent 一致，且不消耗外部 Token 配额。支持的 Antigravity 宿主模型目录：`Gemini Neon`、`Gemini Carbon`、`Gemini Helium`、`Gemini Hydrogen`（`Low`–`XHigh` 推理强度映射，`Gemini Carbon` 最高 `High`），以及 `Orchestrator (Neon)`、`Orchestrator (Carbon)` 与 `inherit`（跟随当前主会话模型）。
- **Antigravity CLI 预设（`agy`）**：`antigravity-acp`（`agy acp`，原生 ACP JSON-RPC stdio）与 `antigravity-cli`（无头 `agy -p`，支持 `--model`、`--effort`、`--mode` / `--dangerously-skip-permissions` 权限映射，默认禁用）。二者均需先在终端交互式运行一次 `agy` 完成登录。
- **内置外部 Agent 预设（共 43 个）**：
  - **内部宿主子代理**：
    - `antigravity-subagent` — 通过 Antigravity 内置子代理（`invoke_subagent`：`self` / `research` / `browser`）以 Orchestrator 模式执行任务（`complete_host_task` 回报）；支持宿主模型 `Gemini Neon` / `Gemini Carbon` / `Gemini Helium` / `Gemini Hydrogen`（`Low`–`XHigh` 推理强度映射，`Gemini Carbon` 最高 `High`）、`Orchestrator (Neon)` / `Orchestrator (Carbon)` 与 `inherit`。
  - **本机原生实机验证**：
    - `dsh` — 通过持久化 ACP 运行 DeepSeek Harness（`dsh --profile acp`，默认）
    - `dsh-headless` — DeepSeek Harness 单次无头 CLI 模式（`--profile headless --json`，默认禁用）
    - `qoder-desktop` — Qoder 桌面端 / Qoder CN 桌面端内置 ACP 运行时（`--acp`）
    - `qoder-cli` — Qoder CLI / Qoder CN CLI（`qodercli --acp`，别名回退 `qoderclicn --acp`）
  - **按官方规范预置（已通过 Mock 子进程与协议单元测试，欢迎社区实机反馈）**：
    - **ACP 预设**：
      - `antigravity-acp` — Antigravity CLI 原生 ACP（`agy acp`；需先在终端交互式运行一次 `agy` 完成登录）
      - `claude-acp` — Claude Code ACP 适配器（`claude-code-acp`，别名回退 `claude-agent-acp`）
      - `codex-acp` — OpenAI Codex ACP 适配器（`codex-acp`）
      - `gemini-acp` — Google Gemini CLI 原生 ACP（`gemini --acp`；旧版可用 `--experimental-acp`）
      - `codebuddy-acp` — 腾讯 CodeBuddy Code 原生 ACP（`codebuddy --acp`）
      - `qwen-acp` — 阿里 Qwen Code 原生 ACP（`qwen --acp`；旧版可用 `--experimental-acp`）
      - `kimi-acp` — 月之暗面 Kimi Code CLI 原生 ACP（`kimi acp`）
      - `cursor-acp` — Cursor Agent CLI 原生 ACP（`cursor-agent acp`，别名回退 `agent acp`）
      - `copilot-acp` — GitHub Copilot CLI 原生 ACP（`copilot --acp --stdio`）
      - `opencode-acp` — OpenCode ACP 模式（`opencode acp`）
      - `kiro-acp` — AWS Kiro CLI 原生 ACP（`kiro-cli acp`）
      - `junie-acp` — JetBrains Junie CLI 原生 ACP（`junie --acp true`）
      - `goose-acp` — Block Goose 原生 ACP（`goose acp`）
      - `auggie-acp` — Augment Auggie CLI 原生 ACP（`auggie --acp`）
      - `vibe-acp` — Mistral Vibe ACP 适配器（`vibe-acp`）
      - `cline-acp` — Cline CLI 原生 ACP（`cline --acp`）
      - `droid-acp` — Factory Droid 原生 ACP（`droid exec --output-format acp`）
      - `amp-acp` — Sourcegraph Amp ACP 适配器（`amp-acp`）
      - `devin-acp` — Cognition Devin CLI 原生 ACP（`devin acp`）
      - `openhands-acp` — OpenHands CLI 原生 ACP（`openhands acp`）
    - **独立无头 CLI 预设**：
      - `claude-cli` — Claude Code 原生无头 CLI（`claude -p --output-format stream-json --verbose`、`--resume`、`--permission-mode`）
      - `codex-cli` — OpenAI Codex 原生无头 CLI（`codex --ask-for-approval never --sandbox ... exec --json`、`exec resume`）
      - `gemini-cli` — Google Gemini CLI 无头 `stream-json` 模式（`gemini -p --output-format stream-json`、`--resume`、`--approval-mode`）
      - `amp-cli` — Sourcegraph Amp 无头 CLI（`amp --execute --stream-json`，支持 `threads continue` 续聊）
      - `aider-cli` — Aider 单次无头 CLI（`aider --message --yes-always --no-auto-commits`）
      - `continue-cli` — Continue CLI `cn` 无头模式（`cn -p --silent`）
      - `crush-cli` — Charm Crush 无头 CLI（`crush run --session`）
      - `trae-cli` — Trae Agent 无头 CLI（`trae-cli run`）
    - **无头 CLI 回退预设（共 10 个，默认禁用，与上方已启用的对应 ACP 预设并存）**：
      - `antigravity-cli` — Antigravity CLI 无头模式（`agy -p --model --effort --mode` 权限映射；需先交互式运行 `agy` 完成登录）
      - `opencode-cli` — OpenCode 无头 CLI 回退（`opencode run --format json`，OpenCode NDJSON 方言）
      - `qwen-cli` — Qwen Code 无头 `stream-json` 回退（`qwen -p --output-format stream-json`）
      - `kimi-cli` — Kimi Code CLI 无头 `stream-json` 回退（`kimi -p --output-format stream-json`）
      - `cursor-cli` — Cursor Agent 无头 `stream-json` 回退（`cursor-agent -p --output-format stream-json`）
      - `copilot-cli` — GitHub Copilot CLI 无头回退（`copilot -p`）
      - `codebuddy-cli` — CodeBuddy Code 无头 `stream-json` 回退（`codebuddy -p --output-format stream-json`）
      - `qoder-cli-headless` — Qoder CLI 无头 `stream-json` 回退（`qodercli -p --output-format stream-json`）
      - `droid-cli` — Factory Droid 无头 `stream-json` 回退（`droid exec --output-format stream-json`）
      - `openhands-cli` — OpenHands 无头 JSON 回退（`openhands --headless --json`）
  - 支持在控制面板中自由注册和编辑自定义 ACP / CLI 外部 Agent。
- **分级权限与高危审批策略**：提供 `read-only`（只读）、`workspace-write`（工作区写入）与 `full-access`（完全权限）三档权限；越界写入或高危终端命令会暂停并进入 `waiting_approval` 状态，等待用户明确点击“允许一次”或“拒绝”；待审批项支持按单个 `approvalId`、`approvalIds` 批量或按 `workflowId` 整条工作流统一处理。
- **Git Worktree 隔离与 Diff 审查工作流**：写入型任务默认自动创建独立的 Git Worktree 与临时分支，支持可配置的脏工作区策略（`dirtyPolicy`：`ask` / `snapshot-dirty` / `head` / `fail`）、资源复制与链接（`copyFiles`、`symlinkDirs`、`setupCommands`）、自定义基准引用/分支与跨任务 Worktree 复用（`reuseFromTaskId`）；支持异步并行派发（`waitMs: 0`）并通过 `wait_task({ taskIds, waitMode: "any" | "all" })` 批量等待、统一 Diff 预览（`inspect_task_diff`）、同会话上下文返工（`sessionId`）、多策略整合（`merge_task`：`apply` / `merge_commit` / `squash` / `keep_branch`，支持选择性 `files`、`commitMessage`、`keepBranch`、`keepWorktree`）、Worktree 生命周期治理（`manage_worktree`：`list` / `preflight` / `sync` / `prune`）以及一键丢弃清理（`discard_task`）。`dispatch_task` 还支持可选 `priority`、`timeoutMs` 与 `worktreeOptions`。
- **多任务工作流编排**：完整保留全部 12 个既有单任务工具（100% 向后兼容），新增宿主交接回报工具 `complete_host_task` 与 4 个模型可见工作流工具（共 17 个模型可见工具）：
  - `dispatch_workflow`：提交动态 DAG（`nodes` 通过 `dependsOn` 声明依赖）或高层协作模式（`pattern` 取 `dag` / `maker_checker` / `best_of_n` / `map_reduce`）。支持节点级 `workspaceMode`（`isolated` / `inherit` / `integrate` / `none`）、依赖提示词模板（`{{deps.<nodeId>.output}}`、`{{deps.<nodeId>.diffStat}}`、`{{deps.<nodeId>.changedFiles}}`、`{{deps.<nodeId>.diff}}` 与 `{{item.*}}`）、`onNodeError`（`continue_independent` / `fail_fast` / `pause_for_commander`）、工作流 `budget`（`maxTotalTokens`、`maxTotalCost`、`maxDurationMs`、`onExceed` 取 `pause` 或 `warn`），以及节点级 `timeoutMs`、`maxRetries`、`fallbackChain`、`priority` 和人工门禁节点。
  - `wait_workflow`：事件驱动等待（`mode` 取 `any_event` 或 `all_done`，配合 `waitMs`），在待审批、门禁暂停、预算暂停、失败或完成时立即返回。
  - `manage_workflow`：统一的运行时编排控制（`action` 支持 `status`、`add_nodes`、`approve_gate`、`retry_node`、`resume`、`pause`、`cancel`、`select_winner`、`spawn_conflict_resolver`、`prune_worktrees`）。
  - `merge_workflow`：跨分支冲突矩阵预检（`dryRun: true`）与原子暂存合并（`dryRun: false`，`strategy` 取 `apply` 或 `merge_commit`，可选 `verifyCommand`）；发生冲突或校验失败时主工作区保持不变。
- **调度池、容错与断点恢复**：全局 + 单 Agent 双层并发池（`maxConcurrentTasks`、`perAgentMaxConcurrency`）、优先级队列（返工与冲突解决节点以高优先级运行）以及滚动窗口 RPM 软退避排队。工作流失败节点会先在干净 Worktree 中重试，再按有序 `fallbackChain` 切换目标；超时、崩溃或硬配额拦截会自动故障切换，但**不会**在用户拒绝审批或显式取消后重试或回退。`workflows.json` 会在服务重启后保留已完成节点与 Worktree，并将中断的工作流暂停以等待 `manage_workflow({ workflowId, action: "resume" })`，`manage_workflow({ action: "prune_worktrees" })` 用于回收孤儿 Worktree。
- **一体化 MCP App 控制面板**：通过 `open_commander_panel` 启动单文件自包含 HTML 面板（`dist/ui/commander.html`），可在侧边栏或辅助面板中切换指挥模式、调整默认权限、探测模型并审批或合并任务。面板还提供调度池状态栏、批量审批操作、带轻量 SVG DAG 拓扑的 Workflow 卡片、Best-of-N Arena 方案对比与胜者合并、冲突矩阵预检与原子合并、孤儿 Worktree 清理，以及「Agent 与模型」分页中的并发与回退链配置。

## 安装方法

### 我该选哪个包？

| 你的场景 | 应该选择 |
| --- | --- |
| **Antigravity + Agy Powertools 用户** | 从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agy-powertools-mods-agent-commander-<version>.zip` 与对应的 `*.zip.sha256`（`.sha256` 仅为压缩包的完整性校验指纹文件，不是插件本体）。详见下方[作为 Agy Powertools 伴生插件安装](#作为-agy-powertools-伴生插件安装)。 |
| **纯 Antigravity 用户**（未装 Powertools，或想要独立控制面板与完整 MCP 工具） | **无需下载任何 Release ZIP**；请直接使用下方[方式一：让 Agent 一键安装（推荐）](#方式一让-agent-一键安装推荐)的 Prompt，或通过源码运行 `npm run install:plugin`。 |
| **Qoder / Qoder CN 宿主用户** | 从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-qoder-<version>.zip`，解压后执行 `qoder plugins install <解压目录>`（Qoder CN 执行 `qoderclicn plugins install <解压目录>`）。**注意：如果你是在 Antigravity 里调用 Qoder 当外部 Worker，不需要下载这个包。** 详见下方[安装为 Qoder / Qoder CN 插件](#安装为-qoder--qoder-cn-插件)。 |
| `Source code (zip)` / `Source code (tar.gz)` | GitHub 自动生成的纯源码快照，**不包含**编译后的 `dist/` 产物，普通安装无需下载。 |

> 简而言之：装 Powertools 伴生插件选第 1 行；独立使用 Antigravity 选第 2 行；把 Agent Commander 装进 Qoder 宿主选第 3 行；源码快照仅供自行构建，普通用户无需下载。

### 环境要求

- **Node.js 22+** 与 **npm**
- **Git**（用于自动 Worktree 隔离、Diff 检查与合并工作流）
- **Antigravity** 和/或 **Qoder / Qoder CN**（插件宿主环境）
- 系统 `PATH` 中至少安装了一个外部编码 Agent（例如 `dsh`、`qodercli`、`claude`、`codex`、`gemini`、`codebuddy`、`qwen`、`kimi`、`cursor-agent` / `agent`、`copilot`、`opencode`、`kiro-cli`、`junie`、`goose`、`auggie`、`vibe-acp`、`cline`、`droid`、`amp`、`devin`、`openhands`、`aider`、`cn`、`crush` 或 `trae-cli`）

### 方式一：让 Agent 一键安装（推荐）

直接把下面这段 Prompt 复制发送给 Antigravity（或任意支持终端工具的编码 Agent），即可自动完成拉取、构建与插件安装：

```text
请帮我安装 GitHub 上的 Antigravity 插件 Agent Commander（https://github.com/buguoshixc/agent-commander.git），步骤如下：
1. 检查本机 PATH 中是否已安装 `git`、`node`（22+）和 `npm`；如有缺失请告知我需要安装的组件并停止。
2. 将 https://github.com/buguoshixc/agent-commander.git 克隆到一个临时目录，依次执行 `npm install` 和 `npm run install:plugin`，将自包含的插件安装到 `~/.gemini/config/plugins/agent-commander`（保留已有持久化配置目录）。
3. 检查 `~/.gemini/config/plugins/agent-commander` 下已成功生成 `plugin.json`、`mcp_config.json`、`dist/server/index.mjs` 和 `dist/ui/commander.html`，然后清理临时克隆目录。
4. 检测系统 PATH 中可用的外部编码 Agent（`dsh`、`claude-code-acp`、`codex-acp`、`opencode`、`gemini`）并向我汇报检测结果。
5. 不要手动修改 `~/.gemini/config/config.json`，安装完成后引导我在 Antigravity 的 Customizations / Plugins 页面（或 `/plugin`）启用 Agent Commander。
```

> `~/.gemini/config/plugins/agent-commander` 中包含完整打包后的服务端与单文件 UI 产物，可完全独立运行，无需保留临时克隆的源码目录。

### 方式二：手动从源码构建安装

```bash
git clone https://github.com/buguoshixc/agent-commander.git
cd agent-commander
npm install
npm run install:plugin
```

执行 `npm run install:plugin` 时，会先后运行 `scripts/build.mjs`（编译服务端 `dist/server/index.mjs` 与单文件控制面板 `dist/ui/commander.html`）以及 `scripts/install-plugin.mjs`，将插件安装到 `~/.gemini/config/plugins/agent-commander`。持久化配置与任务状态单独保存在 `~/.gemini/config/plugin-data/agent-commander`（或在 Antigravity 运行时由 `${PLUGIN_DATA}` 指定），重新构建安装不会覆盖已有配置。

### 在 Antigravity 中启用

1. 打开 Antigravity 的 **Customizations / Plugins（自定义与插件）** 页面（或在对话中输入 `/plugin`）。
2. 找到 **Agent Commander**（`agent-commander`）并确认其处于启用状态；启用或停用均实时生效，无需重启。

### 安装为 Qoder / Qoder CN 插件

仓库自带原生 Qoder 插件包 `qoder-plugin/`：清单在 `.qoder-plugin/plugin.json`，MCP 服务在 `.mcp.json` 中声明（`${QODER_PLUGIN_ROOT}/dist/server/index.mjs --host=qoder`），并附带 `commander` 技能与 `/commander` 命令。

**预构建 Release ZIP 安装方式（免 `npm install`）**：从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-qoder-<version>.zip`（压缩包根目录直接包含 `.qoder-plugin/plugin.json`、`.mcp.json`、`dist/server/index.mjs`、`dist/ui/commander.html`），解压到本地目录后直接执行：

```bash
qoder plugins install <解压目录>
# Qoder CN：
qoderclicn plugins install <解压目录>
```

> 该包仅用于把 Agent Commander 作为插件安装到 **Qoder / Qoder CN 宿主**中；若你是在 Antigravity 中把 Qoder 当作外部子 Agent 调用，**不需要安装此包**。下面的源码构建方式仍适用于开发或自定义安装。

```bash
npm install
npm run install:qoder      # 构建 + 打包 + 安装（自动探测 Qoder 配置目录，默认 ~/.qoder）
npm run install:qoder:cn   # 安装到 Qoder CN：~/.qoder-cn
npm run install:qoder:global
```

只打包、不安装时可执行 `npm run build && npm run build:qoder`，产物为 `dist/qoder-plugin/` 与 `dist/agent-commander-qoder-<version>.zip`。

安装脚本会把插件复制到 `<配置目录>/plugins/cache/local/agent-commander/<version>/`，在 `<配置目录>/plugins/installed_plugins_v2.json` 中注册 `agent-commander@local`（保留 `version: 2` 及所有已有插件），并在 `<配置目录>/settings.json` 中设置 `enabledPlugins["agent-commander@local"] = true`（保留其它全部键）。它不会写入 `<配置目录>/plugins/data/`，升级不会丢失任务与配置状态。

```bash
node scripts/install-qoder-plugin.mjs --edition cn|global
node scripts/install-qoder-plugin.mjs --config-dir "/path/to/.qoder"
node scripts/install-qoder-plugin.mjs --dry-run
```

配置目录解析优先级：`--config-dir` → `--edition cn`（`QODERCN_CONFIG_DIR` 或 `~/.qoder-cn`）/ `--edition global`（`QODER_CONFIG_DIR` 或 `~/.qoder`）→ 自动探测（`QODER_CONFIG_DIR` → `QODERCN_CONFIG_DIR` → 存在 `~/.qoder-cn` 则用它 → 否则 `~/.qoder`）。

也可以直接交给 Qoder CLI 安装构建目录，或解压发布 ZIP 后安装（压缩包根目录即含 `.qoder-plugin/plugin.json`）：

```bash
npm run build && npm run build:qoder
qoder plugins install ./dist/qoder-plugin
# Qoder CN CLI：
qoderclicn plugins install ./dist/qoder-plugin
```

随后在 Qoder CLI 中执行 `/plugins reload`（或新建会话 / 重启 Qoder），即可使用 `/commander`，或从左侧边栏 **More → Agent Commander**、会话右侧边栏 **+ → Apps → Agent Commander** 打开面板。以中文为主的完整说明见 [`qoder-plugin/README.md`](./qoder-plugin/README.md)。

### 作为 Agy Powertools 伴生插件安装

如果你已安装 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)（`v2.20.0-beta+`），可以将本仓库提供的独立伴生适配器（`agy-powertools-mods-agent-commander`）并排安装到 `~/.gemini/config/plugins/`，直接在 Powertools 原生子智能体模型选择器与官方 MCP 中调用本机全部已安装且启用的外部编码 Agent（涵盖全部 42 个内置 ACP / CLI 预设：`DSH`、`Qoder Desktop/CLI`、`Claude Code`、`Codex`、`Gemini CLI`、`CodeBuddy`、`Qwen Code`、`Kimi CLI`、`Cursor Agent`、`GitHub Copilot CLI`、`OpenCode`、`Kiro`、`Junie`、`Goose`、`Auggie`、`Mistral Vibe`、`Cline`、`Factory Droid`、`Amp`、`Devin`、`OpenHands`、`Aider`、`Continue`、`Crush`、`Trae Agent` 等，`mod:agent-commander::*`）。

> **强烈建议同时并排安装完整版 [Agent Commander](https://github.com/buguoshixc/agent-commander) 插件**：伴生插件只提供 Powertools 子智能体桥接；并排安装完整版后可获得完整可视化控制面板、单 Agent 默认模型/推理强度与配额管理（只读同步到伴生插件）、Git Worktree Diff 审查与合并、交互式高危审批、多任务工作流，以及 `antigravity-subagent` 内部宿主子代理（Orchestrator 模式）。安装方式见上方[方式一：让 Agent 一键安装（推荐）](#方式一让-agent-一键安装推荐)或 [`powertools-mod/README.md`](./powertools-mod/README.md)。

#### 方式一：下载预构建 Release ZIP（推荐，免 `npm install`）

1. 前往 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agy-powertools-mods-agent-commander-<version>.zip` 与对应的 `agy-powertools-mods-agent-commander-<version>.zip.sha256`（例如 `0.5.1`）。
2. 校验 SHA-256 指纹：
   ```powershell
   # Windows PowerShell
   Get-FileHash -Algorithm SHA256 .\agy-powertools-mods-agent-commander-0.5.1.zip
   Get-Content .\agy-powertools-mods-agent-commander-0.5.1.zip.sha256
   ```
   ```bash
   # Linux / macOS
   sha256sum -c agy-powertools-mods-agent-commander-0.5.1.zip.sha256
   # macOS 也可用: shasum -a 256 -c agy-powertools-mods-agent-commander-0.5.1.zip.sha256
   ```
3. 该 ZIP 压缩包根目录直接包含 `plugin.json`、`subagent-adapter.json`、`LICENSE` 与 `dist/adapter.mjs`（扁平结构），请将压缩包内容直接解压**到** `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` 目录内（注意不要直接解压到 `~/.gemini/config/plugins/` 散落存放）。
4. 可选：预热 ACP 模型列表缓存（将冷启动探测结果写入伴生插件私有缓存）：
   ```bash
   node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup
   ```

或把下面这段 Prompt 发给 Agent 自动下载校验并安装：

```text
请帮我安装 Agent Commander 的 Agy Powertools 伴生插件（agy-powertools-mods-agent-commander，仓库：https://github.com/buguoshixc/agent-commander）：
1. 检查本机 `node`（22+）是否可用，并优先从 https://github.com/buguoshixc/agent-commander/releases/latest 下载最新的 `agy-powertools-mods-agent-commander-*.zip` 与对应的 `*.zip.sha256` 文件。
2. 校验 ZIP 文件的 SHA-256 摘要与 `.sha256` 文件完全一致后，将压缩包内容直接解压到 `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/`（注意该 ZIP 根目录即为插件根目录；绝不修改 `agy-powertools/`、`app.asar` 或 `~/.gemini/config/config.json`）。仅当离线或 Release 下载失败时，才回退为克隆 https://github.com/buguoshixc/agent-commander.git 到临时目录并执行 `npm install`、`npm run install:powertools` 与 `npm run smoke:powertools`，随后清理临时目录。
3. 核对 `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` 中存在 `plugin.json`、`subagent-adapter.json`、`LICENSE` 与 `dist/adapter.mjs`；可选执行 `node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup` 预热模型缓存。
4. 引导我打开 Antigravity -> Powertools -> 设置 -> 高级功能 -> 插件的插件，在 `Agent Commander ACP Bridge` 卡片中开启「启用为子智能体后端」。
```

#### 方式二：从源码构建安装（开发者）

```bash
npm install
npm run install:powertools   # 构建并安装到 ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/
npm run smoke:powertools     # 可选：运行 Companion Protocol v1 冒烟验证
```

- **和平共存**：与 `agy-powertools` 及完整版 `agent-commander` 互不覆盖；伴生包内不含 `rules/AGENTS.md`，不触碰 Powertools 本体或系统钥匙串。
- **路径与卸载**：仅可选只读 `~/.gemini/antigravity/plugin_data/agent-commander/config.json`（不存在时回退至 `~/.gemini/config/plugin-data/agent-commander/config.json`，两处均兼容旧版 `settings.json`），私有缓存与会话映射存放在 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`；运行 `npm run uninstall:powertools` 或直接删除目录即可彻底卸载，详情见 [`powertools-mod/README.md`](./powertools-mod/README.md)。

### 可选：端到端冒烟验证

如果本地已安装 `dsh`，可在本地克隆的仓库目录中运行冒烟测试脚本，验证 ACP 探测、Worktree 隔离执行、Diff 检查及合并流程：

```bash
npm run smoke:dsh
```

Qoder 侧协议面（面板工具元数据、`app_commander_settings` 设置入口、自包含 MCP App 资源，以及 `qoder-desktop` / `qoder-cli` 预设）由独立的冒烟脚本覆盖，会在临时数据目录中启动打包后的服务端：

```bash
npm run build && npm run build:qoder
npm run smoke:qoder
```

### 更新与卸载

- **更新插件**：重新向 Agent 发送上方安装 Prompt，或在本地源码目录拉取最新代码后重新执行构建安装（持久配置会保留）：
  ```bash
  git pull
  npm install
  npm run install:plugin
  ```
- **卸载插件**：在 Antigravity 的 **Customizations / Plugins** 页面中停用或卸载 **Agent Commander**（或删除 `~/.gemini/config/plugins/agent-commander` 目录）。

## 使用方法

### 1. 打开控制面板

可通过以下任意方式打开 **Agent Commander** 面板：

- 在 Antigravity 全局侧边栏点击 **Agent Commander** 入口。
- 在辅助面板右上角 `+` 菜单中选择 **Agent Commander**（`aux_pane`）。
- 直接在对话中要求 Antigravity 打开（例如输入 `打开 Agent Commander 面板并检查已安装的外部 Agent`），Antigravity 将调用 `open_commander_panel`。

在 **Qoder / Qoder CN** 中，同一个 MCP App 可通过 `/commander`、左侧边栏 **More → Agent Commander** 或会话右侧边栏 **+ → Apps → Agent Commander** 打开。

### 2. 配置指挥模式、权限与模型

在控制面板顶部与分页中可实时调整以下设置：

- **指挥模式**（`commanderEnabled`，默认开启）：开启时，Antigravity 专注负责需求澄清、只读代码探索、任务拆解、Diff 审查与最终汇报，并将代码编写、重构、调试、测试编写及构建测试命令通过 `dispatch_task` 委派给外部 Agent；随时可在面板顶部点击 **停用指挥** / **启用指挥**，切回由 Antigravity 直接操作。
- **默认权限等级**（`defaultPermission`，默认 `workspace-write`）：
  - **只读**（`read-only`）：仅自动放行读取与检索类工具，文件写入和终端执行需人工审批。
  - **工作区写入**（`workspace-write`）：自动放行工作区内的读写操作；若触发工作区外写入或高危命令（如 `rm -rf`、`Remove-Item -Recurse`、`git push`、`git reset --hard`、`git clean -f`、`sudo`、全局包安装、管道远程脚本等），任务会暂停并进入 `waiting_approval` 等待确认。
  - **完全权限**（`full-access`）：自动放行工具调用，不再暂停审批。
- **自动 Worktree 隔离**（`autoWorktree`，默认开启）：开启后，具备写入权限的任务会自动在独立的 Git Worktree 与临时分支中执行，避免多任务并行时相互覆盖工作区文件。
- **Agent 与模型**分页：
  - 配置**默认外部 Agent**（`defaultAgentId`）、**默认模型**（由 ACP 实时探测并按 Provider 分组）与**默认推理强度**；**每个 Agent 卡片与编辑表单也支持独立配置 `defaultModel` 与 `defaultReasoningEffort`**（切换 `defaultAgentId` 时保留各自配置，互不串用）。
  - 点击右上角 **刷新探测** 可重新检测本机可用外部 Agent 与模型列表。
  - 点击 **+ 注册外部 Agent** 可新增或编辑自定义 Agent，支持 **ACP (`JSON-RPC stdio`)** 与 **通用 CLI 子进程**（CLI 模式支持 `{{prompt}}`、`{{cwd}}`、`{{model}}`、`{{sessionId}}` 参数模板、`arg` / `stdin` 传参以及 `text` / `ndjson` 输出解析）。
  - 配置调度与容错：全局并发上限（`maxConcurrentTasks`）、单 Agent 并发上限（`perAgentMaxConcurrency`）、RPM 软退避（`rpmBackoffEnabled`、`rpmBackoffMaxWaitMs`）、默认任务超时，以及按 Agent 配置的有序回退链（`fallbackChains`）。

### 3. 在对话中的典型工作流

- **单任务委派**：在对话中直接提出开发、重构或测试需求（例如 `把某个模块的重构任务派发给 DSH，完成后审查它的 worktree diff`）。Antigravity 会先调用 `list_agents` 检查可用能力，再通过 `dispatch_task` 派发任务；耗时较长的任务会自动转为后台运行，并由 `wait_task` 接续等待结果（默认单次同步等待预算为 `120000` 毫秒）。
- **多任务并行派发**：当需求可拆分为多个互不干扰的子模块时（例如 `使用 DSH 并行执行两个独立的子任务`），Antigravity 会通过 `waitMs: 0` 异步启动多个 Worker，各自在独立 Git Worktree 中运行，并通过 `wait_task({ taskIds, waitMode: "any" | "all" })` 批量收集结果，最后逐一审查并按顺序合并。
- **多任务工作流编排**：当需求需要串并行依赖、互相审查、方案对比或按条目批量处理时（例如 `用 maker-checker 工作流修复认证重试逻辑并验证测试`、`让三个 Worker 分别实现缓存层，最后由我挑选胜者`，或 `运行一个 DAG：并行实现 API 与 UI，整合后停在人工门禁`），Antigravity 会通过 `dispatch_workflow` 提交对应模式，用 `wait_workflow` 事件驱动等待（遇到审批、门禁、预算暂停、失败或完成立即返回），再通过 `manage_workflow` 处理门禁、胜者选择或动态追加节点（`add_nodes`），最后用 `merge_workflow` 先做 `dryRun: true` 冲突矩阵预检，再以原子 `apply` 或 `merge_commit` 入库（可附带 `verifyCommand`）。
- **内部宿主子代理交接（Orchestrator 模式）**：在对话中要求使用 Antigravity 内置子代理执行任务（例如 `用 antigravity-subagent 完成这次重构`），或在工作流节点设置 `agentId: "antigravity-subagent"`。`dispatch_task` / `wait_workflow` 会返回 `HOST HANDOFF REQUIRED` 块，Antigravity 调用 `invoke_subagent` 执行并通过 `complete_host_task` 回报真实最终报告，随后照常审查 Worktree Diff 并合并（或由工作流自动推进后续节点）。
- **工作流断点恢复与孤儿清理**：工作流状态持久化在插件数据目录的 `workflows.json` 中；服务重启后已完成节点及其 Worktree 会保留，中断的工作流被暂停。Antigravity 可用 `manage_workflow({ workflowId, action: "status" })` 查看断点并用 `manage_workflow({ workflowId, action: "resume" })` 续跑（不会重跑已完成分支）；残留的孤儿 Worktree 可用 `manage_workflow({ action: "prune_worktrees" })` 预览并清理。
- **高危操作审批**：当外部 Worker 触发受限或高危操作而暂停时，控制面板顶部和对话中均会展示操作摘要、风险等级与拦截原因。可在面板中点击 **允许一次** 或 **拒绝**，也可在对话中确认交由 Antigravity 调用 `resolve_approval`。并行 Worker 同时暂停时支持按 `approvalIds` 批量或按 `workflowId` 整条工作流批量允许/拒绝。
- **Diff 审查、同会话返工、合并与丢弃**：在 **运行看板** 分页（或通过对话指令）中：
  - 点击变更文件标签可在辅助面板打开对应文件，点击 **查看 Diff** 可打开统一 Diff 弹窗（`inspect_task_diff`）。
  - 若需继续微调，只需在对话中提出修改意见，Antigravity 会携带原任务的 `sessionId` 继续在同一个 Worktree 与上下文中返工。
  - 确认无误后点击 **合并到主工作区**（`merge_task`，默认采用三路补丁 `apply`，也支持 `merge_commit`），合并后会自动清理临时 Worktree；如不需要该次改动，点击 **丢弃**（`discard_task`）即可清理临时分支与目录。

## MCP 工具一览

服务端共暴露 17 个模型可见工具（12 个既有单任务工具 + `complete_host_task` + 4 个工作流工具）；控制面板专用操作由仅应用可见的辅助工具提供。

| 工具名 | 说明 |
| --- | --- |
| `list_agents` | 检查指挥模式状态、默认设置、当前任务与待审批项，并探测外部 Agent 及其可用模型/推理强度。 |
| `get_usage_stats` | 只读查询用量、费用、速度/TTFT、实时 RPM/TPM、单 Agent 配额状态、按模型明细与 14 天趋势（`range`：`today` / `7d` / `30d` / `all`）。 |
| `dispatch_task` | 向外部 Agent 或宿主子代理（`agentId="antigravity-subagent"`）派发新任务（或传入 `sessionId` 继续原会话），支持 `waitMs: 0` 异步并行启动，以及可选 `priority`、`timeoutMs` 与 `worktreeOptions`（脏工作区策略、基准引用/分支、Worktree 复用、资源复制与初始化命令）。 |
| `wait_task` | 持续等待运行中或恢复中的任务完成，或在触发审批时返回 `waiting_approval`；也支持 `taskIds` 配合 `waitMode`（`any` 或 `all`）批量等待并行任务。 |
| `get_task_status` | 查询指定任务或全部受管任务的最新状态及待审批请求。 |
| `cancel_task` | 取消正在运行的任务。 |
| `complete_host_task` | 提交宿主交接（host handoff）的执行结果（`taskId`、`status`、`outputText` / `error`，可选 `subagentConversationId`、`waitMs`），必须由宿主内置子代理实际执行后回报。 |
| `resolve_approval` | 对指定待审批操作执行“允许一次（`allow`）”或“拒绝（`deny`）”，支持单个 `approvalId`、批量 `approvalIds` 或按 `workflowId` 处理整条工作流。 |
| `inspect_task_diff` | 查看任务产生的 `changedFiles` 列表及统一 Diff 预览。 |
| `merge_task` | 将已完成 Worktree 任务的改动合并回主工作区（支持 `apply` 三路补丁、`merge_commit`、`squash` 或 `keep_branch`，可选选择性 `files`、`commitMessage`、`keepBranch` 与 `keepWorktree`）。 |
| `discard_task` | 丢弃指定任务在 Worktree 中的更改并清理临时分支与目录。 |
| `manage_worktree` | 盘点、零写入冲突预检、同步（`rebase` / `merge`）或清理受管与孤儿 Worktree（`action`：`list` / `preflight` / `sync` / `prune`）。 |
| `open_commander_panel` | 打开 Agent Commander 交互式控制面板（可指定 `workers`、`agents` 或 `usage` 分页）。 |
| `dispatch_workflow` | 提交动态 DAG 或协作模式（`dag`、`maker_checker`、`best_of_n`、`map_reduce`），支持 `dependsOn`、`workspaceMode`、`promptTemplate`、`onNodeError`、`budget`、人工门禁，以及节点级 `timeoutMs` / `maxRetries` / `fallbackChain` / `priority`。 |
| `wait_workflow` | 事件驱动等待工作流（`mode` 取 `all_done` 或 `any_event`，配合 `waitMs`），在审批、门禁、预算暂停、失败或完成时返回。 |
| `manage_workflow` | 工作流运行时控制：`status`、`add_nodes`、`approve_gate`、`retry_node`、`resume`、`pause`、`cancel`、`select_winner`、`spawn_conflict_resolver`、`prune_worktrees`。 |
| `merge_workflow` | 冲突矩阵预检（`dryRun: true`）与原子暂存合并（`dryRun: false`，`apply` 或 `merge_commit`，可选 `verifyCommand`），将工作流改动安全合入主工作区。 |

## 项目结构

```text
.
├── plugin/                  # Antigravity 插件清单、MCP 配置、规则、技能与图标
│   ├── assets/logo.svg
│   ├── mcp_config.json
│   ├── plugin.json
│   ├── rules/AGENTS.md
│   └── skills/agent-commander/SKILL.md
├── qoder-plugin/            # Qoder / Qoder CN 插件源码（.qoder-plugin/plugin.json、.mcp.json、技能与命令）
│   ├── .qoder-plugin/plugin.json
│   ├── .mcp.json
│   ├── assets/logo.svg
│   ├── commands/commander.md
│   ├── skills/agent-commander/SKILL.md
│   └── README.md
├── powertools-mod/          # Agy Powertools 伴生插件源码（plugin.json、subagent-adapter.json）
│   ├── plugin.json
│   ├── subagent-adapter.json
│   └── README.md
├── docs/upstream/           # 上游 RFC 提案、registry 收录草案与零依赖 ESM 原型
├── scripts/                 # 构建、插件安装与 ACP 冒烟测试脚本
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
│   ├── powertools-mod/      # Companion Subagent Adapter Protocol v1 适配器实现
│   ├── server/              # MCP 服务端、ACP/CLI 适配器、配置存储与预设、DSH 覆盖配置、Git Worktree、权限策略与任务管理器
│   ├── shared/              # 前后端共享 TypeScript 类型定义
│   └── ui/                  # 控制面板前端源码（HTML、CSS、TypeScript）
├── tests/                   # Vitest 单元测试
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## 开发与测试脚本

```bash
npm install
npm run typecheck            # TypeScript 类型检查（tsc --noEmit）
npm test                     # 运行单元测试（vitest run）
npm run build                # 构建 dist/server/index.mjs、单文件 dist/ui/commander.html 与 Powertools 适配器包
npm run build:qoder          # 组装并校验 dist/qoder-plugin/ 与 Qoder ZIP 包
npm run build:powertools     # 组装并校验 dist/agy-powertools-mods-agent-commander/ 与 ZIP 包
npm run install:plugin       # 构建并安装 Antigravity 插件到 ~/.gemini/config/plugins/agent-commander
npm run install:qoder        # 构建并安装 Qoder 插件（自动探测配置目录）
npm run install:qoder:cn     # 安装到 Qoder CN（~/.qoder-cn）
npm run install:qoder:global # 安装到 Qoder（~/.qoder）
npm run install:powertools   # 构建并安装 Agy Powertools 伴生插件（~/.gemini/config/plugins/）
npm run uninstall:powertools # 卸载已安装的 Agy Powertools 伴生插件
npm run smoke:dsh            # 针对本地 dsh 运行端到端 ACP 冒烟测试
npm run smoke:qoder          # 针对 dist/qoder-plugin/ 运行 Qoder MCP Apps 协议冒烟测试
npm run smoke:powertools     # 针对伴生适配器包运行 Companion Protocol v1 冒烟测试
```
