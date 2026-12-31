# Agent Commander（Qoder / Qoder CN 插件）

以总指挥官模式调度外部编码 Agent：Qoder 负责需求澄清、只读探索、任务拆解、Diff 审查与最终汇报，具体的编码、重构、调试、测试与命令执行通过 `commander` MCP 服务派发给 DSH、Qoder 桌面端、Qoder CLI、Claude Code、Codex、OpenCode、Gemini CLI 等 Worker；配合分级权限审批与 Git Worktree 隔离，避免多个 Worker 互相覆盖工作区。除单任务工具外，还支持多节点工作流编排（DAG、Maker-Checker、Best-of-N Arena、Map-Reduce）、并发调度队列、回退链、断点恢复与原子合并。

## 前置条件

- **Node.js 22+**：Qoder 通过 `node` 启动包内的 MCP 服务（`dist/server/index.mjs`）。
- **Git**：Worktree 隔离、Diff 审查与合并需要。
- **Qoder 或 Qoder CN**（桌面端 / CLI 均可）。
- 至少一个可用 Worker。没有外部 Agent 时可关闭指挥模式，由 Qoder 自己完成工作。

## 安装

### 方式一：仓库内构建并本地安装（推荐）

```bash
npm install
npm run install:qoder      # 构建 + 打包 + 安装（自动选择配置目录，默认 ~/.qoder）
npm run install:qoder:cn   # 安装到 Qoder CN：~/.qoder-cn
npm run install:qoder:global
```

只打包、不安装时可执行 `npm run build && npm run build:qoder`，产物为 `dist/qoder-plugin/` 与 `dist/agent-commander-qoder-<version>.zip`。

`install:qoder*` 会完成三件事，且只写这三处：

1. 复制插件到 `<配置目录>/plugins/cache/local/agent-commander/<version>/`；
2. 在 `<配置目录>/plugins/installed_plugins_v2.json` 中注册 `agent-commander@local`（保留 `version: 2` 与所有已有插件）；
3. 在 `<配置目录>/settings.json` 中设置 `enabledPlugins["agent-commander@local"] = true`（保留其它全部配置、providers 与已启用插件）。

`<配置目录>/plugins/data/` 不会被改动，升级不会丢失任务与配置状态。

可选参数：

```bash
node scripts/install-qoder-plugin.mjs --edition cn|global
node scripts/install-qoder-plugin.mjs --config-dir "/path/to/.qoder"
node scripts/install-qoder-plugin.mjs --dry-run   # 只打印将要写入的路径与 JSON，不落盘
```

配置目录解析优先级：`--config-dir` → `--edition cn`（`QODERCN_CONFIG_DIR` 或 `~/.qoder-cn`）/ `--edition global`（`QODER_CONFIG_DIR` 或 `~/.qoder`）→ 自动探测（`QODER_CONFIG_DIR` → `QODERCN_CONFIG_DIR` → 存在 `~/.qoder-cn` 则用它 → 否则 `~/.qoder`）。

### 方式二：交给 Qoder CLI 安装打包目录

```bash
npm run build && npm run build:qoder
qoder plugins install ./dist/qoder-plugin
# Qoder CN CLI：
qoderclicn plugins install ./dist/qoder-plugin
```

看到 `Plugin "agent-commander@local" installed successfully. Run /plugins reload to apply.` 即安装成功。

### 方式三：离线 ZIP 分发

`npm run build && npm run build:qoder` 会产出 `dist/agent-commander-qoder-<version>.zip`。压缩包内 `.qoder-plugin/plugin.json`、`.mcp.json`、`dist/server/index.mjs`、`dist/ui/commander.html` 均直接位于根目录（没有外层包装目录），解压后即可用方式二安装。

## 打开控制面板

- 左侧边栏 **More → Agent Commander**
- 会话右侧边栏 **+ → Apps → Agent Commander**
- 对话中输入 `/commander`，或直接说“打开 Agent Commander 面板 / 检查已安装的外部 Agent”
- 也可以让 Qoder 直接调用 `open_commander_panel` 工具

> 安装或更新插件后，请**新建会话或重启 Qoder**（CLI 中可执行 `/plugins reload`）再打开面板。

## 面板里能做什么

