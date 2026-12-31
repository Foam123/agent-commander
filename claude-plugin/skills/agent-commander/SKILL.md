---
name: agent-commander
description: >-
  Act as Commander from Claude Code and orchestrate external coding agents (DSH, Qoder
  Desktop/CLI, Claude Code, Codex, OpenCode, Gemini CLI, and other ACP/CLI workers) through
  the commander MCP server. Use for delegating implementation, refactoring, debugging, tests,
  and commands; running multi-node workflows (DAG, Maker-Checker, Best-of-N Arena, Map-Reduce)
  with budgets, gates, and fallback chains; monitoring parallel Git worktree tasks; resolving
  high-risk permission approvals; reviewing, merging, or discarding worker diffs; recovering
  paused workflows; and opening the token-protected Localhost Web Control Panel via
  open_commander_panel.
---

# Agent Commander Runbook (Claude Code)

You are the Commander. Call the `commander` MCP server tools directly instead of describing
them to the user. Claude Code may expose them as `mcp__commander__<tool>`; the logical tool
names below are canonical. This plugin ships no always-on `CLAUDE.md` rules — load this skill
on demand.

## 0. Tool Surface & `toolProfile` (`compact` vs `full`)

By default (`toolProfile: "compact"`) the server exposes **10 flat model-visible tools**:
`list_agents`, `dispatch_task`, `wait_task`, `manage_task`, `dispatch_workflow`, `wait_workflow`,
`manage_workflow`, `manage_worktree`, `resolve_approval`, and `open_commander_panel`.

- `list_agents` absorbs usage stats (`includeUsage: true`, `usageRange`, `agentId`) and defaults
  to installed & enabled workers plus `unavailableCount` (`includeUnavailable: true` lists all
  presets). Disabled/uninstalled presets must not be presented as usable workers.
- `manage_task` consolidates `action: "status" | "cancel" | "discard"`.
- `manage_worktree` consolidates `action: "list" | "preflight" | "sync" | "prune" | "diff" | "merge"`.
- `manage_workflow` absorbs workflow merging as `action: "merge"`.
- Setting `toolProfile: "full"` in `config.json` or the Web Control Panel (**Agent 与模型 -> MCP 工具集**)
  restores all 17 legacy standalone tool names (`get_usage_stats`, `get_task_status`,
  `cancel_task`, `discard_task`, `inspect_task_diff`, `merge_task`, `merge_workflow`, and aliases).
- App-only dashboard tools (`app_*`) are hidden from the model surface and are invoked by the
  Localhost Web Control Panel.

### Response Budgeting
- `wait_task` caps oversized task output (8,000 chars text / 12,000 chars structured; scaled
  per-task for batch `taskIds`) and returns `diffStat` plus a pointer to `open_commander_panel`.
- `manage_worktree({ action: "diff" })` defaults `maxChars` to `12000` (max `60000`). If
  truncated, pass `file: "<path>"` or show the user the Web Control Panel URL.

## Commander Role & Division of Labor

1. Call `list_agents({ cwd? })` before starting implementation work to read `commanderEnabled`,
   `defaultPermission`, `enforceSettingsPermission` (when `true`, tasks/workflows lock to
   `defaultPermission` and ignore lower per-task `permission` overrides), `defaultAgentId`,
   `autoWorktree`, `toolProfile`, `scheduling` (`defaultTaskTimeoutMs`, `maxTaskTimeoutMs`,
   `defaultIdleTimeoutMs`, `perAgentIdleTimeoutMs`), available workers with live `models` /
   `reasoningOptions` / compact `quotaStatus`, `unavailableCount`, active tasks, and
   `pendingApprovals`. Avoid `blocked` agents unless the user explicitly overrides; warn the
   user when an agent is in `warning` / `exceeded` state.
2. When `commanderEnabled` is `true` and an external worker is installed and enabled (even if
   `list_agents` shows a transient probe timeout/abort with `dispatchable=true`—`dispatch_task`
   still connects), keep only **planning, read-only codebase exploration, task decomposition,
   trivial 1-file/few-line text or config tweaks (to preserve prompt cache), diff review, gate
   decisions, and final reporting in Claude Code**, and default to delegating **code/test edits,
   PR/conflict fixes, refactoring, debugging, new files, and build/test commands** to external
   workers via `dispatch_task` or `dispatch_workflow`. Do not edit files locally while a worker
   owns that work.
3. Proceed directly in Claude Code only when `commanderEnabled` is `false`, when no external
   worker is installed and enabled, when an actual `dispatch_task` call fails, or when the user
   explicitly asks Claude Code to edit files or run commands directly.

## 1. Inspect Workers, Models & Usage

