import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import {
  evaluatePermission,
  isSafeReadOnlyCommand,
} from '../src/server/permissions/policy.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import type { AgentConfig } from '../src/shared/types.js';

const tempDirs: string[] = [];
const managers: TaskManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) {
    managers.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

class DirectoryAwareAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  readonly receivedRequests: AdapterTurnRequest[] = [];
  permissionTargetPath?: string;

  constructor(config: AgentConfig) {
    this.config = config;
  }

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.receivedRequests.push(request);
    const sessionId = request.sessionId ?? 'ses_dirs_1';
    callbacks.onSessionCreated?.(sessionId);
    const extraDir = request.additionalDirectories?.[0];
    const permissionPath =
      this.permissionTargetPath ?? (extraDir ? path.join(extraDir, 'generated.txt') : undefined);
    let decision = 'none';
    if (permissionPath) {
      const controller = new AbortController();
      decision = await callbacks.onPermissionRequest(
        {
          sessionId,
          toolCallId: 'call_perm_1',
          toolName: 'write',
          kind: 'edit',
          rawInput: { path: permissionPath },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
        controller.signal,
      );
    }
    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `extra=${extraDir ?? 'none'};decision=${decision}`,
    };
  }

  async cancel(): Promise<void> {
    // no-op
  }

  async closeSession(): Promise<void> {
    // no-op
  }

  async dispose(): Promise<void> {
    // no-op
  }
}

async function createHarness() {
  const dataDir = await makeTempDir('ac-dirs-data-');
  const workspaceDir = await makeTempDir('ac-dirs-ws-');
  const store = new ConfigStore(dataDir, { companionSignalPath: null });
  await store.load();
  await store.updateSettings({
    autoWorktree: false,
    defaultPermission: 'workspace-write',
  });
  const dshConfig = store.getAgent('dsh')!;
  const adapter = new DirectoryAwareAdapter(dshConfig);
  const registry = {
    getAdapter: (id: string) => {
      if (id !== 'dsh') throw new Error(`Unknown adapter: ${id}`);
      return adapter;
    },
    listRuntimeInfo: async () => [],
    getProbeRevision: () => 0,
  } as unknown as AdapterRegistry;
  const manager = new TaskManager(store, registry);
  await manager.load();
  managers.push(manager);
  return { dataDir, workspaceDir, store, adapter, registry, manager };
}

