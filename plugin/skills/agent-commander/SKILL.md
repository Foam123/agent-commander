---
name: agent-commander
description: >-
  Orchestrate and delegate coding, refactoring, debugging, and command execution tasks from
  Antigravity to external agent products such as DeepSeek Harness (DSH), Qoder Desktop, and
  Qoder CLI via the agent-commander_commander MCP server. Use whenever planning or delegating
  implementation work to external workers, running multi-node workflows (DAG, Maker-Checker,
  Best-of-N Arena, Map-Reduce), monitoring parallel worktree tasks, resolving high-risk
  permission approvals, inspecting and merging external agent diffs, orchestrating the host's
  own built-in subagents (`agentId="antigravity-subagent"` host handoffs +
  `manage_task(action="complete_host")`), or recovering paused workflows after a restart.
---

# Agent Commander Runbook

Use `call_mcp_tool` against server `agent-commander_commander` to dispatch work to DSH, Qoder Desktop / Qoder CLI, and other configured ACP/CLI agents while keeping Antigravity focused on orchestration, review, and verification.

## 0. Tool Surface & `toolProfile` (`compact` vs `full`)
By default (`toolProfile: "compact"`), the server exposes **10 flat model-visible tools**:
1. `list_agents` — capabilities, available agents, compact quota status, optional usage stats (`includeUsage: true`, `usageRange`, `agentId`), and optional full preset list (`includeUnavailable: true`).
2. `dispatch_task` — start or resume a single external or host-handoff task.
3. `wait_task` — wait on one `taskId` or batch `taskIds` (`waitMode: "any" | "all"`, optional `maxOutputChars`).
4. `manage_task` — flat task lifecycle (`action: "status" | "cancel" | "discard" | "complete_host"`).
5. `dispatch_workflow` — start a DAG, `maker_checker`, `best_of_n`, or `map_reduce` workflow.
6. `wait_workflow` — wait for workflow stop points or `mode: "any_event"`.
7. `manage_workflow` — workflow control and staging merge (`action: "status" | "add_nodes" | "approve_gate" | "retry_node" | "resume" | "pause" | "cancel" | "select_winner" | "spawn_conflict_resolver" | "prune_worktrees" | "merge"`).
8. `manage_worktree` — worktree inventory, conflict preflight, sync, prune, task diff, and task merge (`action: "list" | "preflight" | "sync" | "prune" | "diff" | "merge"`).
9. `resolve_approval` — single or batch (`approvalIds` / `workflowId`) permission approval (`decision: "allow" | "deny"`).
10. `open_commander_panel` — open the Agent Commander dashboard (`tab: "workers" | "agents" | "usage"`).

> **Backward Compatibility (`toolProfile: "full"`)**: Setting `toolProfile: "full"` in `config.json` or the Control Panel (**Agent 与模型 -> MCP 工具集**) restores all 17 legacy standalone tools (`get_usage_stats`, `get_task_status`, `cancel_task`, `discard_task`, `complete_host_task`, `inspect_task_diff`, `merge_task`, `merge_workflow`).

### Response Budgeting
- `list_agents` defaults to returning only locally available & enabled agents (`enabled && installed`) plus `unavailableCount`. Pass `includeUnavailable: true` only when you need to inspect uninstalled or disabled presets.
- `wait_task` caps single-task text output at 8,000 chars (structured 12,000 chars; batch `taskIds` scales per-task cap to stay bounded). Oversized outputs include `outputTruncated: true`, `outputTotalChars`, `diffStat`, and a pointer to `open_commander_panel`.
- `manage_worktree({ action: "diff" })` defaults `maxChars` to `12000` (max `60000`). If truncated, filter a single file with `file: "<rel-path>"` or direct the user to `open_commander_panel` for the full diff modal.

## 1. Inspect Capabilities, Routing & Usage
1. Call `list_agents({ cwd? })` to read:
   - `commanderEnabled`, `interceptNativeSwarm` (when `true` with `commanderEnabled`, native `/swarm` worker spawning is redirected to external `commander-swarm` orchestration), `defaultPermission` (`read-only`, `workspace-write`, `full-access`), `enforceSettingsPermission` (when `true`, every task/workflow node and Powertools Companion run locks to `defaultPermission` and ignores lower per-task `permission` overrides), `toolProfile`
   - `defaultAgentId`, `defaultModel`, `defaultReasoningEffort`, `autoWorktree`, and `scheduling` (`defaultTaskTimeoutMs`, `maxTaskTimeoutMs`, `defaultIdleTimeoutMs`, `perAgentIdleTimeoutMs`)
   - Available external agents with live `models`, `reasoningOptions`, and compact `quotaStatus` (`ok` / `warning` / `exceeded`, `blocked`, `reasons`, `todayTokens`, `todayCost`)
   - `unavailableCount`, active tasks, and `pendingApprovals`
