# Agent Commander

简体中文 | [English](./README.en.md) | [QQ 交流群](#交流群)

这是一个以 **Antigravity 完整插件**、**Qoder / Qoder CN 插件**、**Claude Code 插件**、**OpenAI Codex 插件**、**OpenCode 插件**和 **Agy Powertools 伴生适配器**六种形态分发的 MCP 服务/应用：以宿主 Agent 作为**总指挥官（Commander）**，统筹并调度外部编码 Agent（DSH、Qoder 桌面端、Qoder CLI、Claude Code、Codex、Gemini CLI、CodeBuddy、Qwen Code、Kimi CLI、Cursor Agent、GitHub Copilot CLI、OpenCode、Kiro、Junie、Goose、Auggie、Mistral Vibe、Cline、Factory Droid、Amp、Devin、OpenHands、Aider、Continue、Crush、Trae Agent 等，内置 43 个 ACP / CLI / 宿主子代理预设），提供分级权限管控、Git Worktree 隔离、多节点工作流编排以及统一的可视化控制面板；在 Claude Code、Codex、OpenCode 等不支持内联 MCP App 的宿主中，`open_commander_panel` 会自动切换到受 Token 保护的 **Localhost Web Control Panel** 并返回 `panelUrl`。

> **建议安装完整版插件以获得最佳体验**：如果你也在使用 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)，虽然可以单独安装伴生适配器（`agy-powertools-mods-agent-commander`），但仍**强烈建议安装（或并排安装）完整版 Agent Commander 插件**，以解锁完整可视化控制面板、单 Agent 默认模型/推理强度与配额管理、Git Worktree Diff 审查与合并、交互式高危审批、多任务工作流，以及 `antigravity-subagent` 内部宿主子代理（Orchestrator 模式）。

## 交流群

欢迎加入 Agent Commander QQ 交流群（群号：`172400725`），交流使用经验、插件配置与问题反馈：

<img src="./docs/assets/qq-group-qrcode.jpg" alt="Agent Commander QQ 交流群二维码（群号：172400725）" width="220" />

## 30 秒版本选择表

| 分发形态 | 核心组成 | 规则与加载方式 | 最适合 |
| --- | --- | --- | --- |
| **Antigravity 完整版**（`plugin/`） | 完整 MCP Server + 单文件 Commander 面板（`dist/ui/commander.html`）+ Worktree / Workflow / Quota / Usage 管理 | 精简常驻 `AGENTS.md`（约 15–25 行）+ 按需加载 `SKILL.md` | Antigravity IDE / App 用户；需要完整多 Agent 编排能力 |
| **Qoder / Qoder CN 插件**（`qoder-plugin/`） | 完整 MCP Server + Commander 面板 + 按需加载 `SKILL.md` 与 `/commander` 斜杠命令 | **零常驻 `AGENTS.md`** | Qoder Desktop / Qoder CN 用户 |
| **Claude Code 插件**（`claude-plugin/`） | 完整 MCP Server + Localhost Web Control Panel 回退 + 按需加载 `SKILL.md` 与 `/commander` 命令 | **零常驻 `CLAUDE.md` 规则** | Claude Code 用户；需要 Web 控制面板与多 Agent 编排 |
| **OpenAI Codex 插件**（`codex-plugin/`） | 完整 MCP Server + Localhost Web Control Panel 回退 + 按需加载 `SKILL.md` + 自动合并 `config.toml` | **零常驻规则文件** | OpenAI Codex 用户 |
| **OpenCode 插件**（`opencode-plugin/`） | 完整 MCP Server + Localhost Web Control Panel 回退 + 按需加载 `SKILL.md` 与 `/commander` 命令 + JSON/JSONC 配置合并（v2 与 `--legacy-schema`） | **零常驻规则文件** | OpenCode 用户 |
| **Agy Powertools 伴生版**（`powertools-mod/`） | 轻量 Subagent Adapter（`dist/adapter.mjs`）+ Companion Quota Protocol v1 + 与完整版共享 `usage-ledger.jsonl` 同步 | **零规则注入**：无 `AGENTS.md`、无 `SKILL.md`、无 `mcp_config.json` | Agy Powertools 用户；只需要 Subagent 路由与统一配额/用量胶囊（pills），不想要 MCP 工具或规则开销 |