describe('additionalDirectories validation, persistence, adapter and policy wiring', () => {
  it('rejects relative, missing, empty, and non-directory entries with clear errors', async () => {
    const { workspaceDir, manager } = await createHarness();
    const filePath = path.join(workspaceDir, 'not-a-dir.txt');
    await writeFile(filePath, 'hello', 'utf8');

    await expect(
      manager.dispatchTask({
        prompt: 'relative',
        cwd: workspaceDir,
        agentId: 'dsh',
        additionalDirectories: ['relative/dir'],
      }),
    ).rejects.toThrow(/absolute directory/i);

    await expect(
      manager.dispatchTask({
        prompt: 'missing',
        cwd: workspaceDir,
        agentId: 'dsh',
        additionalDirectories: [path.join(workspaceDir, 'does-not-exist')],
      }),
    ).rejects.toThrow(/does not exist/i);

    await expect(
      manager.dispatchTask({
        prompt: 'file',
        cwd: workspaceDir,
        agentId: 'dsh',
        additionalDirectories: [filePath],
      }),
    ).rejects.toThrow(/not a directory/i);

    await expect(
      manager.dispatchTask({
        prompt: 'empty',
        cwd: workspaceDir,
        agentId: 'dsh',
        additionalDirectories: ['   '],
      }),
    ).rejects.toThrow(/must not be empty/i);

    expect(manager.listTasks()).toHaveLength(0);
  });

  it('normalizes/deduplicates dirs, forwards them to adapter and evaluatePermission, persists them, and exposes them in MCP structured output', async () => {
    const { dataDir, workspaceDir, store, adapter, registry, manager } = await createHarness();
    const extraDir = await makeTempDir('ac-dirs-extra-');
    const duplicateEntries = [extraDir, path.join(extraDir, '.')];
    if (process.platform === 'win32') {
      duplicateEntries.push(extraDir.toUpperCase());
    }

    const server = createCommanderMcpServer({
      configStore: store,
      registry,
      taskManager: manager,
      hostPlatform: 'antigravity',
      enableWebPanel: false,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'dirs-test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({
        name: 'dispatch_task',
        arguments: {
          prompt: 'write into extra dir',
          cwd: workspaceDir,
          agentId: 'dsh',
          permission: 'workspace-write',
          additionalDirectories: duplicateEntries,
          waitMs: 5000,
        },
      });
      const text = (res.content as Array<{ type: string; text?: string }>).find(
        (block) => block.type === 'text',
      )?.text;
      expect(text).toContain('decision=allow');
      const sc = res.structuredContent as {
        taskId: string;
        status: string;
        additionalDirectories?: string[];
      };
      expect(sc.status).toBe('completed');
      expect(sc.additionalDirectories).toEqual([path.resolve(extraDir)]);

      expect(adapter.receivedRequests).toHaveLength(1);
      expect(adapter.receivedRequests[0]?.additionalDirectories).toEqual([
        path.resolve(extraDir),
      ]);

      // The manager passed additionalDirectories to evaluatePermission, so the
      // workspace-write target inside extraDir was auto-allowed.
      const task = manager.getTask(sc.taskId);
      expect(task?.additionalDirectories).toEqual([path.resolve(extraDir)]);
      expect(task?.status).toBe('completed');

      // Persisted detail + index keep additionalDirectories across reload.
      expect(existsSync(path.join(dataDir, 'tasks-index.json'))).toBe(true);
      const reloaded = new TaskManager(store, registry);
      managers.push(reloaded);
      await reloaded.load();
      const summary = reloaded.listTasks().find((entry) => entry.taskId === sc.taskId);
      expect(summary?.additionalDirectories).toEqual([path.resolve(extraDir)]);
      const detail = await reloaded.getTaskDetail(sc.taskId);
      expect(detail?.additionalDirectories).toEqual([path.resolve(extraDir)]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('still asks for approval for writes outside both workspace and additionalDirectories', async () => {
    const { workspaceDir, manager, adapter } = await createHarness();
    const extraDir = await makeTempDir('ac-dirs-extra2-');
    const outsideDir = await makeTempDir('ac-dirs-outside-');
    adapter.permissionTargetPath = path.join(outsideDir, 'escape.txt');

    const pending = await manager.dispatchTask({
      prompt: 'outside write',
      cwd: workspaceDir,
      agentId: 'dsh',
      permission: 'workspace-write',
      additionalDirectories: [extraDir],
      waitMs: 500,
    });
    expect(pending.status).toBe('waiting_approval');
    expect(pending.pendingApprovals).toHaveLength(1);
    expect(pending.pendingApprovals[0]?.reason).toContain('越出当前工作区');

    await manager.resolveApproval(pending.pendingApprovals[0]!.approvalId, 'deny');
    const finished = await manager.waitTask(pending.taskId, 5000);
    expect(finished.status).toBe('completed');
    expect(finished.outputText).toContain('decision=deny');
  });
});

describe('additionalDirectories permission parity for shell / exec commands', () => {
  const POLICY_WORKSPACE =
    process.platform === 'win32' ? 'C:\\Projects\\DemoApp' : '/var/tmp/demo-app';
  const EXTRA_DIR =
    process.platform === 'win32' ? 'D:\\Projects\\SharedLib' : '/var/tmp/shared-lib';
  const OUTSIDE_DIR =
    process.platform === 'win32' ? 'C:\\Temp\\outside-lib' : '/var/tmp/outside-lib';
  const SENSITIVE_EXTRA = path.join(os.homedir(), '.ssh');

  function evalShell(
    tier: 'read-only' | 'workspace-write' | 'full-access',
    command: string,
    additionalDirectories?: string[],
  ) {
    return evaluatePermission({
      tier,
      workspaceRoot: POLICY_WORKSPACE,
      toolName: 'bash',
      rawInput: { command },
      ...(additionalDirectories ? { additionalDirectories } : {}),
    });
  }

  it('allows cd into an additionalDirectory for safe read-only commands in read-only tier', () => {
    const commands = [
      `cd ${EXTRA_DIR} && git status`,
      `cd "${EXTRA_DIR}" && rg TODO src`,
      `cd /d ${EXTRA_DIR} && git status`,
    ];
    for (const command of commands) {
      expect(isSafeReadOnlyCommand(command, POLICY_WORKSPACE, {
        additionalDirectories: [EXTRA_DIR],
      })).toBe(true);
      expect(isSafeReadOnlyCommand(command, POLICY_WORKSPACE)).toBe(false);

      const allowed = evalShell('read-only', command, [EXTRA_DIR]);
      expect(allowed.action, command).toBe('allow');
      expect(allowed.riskLevel, command).toBe('low');

      expect(evalShell('read-only', command).action, command).toBe('ask');
      expect(evalShell('read-only', command, [OUTSIDE_DIR]).action, command).toBe('ask');
    }
  });

  it('still flags sensitive paths inside an additionalDirectory when used as cd target', () => {
    const res = evalShell('read-only', `cd ${SENSITIVE_EXTRA} && git status`, [
      SENSITIVE_EXTRA,
    ]);
    expect(res.action).toBe('ask');
    expect(res.riskLevel).toBe('medium');
  });

  it('allows shell write/redirect targets inside an additionalDirectory and flags outside paths', () => {
    const allowed = evalShell('workspace-write', `echo ok > ${EXTRA_DIR}/out.txt`, [EXTRA_DIR]);
    expect(allowed.action).toBe('allow');
    expect(allowed.riskLevel).toBe('low');

    expect(evalShell('workspace-write', `echo ok > ${EXTRA_DIR}/out.txt`).action).toBe('ask');

    const allowedCopy = evalShell(
      'workspace-write',
      `cp ./src.txt ${EXTRA_DIR}/dest.txt`,
      [EXTRA_DIR],
    );
    expect(allowedCopy.action).toBe('allow');

    const outsideRedirect = evalShell(
      'workspace-write',
      `echo ok > ${OUTSIDE_DIR}/out.txt`,
      [EXTRA_DIR],
    );
    expect(outsideRedirect.action).toBe('ask');
    expect(outsideRedirect.riskLevel).toBe('high');

    const outsideCopy = evalShell(
      'workspace-write',
      `cp ./src.txt ${OUTSIDE_DIR}/dest.txt`,
      [EXTRA_DIR],
    );
    expect(outsideCopy.action).toBe('ask');
    expect(outsideCopy.riskLevel).toBe('high');
  });

  it('allows safe recursive deletes strictly inside an additionalDirectory but never its root, .git, or .env', () => {
    const allowedCommands = [
      `rm -rf ${EXTRA_DIR}/tmp`,
      `rm -rf ${EXTRA_DIR}/tmp/*`,
      `cd ${EXTRA_DIR} && rm -rf ./tmp`,
      `cd ${EXTRA_DIR} && rm -rf ./tmp/*`,
      `set-location ${EXTRA_DIR}; rm -rf ./dist`,
    ];
    for (const command of allowedCommands) {
      const res = evalShell('workspace-write', command, [EXTRA_DIR]);
      expect(res.action, command).toBe('allow');
      expect(evalShell('read-only', command, [EXTRA_DIR]).action, command).toBe('ask');
      expect(evalShell('workspace-write', command).action, command).toBe('ask');
    }

    const blockedCommands = [
      `rm -rf ${EXTRA_DIR}`,
      `rm -rf ${EXTRA_DIR}/`,
      `rm -rf ${EXTRA_DIR}/*`,
      `rm -rf ${EXTRA_DIR}/.git`,
      `rm -rf ${EXTRA_DIR}/.git/hooks`,
      `rm -rf ${EXTRA_DIR}/.env`,
      `rm -rf ${EXTRA_DIR}/.env.local`,
      `cd ${EXTRA_DIR} && rm -rf .`,
      `cd ${EXTRA_DIR} && rm -rf .env`,
      `cd ${EXTRA_DIR}/sub && rm -rf ../..`,
      `rm -rf ${OUTSIDE_DIR}/tmp`,
    ];
    for (const command of blockedCommands) {
      const res = evalShell('workspace-write', command, [EXTRA_DIR]);
      expect(res.action, command).toBe('ask');
      expect(res.riskLevel, command).toBe('high');
    }
  });
});