2. Avoid dispatching to `blocked` agents unless the user explicitly overrides (`ignoreQuota: true`); inform the user when an agent is in `warning`/`exceeded` state so they can switch agents or adjust quota.
3. Choose between external workers and host subagents:
   - **Keep on Antigravity / host subagents (`invoke_subagent` or `agentId="antigravity-subagent"`)** only for planning, read-only codebase exploration, trivial 1-file/few-line wording or config tweaks, diff review, and user reporting where preserving Prompt Cache is faster and cheaper. Do not classify code fixes, PR review changes, test edits, or new files as trivial.
   - **Default to external workers** (`dsh`, `qoder-desktop`, `qoder-cli`, `claude-acp`, `codex-acp`, `opencode-acp`, `gemini-cli`, `antigravity-acp`, etc.) for code edits, PR review fixes, conflict resolution, refactoring, debugging, test authoring, new modules/projects, parallel fan-out, and build/test runs. Even if `list_agents` shows a transient probe timeout/abort on an `installed=true` & `enabled=true` worker (`dispatchable=true`), call `dispatch_task` directly (omit `model` to use its default) instead of falling back immediately.
4. Leave `model` / `reasoningEffort` omitted to use the console's configured default; override only when task complexity or the user requests a specific model from the probed `models` list.
5. For token, cost, speed/TTFT, RPM/TPM, or quota breakdown, call `list_agents({ includeUsage: true, usageRange: "today" | "7d" | "30d" | "all", agentId? })` (or `get_usage_stats` in `full` profile).

## 2. Single Task & Long-Running Tasks
1. Call `dispatch_task({ prompt, cwd, agentId?, model?, reasoningEffort?, sessionId?, permission?, isolation?, additionalDirectories?, mode?, waitMs?, priority?, timeoutMs?, idleTimeoutMs?, ignoreQuota?, worktreeOptions? })` with an absolute `cwd` and clear acceptance criteria (`timeoutMs` is bounded by `scheduling.maxTaskTimeoutMs` when configured; `idleTimeoutMs` overrides the no-output watchdog and `0` disables it). `mode` is `"default" | "computer-use"` (computer-use tasks use the desktop mutex and GUI approval policy below).
2. **Short tasks** (< `waitMs`, default `120000`) return directly with `status: "completed"`, `outputText`, and `changedFiles`.
3. **Long tasks** yield cleanly with `status: "running"` or `"queued"` (waiting for a concurrency slot, priority turn, or RPM soft backoff) and `taskId` before Antigravity's 180s MCP deadline. Call `wait_task({ taskId })` to continue waiting — never re-send the same prompt via `dispatch_task`.
4. **Batch waiting** for parallel fan-out tasks: call `wait_task({ taskIds: [id1, id2, ...], waitMode: "any" | "all", waitMs?, maxOutputChars? })`. `any` returns on the first stop point; `all` (default) waits until every task finishes or any task pauses for approval.
5. **Extra roots & transient rate limits**: `additionalDirectories` extends both file and shell/exec permission boundaries (`cd`, redirects, recursive delete) to those extra roots. If a failed task reports `rateLimitKind === "transient_rate_limit"` (upstream `429` / `tpm_limited`), Agent Commander applies an `rpm_backoff` cooldown; wait briefly and resume the same `sessionId` to reuse the warm prompt cache instead of starting fresh.
6. **Non-blocking check / cancel / discard**:
   - `manage_task({ action: "status", taskId? })` — omit `taskId` for a lightweight list of recent tasks and pending approvals; pass `taskId` to lazy-load full task detail.
   - `manage_task({ action: "cancel", taskId })` — stop an active task without deleting its worktree.
   - `manage_task({ action: "discard", taskId })` — cancel (if active) and delete a task's worktree and temporary branch.

