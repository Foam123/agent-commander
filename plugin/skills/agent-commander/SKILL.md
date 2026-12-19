---
name: agent-commander
description: >-
  Orchestrate and delegate coding, refactoring, debugging, and command execution tasks from
  Antigravity to external agent products such as DeepSeek Harness (DSH), Qoder Desktop, and
  Qoder CLI via the agent-commander_commander MCP server. Use whenever planning or delegating
  implementation work to external workers, running multi-node workflows (DAG, Maker-Checker,
  Best-of-N Arena, Map-Reduce), monitoring parallel worktree tasks, resolving high-risk
  permission approvals, inspecting and merging external agent diffs, orchestrating the host's
  own built-in subagents (`agentId="antigravity-subagent"` host handoffs + `complete_host_task`),
  or recovering paused workflows after a restart.
---

# Agent Commander Runbook

Use `call_mcp_tool` against server `agent-commander_commander` to dispatch work to DSH, Qoder Desktop / Qoder CLI, and other configured ACP/CLI agents while keeping Antigravity focused on orchestration, review, and verification.

All 12 existing single-task tools remain backward compatible. `complete_host_task` finishes tasks routed to the host subagent (`agentId="antigravity-subagent"`). Four model-visible workflow tools — `dispatch_workflow`, `wait_workflow`, `manage_workflow`, and `merge_workflow` — bring the total to 17 model-visible tools.

## 1. Inspect Capabilities & Default Routing
1. Call `list_agents` (optionally passing the workspace `cwd`) to read:
   - `commanderEnabled` and `defaultPermission` (`read-only`, `workspace-write`, `full-access`)
   - `defaultAgentId`, `defaultModel`, `defaultReasoningEffort`, and `autoWorktree`
   - Installed external agents with live `models` and `reasoningOptions`
   - Per-agent `quotaStatus` (`level`: `ok` / `warning` / `exceeded`, `blocked`, `reasons`, today/month token & cost, live `RPM`/`TPM`). Avoid dispatching to blocked agents unless the user explicitly requests an override, and inform the user about warning/exceeded agents so they can switch agents or adjust quotas.
   - Any currently active tasks or `pendingApprovals`