- **指挥模式**（`commanderEnabled`）：开启后 Qoder 只做规划与审查，实现类工作交给 Worker。
- **默认权限**：`read-only` / `workspace-write` / `full-access`；越界写入与高危命令会暂停为 `waiting_approval`，需要你确认“允许一次”或“拒绝”。
- **Agent 与模型**：支持在顶部默认路由以及**每个 Agent 卡片和编辑表单中独立配置默认模型与默认推理强度**（切换默认外部 Agent 时保留并自动载入各 Agent 已保存的配置，不再局限于默认路由）；支持内置 `antigravity-subagent` Host 预设（覆盖 `Gemini Neon` / `Gemini Carbon` / `Gemini Helium` / `Gemini Hydrogen`、`Orchestrator (Neon)` / `Orchestrator (Carbon)` 与 `inherit` 及对应推理强度映射）；可刷新探测，或注册自定义 ACP（JSON-RPC stdio）/ CLI Agent。
- **并发与回退配置**（「Agent 与模型」分页）：配置全局/单 Agent 并发池上限（`maxConcurrentTasks`、`perAgentMaxConcurrency`）、RPM 软退避（`rpmBackoffEnabled`、`rpmBackoffMaxWaitMs`）、默认任务超时，以及按 Agent 配置有序回退链（`fallbackChains`）。
- **调度池状态栏**：实时查看全局与各 Agent 的运行/排队数量、排队原因（`global_limit` / `agent_limit` / `rpm_backoff`）及预计重试时间。
- **批量审批**：并行 Worker 同时暂停时，可按任务或整个工作流批量执行“允许一次”或“拒绝”，并展示每个操作的风险摘要与原因。
- **运行看板**：查看运行中的任务、变更文件、统一 Diff，并执行合并、同会话返工或丢弃；同时展示 Workflow 卡片与轻量 SVG DAG 拓扑、最佳候选对比（Best-of-N Arena）及胜者合并、跨分支冲突矩阵预检与原子合并、孤儿 Worktree 清理。
- **用量与额度**（「用量与额度」分页）：查看用量 KPI、趋势、单 Agent 配额监控，编辑配额与计价，导出（JSON/CSV）或重置用量账本。

## 多任务编排（Workflow）

默认 `toolProfile: "compact"` 仅暴露 **10 个扁平模型可见工具**（`list_agents`、`dispatch_task`、`wait_task`、`manage_task`、`dispatch_workflow`、`wait_workflow`、`manage_workflow`、`manage_worktree`、`resolve_approval`、`open_commander_panel`）；在 `config.json` 或控制面板中设置 `toolProfile: "full"` 可恢复全部 **17 个旧版独立工具**（100% 向后兼容）。

在保留全部既有单任务工具（含新增 `complete_host_task`，共 13 个，100% 向后兼容）的基础上，连同 4 个模型可见工作流工具，共 17 个模型可见工具，并附带若干向后兼容的批量能力扩展：

| 工具 | 说明 |
| --- | --- |
| `dispatch_workflow` | 提交动态 DAG 或高层协作模式：`pattern` 支持 `dag`（默认）、`maker_checker`、`best_of_n`、`map_reduce`。DAG 的 `nodes` 通过 `dependsOn` 声明依赖；`workspaceMode` 支持 `isolated` / `inherit` / `integrate` / `none`；`promptTemplate` 支持 `{{deps.<nodeId>.output}}`、`{{deps.<nodeId>.diffStat}}`、`{{deps.<nodeId>.changedFiles}}`、`{{deps.<nodeId>.diff}}` 以及 Map-Reduce 的 `{{item}}` / `{{item.*}}`；支持 `onNodeError`（`continue_independent` 默认 / `fail_fast` / `pause_for_commander`）、`budget`（`maxTotalTokens`、`maxTotalCost`、`maxDurationMs`、`onExceed` 取 `pause` 或 `warn`），以及节点级 `timeoutMs`、`maxRetries`、`fallbackChain`、`priority`。 |
| `wait_workflow` | 事件驱动等待（`mode` 取 `any_event` 或 `all_done`，配合 `waitMs`）；在待审批、门禁等待、预算暂停、失败或完成时立即返回，无需轮询或重复提交。 |
| `manage_workflow` | 统一的运行时编排控制，`action` 支持 `status`、`add_nodes`、`approve_gate`、`retry_node`、`resume`、`pause`、`cancel`、`select_winner`、`spawn_conflict_resolver`、`prune_worktrees`。 |
| `merge_workflow` | 跨分支冲突矩阵预检（`dryRun: true`）与原子暂存合并（`dryRun: false`、`strategy` 取 `apply` 或 `merge_commit`、可选 `verifyCommand`）；发生冲突或校验失败时主工作区保持不变，暂存 Worktree 会保留以便排查，冲突场景还可调用 `spawn_conflict_resolver` 生成解决节点。 |

**向后兼容的工具增强**：