## 3. Parallel Fan-Out with Git Worktrees
When splitting independent work across modules or files:
1. Launch each worker with `dispatch_task({ prompt, cwd, waitMs: 0 })` (with `autoWorktree` enabled, each write-capable task gets an isolated branch/worktree automatically).
2. Collect outcomes with `wait_task({ taskIds, waitMode, waitMs })` or `wait_task({ taskId })`.
3. Inspect each worker's diff via `manage_worktree({ action: "diff", taskId })` and merge sequentially via `manage_worktree({ action: "merge", taskId })` after user confirmation.
4. When tasks share dependencies, modify overlapping files, or need a verification loop / candidate comparison / per-item fan-out, prefer `dispatch_workflow` and `manage_workflow({ workflowId, action: "merge" })` (conflict matrix + atomic staging merge).

## 4. High-Risk Permission Approvals
1. If an external worker triggers an out-of-bounds write or dangerous shell command (e.g. `rm -rf`, `git push`, `npm install -g`), `dispatch_task` / `wait_task` / `wait_workflow` returns `status: "waiting_approval"` with `pendingApprovals`.
2. Present the exact operation `summary`, `reason`, and `riskLevel` to the user and ask for explicit confirmation (users can also approve directly in the Agent Commander panel).
3. Call `resolve_approval({ approvalId, decision: "allow" | "deny" })`, then `wait_task({ taskId })` to resume waiting.
4. For parallel workers or workflows paused simultaneously, batch them after user confirmation: `resolve_approval({ approvalIds: [...], decision })` or `resolve_approval({ workflowId, decision })`, then resume waiting.

## 4.1 Internal Host Subagents (Orchestrator Mode)
`agentId="antigravity-subagent"` routes a task back to Antigravity's built-in subagents (`invoke_subagent`) while keeping Agent Commander's worktree isolation, diff review, merge, retries, and workflows:
1. Dispatch with `dispatch_task({ prompt, cwd, agentId: "antigravity-subagent", ... })` (or set `agentId: "antigravity-subagent"` on any `dispatch_workflow` node). The response includes a `HOST HANDOFF REQUIRED (hnd_...)` block with suggested `TypeName`, `Model`, `cwd`, and the exact prompt.
2. Execute it with `invoke_subagent` using the suggested `TypeName` (`self` for write-capable work, `research` for read-only analysis, `browser` for web UI work), `Model`, `Workspace: inherit`, `cwd`, and the **exact** prompt between `----- subagent prompt -----` and `----- end prompt -----`.
3. Report back via `manage_task({ action: "complete_host", taskId, status: "completed", outputText: "<subagent final report>", subagentConversationId? })` — or `status: "failed"` with `error` (triggers normal retries, `fallbackChain`, and `onNodeError`). Never fabricate `outputText`. (In `full` profile, `complete_host_task` is the equivalent legacy tool.)
4. Review and merge with `manage_worktree({ action: "diff" | "merge", taskId })` or let the workflow advance automatically. Multiple pending host handoffs may be executed in parallel.

