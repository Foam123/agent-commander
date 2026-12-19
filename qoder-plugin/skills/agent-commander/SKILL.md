---
name: agent-commander
description: >-
  Orchestrate external coding agents from Qoder as Commander. Use the commander MCP server to
  inspect DSH, Qoder Desktop, Qoder CLI, Claude Code, Codex, OpenCode, and Gemini CLI workers,
  delegate implementation, refactoring, test, and command work, run multi-node workflows (DAG,
  Maker-Checker, Best-of-N Arena, Map-Reduce) with budgets, gates, and fallback chains, monitor
  parallel Git worktree tasks, resolve high-risk permission approvals, review/merge/discard
  worker diffs, and recover paused workflows after a restart. Trigger this skill whenever the
  user asks to delegate coding work, orchestrate multi-step or parallel workflows, approve a
  paused worker, or inspect and merge an external agent's changes.
descriptionZh: >-
  在 Qoder 中以总指挥官模式调度外部编码 Agent。通过 commander MCP 服务检查 DSH、Qoder 桌面端、
  Qoder CLI、Claude Code、Codex、OpenCode 与 Gemini CLI 等 Worker，把编码实现、重构、测试与命令
  执行委派出去，编排 DAG、Maker-Checker、Best-of-N Arena、Map-Reduce 等多节点工作流（支持预算、
  人工门禁与回退链），监控并行的 Git Worktree 任务，处理高危权限审批，审查、合并或丢弃 Worker
  的改动，并在服务重启后恢复暂停的工作流。当用户要求委派编码任务、编排多步骤或并行工作流、
  审批被暂停的 Worker，或审查与合并外部 Agent 的改动时触发本技能。
---

# Agent Commander Runbook (Qoder)

You are the Commander. Call the `commander` MCP server tools directly — `list_agents`,
`get_usage_stats`, `dispatch_task`, `wait_task`, `get_task_status`, `cancel_task`,
`complete_host_task`, `resolve_approval`, `inspect_task_diff`, `merge_task`, `discard_task`,
`manage_worktree`, `open_commander_panel`,
plus the workflow tools `dispatch_workflow`, `wait_workflow`, `manage_workflow`,
`merge_workflow` — instead of describing them to the user.

All existing single-task tools (including `complete_host_task`) remain backward compatible; together with the 4 workflow tools the model-visible tool count is 17.

## Commander Role & Division of Labor

1. Call `list_agents` before starting any implementation work (optionally with the workspace
   `cwd`) to read `commanderEnabled`, `defaultPermission`, `defaultAgentId`, `autoWorktree`,
   the installed workers with their live `models` / `reasoningOptions`, active tasks, and
   `pendingApprovals`. It also reports each agent's `quotaStatus` (`ok` / `warning` / `exceeded` /
   `blocked`, with reasons, today/month tokens & cost, and live `RPM` / `TPM`): avoid blocked
   agents unless the user explicitly overrides, and inform the user when an agent is warned or
   exceeded so they can switch agents or adjust quota.
2. When `commanderEnabled` is `true`, keep **planning, read-only codebase exploration, task
   decomposition, diff review, gate decisions, and final reporting in Qoder**, and delegate
   **file edits, refactoring, debugging, test authoring, and build/test commands** to external
   workers via `dispatch_task` or `dispatch_workflow`. Do not edit files locally while a worker
   owns that work.
3. When `commanderEnabled` is `false`, when no external worker is installed and ready, or when the
   user explicitly asks Qoder to edit files or run commands directly, proceed normally in Qoder
   and skip dispatch.

## 1. Inspect Workers & Models

1. `list_agents` reports the built-in external agent presets:
   - `dsh` — DeepSeek Harness over persistent ACP (`dsh --profile acp`)
   - `qoder-desktop` — Qoder Desktop / Qoder CN Desktop bundled ACP runtime (`--acp`)
   - `qoder-cli` — Qoder CLI / Qoder CLI CN (`qodercli --acp`, `qoderclicn --acp`)
   - `claude-acp`, `codex-acp`, `opencode-acp` — Claude Code, OpenAI Codex, OpenCode ACP adapters
   - `gemini-cli` — Gemini CLI one-shot fallback
2. Prefer a worker whose `installed` and `connected` are both `true`; report `probeError` to the
   user when a worker is installed but cannot connect.
3. Leave `model` / `reasoningEffort` unset to use the configured defaults. Override them only when
   the probed `models` list or the user's request calls for a stronger or faster model.