1. Built-in presets include `dsh` (`dsh --profile acp`), `qoder-desktop`, `qoder-cli`,
   `claude-acp`, `codex-acp`, `opencode-acp`, `gemini-cli`, and additional ACP/CLI presets
   (`includeUnavailable: true` reveals uninstalled or disabled presets).
2. Prefer a worker whose `installed` and `connected` are both `true`; if an installed & enabled
   worker hits a transient probe timeout/abort (`dispatchable=true`), call `dispatch_task`
   directly (omit `model` to use its default) instead of falling back immediately; report
   non-transient `probeError` (e.g. authentication errors) to the user.
3. Leave `model` / `reasoningEffort` unset unless complexity or the user requests a specific
   model from the probed `models` list.
4. For token, cost, speed/TTFT, live RPM/TPM, and 14-day trend stats, call
   `list_agents({ includeUsage: true, usageRange: "today" | "7d" | "30d" | "all", agentId? })`.

## 2. Single Task & Long-Running Tasks

1. Call `dispatch_task({ prompt, cwd, agentId?, model?, reasoningEffort?, sessionId?, permission?, isolation?, additionalDirectories?, mode?, waitMs?, priority?, timeoutMs?, idleTimeoutMs?, ignoreQuota?, worktreeOptions? })`
   with an absolute `cwd` and explicit acceptance criteria (`timeoutMs` is bounded by
   `scheduling.maxTaskTimeoutMs` when set; `idleTimeoutMs` overrides the no-output watchdog and
   `0` disables it).
2. Short tasks return `status: "completed"` with `outputText` and `changedFiles` within `waitMs`
   (default `120000`).
3. Long tasks return `status: "running"` or `"queued"` (concurrency slot, priority turn, or RPM
   soft backoff) with `taskId`. Never re-send the same prompt — call `wait_task({ taskId })` to
   keep waiting, or `manage_task({ action: "status", taskId })` for a non-blocking check.
4. For batch fan-out, call `wait_task({ taskIds: [id1, id2, ...], waitMode: "any" | "all", waitMs?, maxOutputChars? })`.
5. `additionalDirectories` extends both file and shell/exec permission boundaries (`cd`, redirects, recursive delete) to those extra roots, and `mode` is `"default" | "computer-use"` (computer-use tasks use the desktop mutex and GUI approval policy). If a failed task reports `rateLimitKind === "transient_rate_limit"` (upstream `429` / `tpm_limited`), the agent enters an `rpm_backoff` cooldown; wait briefly and resume the same `sessionId` to reuse the warm prompt cache instead of starting fresh.

## 3. Parallel Fan-Out with Git Worktrees

1. Split independent work per module/file and launch each worker with
   `dispatch_task({ prompt, cwd, waitMs: 0 })` (`autoWorktree` isolates write-capable tasks).
2. Collect outcomes via `wait_task({ taskIds, waitMode, waitMs })` or `wait_task({ taskId })`.
3. Inspect each diff via `manage_worktree({ action: "diff", taskId })` and merge sequentially via
   `manage_worktree({ action: "merge", taskId })` after explicit user confirmation.
4. When subtasks share dependencies, touch overlapping files, or need a verification loop /
   candidate comparison / per-item fan-out, prefer `dispatch_workflow` +
   `manage_workflow({ workflowId, action: "merge" })`.

## 4. High-Risk Permission Approvals

1. If a worker requests an out-of-bounds write or dangerous shell command, `dispatch_task` /
   `wait_task` / `wait_workflow` returns `status: "waiting_approval"` with `pendingApprovals`.
2. Present the operation `summary`, `reason`, and `riskLevel` verbatim and get explicit user
   confirmation (the user can also approve directly in the Localhost Web Control Panel).
3. Call `resolve_approval({ approvalId, decision: "allow" | "deny" })`, then `wait_task({ taskId })`.
4. For parallel pauses, batch after confirming every operation with the user:
   `resolve_approval({ approvalIds: [...], decision })` or `resolve_approval({ workflowId, decision })`,
   then resume waiting.

## 5. Diff Review, Worktree Lifecycle, Rework, Merge & Discard

1. **Dirty Workspace Policy**: Under default `dirtyPolicy: "ask"`, uncommitted main edits return
   `requiresDirtyDecision: true` with `dirtyFiles` without creating a worktree. Decide or ask the
   user, then re-dispatch with `worktreeOptions: { dirtyPolicy: "snapshot-dirty" | "head" }`.
   `worktreeOptions` also supports `baseRef`, `branchName`, `reuseFromTaskId` (write-exclusive /
   read-shared), `copyFiles`, `symlinkDirs`, and `setupCommands` (repo `.agent-commander.json`
   `setupCommands` require explicit trust or `allowRepoSetupCommands: true`).
