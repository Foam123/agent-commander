import type { HostHandoff } from '../../shared/types.js';

export const HOST_PROMPT_TEXT_LIMIT = 12000;

export function formatHostHandoffBlock(handoff: HostHandoff): string {
  const prompt =
    handoff.prompt.length > HOST_PROMPT_TEXT_LIMIT
      ? `${handoff.prompt.slice(0, HOST_PROMPT_TEXT_LIMIT)}\n... [prompt truncated]`
      : handoff.prompt;
  return [
    `HOST HANDOFF REQUIRED (${handoff.handoffId}): run this task with your own built-in subagent.`,
    'invoke_subagent:',
    `  TypeName: ${handoff.suggestedSubagent}   (suggested; "research" = read-only analysis, "browser" = web UI work)`,
    `  Model: ${handoff.suggestedModel ?? 'inherit'}`,
    '  Workspace: inherit  (the subagent must only touch files under cwd)',
    `  cwd: ${handoff.cwd}`,
    '----- subagent prompt -----',
    prompt,
    '----- end prompt -----',
    `When it finishes call complete_host_task(taskId="${handoff.taskId}", status="completed", outputText="<subagent final report>") — or status="failed" with error.`,
  ].join('\n');
}

export function formatTaskWithPendingHostHandoff(task: {
  taskId: string;
  agentId: string;
  status: string;
  sessionId?: string;
  hostHandoff?: HostHandoff;
}): string | undefined {
  if (task.hostHandoff?.state !== 'pending') return undefined;
  const header = `[${task.taskId}] agent=${task.agentId} status=${task.status}${
    task.sessionId ? ` session=${task.sessionId}` : ''
  }`;
  return `${header}\n${formatHostHandoffBlock(task.hostHandoff)}`;
}