- `dispatch_task`：新增可选 `priority`、`timeoutMs` 与 `worktreeOptions`（`dirtyPolicy`、`baseRef`、`branchName`、`reuseFromTaskId`、`copyFiles`、`symlinkDirs`、`setupCommands`）；默认 `dirtyPolicy: "ask"` 在主工作区有未提交改动时返回 `requiresDirtyDecision` 与 `dirtyFiles`，不会创建 Worktree 或启动 Worker。
- `wait_task`：除单个 `taskId` 外，也接受 `taskIds: string[]` 与 `waitMode: "any" | "all"` 批量等待并行派发任务。
- `resolve_approval`：除单个 `approvalId` 外，也接受 `approvalIds: string[]` 或 `workflowId`，对并行 Worker 批量允许/拒绝。
- `merge_task`：新增 `strategy`（`apply` / `merge_commit` / `squash` / `keep_branch`）、选择性 `files`、`commitMessage`、`keepBranch` 与 `keepWorktree`。
- `manage_worktree`：新增 Worktree 生命周期治理工具，支持 `action: "list" | "preflight" | "sync" | "prune"`。

**调度、容错与断点恢复**：

- **双层并发池与优先级队列**：全局 `maxConcurrentTasks`（默认 4）+ 单 Agent `perAgentMaxConcurrency`（未设置时默认 2）；高优先级任务先运行（返工 Maker 节点与冲突解决节点使用高优先级 10）；仅因 RPM 限制被拦截时按滚动窗口做软退避排队（`rpm_backoff`）而不是直接失败。
- **干净 Worktree 重试与有序回退链**：节点失败后先按 `maxRetries` 重试同一目标，耗尽后按 `fallbackChain` 顺序切换目标；每次重试前都会把节点 Worktree 重置回干净基线。超时、进程崩溃或硬配额拦截会自动故障切换（硬配额直接跳过同 Agent 重试，切换其他 Agent）；但**用户拒绝审批（`approval_denied`）或显式取消（`cancelled`）不会重试或回退**。
- **重启断点恢复**：工作流持久化在数据目录的 `workflows.json` 中；服务重启后已完成节点及其 Worktree 会保留，中断的工作流转为 `paused`，调用 `manage_workflow({ workflowId, action: "resume" })` 即可只重跑中断节点与受影响的后续节点，不会重跑已完成分支。
- **孤儿 Worktree 回收**：调用 `manage_workflow({ action: "prune_worktrees", dryRun: true })` 预览孤儿目录，再去掉 `dryRun` 清理残留 Worktree 与 `agent-commander/*` 分支；活跃任务 Worktree、未合并/未丢弃的工作流节点 Worktree 与暂存 Worktree 不受影响。

## 文件位置

| 内容 | 路径 |
| --- | --- |
| 插件文件 | `<配置目录>/plugins/cache/local/agent-commander/<version>/` |
| 安装注册表 | `<配置目录>/plugins/installed_plugins_v2.json` |
| 启用开关 | `<配置目录>/settings.json` 的 `enabledPlugins` |
| 持久化数据 | `<配置目录>/plugins/data/agent-commander/`（`QODER_PLUGIN_DATA` 优先）；包含任务、工作流 `workflows.json`、配置与用量账本 |

Qoder 的配置目录是 `~/.qoder`，Qoder CN 是 `~/.qoder-cn`。

## 卸载

```bash
qoder plugins uninstall agent-commander        # Qoder CN：qoderclicn plugins uninstall agent-commander
```

手动卸载时删除 `<配置目录>/plugins/cache/local/agent-commander/`，并移除 `installed_plugins_v2.json` 与 `settings.json` 中 `agent-commander@local` 的条目；`plugins/data/agent-commander/` 可按需保留或删除。

## 验证与排错

- 协议自检：`npm run build && npm run build:qoder && npm run smoke:qoder`（校验 MCP App 资源、面板入口、工具调用与 `qoder-desktop` / `qoder-cli` 预设）。
- 面板没出现：先 `/plugins reload` 或重启；再执行 `qoder plugins list` 确认 `agent-commander@local` 已注册且启用。
- 插件被“静默丢弃”：Qoder 对非法条目不会报错，只需确认两处 JSON 的键名都是 `agent-commander@local`（不是裸名）。
- MCP 服务无法启动：手动执行 `node dist/qoder-plugin/dist/server/index.mjs --host=qoder --data-dir=<临时目录>` 查看报错，通常是 `node` 不在 PATH 或插件目录缺少 `dist/server/index.mjs`。
- Qoder 日志：`~/.qoder/logs/`（Qoder CN：`~/.qoder-cn/logs/`）。
