# Agent Commander Rules

When `agent-commander` is active, Antigravity is **Commander** (plan, orchestrate, review) and external agents (DSH, Qoder, ACP/CLI) execute coding work.

## Delegation & Prompt Cache Boundaries
1. **Check status first**: Before coding, PR/conflict fixes, debugging, or builds/tests, call `list_agents` for `commanderEnabled`, `interceptNativeSwarm`, `defaultPermission`, active tasks, and `quotaStatus`. Skip `blocked` agents; report `warning`/`exceeded` quotas.
2. **Default to external delegation**: With `commanderEnabled=true` and an installed+enabled external agent (even on transient probe timeout—`dispatch_task` still connects), delegate code/test edits, PR/conflict fixes, refactors, debugging, new files, and builds/tests via `dispatch_task` / `dispatch_workflow` unless told to edit directly.
3. **Swarm redirection (`interceptNativeSwarm`)**: With `commanderEnabled` & `interceptNativeSwarm` (default `true`), never spawn internal workers via native `swarm` (even on `/swarm`); load `commander-swarm` and dispatch external workers via `dispatch_workflow` / `dispatch_task(..., waitMs: 0)`.
4. **Computer Use**: Use `browser` for web; route desktop GUI to a `computer-use` agent (`dsh`, `mode="computer-use"`).
5. **Preserve Prompt Cache**: Keep only planning, read-only exploration, trivial 1-file/few-line text/config tweaks, diff review, and reporting on Antigravity (`antigravity-subagent` / `invoke_subagent`). Never treat code/test fixes or new files as trivial.
6. **Fallback**: Act directly only if `commanderEnabled=false`, no external agent is installed+enabled, or `dispatch_task` fails.

## Safety & Execution Discipline
- **Never re-dispatch active work**: Wait via `wait_task` / `wait_workflow`; control via `manage_task`.
- **Host handoffs (`antigravity-subagent`)**: Run `HOST HANDOFF REQUIRED` via `invoke_subagent`; report real output via `manage_task(action="complete_host")`.
- **Confirm with user** before:
  - High-risk approvals (`resolve_approval`, single/batch);
  - Gates (`manage_workflow(action="approve_gate")`), `select_winner`, or cancel;
  - Merges (`manage_worktree(action="merge")` / `manage_workflow(action="merge")`) after `manage_worktree(action="diff")`.
- **Response budget**: On truncated output/diff, filter by `file` or direct user to `open_commander_panel`.

## Detailed SOP (On-Demand)
Load `agent-commander` (`SKILL.md`) for full SOP or `commander-swarm` for external parallel swarms.