2. Built-in presets to route between: `dsh`, `qoder-desktop`, `qoder-cli`, `claude-acp`, `codex-acp`, `opencode-acp`, `gemini-cli`, `antigravity-acp`, `antigravity-cli` (headless, disabled by default; requires one-time interactive `agy` sign-in), and `antigravity-subagent` (protocol `host`, routes work back to Antigravity's own built-in subagents — see Section 4.1). Prefer one whose `installed` and `connected` are both `true`.
3. Choose models appropriately:
   - Leave `model` / `reasoningEffort` omitted to use the console's configured default.
   - Override `model` or `reasoningEffort` for a task when complexity warrants a stronger or faster model from the probed `models` list, or when the user specifies one.
4. For token, cost, speed/TTFT, RPM/TPM, or quota checks, call the read-only `get_usage_stats` tool with `range: "today" | "7d" | "30d" | "all"` and optional `agentId`. It returns totals, per-agent quotas, per-model breakdown, and a 14-day series.

## 2. Single Task & Long-Running Tasks
1. Call `dispatch_task({ prompt, cwd, ... })` with an absolute `cwd` and clear acceptance criteria. Optional `priority` (higher runs first) and `timeoutMs` control scheduling and execution limits.
2. **Short tasks** (< `waitMs`, default `120000`) return directly with `status: "completed"`, `outputText`, and `changedFiles`.
3. **Long tasks** yield cleanly with `status: "running"` or `"queued"` (waiting for a concurrency slot, priority turn, or RPM soft backoff) and `taskId` before Antigravity's 180s MCP deadline. Call `wait_task({ taskId })` to continue waiting — never re-send the same prompt via `dispatch_task`.
4. **Batch waiting** for parallel fan-out tasks: call `wait_task({ taskIds: [id1, id2, ...], waitMode: "any" | "all", waitMs })`. `any` returns on the first completion, failure, or approval pause; `all` (default) waits until every task finishes or any task pauses for approval.

## 3. Parallel Fan-Out with Git Worktrees
When splitting independent work across modules or files:
1. Launch each worker with `dispatch_task({ prompt, cwd, waitMs: 0 })` (with `autoWorktree` enabled, each write-capable task gets an isolated branch/worktree automatically).
2. Collect outcomes with `wait_task({ taskIds, waitMode, waitMs })`, or `wait_task({ taskId })` per task.
3. Inspect each worker's diff and merge sequentially via `merge_task({ taskId })` so conflicts are caught cleanly one by one.
4. When tasks share dependencies, modify overlapping files, or need a verification loop / candidate comparison / per-item fan-out, prefer `dispatch_workflow` and `merge_workflow` (conflict matrix + atomic staging merge) instead of manual chains.

## 4. High-Risk Permission Approvals
1. If an external worker triggers an out-of-bounds write or dangerous shell command (e.g. `rm -rf`, `git push`, `npm install -g`), `dispatch_task` / `wait_task` / `wait_workflow` returns `status: "waiting_approval"` with `pendingApprovals`.
2. Show the user the exact operation `summary`, `reason`, and `riskLevel`, and ask whether to allow once or deny (users can also click directly in the Agent Commander UI panel).
3. Call `resolve_approval({ approvalId, decision: "allow" | "deny" })`, then call `wait_task({ taskId })` to resume waiting for completion.
4. For parallel workers paused at the same time, batch them: `resolve_approval({ approvalIds: [...], decision })` or `resolve_approval({ workflowId, decision })` resolves all pending approvals of a workflow. Still present each operation to the user and get confirmation before batch allow or deny; then call `wait_task({ taskIds, ... })` or `wait_workflow` to resume.

## 4.1 Internal Host Subagents (Orchestrator mode)
`agentId="antigravity-subagent"` is a built-in host-protocol preset that routes a task back to Antigravity's own built-in subagents (`invoke_subagent`) while keeping Agent Commander's worktree isolation, diff review, merge, retries, quota-free usage, and workflows. Loop:
1. Dispatch with `dispatch_task({ prompt, cwd, agentId: "antigravity-subagent", ... })` (or set `agentId: "antigravity-subagent"` on any `dispatch_workflow` node / pattern role). `dispatch_task` (or `wait_task` / `wait_workflow` / `manage_workflow`) returns a `HOST HANDOFF REQUIRED (hnd_...)` block with suggested `TypeName`, `Model`, `cwd`, and the full subagent prompt. The task stays `running` (pending handoff) until reported.
2. Run the task with your own `invoke_subagent` using the suggested `TypeName` (`self` for write-capable work, `research` for read-only analysis, `browser` for web UI work), the given `Model`/`Workspace`/`cwd`, and the **exact** prompt between `----- subagent prompt -----` and `----- end prompt -----`.
3. When the subagent finishes, call `complete_host_task(taskId, status="completed", outputText="<subagent final report>")` — or `status="failed"` with `error` if it failed (this counts as a normal task failure: retries, `fallbackChain`, and `onNodeError` apply). Never fabricate `outputText`; pass the subagent's actual final report.
4. Then review with `inspect_task_diff` / `merge_task` exactly as for external workers, or let the workflow continue automatically (dependent nodes start once the host node completes).
- **Parallel handoffs**: dispatch multiple host tasks with `waitMs: 0` (or `wait_task({ taskIds, waitMode: "any" | "all" })`); each pending task's block is returned, and you may run several `invoke_subagent` calls before reporting each with `complete_host_task`.
- **Mixed workflows**: host nodes and external agent nodes can be freely mixed in one DAG / maker-checker / best-of-n / map-reduce workflow. `wait_workflow` and `manage_workflow(action="status")` list pending host handoffs (with node IDs) so you can execute them immediately.

## 5. Review, Worktree Lifecycle, Rework, Merge & Discard
1. **Dirty Workspace Policy & Custom Worktrees**: When `dispatch_task` detects uncommitted changes in the main workspace under default `dirtyPolicy: "ask"`, it returns `requiresDirtyDecision: true` with `dirtyFiles` without creating a worktree or starting a worker. Decide or ask the user, then re-dispatch with `worktreeOptions: { dirtyPolicy: "snapshot-dirty" | "head" }`. `worktreeOptions` also supports `baseRef`, `branchName`, `reuseFromTaskId` (cross-task/cross-agent sequential reuse, write-exclusive / read-shared), `copyFiles`, `symlinkDirs`, and `setupCommands` (repo `.agent-commander.json` `setupCommands` require explicit trust or `allowRepoSetupCommands: true`).
2. Call `inspect_task_diff({ taskId })` to review `changedFiles` and the unified diff (for `snapshot-dirty` worktrees, diffs strictly show the worker delta since `baselineSha`).
3. If changes need adjustments, call `dispatch_task({ prompt: "revise ...", cwd, sessionId })` — or `worktreeOptions: { reuseFromTaskId }` to hand off to another agent in the exact same worktree (preserving monorepo subdirectory offset).
4. Before merging multiple active worktrees, run `manage_worktree({ action: "preflight" })` to zero-write check conflicts and get a recommended merge order. Use `manage_worktree({ action: "sync", taskId, mode: "rebase" | "merge", leaveConflicts? })` to pull latest main progress into a worktree, `action: "list"` to inventory managed/orphan worktrees, and `action: "prune"` (with optional `dryRun` / `maxAgeHours` / `force`) to clean stale clean worktrees.
5. Once verified, call `merge_task({ taskId, strategy?, files?, commitMessage?, keepBranch?, keepWorktree? })` with strategy `"apply"` (default 3-way patch), `"merge_commit"`, `"squash"`, or `"keep_branch"`. Selective `files` merges keep the worktree active until all changes are merged. If a conflict occurs, the worktree is preserved intact with structured `conflictFiles`.
6. To abandon changes, call `discard_task({ taskId })`.

## 6. Multi-Task Workflows (`dispatch_workflow`)
Call `dispatch_workflow({ cwd, pattern?, name?, waitMs?, onNodeError?, budget?, ... })` with an absolute `cwd`. `waitMs: 0` (default) starts the workflow asynchronously and returns `workflowId`; a positive `waitMs` waits up to that budget (max `150000`) for the first event.

- **Patterns** (`pattern`): `dag` (default, custom `nodes`), `maker_checker`, `best_of_n`, `map_reduce`.
- **Error policy** (`onNodeError`): `continue_independent` (default — skip only transitive dependents, finish independent branches, end as `partial_failed` if any node failed), `fail_fast` (cancel active/pending siblings and fail the workflow), or `pause_for_commander` (pause the workflow for inspection, `retry_node`, or `resume`).
- **Budget** (`budget`): `maxTotalTokens`, `maxTotalCost` (with optional `currency`, default `USD`), `maxDurationMs`, and `onExceed: "pause" | "warn"` (default `pause`). Exceeding pauses the workflow (or records a warning), and an explicit `resume` continues past a budget pause.
- **Per-node controls**: `agentId`, `model`, `reasoningEffort`, `permission`, `priority`, `timeoutMs`, `maxRetries`, `fallbackChain: [{ agentId, model?, reasoningEffort? }]`, and `gatePrompt` (for `kind: "gate"` nodes).
- **Workspace modes** (`workspaceMode`):
  - `isolated` (default for write-capable nodes): fresh Git worktree/branch for the node.
  - `inherit`: worktree seeded from the upstream node's snapshot (or reuses the previous task's worktree when `sessionId` matches, as in rework rounds).
  - `integrate`: integration worktree merging all upstream node branches; conflicts pause the node at a gate with `gateReason: "integration_conflict"` and `conflictFiles`.
  - `none`: no worktree (read-only checks, judges, reduce nodes, and gates).