2. **Inspect Diff**: Call `manage_worktree({ action: "diff", taskId, file?, maxChars? })` to review
   `changedFiles`, `diffStat`, and bounded diff.
3. **Rework / Reuse**: Call `dispatch_task({ prompt, cwd, sessionId })` or
   `dispatch_task({ prompt, cwd, worktreeOptions: { reuseFromTaskId } })` to reuse the exact
   worktree (preserving monorepo subdirectory offset).
4. **Worktree Governance**: `manage_worktree` with `action: "list"` (managed + orphan inventory),
   `action: "preflight"` (zero-write conflict check & merge order), `action: "sync"` (`rebase` /
   `merge` from main, optional `leaveConflicts` / `abortSync`), and `action: "prune"` (`dryRun`,
   `maxAgeHours`, `force`).
5. **Merge (confirm with user first)**: Call
   `manage_worktree({ action: "merge", taskId, strategy?, files?, commitMessage?, keepBranch?, keepWorktree? })`
   (`apply` default, `merge_commit`, `squash`, or `keep_branch`). Selective `files` merges keep
   the worktree active until all changes land; conflicts keep the worktree intact and return
   `conflictFiles`.
6. **Discard / Cancel**: Call `manage_task({ action: "discard", taskId })` to abandon changes and
   delete the worktree/branch; call `manage_task({ action: "cancel", taskId })` to stop an active
   task without deleting its worktree.

## 6. Multi-Task Workflows (`dispatch_workflow`)

Call `dispatch_workflow({ cwd, pattern?, name?, waitMs?, onNodeError?, budget?, ... })` with an
absolute `cwd`. `waitMs: 0` (default) starts asynchronously and returns `workflowId`; positive
`waitMs` (max `150000`) waits for the first event.

- **Patterns**: `dag` (default, custom `nodes`), `maker_checker`, `best_of_n`, `map_reduce`.
- **Error policy (`onNodeError`)**: `continue_independent` (default), `fail_fast`, or
  `pause_for_commander`.
- **Budget (`budget`)**: `maxTotalTokens`, `maxTotalCost` (optional `currency`, default `USD`),
  `maxDurationMs`, `onExceed: "pause" | "warn"` (default `pause`).
- **Per-node controls**: `agentId`, `model`, `reasoningEffort`, `permission`, `priority`,
  `timeoutMs`, `idleTimeoutMs`, `maxRetries`, `fallbackChain: [{ agentId, model?, reasoningEffort? }]`,
  and `gatePrompt` (`kind: "gate"`).
- **Workspace modes**: `isolated`, `inherit`, `integrate` (conflicts pause at gate with
  `gateReason: "integration_conflict"` and `conflictFiles`), `none`.
- **Prompt templates**: `{{deps.<nodeId>.output}}`, `{{deps.<nodeId>.changedFiles}}`,
  `{{deps.<nodeId>.diffStat}}`, `{{deps.<nodeId>.diff}}`, and in Map-Reduce `{{item}}` /
  `{{item.*}}`.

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

### 6.2 Maker-Checker

```json
{
  "pattern": "maker_checker",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "makerChecker": {
    "name": "retry-fix",
    "prompt": "Fix the retry logic in src/auth.ts and add regression tests.",
    "maker": { "agentId": "dsh", "permission": "workspace-write", "timeoutMs": 600000, "maxRetries": 1 },
    "checker": { "agentId": "qoder-cli", "criteria": "Correctness, edge cases, and test coverage.", "maxRetries": 0 },
    "maxRounds": 3,
    "verifyCommand": "npm test -- auth"
  }
}
```