> **安装入口**：Antigravity 完整版见[方式一：让 Agent 一键安装（推荐）](#方式一让-agent-一键安装推荐)与[方式二：手动从源码构建安装](#方式二手动从源码构建安装)；Qoder / Qoder CN 宿主见[安装为 Qoder / Qoder CN 插件](#安装为-qoder--qoder-cn-插件)；Claude Code 宿主见[安装为 Claude Code 插件](#安装为-claude-code-插件)；Codex 宿主见[安装为 OpenAI Codex 插件](#安装为-openai-codex-插件)；OpenCode 宿主见[安装为 OpenCode 插件](#安装为-opencode-插件)；Agy Powertools 用户见[作为 Agy Powertools 伴生插件安装](#作为-agy-powertools-伴生插件安装)。
>
> **安装包提示**：统一执行 `npm run build:release` 会依次构建全部 6 个平台包，并在 `dist/` 中生成 `agent-commander-antigravity-<version>.zip`、`agent-commander-qoder-<version>.zip`、`agent-commander-claude-code-<version>.zip`、`agent-commander-codex-<version>.zip`、`agent-commander-opencode-<version>.zip`、`agy-powertools-mods-agent-commander-<version>.zip`，每个 `.zip` 都配套 `.zip.sha256` 校验文件（`<hex>  <basename>` 格式，仅为完整性校验文件，不是插件本体），并写出记录全部产物、大小与 SHA-256 摘要的 `dist/release-manifest.json`。Antigravity 也可继续通过源码 `npm run install:plugin` 安装。GitHub 的 `Source code (zip)` / `Source code (tar.gz)` 快照不包含编译后的 `dist/`，普通用户无需下载。

## 核心特性

- **ACP 与 CLI 双适配器**：支持基于 Agent Client Protocol（ACP）JSON-RPC stdio 的持久化会话（支持 `session/resume` 与 `session/load` 回退），并支持多方言 NDJSON（`dsh`、`claude`、`codex`、`gemini`、`opencode`、`generic`）无头 CLI、权限档位参数映射与 `fallbackCommands` 命令别名回退。
- **内部宿主子代理（Orchestrator 模式）**：内置 `antigravity-subagent` 预设（协议 `host`），可将任务交回指挥官宿主自身的内置子代理（`invoke_subagent`）执行。`dispatch_task({ agentId: "antigravity-subagent", ... })` 以及使用该 `agentId` 的工作流节点会返回 `HOST HANDOFF REQUIRED` 块（建议的 `TypeName`/`Model`/`cwd` 与完整提示词），指挥官执行后通过 `complete_host_task` 回报真实最终报告。**对比官方 Orchestrator 模式的优势**：本质上是通过子代理**新开独立会话**执行子任务，**不会打断主会话、不掉主会话 Prompt 缓存（Cache）**；主会话只负责规划、派发与汇总，避免长任务执行过程的上下文污染和反复重建缓存，同时天然支持多子任务并行交接。Worktree 隔离、Diff 审查、合并、重试、工作流与待交接等待语义均与外部 Agent 一致，且不消耗外部 Token 配额。支持的 Antigravity 宿主模型目录：`Gemini Neon`、`Gemini Carbon`、`Gemini Helium`、`Gemini Hydrogen`（`Low`–`XHigh` 推理强度映射，`Gemini Carbon` 最高 `High`），以及 `Orchestrator (Neon)`、`Orchestrator (Carbon)` 与 `inherit`（跟随当前主会话模型）。
- **Antigravity CLI 预设（`agy`）**：`antigravity-acp`（`agy acp`，原生 ACP JSON-RPC stdio）与 `antigravity-cli`（无头 `agy -p`，支持 `--model`、`--effort`、`--mode` / `--dangerously-skip-permissions` 权限映射，默认禁用）。二者均需先在终端交互式运行一次 `agy` 完成登录。
- **内置 43 个 Agent 预设（按实机兼容度分级）**：包含 5 个实机验证（`verified`）、20 个标准 ACP 通用适配（`acp-standard`）与 18 个未实机验证 / Community（`experimental`）预设，覆盖内部宿主子代理、ACP、独立无头 CLI 与无头 CLI 回退；详见 [Preset 实机兼容分级说明](#preset-实机兼容分级说明)。
- **分级权限与高危审批策略**：提供 `read-only`（只读）、`workspace-write`（工作区写入）与 `full-access`（完全权限）三档权限；越界写入或高危终端命令会暂停并进入 `waiting_approval` 状态，等待用户明确点击“允许一次”或“拒绝”；待审批项支持按单个 `approvalId`、`approvalIds` 批量或按 `workflowId` 整条工作流统一处理。
- **上游限流冷却与附加目录边界对齐**：上游返回 `429` / `tpm_limited` / `resource_exhausted` 等瞬态限流时，任务会标记 `rateLimitKind: "transient_rate_limit"` 并让该 Agent 进入 `rpm_backoff` 冷却，排队任务与工作流重试自动等待（恢复同一 `sessionId` 可复用热 Prompt 缓存）；硬配额（`hard_quota_exhausted`）映射为 `hard_quota_blocked` 并立即故障切换。`additionalDirectories` 在文件写入与 Shell/Exec 命令（`cd`、重定向、递归删除）边界上完全一致，同时仍禁止删除允许根目录自身、`.git`、`.env` 等敏感目标。
- **Git Worktree 隔离与 Diff 审查工作流**：写入型任务默认自动创建独立的 Git Worktree 与临时分支，支持可配置的脏工作区策略（`dirtyPolicy`：`ask` / `snapshot-dirty` / `head` / `fail`）、资源复制与链接（`copyFiles`、`symlinkDirs`、`setupCommands`）、自定义基准引用/分支与跨任务 Worktree 复用（`reuseFromTaskId`）；支持异步并行派发（`waitMs: 0`）并通过 `wait_task({ taskIds, waitMode: "any" | "all" })` 批量等待、统一 Diff 预览（`inspect_task_diff`）、同会话上下文返工（`sessionId`）、多策略整合（`merge_task`：`apply` / `merge_commit` / `squash` / `keep_branch`，支持选择性 `files`、`commitMessage`、`keepBranch`、`keepWorktree`）、Worktree 生命周期治理（`manage_worktree`：`list` / `preflight` / `sync` / `prune`）以及一键丢弃清理（`discard_task`）。`dispatch_task` 还支持可选 `priority`、`timeoutMs` 与 `worktreeOptions`。
- **多任务工作流编排**：通过 `toolProfile` 在默认精简档（`compact`，10 个核心模型可见工具）与完整档（`full`，保留全部 17 个旧版模型可见工具：12 个既有单任务工具 + `complete_host_task` + 4 个工作流工具，100% 向后兼容）之间切换（详见 [MCP 工具一览](#mcp-工具一览)）：
  - `dispatch_workflow`：提交动态 DAG（`nodes` 通过 `dependsOn` 声明依赖）或高层协作模式（`pattern` 取 `dag` / `maker_checker` / `best_of_n` / `map_reduce`）。支持节点级 `workspaceMode`（`isolated` / `inherit` / `integrate` / `none`）、依赖提示词模板（`{{deps.<nodeId>.output}}`、`{{deps.<nodeId>.diffStat}}`、`{{deps.<nodeId>.changedFiles}}`、`{{deps.<nodeId>.diff}}` 与 `{{item.*}}`）、`onNodeError`（`continue_independent` / `fail_fast` / `pause_for_commander`）、工作流 `budget`（`maxTotalTokens`、`maxTotalCost`、`maxDurationMs`、`onExceed` 取 `pause` 或 `warn`），以及节点级 `timeoutMs`、`maxRetries`、`fallbackChain`、`priority` 和人工门禁节点。
  - `wait_workflow`：事件驱动等待（`mode` 取 `any_event` 或 `all_done`，配合 `waitMs`），在待审批、门禁暂停、预算暂停、失败或完成时立即返回。
  - `manage_workflow`：统一的运行时编排控制（`action` 支持 `status`、`add_nodes`、`approve_gate`、`retry_node`、`resume`、`pause`、`cancel`、`select_winner`、`spawn_conflict_resolver`、`prune_worktrees`）。
  - `merge_workflow`：跨分支冲突矩阵预检（`dryRun: true`）与原子暂存合并（`dryRun: false`，`strategy` 取 `apply` 或 `merge_commit`，可选 `verifyCommand`）；发生冲突或校验失败时主工作区保持不变。
- **调度池、容错与断点恢复**：全局 + 单 Agent 双层并发池（`maxConcurrentTasks`、`perAgentMaxConcurrency`）、优先级队列（返工与冲突解决节点以高优先级运行）以及滚动窗口 RPM 软退避排队。工作流失败节点会先在干净 Worktree 中重试，再按有序 `fallbackChain` 切换目标；超时、崩溃或硬配额拦截会自动故障切换，但**不会**在用户拒绝审批或显式取消后重试或回退。`workflows.json` 会在服务重启后保留已完成节点与 Worktree，并将中断的工作流暂停以等待 `manage_workflow({ workflowId, action: "resume" })`，`manage_workflow({ action: "prune_worktrees" })` 用于回收孤儿 Worktree。
- **拆分式任务持久化**：任务状态拆分为 `tasks-index.json` 索引、`tasks/<taskId>.json` 任务详情与滚动归档（rolling archive），全部采用原子写入；旧版 `tasks.json` 会自动无损迁移。
- **一体化 MCP App 控制面板与 Localhost Web 回退**：通过 `open_commander_panel` 启动单文件自包含 HTML 面板（`dist/ui/commander.html`），可在侧边栏或辅助面板中切换指挥模式、调整默认权限、探测模型并审批或合并任务。面板还提供调度池状态栏、批量审批操作、带轻量 SVG DAG 拓扑的 Workflow 卡片、Best-of-N Arena 方案对比与胜者合并、冲突矩阵预检与原子合并、孤儿 Worktree 清理，以及「Agent 与模型」分页中的并发、回退链与 MCP 工具集配置。在 Claude Code、Codex、OpenCode 宿主中，面板自动以受随机 Token 保护的 **Localhost Web Control Panel**（`http://127.0.0.1:<port>/?token=...`）提供，并在 `open_commander_panel` 的 `structuredContent.panelUrl` 中返回地址。
- **精简工具集与响应预算**：`toolProfile` 默认 `compact`（10 个核心模型可见工具），`full` 保留全部 17 个旧版工具；`list_agents` 默认仅返回本机已安装且启用的 Agent 与 `unavailableCount`，`wait_task` / Diff 超大输出会平滑截断并保留 `diffStat` 与 Commander 面板指引。

## Preset 实机兼容分级说明

内置 43 个 Agent 预设按实机兼容程度分为三档。分级仅表示验证覆盖范围，不改变预设 ID 或调用方式。

> **面板行为**：在 Commander 面板的 **Agent 与模型（Agents）** 分页中，`experimental` 预设默认折叠在 **未实机验证 / Community** 分组下；点击一次即可展开，也可直接搜索预设 ID。

### Tier 1 · `verified`（已实机验证，5 个）

已在本机真实运行时完成端到端实机验证：

- `antigravity-subagent` — 通过 Antigravity 内置子代理（`invoke_subagent`：`self` / `research` / `browser`）以 Orchestrator 模式执行任务（`complete_host_task` 回报）；支持宿主模型 `Gemini Neon` / `Gemini Carbon` / `Gemini Helium` / `Gemini Hydrogen`（`Low`–`XHigh` 推理强度映射，`Gemini Carbon` 最高 `High`）、`Orchestrator (Neon)` / `Orchestrator (Carbon)` 与 `inherit`。
- `dsh` — 通过持久化 ACP 运行 DeepSeek Harness（`dsh --profile acp`，默认）
- `dsh-headless` — DeepSeek Harness 单次无头 CLI 模式（`--profile headless --json`，默认禁用）
- `qoder-desktop` — Qoder 桌面端 / Qoder CN 桌面端内置 ACP 运行时（`--acp`）
- `qoder-cli` — Qoder CLI / Qoder CN CLI（`qodercli --acp`，别名回退 `qoderclicn --acp`）

### Tier 2 · `acp-standard`（标准 ACP 协议通用适配，20 个）

按标准 ACP 协议通用适配，已通过 Mock 子进程与协议单元测试，但未逐一在本机真实运行时验证；欢迎社区实机反馈：

- `claude-acp` — Claude Code ACP 适配器（`claude-code-acp`，别名回退 `claude-agent-acp`）
- `codex-acp` — OpenAI Codex ACP 适配器（`codex-acp`）
- `gemini-acp` — Google Gemini CLI 原生 ACP（`gemini --acp`；旧版可用 `--experimental-acp`）
- `antigravity-acp` — Antigravity CLI 原生 ACP（`agy acp`；需先在终端交互式运行一次 `agy` 完成登录）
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

### Tier 3 · `experimental`（未实机验证 / Community，18 个）

未在本机真实运行时逐一验证的 Community 预设；具体 CLI 版本、参数或登录流程可能需要按需调整。

#### 独立无头 CLI 预设（8 个）

- `claude-cli` — Claude Code 原生无头 CLI（`claude -p --output-format stream-json --verbose`、`--resume`、`--permission-mode`）
- `codex-cli` — OpenAI Codex 原生无头 CLI（`codex --ask-for-approval never --sandbox ... exec --json`、`exec resume`）
- `gemini-cli` — Google Gemini CLI 无头 `stream-json` 模式（`gemini -p --output-format stream-json`、`--resume`、`--approval-mode`）
- `amp-cli` — Sourcegraph Amp 无头 CLI（`amp --execute --stream-json`，支持 `threads continue` 续聊）
- `aider-cli` — Aider 单次无头 CLI（`aider --message --yes-always --no-auto-commits`）
- `continue-cli` — Continue CLI `cn` 无头模式（`cn -p --silent`）
- `crush-cli` — Charm Crush 无头 CLI（`crush run --session`）
- `trae-cli` — Trae Agent 无头 CLI（`trae-cli run`）

#### 无头 CLI 回退预设（10 个，默认禁用，与上方已启用的对应 ACP 预设并存）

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

此外，可在控制面板中自由注册和编辑自定义 ACP / CLI 外部 Agent。

## 本地模型治理（Local Model Governance）

可在不修改 Agent 定义、也不清理探测缓存的前提下，对本机模型列表进行统一治理（隐藏、拉黑、置顶、分档与备注）：

- **配置来源**：`config.json` 中的全局 `settings.modelGovernance` 与 Per-Agent `agent.modelGovernance`，以及可选的只读 `<dataDir>/model-governance.json`（`<dataDir>` 为 Agent Commander 数据目录，例如 `~/.gemini/antigravity/plugin_data/agent-commander/`）。外部 `model-governance.json` 会被只读加载并自动合并，**零网络请求、零磁盘写入**，适合外部脚本维护；规则立即生效，**无需清除 `probe-cache.json`**（探测缓存始终保留原始模型列表，读取时再应用治理）。
- **规则字段**：`hiddenModels`（仅从默认列表隐藏，显式指定仍可运行）、`blockedModels`（从列表隐藏并拒绝调用，返回 `model-blocked`）、`pinnedModels`（按顺序置顶）、`modelTiers`（`模型=分档`，如 `claude-opus-4-6=high`）、`modelNotes`（`模型=备注`，如 `claude-opus-4-6=AA:44 性价比主力`），支持 `*` / `?` 通配符与 `agents` 按 Agent ID 的专属规则。
- **控制面板 UI**：在「Agent 与模型」分页的 **全局模型治理** 卡片中配置全局规则（保存时保留 `config.json` 中已有的 `modelGovernance.agents`）；在每个 Agent 的编辑表单中展开 **模型治理（隐藏 / 拉黑 / 置顶 / 分档备注，可选）** 配置专属规则。模型下拉列表会显示 `★`、`[分档]` 与备注，Agent 卡片会显示 `已隐藏 N` / `已拉黑 M` 徽标。
- **MCP 查询**：`list_agents({ includeHiddenModels: true })` 会返回被隐藏或拉黑的模型并带 `hidden` / `blocked` 标记；默认仍只返回可见模型。

示例 `<dataDir>/model-governance.json`：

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

## 安装方法

按上方[30 秒版本选择表](#30-秒版本选择表)选定分发形态后，按对应小节安装。

### 环境要求

- **Node.js 22+** 与 **npm**
- **Git**（用于自动 Worktree 隔离、Diff 检查与合并工作流）
- **Antigravity**、**Qoder / Qoder CN**、**Claude Code**、**OpenAI Codex** 和/或 **OpenCode**（按所选分发形态选择对应宿主环境）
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

执行 `npm run install:plugin` 时，会先后运行 `scripts/build.mjs`（编译服务端 `dist/server/index.mjs` 与单文件控制面板 `dist/ui/commander.html`）以及 `scripts/install-plugin.mjs`，将插件安装到 `~/.gemini/config/plugins/agent-commander`。持久化配置、任务与工作流状态单独保存在 `~/.gemini/config/plugin-data/agent-commander`（或在 Antigravity 运行时由 `${PLUGIN_DATA}` 指定）；任务状态拆分为 `tasks-index.json` 索引、`tasks/<taskId>.json` 详情与滚动归档并采用原子写入，旧版 `tasks.json` 会自动无损迁移。重新构建安装不会覆盖已有配置。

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

### 安装为 Claude Code 插件

仓库自带原生 Claude Code 插件包 `claude-plugin/`：清单在 `.claude-plugin/plugin.json`，MCP 服务在 `.mcp.json` 中声明（`${CLAUDE_PLUGIN_ROOT}/dist/server/index.mjs --host=claude`），并附带按需加载的 `agent-commander` 技能与 `/commander` 命令；**不写入任何常驻 `CLAUDE.md`**。

**方式一：直接加载解压目录（免全局安装）** — 从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-claude-code-<version>.zip`，解压后直接运行：

```bash
claude --plugin-dir <解压目录>
```

压缩包根目录即插件根目录（含 `.claude-plugin/plugin.json`、`.mcp.json`、`skills/`、`commands/`、`scripts/install.mjs`、`dist/server/index.mjs` 与 `dist/ui/commander.html`），无需 `npm install`。

**方式二：用户级安装（零依赖脚本，直接在 Release ZIP 解压目录内执行）**：

```bash
node scripts/install.mjs
node scripts/install.mjs --config-dir "/path/to/.claude" --claude-json "/path/to/.claude.json"
node scripts/install.mjs --dry-run     # 只打印将写入的路径与 JSON 变化，不落盘
node scripts/install.mjs --uninstall   # 移除 MCP 条目、插件、技能与命令
node scripts/install.mjs --help
```

默认会把自包含插件复制到 `<configDir>/plugins/agent-commander/`，安装 `<configDir>/skills/agent-commander/SKILL.md` 与 `<configDir>/commands/commander.md`，并安全合并 `~/.claude.json` 中的 `mcpServers.commander`（保留全部已有键与其它 MCP 服务）。`<configDir>/plugins/data/` 永远不会被改动。脚本还会提示可直接运行 `claude --plugin-dir <解压目录>`。

**方式三：项目级安装**：

```bash
node scripts/install.mjs --project <项目目录>
node scripts/install.mjs --project <项目目录> --uninstall
```

会写入 `<项目目录>/.mcp.json`（合并 `mcpServers.commander`）、`<项目目录>/.claude/skills/agent-commander/SKILL.md`、`<项目目录>/.claude/commands/commander.md`，并把运行时复制到 `<项目目录>/.claude/plugins/agent-commander/`。

从源码仓库构建与安装：

```bash
npm install
npm run build:claude     # 生成 dist/claude-plugin/ 与 dist/agent-commander-claude-code-<version>.zip(.sha256)
npm run install:claude   # 构建并调用 dist/claude-plugin/scripts/install.mjs
```

在 Claude Code 中使用 `/commander` 或直接提出委派需求。由于 Claude Code 不支持内联 MCP App，`open_commander_panel` 会启动 **Localhost Web Control Panel**，并在 `structuredContent.panelUrl` 返回 `http://127.0.0.1:<port>/?token=...`（同时尝试自动打开默认浏览器，可用 `AGENT_COMMANDER_NO_OPEN_BROWSER=1` 禁用）；把返回的 URL 粘贴到浏览器即可打开完整控制面板。Token 为仅限本机 `127.0.0.1` 的敏感凭据，请勿分享。以中文为主的完整说明见 [`claude-plugin/README.md`](./claude-plugin/README.md)。

### 安装为 OpenAI Codex 插件

仓库自带原生 Codex 插件包 `codex-plugin/`：清单在 `.codex-plugin/plugin.json`，MCP 服务在 `.mcp.json` 中声明（`${CODEX_PLUGIN_ROOT}/dist/server/index.mjs --host=codex`），并附带按需加载的 `agent-commander` 技能；**不注入常驻规则文件**。

**Release ZIP 安装（零依赖脚本）** — 从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-codex-<version>.zip`，解压到本地目录后直接执行：

```bash
node scripts/install.mjs
node scripts/install.mjs --codex-home "/path/to/.codex"
node scripts/install.mjs --dry-run     # 只打印将写入的路径与 TOML 块，不落盘
node scripts/install.mjs --uninstall   # 移除 config.toml 中的 commander 配置块并删除插件与技能
node scripts/install.mjs --help
```

默认 `<codexHome>` 为 `CODEX_HOME` 或 `~/.codex`。脚本会把自包含插件复制到 `<codexHome>/plugins/agent-commander/`，安装 `<codexHome>/skills/agent-commander/SKILL.md`，并在 `<codexHome>/config.toml` 中合并 `[mcp_servers.commander]` 与 `[mcp_servers.commander.env]`：

```toml
[mcp_servers.commander]
command = "node"
args = ["<CODEX_HOME>/plugins/agent-commander/dist/server/index.mjs", "--host=codex"]
startup_timeout_sec = 30
tool_timeout_sec = 180

[mcp_servers.commander.env]
NODE_USE_ENV_PROXY = "0"
```

脚本会**完整保留已有 TOML 注释、顶层键与其它 `[sections]`**；路径统一使用正斜杠（`/`）以避免 Windows 转义问题；`<codexHome>/plugins/data/` 永远不会被改动。

也可以手动用 `codex mcp add` 注册同一个 MCP 服务：

```bash
codex mcp add commander \
  --env NODE_USE_ENV_PROXY=0 \
  -- node /abs/path/to/agent-commander/dist/server/index.mjs --host=codex
```

从源码仓库构建与安装：

```bash
npm install
npm run build:codex     # 生成 dist/codex-plugin/ 与 dist/agent-commander-codex-<version>.zip(.sha256)
npm run install:codex   # 构建并调用 dist/codex-plugin/scripts/install.mjs
```

在 Codex 中使用时，`open_commander_panel` 会启动 **Localhost Web Control Panel** 并在 `structuredContent.panelUrl` 返回受 Token 保护的本地 URL（`hostPlatform: "codex"`），同时尝试打开默认浏览器；若浏览器未打开，请把 `panelUrl` 粘贴到浏览器访问。Token 仅限本机使用，请勿外泄。以中文为主的完整说明见 [`codex-plugin/README.md`](./codex-plugin/README.md)。

### 安装为 OpenCode 插件

仓库自带原生 OpenCode 插件包 `opencode-plugin/`：元数据在 `opencode-plugin.json`，参考配置片段在 `opencode.mcp.json`（严格遵循 `https://opencode.ai/config.json` v2 schema 的 `mcp.servers.commander`），并附带技能与 `/commander` 命令；**不注入常驻规则文件**。

**Release ZIP 安装（零依赖脚本）** — 从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-opencode-<version>.zip`，解压到本地目录后直接执行：

```bash
node scripts/install.mjs
node scripts/install.mjs --config-dir "/path/to/opencode"
node scripts/install.mjs --project <项目目录>
node scripts/install.mjs --legacy-schema   # 旧版 OpenCode v1：写入扁平 mcp.commander、enabled: true、timeout: 180000
node scripts/install.mjs --dry-run         # 只打印路径与 JSON 变化，不落盘
node scripts/install.mjs --uninstall       # 移除配置条目与已安装文件
node scripts/install.mjs --help
```

配置目录解析优先级：`--config-dir` → `OPENCODE_CONFIG_DIR` → `$XDG_CONFIG_HOME/opencode` → `~/.config/opencode`。默认会把自包含插件复制到 `<configDir>/plugins/agent-commander/`，安装 `<configDir>/skills/agent-commander/SKILL.md` 与 `<configDir>/commands/commander.md`，安全解析已有 `<configDir>/opencode.json`（支持字符串外的 `//`、`/* */` 注释与尾随逗号），合并 OpenCode v2 的 `mcp.servers.commander`（包含 `disabled: false` 与 `timeout: { startup: 30000, execution: 180000 }`），保留所有其它键并原子写入。`<configDir>/plugin-data/` 永远不会被改动。

`--project <项目目录>` 会写入 `<项目目录>/opencode.json`、`<项目目录>/.opencode/skills/agent-commander/SKILL.md` 与 `<项目目录>/.opencode/commands/commander.md`，并把运行时复制到 `<项目目录>/.opencode/plugins/agent-commander/`；`--uninstall` 会从 `opencode.json` 移除 `commander` 条目并删除已安装文件，同时保留其它键。

从源码仓库构建与安装：

```bash
npm install
npm run build:opencode    # 生成 dist/opencode-plugin/ 与 dist/agent-commander-opencode-<version>.zip(.sha256)
npm run install:opencode  # 构建并调用 dist/opencode-plugin/scripts/install.mjs
```

在 OpenCode 中使用 `/commander` 或直接提出委派需求时，`open_commander_panel` 会启动 **Localhost Web Control Panel** 并在 `structuredContent.panelUrl` 返回受 Token 保护的本地 URL（`hostPlatform: "opencode"`）；把返回的 URL 粘贴到浏览器即可使用完整控制面板。Token 仅限本机使用，请勿外泄。以中文为主的完整说明见 [`opencode-plugin/README.md`](./opencode-plugin/README.md)。

### 作为 Agy Powertools 伴生插件安装

如果你已安装 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)（`v2.20.0-beta+`），可以将本仓库提供的独立伴生适配器（`agy-powertools-mods-agent-commander`）并排安装到 `~/.gemini/config/plugins/`，直接在 Powertools 原生子智能体模型选择器与官方 MCP 中调用本机全部已安装且启用的外部编码 Agent（涵盖全部 42 个内置 ACP / CLI 预设：`DSH`、`Qoder Desktop/CLI`、`Claude Code`、`Codex`、`Gemini CLI`、`CodeBuddy`、`Qwen Code`、`Kimi CLI`、`Cursor Agent`、`GitHub Copilot CLI`、`OpenCode`、`Kiro`、`Junie`、`Goose`、`Auggie`、`Mistral Vibe`、`Cline`、`Factory Droid`、`Amp`、`Devin`、`OpenHands`、`Aider`、`Continue`、`Crush`、`Trae Agent` 等，`mod:agent-commander::*`）。

> **强烈建议同时并排安装完整版 [Agent Commander](https://github.com/buguoshixc/agent-commander) 插件**：伴生插件只提供 Powertools 子智能体桥接；并排安装完整版后可获得完整可视化控制面板、单 Agent 默认模型/推理强度与配额管理（只读同步到伴生插件）、Git Worktree Diff 审查与合并、交互式高危审批、多任务工作流，以及 `antigravity-subagent` 内部宿主子代理（Orchestrator 模式）。安装方式见上方[方式一：让 Agent 一键安装（推荐）](#方式一让-agent-一键安装推荐)或 [`powertools-mod/README.md`](./powertools-mod/README.md)。

#### 方式一：下载预构建 Release ZIP（推荐，免 `npm install`）

1. 前往 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agy-powertools-mods-agent-commander-<version>.zip` 与对应的 `agy-powertools-mods-agent-commander-<version>.zip.sha256`（例如 `0.12.1`）。
2. 校验 SHA-256 指纹：
   ```powershell
   # Windows PowerShell
   Get-FileHash -Algorithm SHA256 .\agy-powertools-mods-agent-commander-0.12.1.zip
   Get-Content .\agy-powertools-mods-agent-commander-0.12.1.zip.sha256
   ```
   ```bash
   # Linux / macOS
   sha256sum -c agy-powertools-mods-agent-commander-0.12.1.zip.sha256
   # macOS 也可用: shasum -a 256 -c agy-powertools-mods-agent-commander-0.12.1.zip.sha256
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
- **伴生配额协议 v1**：`subagent-adapter.json` 声明 `capabilities.quota: true`，支持只读 `action: "quota"`（也可运行 `node .../dist/adapter.mjs quota`）；仅本地只读配置与账本，**零网络请求、零外部子进程**（不探测命令、不启动任何 ACP/CLI 进程）。
- **共享用量账本同步**：非临时 `run` 调用除写入伴生插件私有 `usage-ledger.jsonl` 外，当完整版 `agent-commander` 数据目录存在时，会把同一 `entry.id` 的账本记录镜像追加到 `agent-commander/usage-ledger.jsonl`，合并读取按 `entry.id` 去重不重复计数；`ephemeral: true` 调用仍严格零落盘（不写入也不镜像）。
- **`#790` 自动刷新信号**：完整版插件在配额编辑/删除或重置账本时，向 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/settings.json` 写入仅含非敏感元数据的轻量信号（`schemaVersion`、`source`、`quotaRevision`、`quotaUpdatedAt`、`configuredAgents`；零凭据/密钥/Prompt），供 Powertools 自动刷新配额展示。
- **路径与卸载**：仅可选只读 `~/.gemini/antigravity/plugin_data/agent-commander/config.json` 与 `usage-ledger.jsonl`（不存在时回退至 `~/.gemini/config/plugin-data/agent-commander/`，两处均兼容旧版 `settings.json`），私有缓存、会话映射、账本与刷新信号存放在 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`；运行 `npm run uninstall:powertools` 或直接删除目录即可彻底卸载，详情见 [`powertools-mod/README.md`](./powertools-mod/README.md)。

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

Claude Code、Codex 与 OpenCode 三个多平台分发包的安装器生命周期（`--dry-run`、安装、幂等重装、卸载与数据目录保护）以及打包服务端 / Localhost Web Control Panel 端到端验证由 `smoke:hosts` 覆盖（需先执行 `npm run build:release`）：

```bash
npm run build:release
npm run smoke:hosts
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

在 **Claude Code / OpenAI Codex / OpenCode** 中，调用 `open_commander_panel` 会启动受随机 Token 保护的 **Localhost Web Control Panel**，并在 `structuredContent.panelUrl` 返回形如 `http://127.0.0.1:<port>/?token=<hex>&tab=workers` 的地址（同时尝试自动打开默认浏览器，可用 `AGENT_COMMANDER_NO_OPEN_BROWSER=1` 禁用）。把该 URL 粘贴到浏览器即可获得与完整版一致的交互式控制面板；Token 仅限本机 `127.0.0.1`，请勿分享给不可信方。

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

服务端通过 `toolProfile` 控制模型可见工具集：默认精简档为 10 个核心工具，完整档保留 17 个旧版模型可见工具（12 个既有单任务工具 + `complete_host_task` + 4 个工作流工具）；控制面板专用操作由仅应用可见的辅助工具提供。

### 工具集档位（`toolProfile`）

`toolProfile` 默认为 `"compact"`。

| 档位 | 模型可见工具 | 说明 |
| --- | --- | --- |
| `"compact"`（默认） | **10** 个核心工具：`list_agents`、`dispatch_task`、`wait_task`、`manage_task`、`dispatch_workflow`、`wait_workflow`、`manage_workflow`、`manage_worktree`、`resolve_approval`、`open_commander_panel` | 精简默认上下文；覆盖任务派发/等待、工作流、Worktree、审批与面板入口。 |
| `"full"` | **17** 个旧版模型可见工具（见下方工具表） | 保留全部旧版工具，100% 向后兼容。 |

实时切换方式：

- **Commander 面板**：**Agent 与模型（Agents）** 分页 → 运行时配置 → `MCP 工具集: 精简 (10) | 完整 (17)`。
- **`config.json`**：设置 `"toolProfile": "compact"`（默认）或 `"full"`。

### 响应预算与按需加载

- **`list_agents` 默认精简返回**：仅返回本机已安装且启用的 Agent，并附带 `unavailableCount`；需要查看未安装/不可用 Agent 时显式传入 `includeUnavailable: true`，需要配额与用量数据时传入 `includeUsage: true`。
- **超大输出平滑截断**：`wait_task` 与 Diff 输出超过预算时自动截断，保留 `diffStat` 摘要并给出打开 Commander 面板的指引，避免撑爆上下文。
- **规则按需加载**：Antigravity 完整版常驻精简 `AGENTS.md`（约 15–25 行）并按需加载 `SKILL.md`；Qoder、Claude Code、Codex 与 OpenCode 插件均零常驻规则文件（无 `AGENTS.md` / `CLAUDE.md` 规则注入），通过按需 `SKILL.md`（Qoder / Claude Code / OpenCode 另含 `/commander` 命令）工作；Agy Powertools 伴生版严格零规则注入（无 `AGENTS.md`、无 `SKILL.md`、无 `mcp_config.json`）。

### 工具表（`full` 档旧版 17 工具）

下表列出 `full` 档保留的 17 个旧版模型可见工具；`compact` 档使用上方 10 个核心工具，其中 `manage_task` 是精简档的集中式任务管理入口，其余 9 个工具与 `full` 档共享。

| 工具名 | 说明 |
| --- | --- |
| `list_agents` | 检查指挥模式状态、默认设置、当前任务与待审批项，并探测外部 Agent 及其可用模型/推理强度；默认仅返回本机已安装且启用的 Agent 与 `unavailableCount`（可选 `includeUnavailable` / `includeUsage`）。 |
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
├── .github/workflows/ci.yml # GitHub Actions 跨平台 CI（Ubuntu + Windows，版本同步/类型检查/测试/构建/冒烟）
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
├── claude-plugin/           # Claude Code 插件源码（.claude-plugin/plugin.json、.mcp.json、技能、命令与安装器）
│   ├── .claude-plugin/plugin.json
│   ├── .mcp.json
│   ├── assets/logo.svg
│   ├── commands/commander.md
│   ├── skills/agent-commander/SKILL.md
│   ├── scripts/install.mjs
│   └── README.md
├── codex-plugin/            # OpenAI Codex 插件源码（.codex-plugin/plugin.json、.mcp.json、技能与安装器）
│   ├── .codex-plugin/plugin.json
│   ├── .mcp.json
│   ├── assets/logo.svg
│   ├── skills/agent-commander/SKILL.md
│   ├── scripts/install.mjs
│   └── README.md
├── opencode-plugin/         # OpenCode 插件源码（opencode-plugin.json、opencode.mcp.json、技能、命令与安装器）
│   ├── opencode-plugin.json
│   ├── opencode.mcp.json
│   ├── assets/logo.svg
│   ├── commands/commander.md
│   ├── skills/agent-commander/SKILL.md
│   ├── scripts/install.mjs
│   └── README.md
├── powertools-mod/          # Agy Powertools 伴生插件源码（plugin.json、subagent-adapter.json）
│   ├── plugin.json
│   ├── subagent-adapter.json
│   └── README.md
├── docs/upstream/           # 上游 RFC 提案、registry 收录草案与零依赖 ESM 原型
├── scripts/                 # 构建、插件安装与 ACP 冒烟测试脚本
│   ├── lib/zip.mjs         # 纯 Node ZIP 构建/校验、SHA-256、技能与单文件 UI 校验助手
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
npm run check:version        # 校验 10 个版本位置与 package.json 版本同步
npm run typecheck            # TypeScript 类型检查（tsc --noEmit）
npm test                     # 运行单元测试（vitest run）
npm run build                # 构建 dist/server/index.mjs、单文件 dist/ui/commander.html 与 Powertools 适配器包
npm run build:antigravity    # 组装并校验 dist/antigravity-plugin/ 与 Antigravity ZIP 包
npm run build:claude         # 组装并校验 dist/claude-plugin/ 与 Claude Code ZIP 包
npm run build:codex          # 组装并校验 dist/codex-plugin/ 与 Codex ZIP 包
npm run build:opencode       # 组装并校验 dist/opencode-plugin/ 与 OpenCode ZIP 包
npm run build:qoder          # 组装并校验 dist/qoder-plugin/ 与 Qoder ZIP 包
npm run build:powertools     # 组装并校验 dist/agy-powertools-mods-agent-commander/ 与 ZIP 包
npm run build:release        # 构建全部 6 个平台包、全部 .zip.sha256 与 dist/release-manifest.json
npm run install:plugin       # 构建并安装 Antigravity 插件到 ~/.gemini/config/plugins/agent-commander
npm run install:claude       # 构建并安装 Claude Code 插件（支持透传 --config-dir / --project / --dry-run / --uninstall 等）
npm run install:codex        # 构建并安装 Codex 插件（支持透传 --codex-home / --dry-run / --uninstall 等）
npm run install:opencode     # 构建并安装 OpenCode 插件（支持透传 --config-dir / --project / --legacy-schema / --dry-run / --uninstall 等）
npm run install:qoder        # 构建并安装 Qoder 插件（自动探测配置目录）
npm run install:qoder:cn     # 安装到 Qoder CN（~/.qoder-cn）
npm run install:qoder:global # 安装到 Qoder（~/.qoder）
npm run install:powertools   # 构建并安装 Agy Powertools 伴生插件（~/.gemini/config/plugins/）
npm run uninstall:powertools # 卸载已安装的 Agy Powertools 伴生插件
npm run smoke:dsh            # 针对本地 dsh 运行端到端 ACP 冒烟测试
npm run smoke:hosts          # 针对 Claude Code / Codex / OpenCode 包运行安装器 + MCP + Web 面板端到端冒烟测试
npm run smoke:qoder          # 针对 dist/qoder-plugin/ 运行 Qoder MCP Apps 协议冒烟测试
npm run smoke:powertools     # 针对伴生适配器包运行 Companion Protocol v1 冒烟测试
```