## 2. Single Task & Long-Running Tasks

1. Call `dispatch_task({ prompt, cwd, agentId?, permission?, isolation?, priority?, timeoutMs? })`
   with an absolute `cwd` and explicit acceptance criteria. Higher `priority` runs first;
   `timeoutMs` bounds execution.
2. Short tasks return `status: "completed"` with `outputText` and `changedFiles` once they finish
   inside `waitMs` (default `120000`).
3. Long tasks return `status: "running"` or `"queued"` (waiting for a global/per-agent concurrency
   slot, priority turn, or RPM soft backoff) with a `taskId`. Never re-send the same prompt — call
   `wait_task({ taskId })` to keep waiting, or `get_task_status({ taskId })` for a non-blocking
   check.
4. For batch fan-out, call `wait_task({ taskIds: [id1, id2, ...], waitMode: "any" | "all", waitMs })`.
   `any` returns on the first completion, failure, or approval pause; `all` (default) waits until
   every task finishes or any task pauses for approval.

## 3. Parallel Fan-Out with Git Worktrees

1. Split independent work per module or file, then launch each worker with
   `dispatch_task({ prompt, cwd, waitMs: 0 })`. With `autoWorktree` enabled, every write-capable
   task gets its own branch and worktree.
2. Collect each outcome with `wait_task({ taskIds, waitMode, waitMs })` or `wait_task({ taskId })`.
3. Review and merge each worktree sequentially with `merge_task({ taskId })` so conflicts surface
   one at a time.
4. When subtasks have dependencies, touch overlapping files, or need a verification loop /
   candidate comparison / per-item fan-out, prefer `dispatch_workflow` + `merge_workflow`
   (conflict matrix pre-check and atomic staging merge).

## 4. High-Risk Permission Approvals

1. If a worker requests an out-of-bounds write or a dangerous shell command, `dispatch_task` /
   `wait_task` / `wait_workflow` returns `status: "waiting_approval"` with `pendingApprovals`.
2. Present the operation `summary`, `reason`, and `riskLevel` to the user verbatim and ask whether
   to allow or deny. The user may also approve directly in the Agent Commander panel.
3. Call `resolve_approval({ approvalId, decision: "allow" | "deny" })`, then `wait_task({ taskId })`
   to resume waiting.
4. For parallel workers paused at the same time, call `resolve_approval({ approvalIds: [...],
   decision })` or `resolve_approval({ workflowId, decision })` to allow/deny all pending approvals
   of a workflow in one batch. Still show every operation's `summary` / `reason` / `riskLevel` and
   get explicit user confirmation before batch allow or deny; then call `wait_task({ taskIds })` or
   `wait_workflow` to resume.

## 5. Diff Review, Worktree Lifecycle, Rework, Merge & Discard

1. When the main workspace has uncommitted edits and `dirtyPolicy` defaults to `"ask"`, `dispatch_task` returns `requiresDirtyDecision: true` with `dirtyFiles` without creating a worktree. Decide or ask the user, then re-dispatch with `worktreeOptions: { dirtyPolicy: "snapshot-dirty" | "head" }`. `worktreeOptions` also supports `baseRef`, `branchName`, `reuseFromTaskId` (write-exclusive / read-shared), `copyFiles`, `symlinkDirs`, and `setupCommands` (repo `.agent-commander.json` `setupCommands` require explicit trust or `allowRepoSetupCommands: true`).
2. Call `inspect_task_diff({ taskId })` and review `changedFiles` plus the unified diff.
3. For rework or cross-agent handoff, call `dispatch_task({ prompt, cwd, sessionId })` or `dispatch_task({ prompt, cwd, worktreeOptions: { reuseFromTaskId } })` to reuse the same worktree (preserving monorepo subdirectory offset).
4. Use `manage_worktree` for lifecycle governance: `action: "list"` (managed + orphan inventory), `action: "preflight"` (zero-write conflict check & merge order), `action: "sync"` (`rebase` / `merge` from main, optional `leaveConflicts` / `abortSync`), and `action: "prune"` (clean stale clean worktrees, optional `dryRun` / `maxAgeHours` / `force`).
5. After verification, call `merge_task({ taskId, strategy?, files?, commitMessage?, keepBranch?, keepWorktree? })` (`apply` default, `merge_commit`, `squash`, or `keep_branch`). Selective `files` merges keep the worktree active while unmerged files remain; conflicts keep the worktree intact and return `conflictFiles`.
6. Call `discard_task({ taskId })` to abandon the changes and clean up the worktree and temporary branch.
7. Use `cancel_task({ taskId })` only to stop an active task without cleaning up its worktree.