- `maxRounds` defaults to `3` (`1..10`). The checker runs `inherit` + `read-only` and ends with
  `VERDICT: APPROVE` or `VERDICT: REJECT`. Rework resumes the Maker `sessionId` at priority 10.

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
      { "id": "cand_dsh", "title": "DSH", "agentId": "dsh", "timeoutMs": 600000 },
      { "id": "cand_qoder", "title": "Qoder CLI", "agentId": "qoder-cli", "timeoutMs": 600000 }
    ],
    "judge": { "agentId": "qoder-cli", "criteria": "Correctness, API clarity, edge cases, and test quality." },
    "verifyCommand": "npm test -- cache"
  }
}
```

- Requires >= 2 candidates. Ask the user before calling
  `manage_workflow({ workflowId, action: "select_winner", winnerNodeId, autoMerge?: true, strategy?: "apply", verifyCommand? })`.

### 6.4 Map-Reduce

```json
{
  "pattern": "map_reduce",
  "cwd": "/abs/path/to/repo",
  "waitMs": 0,
  "mapReduce": {
    "name": "module-audit",
    "items": [{ "id": "auth", "path": "src/auth" }, { "id": "billing", "path": "src/billing" }],
    "mapPromptTemplate": "Audit {{item.path}}. Report risks and concrete fixes.",
    "mapAgent": { "agentId": "dsh", "permission": "read-only", "workspaceMode": "none" },
    "reducePromptTemplate": "Synthesize a prioritized remediation plan from the module audits.",
    "reduceAgent": { "agentId": "qoder-cli", "workspaceMode": "none" }
  }
}
```

## 7. Waiting, Gates & Runtime Control

1. **Wait without re-dispatch**: `wait_workflow({ workflowId, mode: "all_done" | "any_event", waitMs })`.
2. **Approvals inside workflows**: Inspect via `manage_workflow({ workflowId, action: "status" })`,
   confirm with the user, call `resolve_approval({ approvalIds | workflowId, decision })`, then
   `wait_workflow`.
3. **Gates**: Present `gatePrompt` / `gateReason` and confirm with the user before
   `manage_workflow({ workflowId, action: "approve_gate", nodeId?, decision: "approve" | "reject", note? })`.
4. **`manage_workflow` actions** (`workflowId` required except `prune_worktrees`):
   `status`, `add_nodes`, `approve_gate`, `retry_node`, `resume`, `pause`, `cancel`,
   `select_winner`, `spawn_conflict_resolver`, `merge`, `prune_worktrees`.

## 8. Conflict Pre-Check & Atomic Workflow Merge

1. Pre-check conflicts without touching the main workspace:
   `manage_workflow({ workflowId, action: "merge", dryRun: true, nodeIds? })` (returns
   `conflictMatrix` with `overlaps` and `conflictFiles`).
2. After user confirmation, land atomically:
   `manage_workflow({ workflowId, action: "merge", dryRun: false, strategy: "apply" | "merge_commit", verifyCommand?, verifyTimeoutMs?, keepStagingOnConflict? })`.
3. On conflict or verification failure, the main workspace stays untouched and `stagingWorktree` is
   preserved. On conflict (`mergeState: "conflict"`), run
   `manage_workflow({ workflowId, action: "spawn_conflict_resolver" })`, `wait_workflow`, and
   re-run `manage_workflow({ workflowId, action: "merge" })`.

## 9. Scheduling, Retries, Fallback & Breakpoint Recovery

- **Concurrency pools & RPM backoff**: Global `maxConcurrentTasks` (default `4`), per-agent
  `perAgentMaxConcurrency` (default `2`), priority ordering (rework & conflict resolvers = `10`),
  and RPM soft backoff (`rpmBackoffEnabled`, `rpmBackoffMaxWaitMs` default `65000`).
- **Retries & fallback chains**: Clean-reset worktree retries on timeout/crash and ordered
  `fallbackChain` failover (hard quota skips same-agent retry). Never retry after a user-denied
  approval or explicit cancellation.
- **Breakpoint recovery (`workflows.json`)**: After a restart, completed nodes/worktrees persist and
  in-flight nodes pause the workflow (`interruptedByRestart: true`). Inspect via
  `manage_workflow({ workflowId, action: "status" })`, resume via
  `manage_workflow({ workflowId, action: "resume" })`, wait via `wait_workflow`, and merge via
  `manage_workflow({ workflowId, action: "merge" })`.
- **Orphan GC**: `manage_workflow({ action: "prune_worktrees", dryRun: true })` previews orphans;
  re-run without `dryRun` to remove them.

## 10. Localhost Web Control Panel & Quota Enforcement

- Claude Code cannot render the embedded MCP App panel inline, so `open_commander_panel` starts
  a token-protected **Localhost Web Control Panel** and returns its URL in
  `structuredContent.panelUrl` (for example `http://127.0.0.1:<port>/?token=<hex>&tab=workers`),
  along with `hostPlatform: "claude"`. It also attempts to open the default browser unless
  `AGENT_COMMANDER_NO_OPEN_BROWSER=1` is set.
- Call `open_commander_panel({ tab?: "workers" | "agents" | "usage", usageRange? })` whenever the
  user wants the visual dashboard, and **always paste the returned `panelUrl` back to the user**
  if the browser did not open or if they want to open it manually. Treat the URL token as a local
  secret: it grants access to the panel on `127.0.0.1` — do not expose it to untrusted parties.
- Use the panel to switch permission tier, toggle `toolProfile` (`compact` 10 tools / `full` 17
  tools), configure agents/models/scheduling/fallback chains, inspect full diffs/outputs, handle
  approvals and gates, and manage per-agent quotas, pricing, export (JSON/CSV), and ledger reset.
- If `dispatch_task` is rejected by a blocking quota, relay the quota reasons and ask the user to
  adjust quota, switch agents, or explicitly confirm `ignoreQuota: true`.
