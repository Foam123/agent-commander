---
name: commander-swarm
description: >-
  Orchestrate multi-agent parallel swarms using external coding agents (DSH, Qoder CLI/Desktop,
  Claude Code, Codex, Gemini CLI, OpenCode, etc.) via agent-commander_commander instead of
  Antigravity's built-in internal /swarm subagents. Use whenever the user invokes /commander-swarm,
  asks for a swarm with external workers, or when native /swarm is redirected by Agent Commander's
  interceptNativeSwarm guard.
---

# Commander Swarm (External-Agent Parallel Orchestration)

Antigravity acts as the **Swarm Coordinator** (split ownership, dispatch, judge results, review diffs, confirm merges with the user) while **external coding agents** execute all parallel implementation, refactoring, auditing, testing, and verification via `agent-commander_commander` in isolated Git worktrees.

Do **not** call Antigravity's native `swarm{action:"add"}` or `swarm{action:"title"}` while `commanderEnabled` and `interceptNativeSwarm` are enabled — native `swarm` only spawns internal Antigravity subagents.

## 1. Inspect Available External Workers
1. Call `list_agents({ cwd })` on `agent-commander_commander`.
2. Verify `commanderEnabled: true` and pick external agents (`protocol !== "host"`) where `installed: true`, `enabled: true`, and `quotaStatus.blocked !== true`.
3. Note `scheduling.maxConcurrentTasks`, `perAgentMaxConcurrency`, and `defaultAgentId`. Avoid dispatching to `blocked` agents unless the user explicitly overrides with `ignoreQuota: true`.

## 2. Split Work Without File Collisions
Design disjoint ownership before launching workers:
- One worker per module, file group, or audit slice.
- Never assign two parallel authors to edit the same file simultaneously unless you plan an explicit `workspaceMode: "integrate"` node or conflict-resolution pass.
- Keep Antigravity's turns short: plan -> dispatch -> wait -> review -> report.

## 3. Pick the Swarm Topology

### A. Parallel Authors + Verifier + Approval Gate (`pattern: "dag"`) — Default for Multi-Module Builds
Use `dispatch_workflow` with `pattern: "dag"` and `waitMs: 0`:
- Give each author node `workspaceMode: "isolated"` and clear acceptance criteria + test commands.
- Add a downstream `integrate` (`workspaceMode: "integrate"`) or read-only `verifier` node depending on the author nodes to run cross-slice checks and report defects using `{{deps.<nodeId>.diffStat}}` and `{{deps.<nodeId>.output}}`.
- Optionally add a `kind: "gate"` node before merging.

### B. Author <-> Reviewer Iteration (`pattern: "maker_checker"`)
Use `dispatch_workflow` with `pattern: "maker_checker"` when one worker implements and a second worker (optionally a different external agent/model) verifies and requests fixes up to `maxRounds`.

### C. Competing Solutions (`pattern: "best_of_n"`)
Use `dispatch_workflow` with `pattern: "best_of_n"` when comparing 2+ external agents or models on the same problem, followed by a judge and user-confirmed `select_winner`.

### D. Sharded Research / Audit Fan-Out (`pattern: "map_reduce"`)
Use `dispatch_workflow` with `pattern: "map_reduce"` for read-only parallel audits across many files/modules (`permission: "read-only"`, `workspaceMode: "none"`), synthesized by a single `reduce` worker.

### E. Lightweight Parallel Tasks (`dispatch_task` Fan-Out)
For 2–4 simple independent tasks without downstream dependencies:
1. Call `dispatch_task({ prompt, cwd, agentId?, waitMs: 0 })` for each task (with `autoWorktree: true`, write tasks automatically receive isolated Git worktrees).
2. Collect progress with `wait_task({ taskIds: [...], waitMode: "any" | "all" })`.

## 4. Monitor, Handle Approvals & Review Diffs
1. Offer or open the live dashboard with `open_commander_panel({ cwd, tab: "workers" })` so the user can watch parallel external workers, diffs, and usage in real time.
2. **Never re-dispatch active work**: continue waiting with `wait_workflow({ workflowId, mode: "all_done" | "any_event" })` or `wait_task({ taskIds })`.
3. **Mandatory user confirmation** before:
   - Resolving high-risk approvals (`resolve_approval`, single or batch);
   - Approving/rejecting workflow gates (`manage_workflow({ action: "approve_gate" })`) or choosing a Best-of-N winner (`select_winner`);
   - Landing changes into the main workspace (`manage_workflow({ action: "merge" })` or `manage_worktree({ action: "merge" })`).
4. Before merging:
   - For workflows: run `manage_workflow({ workflowId, action: "merge", dryRun: true })` to inspect `conflictMatrix`, review diffs, then ask the user before `dryRun: false`.
   - For standalone tasks: inspect each task with `manage_worktree({ action: "diff", taskId })` and `manage_worktree({ action: "preflight", taskIds })`, then merge sequentially after user confirmation.

## 5. Returning to Native Internal `/swarm`
Only use Antigravity's native `swarm` tool if the user explicitly disables **接管原生 /swarm** (`interceptNativeSwarm: false`) or Commander Mode (`commanderEnabled: false`) in Agent Commander settings.