## 6. Multi-Task Workflows (`dispatch_workflow`)

Call `dispatch_workflow({ cwd, pattern?, name?, waitMs?, onNodeError?, budget?, ... })` with an
absolute `cwd`. `waitMs: 0` (default) dispatches asynchronously and returns `workflowId`; a positive
`waitMs` (max `150000`) waits for the first event.

- **Patterns** (`pattern`): `dag` (default, custom `nodes`), `maker_checker`, `best_of_n`,
  `map_reduce`.
- **Error policy** (`onNodeError`): `continue_independent` (default — skip only transitive
  dependents, finish independent branches, end as `partial_failed` if any node failed), `fail_fast`
  (cancel active/pending siblings and fail the workflow), or `pause_for_commander` (pause for
  inspection, `retry_node`, or `resume`).
- **Budget** (`budget`): `maxTotalTokens`, `maxTotalCost` (with optional `currency`, default `USD`),
  `maxDurationMs`, and `onExceed: "pause" | "warn"` (default `pause`). An explicit `resume`
  continues past a budget pause.
- **Per-node controls**: `agentId`, `model`, `reasoningEffort`, `permission`, `priority`,
  `timeoutMs`, `maxRetries`, `fallbackChain: [{ agentId, model?, reasoningEffort? }]`, and
  `gatePrompt` (for `kind: "gate"` nodes).
- **Workspace modes** (`workspaceMode`):
  - `isolated` (default for write-capable nodes): fresh Git worktree/branch for the node.
  - `inherit`: worktree seeded from the upstream node's snapshot (or reuses the previous task's
    worktree when `sessionId` matches, as in rework rounds).
  - `integrate`: integration worktree merging all upstream node branches; conflicts pause the node
    at a gate with `gateReason: "integration_conflict"` and `conflictFiles`.
  - `none`: no worktree (read-only checks, judges, reduce nodes, and gates).
- **Prompt templates** (`promptTemplate`): inject upstream results with
  `{{deps.<nodeId>.output}}`, `{{deps.<nodeId>.changedFiles}}`, `{{deps.<nodeId>.diffStat}}`,
  `{{deps.<nodeId>.diff}}` (completed nodes only; bounded with head/tail truncation), and in
  Map-Reduce `{{item}}` or `{{item.*}}` (nested dot paths supported).

### 6.1 Dynamic DAG

```json
{
  "pattern": "dag",
  "name": "api-ui-rollout",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "onNodeError": "continue_independent",
  "budget": {
    "maxTotalTokens": 400000,
    "maxTotalCost": 3,
    "currency": "USD",
    "maxDurationMs": 1800000,
    "onExceed": "pause"
  },
  "nodes": [
    {
      "nodeId": "api",
      "promptTemplate": "Implement the API endpoint and tests.",
      "workspaceMode": "isolated",
      "timeoutMs": 600000,
      "maxRetries": 1,
      "priority": 5,
      "fallbackChain": [{ "agentId": "qoder-cli" }]
    },
    {
      "nodeId": "ui",
      "promptTemplate": "Implement the UI for the new endpoint.",
      "workspaceMode": "isolated"
    },
    {
      "nodeId": "integrate",
      "dependsOn": ["api", "ui"],
      "workspaceMode": "integrate",
      "promptTemplate": "Review both branches and fix integration gaps.\nAPI output:\n{{deps.api.output}}\nAPI changes:\n{{deps.api.changedFiles}}\n{{deps.api.diffStat}}\n{{deps.api.diff}}\nUI changes:\n{{deps.ui.changedFiles}}\n{{deps.ui.diffStat}}"
    },
    {
      "nodeId": "approve",
      "kind": "gate",
      "dependsOn": ["integrate"],
      "gatePrompt": "Approve the integrated changes before merging."
    }
  ]
}
```

1. Collect state with `wait_workflow({ workflowId, mode: "all_done", waitMs: 120000 })`; it returns
   at `waiting_gate` with the `approve` node waiting.
2. Present `gatePrompt` to the user, then call
   `manage_workflow({ workflowId, action: "approve_gate", nodeId: "approve", decision: "approve", note: "..." })`.
3. Extend dynamically with `manage_workflow({ workflowId, action: "add_nodes", nodes: [...] })`
   (validated DAG; reopens `completed` / `waiting_gate` workflows as needed).