## 4.2 Computer Use / Desktop GUI Tasks (DSH & External CUA)
When a task requires operating native desktop applications or OS-level GUI (which Antigravity's built-in `browser` subagent does not cover):
1. Check `list_agents` for an installed, enabled agent advertising `capabilities: ["computer-use", ...]` (for example `dsh`, which exposes `cua_run_code`). Keep web pages on Antigravity's built-in `browser` subagent.
2. Dispatch with `dispatch_task({ prompt, cwd, agentId: "dsh", mode: "computer-use", ... })`:
   - **Desktop Mutex**: Automatically acquires `exclusiveResources: ["desktop"]` so at most one desktop GUI task runs globally at a time (queued desktop tasks show `queueReason: "resource_busy"` while pure coding tasks continue running in parallel).
   - **Worktree Skip**: Defaults `isolation: "none"` even when `autoWorktree: true` (pass `isolation: "worktree"` explicitly only if the task also edits a Git repo).
   - **Idle Watchdog Floor**: Raises short default idle watchdogs to at least 180s to accommodate UI rendering and vision reasoning.
   - **CUA Permission Policy**: Under `read-only` / `workspace-write`, read-only observation (`cua_get_api_reference`, `screenshot`, pure-observation `cua_run_code`) auto-allows, while interactive desktop actions (`click`, `type`, `hotkey`, etc.) require explicit approval (high-risk system/credential/payment interactions escalate to `high` risk).
3. **Visual Verification**: Screenshots emitted by DSH (`tool_call_update` / `agent_message_chunk` image blocks) or CLI NDJSON workers are persisted under `tasks/artifacts/<taskId>/`, summarized with their file paths, and the latest screenshot is returned inline as an MCP `image` block on single-task `dispatch_task`, `wait_task`, and `manage_task(action="status")` responses (pass `includeImages: false` to omit inline images). Users can also inspect the full screenshot timeline and stop desktop control immediately in `open_commander_panel`.

## 5. Review, Worktree Lifecycle, Rework, Merge & Discard
1. **Dirty Workspace Policy & Custom Worktrees**: When `dispatch_task` detects uncommitted edits under default `dirtyPolicy: "ask"`, it returns `requiresDirtyDecision: true` with `dirtyFiles` without creating a worktree. Decide or ask the user, then re-dispatch with `worktreeOptions: { dirtyPolicy: "snapshot-dirty" | "head" }`. `worktreeOptions` also supports `baseRef`, `branchName`, `reuseFromTaskId` (cross-task/cross-agent sequential reuse, write-exclusive / read-shared), `copyFiles`, `symlinkDirs`, and `setupCommands` (repo `.agent-commander.json` `setupCommands` require `worktreeDefaults.trustedSetupRepos` or `allowRepoSetupCommands: true`).
2. **Diff inspection**: Call `manage_worktree({ action: "diff", taskId, file?, maxChars? })` to review `changedFiles`, `diffStat`, and bounded unified diff (`snapshot-dirty` shows only worker delta since `baselineSha`).
3. **Rework / Handoff**: Call `dispatch_task({ prompt: "revise ...", cwd, sessionId })` or `worktreeOptions: { reuseFromTaskId }` to reuse the exact worktree (preserving monorepo subdirectory offset).
4. **Worktree governance**:
   - `manage_worktree({ action: "list", repoRoot?, cwd? })` — inventory managed & orphan worktrees.
   - `manage_worktree({ action: "preflight", taskIds?, repoRoot?, cwd? })` — zero-write conflict pre-check & recommended merge order.
   - `manage_worktree({ action: "sync", taskId, mode?: "rebase" | "merge", targetRef?, leaveConflicts?, abortSync? })` — pull main progress into a worktree.
   - `manage_worktree({ action: "prune", repoRoot?, cwd?, dryRun?, maxAgeHours?, force? })` — clean stale clean/orphan worktrees.
5. **Merge (confirm with user first)**: Call `manage_worktree({ action: "merge", taskId, strategy?, files?, commitMessage?, keepBranch?, keepWorktree? })` (`strategy`: `"apply"` default 3-way patch, `"merge_commit"`, `"squash"`, or `"keep_branch"`). Selective `files` merges keep the worktree active until all changes are merged; conflicts keep the worktree intact and return `conflictFiles`.
6. **Discard**: Call `manage_task({ action: "discard", taskId })` to abandon changes and remove the worktree and branch.

## 6. Multi-Task Workflows (`dispatch_workflow`)
Call `dispatch_workflow({ cwd, pattern?, name?, waitMs?, onNodeError?, budget?, ... })` with an absolute `cwd`. `waitMs: 0` (default) dispatches asynchronously and returns `workflowId`; positive `waitMs` (max `150000`) waits for the first event.

- **Patterns**: `dag` (default, custom `nodes`), `maker_checker`, `best_of_n`, `map_reduce`.
- **Error policy (`onNodeError`)**: `continue_independent` (default — skip transitive dependents, finish independent branches, end `partial_failed`), `fail_fast` (cancel siblings and fail), or `pause_for_commander` (pause for inspection, `retry_node`, or `resume`).
- **Budget (`budget`)**: `maxTotalTokens`, `maxTotalCost` (optional `currency`, default `USD`), `maxDurationMs`, `onExceed: "pause" | "warn"` (default `pause`; explicit `resume` continues past a budget pause).
- **Per-node controls**: `agentId`, `model`, `reasoningEffort`, `permission`, `priority`, `timeoutMs`, `idleTimeoutMs`, `maxRetries`, `fallbackChain: [{ agentId, model?, reasoningEffort? }]`, and `gatePrompt` (for `kind: "gate"`).
- **Workspace modes (`workspaceMode`)**: `isolated` (fresh worktree/branch), `inherit` (seeded from upstream or reused via `sessionId`), `integrate` (merges upstream branches; conflicts pause at gate with `gateReason: "integration_conflict"` and `conflictFiles`), `none` (no worktree).
- **Prompt templates (`promptTemplate`)**: `{{deps.<nodeId>.output}}`, `{{deps.<nodeId>.changedFiles}}`, `{{deps.<nodeId>.diffStat}}`, `{{deps.<nodeId>.diff}}` (completed nodes only, bounded), and in Map-Reduce `{{item}}` / `{{item.*}}`.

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
      "promptTemplate": "Review both branches and fix integration gaps.\nAPI:\n{{deps.api.output}}\n{{deps.api.diffStat}}\nUI:\n{{deps.ui.diffStat}}"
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
1. Collect state via `wait_workflow({ workflowId, mode: "all_done", waitMs: 120000 })`.
2. Present `gatePrompt` to the user and get confirmation before `manage_workflow({ workflowId, action: "approve_gate", nodeId: "approve", decision: "approve", note: "..." })`.
3. Dynamically append validated nodes with `manage_workflow({ workflowId, action: "add_nodes", nodes: [...] })`.
4. Pre-check and land via `manage_workflow({ workflowId, action: "merge", ... })` (Section 8).

### 6.2 Maker-Checker
```json
{
  "pattern": "maker_checker",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "makerChecker": {
    "name": "retry-fix",
    "prompt": "Fix the retry logic in src/auth.ts and add regression tests.",
    "maker": { "agentId": "dsh", "permission": "workspace-write", "timeoutMs": 600000, "maxRetries": 1, "fallbackChain": [{ "agentId": "qoder-cli" }] },
    "checker": { "agentId": "qoder-cli", "criteria": "Correctness, retry edge cases, and test coverage.", "maxRetries": 0 },
    "maxRounds": 3,
    "verifyCommand": "npm test -- auth"
  }
}
```
- `maxRounds` defaults to `3` (`1..10`). Checker runs `inherit` + `read-only` and ends with standalone `VERDICT: APPROVE` or `VERDICT: REJECT`. Rework rounds resume the Maker `sessionId` at priority 10. Exhausting rounds or unparseable verdicts pause at `gate_r<N>`.

### 6.3 Best-of-N Arena
```json
{
  "pattern": "best_of_n",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "bestOfN": {
    "name": "cache-layer-arena",
    "prompt": "Implement an LRU cache layer for the storage module with tests.",
    "candidates": [
      { "id": "cand_dsh", "title": "DSH", "agentId": "dsh", "timeoutMs": 600000, "maxRetries": 1 },
      { "id": "cand_qoder", "title": "Qoder CLI", "agentId": "qoder-cli", "timeoutMs": 600000 }
    ],
    "judge": { "agentId": "qoder-cli", "criteria": "Correctness, API clarity, edge cases, and test quality." },
    "verifyCommand": "npm test -- cache"
  }
}
```
- Requires >= 2 candidates. Ask the user before calling `manage_workflow({ workflowId, action: "select_winner", winnerNodeId, autoMerge?: true, strategy?: "apply", verifyCommand? })`. Losing candidate worktrees are discarded; without `autoMerge`, merge later with `manage_workflow({ workflowId, action: "merge", nodeIds: [winnerNodeId] })`.

### 6.4 Map-Reduce
```json
{
  "pattern": "map_reduce",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "mapReduce": {
    "name": "module-audit",
    "items": [{ "id": "auth", "title": "Auth", "path": "src/auth" }, { "id": "billing", "title": "Billing", "path": "src/billing" }],
    "mapPromptTemplate": "Audit {{item.title}} at {{item.path}}. Report risks and concrete fixes.",
    "mapAgent": { "agentId": "dsh", "permission": "read-only", "workspaceMode": "none" },
    "reducePromptTemplate": "Synthesize a prioritized remediation plan from the module audits.",
    "reduceAgent": { "agentId": "qoder-cli", "workspaceMode": "none" }
  }
}
```
- `items` accepts objects or strings (`map_<item.id>` / `map_<index>`). `reduce` depends on all map nodes and defaults to `workspaceMode: "none"` (use `integrate` only when editing files).

## 7. Waiting, Gates & Runtime Control
1. **Wait without re-dispatch**: `wait_workflow({ workflowId, mode: "all_done" | "any_event", waitMs })`. Repeat on timeout while still running.
2. **Approvals inside workflows**: On `waiting_approval`, call `manage_workflow({ workflowId, action: "status" })`, present `pendingApprovals` to the user, resolve via `resolve_approval({ approvalIds | workflowId, decision })`, then `wait_workflow`.
3. **Gates**: On `waiting_gate`, present `gatePrompt` / `gateReason` to the user and confirm before `manage_workflow({ workflowId, action: "approve_gate", nodeId?, decision: "approve" | "reject", note? })`.
4. **`manage_workflow` actions** (`workflowId` required except `prune_worktrees`):
   - `status` — nodes, pending approvals, pending host handoffs, usage totals, scheduling snapshot.
   - `add_nodes` (`nodes`) — append validated nodes.
   - `approve_gate` (`nodeId?`, `decision`, `note?`) — approve or reject a waiting gate.
   - `retry_node` (`nodeId`, optional `agentId`/`model`/`reasoningEffort`/`promptTemplate`) — clean-reset worktree and un-skip dependents.
   - `resume` / `pause` / `cancel` — control lifecycle (always confirm destructive cancel).
   - `select_winner` (`winnerNodeId`, `autoMerge?`, `strategy?`, `verifyCommand?`, `verifyTimeoutMs?`) — Best-of-N selection.
   - `spawn_conflict_resolver` — spawn priority-10 resolver node after an integration conflict or failed merge (`mergeState: "conflict"`).
   - `merge` (`nodeIds?`, `dryRun?`, `strategy?`, `verifyCommand?`, `verifyTimeoutMs?`, `keepStagingOnConflict?`) — conflict pre-check and atomic staging merge.
   - `prune_worktrees` (`workflowId?`, `dryRun?`) — orphan worktree GC.

## 8. Conflict Pre-Check & Atomic Workflow Merge
1. Inspect workflow status first (`manage_workflow({ workflowId, action: "status" })`). By default `action: "merge"` selects completed leaf nodes with active worktrees (pass `nodeIds` to override).
2. **Pre-check**: `manage_workflow({ workflowId, action: "merge", dryRun: true })` builds `conflictMatrix` (`overlaps`, `conflictFiles`) without modifying the main workspace.
3. **Atomic landing (confirm with user first)**: `manage_workflow({ workflowId, action: "merge", dryRun: false, strategy: "apply" | "merge_commit", verifyCommand?, verifyTimeoutMs?, keepStagingOnConflict? })`. Merges into a staging worktree, runs `verifyCommand` if provided (default timeout `120000` ms), and lands atomically only when clean and verified.
4. **Conflict / verify failure recovery**: Main workspace stays untouched and `stagingWorktree` is preserved by default (`keepStagingOnConflict: true`). On merge conflict (`mergeState: "conflict"`), run `manage_workflow({ workflowId, action: "spawn_conflict_resolver" })`, `wait_workflow`, and re-run `manage_workflow({ workflowId, action: "merge" })`, or resolve manually in staging.

## 9. Scheduling, Retries, Fallback & Breakpoint Recovery SOP
- **Dual concurrency pools & priority queue**: global `maxConcurrentTasks` (default `4`) + `perAgentMaxConcurrency` (default `2`). Higher `priority` runs first (rework Maker & conflict resolvers use `10`). Queued tasks show `queueReason`: `global_limit`, `agent_limit`, or `rpm_backoff`.
- **Retries & fallback chains**: `maxRetries` clean-resets the node worktree and retries on timeout/crash; then ordered `fallbackChain` fails over (hard quota block skips same-agent retry and fails over immediately). Never retries or falls back after user-denied approval or explicit cancel.
- **Breakpoint recovery (`workflows.json`)**:
  1. Across server restarts, completed nodes and worktrees are preserved; in-flight nodes become `failed` (`interruptedByRestart: true`) and the workflow becomes `paused`.
  2. Inspect via `manage_workflow({ workflowId, action: "status" })`.
  3. Resume via `manage_workflow({ workflowId, action: "resume" })`: interrupted node worktrees reset clean, only interrupted nodes and skipped dependents re-run, and completed branches stay intact.
  4. Continue with `wait_workflow` and land via `manage_workflow({ workflowId, action: "merge" })`.
- **Orphan worktree GC**: `manage_workflow({ action: "prune_worktrees", dryRun: true })` previews orphans; re-run without `dryRun` to clean them.

## 10. Control Panel & Quota Enforcement
- Call `open_commander_panel({ tab?: "workers" | "agents" | "usage", usageRange? })` to manage permissions, switch `toolProfile` (`compact` 10 tools / `full` 17 tools), configure agents/models/scheduling/fallback chains, inspect full task output/diffs, or edit quotas & pricing.
- If `dispatch_task` is rejected by a blocking quota, report the quota reasons and ask the user to adjust quota in the usage tab, switch agents, or explicitly confirm `ignoreQuota: true`.