- **Prompt templates** (`promptTemplate`): inject upstream results with `{{deps.<nodeId>.output}}`, `{{deps.<nodeId>.changedFiles}}`, `{{deps.<nodeId>.diffStat}}`, `{{deps.<nodeId>.diff}}` (completed nodes only; truncated with head/tail bounds), and in Map-Reduce `{{item}}` or `{{item.*}}` (nested dot paths supported).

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
1. Collect state with `wait_workflow({ workflowId, mode: "all_done", waitMs: 120000 })`; it returns at `waiting_gate` with `approve` node `waiting_gate`.
2. Present `gatePrompt` to the user, then call `manage_workflow({ workflowId, action: "approve_gate", nodeId: "approve", decision: "approve", note: "..." })`.
3. Extend dynamically at any time with `manage_workflow({ workflowId, action: "add_nodes", nodes: [...] })` (validated DAG; reopens `completed` / `waiting_gate` workflows as needed).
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
- `maxRounds` defaults to `3` (range `1..10`). The Maker works in an isolated worktree; after each Maker round, `verifyCommand` (if set) runs in that worktree.
- The Checker runs in `inherit` mode with `permission: "read-only"` and must end its review with a standalone `VERDICT: APPROVE` or `VERDICT: REJECT` line.
- On reject or verification failure, the next Maker round resumes the same `sessionId` in the inherited worktree at priority 10 with the Checker feedback injected.
- Approval completes the workflow. If `maxRounds` is exhausted without approval or the verdict is unparseable, the workflow stops at a `gate_r<N>` gate (`waiting_gate`) for `approve_gate` or `retry_node`.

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
- Requires at least 2 `candidates` (each `agentId`, optional `id`, `title`, `model`, `reasoningEffort`, `permission`, `timeoutMs`, `maxRetries`, `fallbackChain`). Each candidate runs in an isolated worktree; `verifyCommand` runs in each candidate worktree.
- Optional `judge` runs read-only (`workspaceMode: "none"`) over every candidate's output and diff stat, then the `arena_decision` gate waits for the Commander.
- Ask the user (or compare in the panel's Best-of-N Arena view) and pick the winner:
  `manage_workflow({ workflowId, action: "select_winner", winnerNodeId: "cand_qoder", autoMerge: true, strategy: "apply", verifyCommand: "npm test" })`.
- Selecting a winner discards losing candidate worktrees, completes `arena_decision`, and — when `autoMerge: true` — merges only the winner. Without `autoMerge`, call `merge_workflow({ workflowId, nodeIds: [winnerNodeId] })` explicitly.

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
- `items` accepts objects or strings; each becomes a map node (`map_<item.id>` or `map_<index>`). `mapAgent.workspaceMode` defaults to `isolated`.
- If `reducePromptTemplate` is provided without `{{deps.*}}` tokens, the engine appends every map node's output and diff stat automatically; otherwise reference `{{deps.map_<id>.output}}` explicitly. The `reduce` node depends on all map nodes and defaults to `workspaceMode: "none"` (use `integrate` only when it must edit files).

## 7. Waiting, Gates & Runtime Control
1. **Wait without re-sending**: `wait_workflow({ workflowId, mode: "all_done" | "any_event", waitMs })`. Default `mode` is `all_done`; it yields immediately when the workflow is at a stop point (`waiting_approval`, `waiting_gate`, `paused`, `completed`, `partial_failed`, `failed`, `cancelled`) or when `waitMs` expires. `any_event` also returns on the first node completion/failure/cancellation or workflow status change. If `waitMs` expires while the workflow is still running, call `wait_workflow` again with the same `workflowId` — never re-dispatch an existing workflow.
2. **Approvals inside workflows**: a workflow becomes `waiting_approval` when any node's task pauses. Call `manage_workflow({ workflowId, action: "status" })` to read `pendingApprovals`, aggregated `usageTotals`, and the live `scheduling` snapshot. Show `summary` / `reason` to the user, resolve with `resolve_approval({ approvalIds, decision })` or `resolve_approval({ workflowId, decision })`, then `wait_workflow` again.
3. **Gates**: when `wait_workflow` returns `waiting_gate`, present each waiting node's `gatePrompt` and `gateReason` to the user. Call `manage_workflow({ workflowId, action: "approve_gate", nodeId?, decision: "approve" | "reject", note? })` — specify `nodeId` when multiple gates are waiting. Rejecting marks the gate failed and propagates errors according to `onNodeError`.
4. **`manage_workflow` actions** (requires `workflowId` except `prune_worktrees`):
   - `status` — workflow nodes, pending approvals, usage totals, scheduling snapshot.
   - `add_nodes` (`nodes`) — append validated nodes; reopens `completed` / `waiting_gate` workflows.
   - `approve_gate` (`nodeId?`, `decision`, `note?`) — approve or reject a waiting gate.
   - `retry_node` (`nodeId`, optional `agentId` / `model` / `reasoningEffort` / `promptTemplate`) — reset a `failed` / `skipped` / `cancelled` / `waiting_gate` node, clean-reset its worktree, and un-skip skipped dependents.
   - `resume` — resume a `paused` workflow (manual pause, budget pause, `pause_for_commander`, or restart breakpoint); recovers restart-interrupted nodes and overrides a prior budget pause.
   - `pause` / `cancel` — stop advancing, or cancel the workflow and its active tasks/nodes (worktrees remain for discard, merge, or prune).
   - `select_winner` (`winnerNodeId`, optional `autoMerge`, `strategy`, `verifyCommand`, `verifyTimeoutMs`) — Best-of-N winner selection and optional merge.
   - `spawn_conflict_resolver` — spawn a priority-10 resolver node in the staging/integration worktree after an integration conflict gate or failed merge (`mergeState: "conflict"`).
   - `prune_worktrees` (optional `workflowId`, `dryRun`) — orphan worktree GC; `dryRun: true` returns `orphans` without deleting, otherwise removes orphan directories and `agent-commander/*` branches while keeping active task worktrees, non-merged/non-discarded workflow node worktrees, and staging worktrees.

## 8. Conflict Pre-Check & Atomic Merge (`merge_workflow`)
1. Inspect workflow state and node diffs first (`manage_workflow({ workflowId, action: "status" })`). By default `merge_workflow` selects completed leaf nodes that still have active worktrees (ancestors superseded by `inherit` / `integrate` consumers are skipped; for `best_of_n` it uses the selected winner if set). Pass `nodeIds` to choose explicitly.
2. **Pre-check**: `merge_workflow({ workflowId, dryRun: true })` builds the cross-branch `conflictMatrix`: `overlaps` lists files touched by 2+ nodes, `conflictFiles` lists real conflicts found by a trial merge plus a patch check against the main workspace. The main workspace is never modified.
3. **Atomic landing**: `merge_workflow({ workflowId, dryRun: false, strategy: "apply" | "merge_commit", verifyCommand?, verifyTimeoutMs?, keepStagingOnConflict? })`. Default strategy is `apply` (3-way patch); `merge_commit` creates a merge commit. The engine merges branches into a staging worktree, optionally runs `verifyCommand` there (default timeout `120000` ms), and lands into the main workspace only when clean and verified.
4. **On conflict or verification failure**: the main workspace stays untouched and the staging worktree is preserved by default (`keepStagingOnConflict: true`, recorded as `stagingWorktree`). On a merge conflict the workflow records `mergeState: "conflict"`; run `manage_workflow({ workflowId, action: "spawn_conflict_resolver" })` then `wait_workflow` and re-run `merge_workflow`, or resolve manually in the staging worktree. On verification failure, fix the issue in the preserved staging worktree (or via a follow-up node) and re-run `merge_workflow`. On success, staging and source worktrees are cleaned up and node `worktreeState` becomes `merged`.

## 9. Scheduling, Retries, Fallback & Breakpoint Recovery
- **Dual concurrency pools & priority queue**: global `maxConcurrentTasks` (default `4`) plus per-agent `perAgentMaxConcurrency` (default `2` per agent when unset). Higher `priority` runs first; rework Maker nodes and conflict resolvers use priority `10`. Tasks waiting for a slot stay `queued` with reason `global_limit` or `agent_limit`.
- **RPM soft backoff**: enabled by default (`rpmBackoffEnabled`, `rpmBackoffMaxWaitMs` default `65000`). When an agent is blocked only by RPM, tasks queue with reason `rpm_backoff` and start automatically after the wait window instead of failing the dispatch.
- **Retries & fallback chains**: `maxRetries` retries the same target after timeout or runtime failure; after retries are exhausted, the ordered `fallbackChain` (node-level, or global per-agent chain from scheduling settings) fails over to the next target. Each retry resets the node's worktree clean to its base snapshot. Failover triggers on timeout, crash/runtime error, or hard quota block (hard quota skips same-agent retry and jumps to a different agent). It never retries or falls back after a user-denied approval (`approval_denied`) or explicit cancellation (`cancelled`).
- **Breakpoint recovery** (`workflows.json` in the plugin data directory):
  1. Completed nodes and their worktrees are preserved across restarts; in-flight nodes are marked `failed` with `interruptedByRestart: true` and the workflow is set to `paused`.
  2. Locate the `workflowId` (previously returned or shown on the Control Panel Workflow card), then call `manage_workflow({ workflowId, action: "status" })`.
  3. Call `manage_workflow({ workflowId, action: "resume" })`: interrupted node worktrees are reset clean, only interrupted nodes and skipped dependents are requeued, and completed branches are not re-run.
  4. Continue with `wait_workflow({ workflowId, mode: "all_done", waitMs })`, then merge via `merge_workflow`.
- **Orphan worktree GC**: `manage_workflow({ action: "prune_worktrees", dryRun: true })` previews orphans; repeat without `dryRun` to remove leftover worktree directories and branches from completed/cancelled/abandoned workflows.

## 10. Control Panel
Call `open_commander_panel` (or guide the user to the side pane `+` menu / sidebar **Agent Commander** entry) to switch the default permission tier (`read-only` / `workspace-write` / `full-access`), toggle commander mode, register custom ACP/CLI agents, or approve/merge tasks visually. Use `open_commander_panel({ tab: "usage" })` to open the **用量与额度** tab for usage KPIs, trend chart, per-agent quota monitors, quota/pricing editing, ledger export (JSON/CSV), and ledger reset.

- **Workers dashboard (`运行看板`)**: scheduling pool bar (running/queued counts and queue reasons), batch approval actions, Workflow cards with lightweight SVG DAG topology, Best-of-N Arena comparison with winner merge, conflict matrix pre-check and atomic merge, orphan worktree cleanup, and task approval/merge controls.
- **Agents tab**: configure concurrency pools (`maxConcurrentTasks`, `perAgentMaxConcurrency`), RPM soft backoff, default task timeout, and per-agent fallback chains alongside default agent/model/reasoning settings.

## 11. Quota Enforcement
1. If an agent exceeds a blocking quota, `dispatch_task` returns an error listing the quota reasons. Report those reasons to the user and suggest adjusting the quota in the Agent Commander usage tab, switching to another agent, or explicitly passing `ignoreQuota: true` only when the user confirms.