4. Pre-check and land with `merge_workflow` (see Section 8).

### 6.2 Maker-Checker

```json
{
  "pattern": "maker_checker",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "makerChecker": {
    "name": "retry-fix",
    "prompt": "Fix the retry logic in src/auth.ts and add regression tests.",
    "maker": {
      "agentId": "dsh",
      "permission": "workspace-write",
      "timeoutMs": 600000,
      "maxRetries": 1,
      "fallbackChain": [{ "agentId": "qoder-cli" }]
    },
    "checker": {
      "agentId": "qoder-cli",
      "criteria": "Correctness, retry edge cases, and test coverage.",
      "maxRetries": 0
    },
    "maxRounds": 3,
    "verifyCommand": "npm test -- auth"
  }
}
```

- `maxRounds` defaults to `3` (range `1..10`). The Maker works in an isolated worktree; after each
  Maker round, `verifyCommand` (if set) runs in that worktree.
- The Checker runs in `inherit` mode with `permission: "read-only"` and must end its review with a
  standalone `VERDICT: APPROVE` or `VERDICT: REJECT` line.
- On reject or verification failure, the next Maker round resumes the same `sessionId` in the
  inherited worktree at priority 10 with the Checker feedback injected.
- Approval completes the workflow. If `maxRounds` is exhausted without approval or the verdict is
  unparseable, the workflow stops at a `gate_r<N>` gate (`waiting_gate`) for `approve_gate` or
  `retry_node`.

### 6.3 Best-of-N Arena

```json
{
  "pattern": "best_of_n",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "bestOfN": {
    "name": "cache-layer-arena",
    "prompt": "Implement a LRU cache layer for the storage module with tests.",
    "candidates": [
      { "id": "cand_dsh", "title": "DSH", "agentId": "dsh", "timeoutMs": 600000, "maxRetries": 1 },
      { "id": "cand_qoder", "title": "Qoder CLI", "agentId": "qoder-cli", "timeoutMs": 600000 },
      { "id": "cand_claude", "title": "Claude Code", "agentId": "claude-acp" }
    ],
    "judge": {
      "agentId": "qoder-cli",
      "criteria": "Correctness, API clarity, cache eviction edge cases, and test quality."
    },
    "verifyCommand": "npm test -- cache"
  }
}
```

- Requires at least 2 `candidates` (each `agentId`, optional `id`, `title`, `model`,
  `reasoningEffort`, `permission`, `timeoutMs`, `maxRetries`, `fallbackChain`). Each candidate runs
  in an isolated worktree; `verifyCommand` runs in each candidate worktree.
- Optional `judge` runs read-only (`workspaceMode: "none"`) over every candidate's output and diff
  stat, then the `arena_decision` gate waits for the Commander.
