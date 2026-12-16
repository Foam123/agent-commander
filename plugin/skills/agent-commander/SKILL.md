---
name: agent-commander
description: >-
  Orchestrate and delegate coding, refactoring, debugging, and command execution tasks from
  Antigravity to external agent products such as DeepSeek Harness (DSH), Qoder Desktop, and
  Qoder CLI via the agent-commander_commander MCP server. Use whenever planning or delegating
  implementation work to external workers, monitoring parallel worktree tasks, resolving
  high-risk permission approvals, or inspecting and merging external agent diffs.
---

# Agent Commander Runbook

Use `call_mcp_tool` against server `agent-commander_commander` to dispatch work to DSH, Qoder Desktop / Qoder CLI, and other configured ACP/CLI agents while keeping Antigravity focused on orchestration, review, and verification.

## 1. Inspect Capabilities & Default Routing
1. Call `list_agents` (optionally passing the workspace `cwd`) to read:
   - `commanderEnabled` and `defaultPermission` (`read-only`, `workspace-write`, `full-access`)
   - `defaultAgentId`, `defaultModel`, `defaultReasoningEffort`, and `autoWorktree`
   - Installed external agents with live `models` and `reasoningOptions`
   - Per-agent `quotaStatus` (`level`: `ok` / `warning` / `exceeded`, `blocked`, `reasons`, today/month token & cost, live `RPM`/`TPM`). Avoid dispatching to blocked agents unless the user explicitly requests an override, and inform the user about warning/exceeded agents so they can switch agents or adjust quotas.
   - Any currently active tasks or `pendingApprovals`
2. Built-in presets to route between: `dsh`, `qoder-desktop`, `qoder-cli`, `claude-acp`, `codex-acp`, `opencode-acp`, and `gemini-cli`. Prefer one whose `installed` and `connected` are both `true`.
3. Choose models appropriately:
   - Leave `model` / `reasoningEffort` omitted to use the console's configured default.
   - Override `model` or `reasoningEffort` for a task when complexity warrants a stronger or faster model from the probed `models` list, or when the user specifies one.
4. For token, cost, speed/TTFT, RPM/TPM, or quota checks, call the read-only `get_usage_stats` tool with `range: "today" | "7d" | "30d" | "all"` and optional `agentId`. It returns totals, per-agent quotas, per-model breakdown, and a 14-day series.

## 2. Single Task & Long-Running Tasks
1. Call `dispatch_task({ prompt, cwd, ... })` with an absolute `cwd` and clear acceptance criteria.
2. **Short tasks** (< `waitMs`, default `120000`) return directly with `status: "completed"`, `outputText`, and `changedFiles`.
3. **Long tasks** yield cleanly with `status: "running"` and `taskId` before Antigravity's 180s MCP deadline. Call `wait_task({ taskId })` to continue waiting — never re-send the same prompt via `dispatch_task`.

## 3. Parallel Fan-Out with Git Worktrees
When splitting independent work across modules or files:
1. Launch each worker with `dispatch_task({ prompt, cwd, waitMs: 0 })` (with `autoWorktree` enabled, each write-capable task gets an isolated branch/worktree automatically).
2. Collect outcomes by calling `wait_task({ taskId })` for each task.
3. Inspect each worker's diff and merge sequentially via `merge_task({ taskId })` so conflicts are caught cleanly one by one.

## 4. High-Risk Permission Approvals
1. If an external worker triggers an out-of-bounds write or dangerous shell command (e.g. `rm -rf`, `git push`, `npm install -g`), `dispatch_task` / `wait_task` returns `status: "waiting_approval"` with `pendingApprovals`.
2. Show the user the exact operation `summary`, `reason`, and `riskLevel`, and ask whether to allow once or deny (users can also click directly in the Agent Commander UI panel).
3. Call `resolve_approval({ approvalId, decision: "allow" | "deny" })`, then call `wait_task({ taskId })` to resume waiting for completion.

## 5. Review, Worktree Lifecycle, Rework, Merge & Discard
1. **Dirty Workspace Policy & Custom Worktrees**: When `dispatch_task` detects uncommitted changes in the main workspace under default `dirtyPolicy: "ask"`, it returns `requiresDirtyDecision: true` with `dirtyFiles` without creating a worktree or starting a worker. Decide or ask the user, then re-dispatch with `worktreeOptions: { dirtyPolicy: "snapshot-dirty" | "head" }`. `worktreeOptions` also supports `baseRef`, `branchName`, `reuseFromTaskId` (cross-task/cross-agent sequential reuse, write-exclusive / read-shared), `copyFiles`, `symlinkDirs`, and `setupCommands` (repo `.agent-commander.json` `setupCommands` require explicit trust or `allowRepoSetupCommands: true`).
2. Call `inspect_task_diff({ taskId })` to review `changedFiles` and the unified diff (for `snapshot-dirty` worktrees, diffs strictly show the worker delta since `baselineSha`).
3. If changes need adjustments, call `dispatch_task({ prompt: "revise ...", cwd, sessionId })` — or `worktreeOptions: { reuseFromTaskId }` to hand off to another agent in the exact same worktree (preserving monorepo subdirectory offset).
4. Before merging multiple active worktrees, run `manage_worktree({ action: "preflight" })` to zero-write check conflicts and get a recommended merge order. Use `manage_worktree({ action: "sync", taskId, mode: "rebase" | "merge", leaveConflicts? })` to pull latest main progress into a worktree, `action: "list"` to inventory managed/orphan worktrees, and `action: "prune"` (with optional `dryRun` / `maxAgeHours` / `force`) to clean stale clean worktrees.
5. Once verified, call `merge_task({ taskId, strategy?, files?, commitMessage?, keepBranch?, keepWorktree? })` with strategy `"apply"` (default 3-way patch), `"merge_commit"`, `"squash"`, or `"keep_branch"`. Selective `files` merges keep the worktree active until all changes are merged. If a conflict occurs, the worktree is preserved intact with structured `conflictFiles`.
6. To abandon changes, call `discard_task({ taskId })`.

## 6. Control Panel
Call `open_commander_panel` (or guide the user to the side pane `+` menu / sidebar **Agent Commander** entry) to switch the default permission tier (`read-only` / `workspace-write` / `full-access`), toggle commander mode, register custom ACP/CLI agents, or approve/merge tasks visually. Use `open_commander_panel({ tab: "usage" })` to open the **用量与额度** tab for usage KPIs, trend chart, per-agent quota monitors, quota/pricing editing, ledger export (JSON/CSV), and ledger reset.

## 7. Quota Enforcement
1. If an agent exceeds a blocking quota, `dispatch_task` returns an error listing the quota reasons. Report those reasons to the user and suggest adjusting the quota in the Agent Commander usage tab, switching to another agent, or explicitly passing `ignoreQuota: true` only when the user confirms.
