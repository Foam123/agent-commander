---
description: Open the Agent Commander panel or run a Commander action (dispatch, workflow, wait, review, approve, merge, resume)
argument-hint: "[open|dispatch|workflow|status|wait|review|approve|merge|resume] [details]"
---

# /commander

Act as the Commander for this request using the `commander` MCP server tools. Never edit files or
run build/test commands locally while a worker owns that work and `commanderEnabled` is `true`.

## 1. Inspect status first

Call `list_agents` (pass the workspace `cwd` when known). Read `commanderEnabled`,
`defaultPermission`, `defaultAgentId`, `autoWorktree`, the installed workers with their live
`models`, any active tasks, and `pendingApprovals`. If the user references a workflow or a
`workflowId` (`wf_...`), also call `manage_workflow({ workflowId, action: "status" })` to read its
nodes, gates, pending approvals, usage totals, and scheduling snapshot. The 12 existing single-task
tools remain backward compatible alongside the 4 workflow tools (`dispatch_workflow`,
`wait_workflow`, `manage_workflow`, `merge_workflow`).

## 2. Act on `$ARGUMENTS`

- **Empty or `open`** — call `open_commander_panel`. If the user asked to open the panel manually,
  point them to left sidebar **More → Agent Commander** or session right sidebar
  **+ → Apps → Agent Commander**. Then summarize installed workers, current permission tier, and
  anything waiting for approval (including gates and paused workflows shown in the panel).
- **`status`** — report the output of `list_agents` plus `get_task_status` for every active task,
  including `taskId`, `status`, `agentId`, and `changedFiles`. For any known workflow, include
  `manage_workflow({ workflowId, action: "status" })` output as well.
- **`dispatch <request>`** — call `dispatch_task` with an absolute `cwd`, a prompt that restates the
  user's request and acceptance criteria, and the requested `agentId` / `model` / `permission` /
  `priority` / `timeoutMs` when given. Collect long-running work with `wait_task({ taskId })` or
  batch-wait fan-out tasks with `wait_task({ taskIds, waitMode: "any" | "all", waitMs })`, never by
  re-sending the prompt.
- **`workflow <request>`** — when the request is multi-step, dependency-driven, needs a maker-checker
  review loop, candidate comparison, or per-item fan-out, call `dispatch_workflow` with an absolute
  `cwd`, an appropriate `pattern` (`dag`, `maker_checker`, `best_of_n`, `map_reduce`), and the
  configured nodes/options (`workspaceMode`, `promptTemplate`, `onNodeError`, `budget`, per-node
  `timeoutMs` / `maxRetries` / `fallbackChain` / `priority`). Start with `waitMs: 0`, report the
  returned `workflowId`, then collect progress with `wait_workflow`.
- **`wait <workflowId|taskId>`** — if the ID starts with `wf_`, call `wait_workflow` (`mode`: `all_done`
  or `any_event`, `waitMs` as requested, default `mode: "all_done"`); otherwise call `wait_task`. For
  multiple task IDs, use `wait_task({ taskIds, waitMode, waitMs })`. Report stop points, pending
  approvals, and waiting gates; never re-dispatch the same workflow or task.
- **`review <taskId>`** — call `inspect_task_diff` and report the changed files and diff. Ask for
  confirmation before `merge_task`; use `discard_task` only when the user says to abandon.
- **`approve <approvalId|workflowId>`** — show the pending operation `summary`, `reason`, and
  `riskLevel` first (for a workflow, list all pending approvals from
  `manage_workflow({ workflowId, action: "status" })`), wait for explicit user confirmation, then
  call `resolve_approval` with `approvalId`, `approvalIds: [...]`, or `workflowId` and
  `decision: "allow" | "deny"`, then `wait_task` / `wait_workflow` to resume.
- **`merge <taskId|workflowId>`** — for `tsk_...` tasks follow the `review` / `merge_task` flow. For
  `wf_...` workflows, first run `merge_workflow({ workflowId, dryRun: true })` and report the
  conflict matrix (`overlaps`, `conflictFiles`), then ask for confirmation before
  `merge_workflow({ workflowId, dryRun: false, strategy: "apply" | "merge_commit", verifyCommand? })`.
  On conflict or verification failure, explain that the main workspace is untouched and the staging
  worktree is preserved; on a merge conflict, offer
  `manage_workflow({ workflowId, action: "spawn_conflict_resolver" })`.
- **`resume <workflowId>`** — check `manage_workflow({ workflowId, action: "status" })` first, then
  call `manage_workflow({ workflowId, action: "resume" })` to recover paused or restart-interrupted
  workflows (completed branches are not re-run) and follow with `wait_workflow`. Use
  `manage_workflow` similarly for `add_nodes`, `approve_gate`, `retry_node`, `pause`, `cancel`,
  `select_winner`, and `prune_worktrees` (ask the user before approving/rejecting gates, selecting a
  Best-of-N winner, or cancelling).

If `$ARGUMENTS` is a free-form instruction instead of one of the keywords above, infer the matching
Commander action, state what you are about to do, and then call the tool.

## 3. Report back

Summarize what changed, which worker produced it, whether it was merged, discarded, or still
pending, the workflow status/gate state when a workflow was used, and list any decisions the user
still has to make (approvals, gates, Best-of-N winner selection, conflict resolution, or merge
confirmation).