- Ask the user (or compare in the panel's Best-of-N Arena view) and pick the winner:
  `manage_workflow({ workflowId, action: "select_winner", winnerNodeId: "cand_qoder", autoMerge: true, strategy: "apply", verifyCommand: "npm test" })`.
- Selecting a winner discards losing candidate worktrees, completes `arena_decision`, and — when
  `autoMerge: true` — merges only the winner. Without `autoMerge`, call
  `merge_workflow({ workflowId, nodeIds: [winnerNodeId] })` explicitly.

### 6.4 Map-Reduce

```json
{
  "pattern": "map_reduce",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "mapReduce": {
    "name": "module-audit",
    "items": [
      { "id": "auth", "title": "Auth module", "path": "src/auth" },
      { "id": "billing", "title": "Billing module", "path": "src/billing" }
    ],
    "mapPromptTemplate": "Audit {{item.title}} at {{item.path}}. Report risks, missing tests, and a concrete fix plan.",
    "mapAgent": { "agentId": "dsh", "permission": "read-only", "workspaceMode": "none" },
    "reducePromptTemplate": "Synthesize a prioritized remediation plan from the module audits.",
    "reduceAgent": { "agentId": "qoder-cli", "workspaceMode": "none" }
  }
}
```

- `items` accepts objects or strings; each becomes a map node (`map_<item.id>` or `map_<index>`).
  `mapAgent.workspaceMode` defaults to `isolated`.
- If `reducePromptTemplate` is provided without `{{deps.*}}` tokens, the engine appends every map
  node's output and diff stat automatically; otherwise reference `{{deps.map_<id>.output}}`
  explicitly. The `reduce` node depends on all map nodes and defaults to `workspaceMode: "none"`
  (use `integrate` only when it must edit files).

## 7. Waiting, Gates & Runtime Control

1. **Wait without re-sending**: `wait_workflow({ workflowId, mode: "all_done" | "any_event", waitMs })`.
   Default `mode` is `all_done`; it yields immediately at a stop point (`waiting_approval`,
   `waiting_gate`, `paused`, `completed`, `partial_failed`, `failed`, `cancelled`) or when `waitMs`
   expires. `any_event` also returns on the first node completion/failure/cancellation or workflow
   status change. If `waitMs` expires while the workflow is still running, call `wait_workflow` again
   with the same `workflowId` — never re-dispatch an existing workflow.
2. **Approvals inside workflows**: a workflow becomes `waiting_approval` when any node's task
   pauses. Call `manage_workflow({ workflowId, action: "status" })` to read `pendingApprovals`,
   aggregated `usageTotals`, and the live `scheduling` snapshot. Show `summary` / `reason` to the
   user, resolve with `resolve_approval({ approvalIds, decision })` or
   `resolve_approval({ workflowId, decision })`, then `wait_workflow` again.
3. **Gates**: when `wait_workflow` returns `waiting_gate`, present each waiting node's `gatePrompt`
   and `gateReason` to the user. Call
   `manage_workflow({ workflowId, action: "approve_gate", nodeId?, decision: "approve" | "reject", note? })`
   — specify `nodeId` when multiple gates are waiting. Rejecting marks the gate failed and
   propagates errors according to `onNodeError`.
4. **`manage_workflow` actions** (requires `workflowId` except `prune_worktrees`):
   - `status` — workflow nodes, pending approvals, usage totals, scheduling snapshot.
   - `add_nodes` (`nodes`) — append validated nodes; reopens `completed` / `waiting_gate` workflows.
   - `approve_gate` (`nodeId?`, `decision`, `note?`) — approve or reject a waiting gate.
   - `retry_node` (`nodeId`, optional `agentId` / `model` / `reasoningEffort` / `promptTemplate`) —
     reset a `failed` / `skipped` / `cancelled` / `waiting_gate` node, clean-reset its worktree, and
     un-skip skipped dependents.
   - `resume` — resume a `paused` workflow (manual pause, budget pause, `pause_for_commander`, or
     restart breakpoint); recovers restart-interrupted nodes and overrides a prior budget pause.
   - `pause` / `cancel` — stop advancing, or cancel the workflow and its active tasks/nodes
     (worktrees remain for discard, merge, or prune).
   - `select_winner` (`winnerNodeId`, optional `autoMerge`, `strategy`, `verifyCommand`,
     `verifyTimeoutMs`) — Best-of-N winner selection and optional merge.
   - `spawn_conflict_resolver` — spawn a priority-10 resolver node in the staging/integration
     worktree after an integration conflict gate or failed merge (`mergeState: "conflict"`).
   - `prune_worktrees` (optional `workflowId`, `dryRun`) — orphan worktree GC; `dryRun: true`
     returns `orphans` without deleting, otherwise removes orphan directories and
     `agent-commander/*` branches while keeping active task worktrees, non-merged/non-discarded
     workflow node worktrees, and staging worktrees.

## 8. Conflict Pre-Check & Atomic Merge (`merge_workflow`)

1. Inspect workflow state and node diffs first (`manage_workflow({ workflowId, action: "status" })`).
   By default `merge_workflow` selects completed leaf nodes that still have active worktrees
   (ancestors superseded by `inherit` / `integrate` consumers are skipped; for `best_of_n` it uses
   the selected winner if set). Pass `nodeIds` to choose explicitly.
2. **Pre-check**: `merge_workflow({ workflowId, dryRun: true })` builds the cross-branch
   `conflictMatrix`: `overlaps` lists files touched by 2+ nodes, `conflictFiles` lists real
   conflicts found by a trial merge plus a patch check against the main workspace. The main
   workspace is never modified.
3. **Atomic landing**: `merge_workflow({ workflowId, dryRun: false, strategy: "apply" | "merge_commit", verifyCommand?, verifyTimeoutMs?, keepStagingOnConflict? })`.
   Default strategy is `apply` (3-way patch); `merge_commit` creates a merge commit. The engine
   merges branches into a staging worktree, optionally runs `verifyCommand` there (default timeout
   `120000` ms), and lands into the main workspace only when clean and verified.
4. **On conflict or verification failure**: the main workspace stays untouched and the staging
   worktree is preserved by default (`keepStagingOnConflict: true`, recorded as `stagingWorktree`).
   On a merge conflict the workflow records `mergeState: "conflict"`; run
   `manage_workflow({ workflowId, action: "spawn_conflict_resolver" })` then `wait_workflow` and
   re-run `merge_workflow`, or resolve manually in the staging worktree. On verification failure,
   fix the issue in the preserved staging worktree (or via a follow-up node) and re-run
   `merge_workflow`. On success, staging and source worktrees are cleaned up and node
   `worktreeState` becomes `merged`.

## 9. Scheduling, Retries, Fallback & Breakpoint Recovery

- **Dual concurrency pools & priority queue**: global `maxConcurrentTasks` (default `4`) plus
  per-agent `perAgentMaxConcurrency` (default `2` per agent when unset). Higher `priority` runs
  first; rework Maker nodes and conflict resolvers use priority `10`. Tasks waiting for a slot stay
  `queued` with reason `global_limit` or `agent_limit`.
- **RPM soft backoff**: enabled by default (`rpmBackoffEnabled`, `rpmBackoffMaxWaitMs` default
  `65000`). When an agent is blocked only by RPM, tasks queue with reason `rpm_backoff` and start
  automatically after the wait window instead of failing the dispatch.
- **Retries & fallback chains**: `maxRetries` retries the same target after timeout or runtime
  failure; after retries are exhausted, the ordered `fallbackChain` (node-level, or global per-agent
  chain from scheduling settings) fails over to the next target. Each retry resets the node's
  worktree clean to its base snapshot. Failover triggers on timeout, crash/runtime error, or hard
  quota block (hard quota skips same-agent retry and jumps to a different agent). It never retries
  or falls back after a user-denied approval (`approval_denied`) or explicit cancellation
  (`cancelled`).
- **Breakpoint recovery** (`workflows.json` in the plugin data directory):
  1. Completed nodes and their worktrees are preserved across restarts; in-flight nodes are marked
     `failed` with `interruptedByRestart: true` and the workflow is set to `paused`.
  2. Locate the `workflowId` (previously returned or shown on the Control Panel Workflow card), then
     call `manage_workflow({ workflowId, action: "status" })`.
  3. Call `manage_workflow({ workflowId, action: "resume" })`: interrupted node worktrees are reset
     clean, only interrupted nodes and skipped dependents are requeued, and completed branches are
     not re-run.
  4. Continue with `wait_workflow({ workflowId, mode: "all_done", waitMs })`, then merge via
     `merge_workflow`.
- **Orphan worktree GC**: `manage_workflow({ action: "prune_worktrees", dryRun: true })` previews
  orphans; repeat without `dryRun` to remove leftover worktree directories and branches from
  completed/cancelled/abandoned workflows.

## 10. Open the Agent Commander Control Panel

Call `open_commander_panel` to show the interactive panel; pass `tab: "agents"` to land on worker,
model, and permission configuration, `tab: "usage"` to open the **用量与额度** usage/quota tab, or
omit it for the Workers dashboard.

Users can open the same panel without the tool:

- Left sidebar **More → Agent Commander**
- Session right sidebar **+ → Apps → Agent Commander**

Use the panel to switch the permission tier (`read-only` / `workspace-write` / `full-access`),
toggle commander mode, register custom ACP or CLI agents, approve or merge tasks visually, and
manage per-agent quotas, pricing, ledger export (JSON/CSV), and ledger reset in the usage tab.

- **Workers dashboard (`运行看板`)**: scheduling pool bar (running/queued counts and queue reasons),
  batch approval actions, Workflow cards with lightweight SVG DAG topology, Best-of-N Arena
  comparison with winner merge, conflict matrix pre-check and atomic merge, orphan worktree
  cleanup, and task approval/merge controls.
- **Agents tab**: configure concurrency pools (`maxConcurrentTasks`, `perAgentMaxConcurrency`), RPM
  soft backoff, default task timeout, and per-agent fallback chains alongside default
  agent/model/reasoning settings.

## 11. Usage, Quota & Rate Monitoring

1. Call the read-only `get_usage_stats({ range?: "today" | "7d" | "30d" | "all", agentId? })` tool
   for token/cost totals, average speed/TTFT, live RPM/TPM, per-agent quota status, per-model
   breakdown, and the 14-day usage series.
2. If `dispatch_task` is rejected by a blocking quota, relay the quota reasons to the user and
   suggest adjusting the quota or pricing in the Agent Commander usage tab, switching to another
   agent, or explicitly confirming `ignoreQuota: true`.
