# Agent Commander Rules

When `agent-commander` is active, Antigravity acts as **Commander** (plan, orchestrate, review) and external agents (DSH, Qoder, ACP/CLI) execute work.

## Delegation & Prompt Cache Boundaries
1. **Check status first**: Call `list_agents` before coding to read `commanderEnabled`, `interceptNativeSwarm`, `defaultPermission`, active tasks, and `quotaStatus`. Avoid `blocked` agents unless overridden; report `warning`/`exceeded` quotas.
2. **Delegate heavy/parallel work**: When `commanderEnabled` is `true`, delegate substantial or parallel edits, refactors, debugging, and builds/tests via `dispatch_task` or `dispatch_workflow`.
3. **Swarm redirection (`interceptNativeSwarm`)**: When `commanderEnabled` and `interceptNativeSwarm` (default `true`) are enabled, never spawn internal workers via native `swarm` (even on `/swarm`); load `commander-swarm` and run external workers via `dispatch_workflow` / `dispatch_task(..., waitMs: 0)`.
4. **Computer Use**: Use `browser` for web; route desktop GUI tasks to a `computer-use` agent (e.g. `dsh`, `mode="computer-use"`).
5. **Preserve Prompt Cache**: Keep planning, read-only exploration, small edits, diff review, and reporting on Antigravity (or `antigravity-subagent` / `invoke_subagent`).
6. **Fallback**: If `commanderEnabled` is `false` or no external worker is available, proceed directly on Antigravity.

## Safety & Execution Discipline
- **Never re-dispatch active work**: Collect `running`/`queued` tasks with `wait_task` / `wait_workflow`; control via `manage_task`.
- **Host handoffs (`antigravity-subagent`)**: Run `HOST HANDOFF REQUIRED` prompts via `invoke_subagent` and report real output via `manage_task(action="complete_host")` (never fabricate).
- **Mandatory user confirmation** before:
  - Resolving high-risk approvals (`resolve_approval`, single or batch);
  - Approving/rejecting gates (`manage_workflow(action="approve_gate")`), `select_winner`, or cancelling;
  - Merging (`manage_worktree(action="merge")` / `manage_workflow(action="merge")`) after `manage_worktree(action="diff")`.
- **Response budget**: On truncated output/diff, filter with `file` or direct the user to `open_commander_panel`.

## Detailed SOP (On-Demand)
Load `agent-commander` (`SKILL.md`) for full tool parameters/workflows or `commander-swarm` for external parallel swarms.
