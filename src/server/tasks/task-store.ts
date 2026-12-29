import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  HostHandoff,
  TaskArchiveEntry,
  TaskArtifact,
  TaskDetailFile,
  TaskIndexEntry,
  TaskIndexFile,
  TaskRecord,
} from '../../shared/types.js';
import {
  atomicRenameWithRetry,
  atomicWriteJson,
  atomicWriteText,
  cleanupOrphanTmpFiles,
} from '../storage/atomic-fs.js';

export const TASK_INDEX_SCHEMA_VERSION = 1;
export const TASK_DETAIL_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_ACTIVE_TASKS = 100;
export const DEFAULT_MAX_ARCHIVE_ENTRIES = 1000;
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 30;

const INDEX_PROMPT_PREVIEW_LIMIT = 500;
const INDEX_ERROR_LIMIT = 1000;
const INDEX_HOST_PROMPT_PREVIEW_LIMIT = 500;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_TASK_ARTIFACT_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACTS_PER_TASK = 24;
const RESTART_TASK_ERROR = 'Plugin server restarted before task completed.';
const RESTART_HOST_HANDOFF_ERROR = 'Plugin server restarted before host handoff completed.';

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function normalizeImageMimeType(mimeType: string): string | undefined {
  const clean = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean === 'image/jpg') return 'image/jpeg';
  return MIME_TO_EXT[clean] ? clean : undefined;
}

export interface SaveImageArtifactInput {
  mimeType: string;
  dataBase64: string;
  source: 'tool_result' | 'assistant_message';
  toolCallId?: string;
  toolName?: string;
  sequence?: number;
}

export interface TaskStoreOptions {
  maxActiveTasks?: number;
  maxArchiveEntries?: number;
  archiveRetentionDays?: number;
  now?: () => number;
}

export interface TaskStoreLoadResult {
  entries: TaskIndexEntry[];
  migratedFromLegacy: boolean;
  backupPath?: string;
  orphansCleaned: number;
  archivedCount: number;
}

export interface TaskStorePersistInput {
  indexEntries: TaskIndexEntry[];
  dirtyDetails: TaskRecord[];
  archivedEntries?: TaskIndexEntry[];
  deletedTaskIds?: string[];
}

function capString(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value;
}

function capOptionalString(value: string | undefined, limit: number): string | undefined {
  if (value === undefined) return undefined;
  return capString(value, limit);
}

export function isSafeTaskId(taskId: string): boolean {
  return SAFE_TASK_ID_RE.test(taskId);
}

export function isProtectedFromRetention(
  item: Pick<TaskRecord, 'status' | 'worktreeState'> | Pick<TaskIndexEntry, 'status' | 'worktreeState'>,
): boolean {
  if (
    item.status === 'queued' ||
    item.status === 'running' ||
    item.status === 'waiting_approval'
  ) {
    return true;
  }
  return item.worktreeState === 'active' || item.worktreeState === 'conflict';
}

function summarizeHostHandoffForIndex(handoff: HostHandoff | undefined): HostHandoff | undefined {
  if (!handoff) return undefined;
  return {
    ...handoff,
    prompt: capString(handoff.prompt, INDEX_HOST_PROMPT_PREVIEW_LIMIT),
  };
}

export function taskRecordToIndexEntry(task: TaskRecord, hasDetail = true): TaskIndexEntry {
  const promptLength = Math.max(task.promptLength ?? 0, task.prompt.length);
  const outputTextLength = Math.max(task.outputTextLength ?? 0, task.outputText.length);
  const toolActivityCount = Math.max(task.toolActivityCount ?? 0, task.toolActivities.length);
  const artifactCount = Math.max(task.artifactCount ?? 0, task.artifacts?.length ?? 0);

  const entry: TaskIndexEntry = {
    taskId: task.taskId,
    ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
    agentId: task.agentId,
    agentName: task.agentName,
    ...(task.model !== undefined ? { model: task.model } : {}),
    ...(task.reasoningEffort !== undefined ? { reasoningEffort: task.reasoningEffort } : {}),
    permission: task.permission,
    ...(task.additionalDirectories?.length
      ? { additionalDirectories: [...task.additionalDirectories] }
      : {}),
    ...(task.mode !== undefined ? { mode: task.mode } : {}),
    ...(task.exclusiveResources?.length
      ? { exclusiveResources: [...task.exclusiveResources] }
      : {}),
    promptPreview: capString(task.prompt, INDEX_PROMPT_PREVIEW_LIMIT),
    promptLength,
    requestedCwd: task.requestedCwd,
    effectiveCwd: task.effectiveCwd,
    isolation: task.isolation,
    ...(task.isolationFallbackReason !== undefined
      ? { isolationFallbackReason: task.isolationFallbackReason }
      : {}),
    ...(task.worktree !== undefined ? { worktree: structuredClone(task.worktree) } : {}),
    ...(task.worktreeState !== undefined ? { worktreeState: task.worktreeState } : {}),
    ...(task.requiresDirtyDecision !== undefined
      ? { requiresDirtyDecision: task.requiresDirtyDecision }
      : {}),
    ...(task.dirtyDecision !== undefined
      ? { dirtyDecision: structuredClone(task.dirtyDecision) }
      : {}),
    status: task.status,
    ...(task.stopReason !== undefined ? { stopReason: task.stopReason } : {}),
    outputTextLength,
    ...(task.error !== undefined ? { error: capOptionalString(task.error, INDEX_ERROR_LIMIT) } : {}),
    toolActivityCount,
    ...(artifactCount > 0 ? { artifactCount } : {}),
    ...(task.diffSummary !== undefined
      ? {
          diffSummary: {
            changedFiles: structuredClone(task.diffSummary.changedFiles),
            statText: task.diffSummary.statText,
            truncated: task.diffSummary.truncated,
          },
        }
      : {}),
    ...(task.usage !== undefined ? { usage: structuredClone(task.usage) } : {}),
    ...(task.metrics !== undefined ? { metrics: structuredClone(task.metrics) } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
    ...(task.workflowId !== undefined ? { workflowId: task.workflowId } : {}),
    ...(task.nodeId !== undefined ? { nodeId: task.nodeId } : {}),
    ...(task.priority !== undefined ? { priority: task.priority } : {}),
    ...(task.queuePosition !== undefined ? { queuePosition: task.queuePosition } : {}),
    ...(task.queueReason !== undefined ? { queueReason: task.queueReason } : {}),
    ...(task.attempt !== undefined ? { attempt: task.attempt } : {}),
    ...(task.maxAttempts !== undefined ? { maxAttempts: task.maxAttempts } : {}),
    ...(task.fallbackHistory !== undefined
      ? { fallbackHistory: structuredClone(task.fallbackHistory) }
      : {}),
    ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
    ...(task.idleTimeoutMs !== undefined ? { idleTimeoutMs: task.idleTimeoutMs } : {}),
    ...(task.interruptedByRestart !== undefined
      ? { interruptedByRestart: task.interruptedByRestart }
      : {}),
    ...(task.deniedByApproval !== undefined ? { deniedByApproval: task.deniedByApproval } : {}),
    ...(task.hostHandoff !== undefined
      ? { hostHandoff: summarizeHostHandoffForIndex(task.hostHandoff) }
      : {}),
    hasDetail,
  };
  return entry;
}

export function indexEntryToSummaryTask(entry: TaskIndexEntry): TaskRecord {
  const promptPreview = typeof entry.promptPreview === 'string' ? entry.promptPreview : '';
  const promptLength =
    typeof entry.promptLength === 'number' && Number.isFinite(entry.promptLength)
      ? Math.max(entry.promptLength, promptPreview.length)
      : promptPreview.length;
  const outputTextLength =
    typeof entry.outputTextLength === 'number' && Number.isFinite(entry.outputTextLength)
      ? Math.max(0, entry.outputTextLength)
      : 0;
  const toolActivityCount =
    typeof entry.toolActivityCount === 'number' && Number.isFinite(entry.toolActivityCount)
      ? Math.max(0, entry.toolActivityCount)
      : 0;
  const artifactCount =
    typeof entry.artifactCount === 'number' && Number.isFinite(entry.artifactCount)
      ? Math.max(0, entry.artifactCount)
      : 0;

  return {
    taskId: entry.taskId,
    ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
    agentId: entry.agentId,
    agentName: entry.agentName,
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(entry.reasoningEffort !== undefined ? { reasoningEffort: entry.reasoningEffort } : {}),
    permission: entry.permission,
    ...(entry.additionalDirectories?.length
      ? { additionalDirectories: [...entry.additionalDirectories] }
      : {}),
    ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
    ...(entry.exclusiveResources?.length
      ? { exclusiveResources: [...entry.exclusiveResources] }
      : {}),
    prompt: promptPreview,
    promptLength,
    requestedCwd: entry.requestedCwd,
    effectiveCwd: entry.effectiveCwd,
    isolation: entry.isolation,
    ...(entry.isolationFallbackReason !== undefined
      ? { isolationFallbackReason: entry.isolationFallbackReason }
      : {}),
    ...(entry.worktree !== undefined ? { worktree: structuredClone(entry.worktree) } : {}),
    ...(entry.worktreeState !== undefined ? { worktreeState: entry.worktreeState } : {}),
    ...(entry.requiresDirtyDecision !== undefined
      ? { requiresDirtyDecision: entry.requiresDirtyDecision }
      : {}),
    ...(entry.dirtyDecision !== undefined
      ? { dirtyDecision: structuredClone(entry.dirtyDecision) }
      : {}),
    status: entry.status,
    ...(entry.stopReason !== undefined ? { stopReason: entry.stopReason } : {}),
    outputText: '',
    outputTextLength,
    ...(outputTextLength > 0 ? { outputTextTruncated: true } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    toolActivities: [],
    toolActivityCount,
    ...(artifactCount > 0 ? { artifactCount } : {}),
    pendingApprovals: [],
    ...(entry.diffSummary !== undefined
      ? {
          diffSummary: {
            changedFiles: structuredClone(entry.diffSummary.changedFiles),
            statText: entry.diffSummary.statText,
            truncated: entry.diffSummary.truncated,
            diffPreview: '',
          },
        }
      : {}),
    ...(entry.usage !== undefined ? { usage: structuredClone(entry.usage) } : {}),
    ...(entry.metrics !== undefined ? { metrics: structuredClone(entry.metrics) } : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.completedAt !== undefined ? { completedAt: entry.completedAt } : {}),
    ...(entry.workflowId !== undefined ? { workflowId: entry.workflowId } : {}),
    ...(entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {}),
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    ...(entry.queuePosition !== undefined ? { queuePosition: entry.queuePosition } : {}),
    ...(entry.queueReason !== undefined ? { queueReason: entry.queueReason } : {}),
    ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
    ...(entry.maxAttempts !== undefined ? { maxAttempts: entry.maxAttempts } : {}),
    ...(entry.fallbackHistory !== undefined
      ? { fallbackHistory: structuredClone(entry.fallbackHistory) }
      : {}),
    ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
    ...(entry.idleTimeoutMs !== undefined ? { idleTimeoutMs: entry.idleTimeoutMs } : {}),
    ...(entry.interruptedByRestart !== undefined
      ? { interruptedByRestart: entry.interruptedByRestart }
      : {}),
    ...(entry.deniedByApproval !== undefined ? { deniedByApproval: entry.deniedByApproval } : {}),
    ...(entry.hostHandoff !== undefined
      ? { hostHandoff: structuredClone(entry.hostHandoff) }
      : {}),
    detailLoaded: false,
  };
}

function reconcileInterruptedRecord(rec: TaskRecord, now: number): boolean {
  let changed = false;
  if (
    rec.status === 'running' ||
    rec.status === 'waiting_approval' ||
    rec.status === 'queued'
  ) {
    rec.status = 'failed';
    rec.error = rec.error ?? RESTART_TASK_ERROR;
    rec.pendingApprovals = [];
    rec.completedAt = rec.completedAt ?? now;
    rec.updatedAt = now;
    delete rec.queuePosition;
    delete rec.queueReason;
    changed = true;
  } else if (Array.isArray(rec.pendingApprovals) && rec.pendingApprovals.length > 0) {
    rec.pendingApprovals = [];
    changed = true;
  }
  if (rec.hostHandoff && rec.hostHandoff.state === 'pending') {
    rec.hostHandoff = {
      ...rec.hostHandoff,
      state: 'cancelled',
      completedAt: rec.hostHandoff.completedAt ?? rec.completedAt ?? now,
      error: rec.hostHandoff.error ?? RESTART_HOST_HANDOFF_ERROR,
    };
    rec.updatedAt = now;
    changed = true;
  }
  return changed;
}

function reconcileInterruptedIndexEntry(entry: TaskIndexEntry, now: number): boolean {
  let changed = false;
  if (
    entry.status === 'running' ||
    entry.status === 'waiting_approval' ||
    entry.status === 'queued'
  ) {
    entry.status = 'failed';
    entry.error = entry.error ?? RESTART_TASK_ERROR;
    entry.completedAt = entry.completedAt ?? now;
    entry.updatedAt = now;
    delete entry.queuePosition;
    delete entry.queueReason;
    changed = true;
  }
  if (entry.hostHandoff && entry.hostHandoff.state === 'pending') {
    entry.hostHandoff = {
      ...entry.hostHandoff,
      state: 'cancelled',
      completedAt: entry.hostHandoff.completedAt ?? entry.completedAt ?? now,
      error: entry.hostHandoff.error ?? RESTART_HOST_HANDOFF_ERROR,
    };
    entry.updatedAt = now;
    changed = true;
  }
  return changed;
}

function stripTransientDetailFields(task: TaskRecord): TaskRecord {
  const cloned = structuredClone(task);
  delete cloned.detailLoaded;
  return cloned;
}

function parseArchiveLines(raw: string): TaskArchiveEntry[] {
  const out: TaskArchiveEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const entry = parsed as TaskArchiveEntry;
      if (typeof entry.taskId !== 'string' || !entry.taskId) continue;
      out.push(entry);
    } catch {
      // Skip malformed archive lines without discarding healthy entries.
    }
  }
  return out;
}

export class TaskStore {
  readonly dataDir: string;
  readonly legacyTasksPath: string;
  readonly legacyBackupPath: string;
  readonly indexPath: string;
  readonly tasksDir: string;
  readonly artifactsDir: string;
  readonly archiveDir: string;
  readonly archivePath: string;
  readonly maxActiveTasks: number;
  readonly maxArchiveEntries: number;
  readonly archiveRetentionMs: number;
  private readonly now: () => number;

  constructor(dataDir: string, options?: TaskStoreOptions) {
    this.dataDir = path.resolve(dataDir);
    this.legacyTasksPath = path.join(this.dataDir, 'tasks.json');
    this.legacyBackupPath = path.join(this.dataDir, 'tasks.json.bak');
    this.indexPath = path.join(this.dataDir, 'tasks-index.json');
    this.tasksDir = path.join(this.dataDir, 'tasks');
    this.artifactsDir = path.join(this.tasksDir, 'artifacts');
    this.archiveDir = path.join(this.tasksDir, 'archive');
    this.archivePath = path.join(this.archiveDir, 'tasks-archive.jsonl');
    this.maxActiveTasks = Math.max(1, options?.maxActiveTasks ?? DEFAULT_MAX_ACTIVE_TASKS);
    this.maxArchiveEntries = Math.max(1, options?.maxArchiveEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES);
    const retentionDays = options?.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
    this.archiveRetentionMs =
      Number.isFinite(retentionDays) && retentionDays > 0
        ? retentionDays * 86_400_000
        : 0;
    this.now = options?.now ?? (() => Date.now());
  }

  detailPath(taskId: string): string {
    if (!isSafeTaskId(taskId)) {
      throw new Error(`Unsafe taskId for persistence path: ${taskId}`);
    }
    return path.join(this.tasksDir, `${taskId}.json`);
  }

  taskArtifactsDir(taskId: string): string {
    if (!isSafeTaskId(taskId)) {
      throw new Error(`Unsafe taskId for artifact path: ${taskId}`);
    }
    return path.join(this.artifactsDir, taskId);
  }

  async saveImageArtifact(
    taskId: string,
    input: SaveImageArtifactInput,
  ): Promise<TaskArtifact | undefined> {
    if (!isSafeTaskId(taskId)) return undefined;
    const normalizedMime = normalizeImageMimeType(input.mimeType);
    if (!normalizedMime) return undefined;
    const ext = MIME_TO_EXT[normalizedMime] ?? 'png';
    const cleanedBase64 = input.dataBase64.replace(/\s+/g, '');
    if (!cleanedBase64) return undefined;
    const buffer = Buffer.from(cleanedBase64, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_TASK_ARTIFACT_BYTES) {
      return undefined;
    }

    const dir = this.taskArtifactsDir(taskId);
    await mkdir(dir, { recursive: true });
    const artifactId = `art_${randomUUID().slice(0, 8)}`;
    const seqPrefix =
      typeof input.sequence === 'number' && Number.isFinite(input.sequence) && input.sequence >= 0
        ? `${String(Math.floor(input.sequence)).padStart(3, '0')}-`
        : '';
    const fileName = `${seqPrefix}${artifactId}.${ext}`;
    const filePath = path.join(dir, fileName);
    await writeFile(filePath, buffer);

    return {
      artifactId,
      kind: 'image',
      mimeType: normalizedMime,
      filePath,
      fileName,
      bytes: buffer.length,
      source: input.source,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      createdAt: this.now(),
    };
  }

  async readArtifactBase64(
    taskId: string,
    artifact: TaskArtifact,
    maxBytes = MAX_TASK_ARTIFACT_BYTES,
  ): Promise<{ buffer: Buffer; dataBase64: string } | undefined> {
    if (!isSafeTaskId(taskId) || !SAFE_ARTIFACT_ID_RE.test(artifact.artifactId)) {
      return undefined;
    }
    const dir = path.resolve(this.taskArtifactsDir(taskId));
    const safeName = path.basename(artifact.fileName || artifact.filePath);
    const resolved = path.resolve(dir, safeName);
    const rel = path.relative(dir, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return undefined;
    }
    if (!existsSync(resolved)) return undefined;
    try {
      const buffer = await readFile(resolved);
      if (buffer.length === 0 || buffer.length > maxBytes) {
        return undefined;
      }
      return { buffer, dataBase64: buffer.toString('base64') };
    } catch {
      return undefined;
    }
  }

  /**
   * Startup load:
   * 1. Sweeps orphaned `.tmp` files in `dataDir`, `tasks/`, and `tasks/archive/`.
   * 2. Automatically migrates legacy monolithic `tasks.json` into `tasks-index.json` +
   *    per-task `tasks/<taskId>.json` + backup `tasks.json.bak` without losing data.
   * 3. Reads ONLY `tasks-index.json` on normal startup (lazy detail loading).
   */
  async load(): Promise<TaskStoreLoadResult> {
    await mkdir(this.dataDir, { recursive: true });
    const [rootClean, tasksClean, archiveClean] = await Promise.all([
      cleanupOrphanTmpFiles(this.dataDir),
      cleanupOrphanTmpFiles(this.tasksDir),
      cleanupOrphanTmpFiles(this.archiveDir),
    ]);
    const orphansCleaned =
      rootClean.removed.length + tasksClean.removed.length + archiveClean.removed.length;

    const hasIndex = existsSync(this.indexPath);
    const hasLegacy = existsSync(this.legacyTasksPath);

    if (!hasIndex && hasLegacy) {
      return await this.migrateFromLegacy(orphansCleaned);
    }

    let backupPath: string | undefined;
    if (hasIndex && hasLegacy) {
      // Prior run crashed after committing tasks-index.json but before moving legacy tasks.json.
      backupPath = await this.backupLegacyTasksFile().catch(() => undefined);
    }

    if (!hasIndex) {
      await this.pruneArchive().catch(() => undefined);
      return {
        entries: [],
        migratedFromLegacy: false,
        orphansCleaned,
        archivedCount: 0,
      };
    }

    let parsed: unknown;
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to load tasks-index.json: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return {
        entries: [],
        migratedFromLegacy: false,
        ...(backupPath ? { backupPath } : {}),
        orphansCleaned,
        archivedCount: 0,
      };
    }

    const rawEntries = this.extractIndexEntries(parsed);
    const now = this.now();
    const deduped = new Map<string, TaskIndexEntry>();
    for (const item of rawEntries) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as TaskIndexEntry;
      if (typeof entry.taskId !== 'string' || !isSafeTaskId(entry.taskId)) continue;
      deduped.set(entry.taskId, entry);
    }

    const ordered = [...deduped.values()].sort((a, b) => b.createdAt - a.createdAt);
    let indexChanged = false;
    const interruptedIds: string[] = [];
    for (const entry of ordered) {
      if (reconcileInterruptedIndexEntry(entry, now)) {
        indexChanged = true;
        interruptedIds.push(entry.taskId);
      }
    }

    // Reconcile any interrupted task detail files (typically 0 on clean shutdown).
    for (const taskId of interruptedIds) {
      const detail = await this.loadTaskDetail(taskId);
      if (detail) {
        if (reconcileInterruptedRecord(detail, now)) {
          await this.writeTaskDetail(detail).catch(() => undefined);
        }
      }
    }

    const { kept, archived } = this.partitionRetention(ordered);
    if (archived.length > 0) {
      indexChanged = true;
      await this.appendArchiveEntries(archived);
      await this.deleteTaskDetailFiles(archived.map((e) => e.taskId));
    }

    if (indexChanged) {
      await this.writeIndex(kept);
    }

    await this.pruneArchive().catch(() => undefined);

    return {
      entries: kept,
      migratedFromLegacy: false,
      ...(backupPath ? { backupPath } : {}),
      orphansCleaned,
      archivedCount: archived.length,
    };
  }

  /**
   * Lazily load a full TaskRecord from `tasks/<taskId>.json`.
   * Returns `undefined` when missing or unreadable (never throws on corrupt detail).
   */
  async loadTaskDetail(taskId: string): Promise<TaskRecord | undefined> {
    if (!isSafeTaskId(taskId)) return undefined;
    const filePath = this.detailPath(taskId);
    if (!existsSync(filePath)) return undefined;
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const candidate =
        'task' in parsed &&
        parsed.task &&
        typeof parsed.task === 'object' &&
        !Array.isArray(parsed.task)
          ? (parsed as TaskDetailFile).task
          : (parsed as TaskRecord);
      if (typeof candidate.taskId !== 'string' || candidate.taskId !== taskId) return undefined;
      return {
        ...candidate,
        toolActivities: Array.isArray(candidate.toolActivities) ? candidate.toolActivities : [],
        pendingApprovals: Array.isArray(candidate.pendingApprovals)
          ? candidate.pendingApprovals
          : [],
        outputText: typeof candidate.outputText === 'string' ? candidate.outputText : '',
        prompt: typeof candidate.prompt === 'string' ? candidate.prompt : '',
        detailLoaded: true,
      };
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to load task detail ${taskId}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return undefined;
    }
  }

  async writeTaskDetail(task: TaskRecord): Promise<void> {
    if (!isSafeTaskId(task.taskId)) return;
    const payload: TaskDetailFile = {
      schemaVersion: TASK_DETAIL_SCHEMA_VERSION,
      task: stripTransientDetailFields(task),
    };
    await atomicWriteJson(this.detailPath(task.taskId), payload);
  }

  async writeIndex(entries: TaskIndexEntry[]): Promise<void> {
    const payload: TaskIndexFile = {
      schemaVersion: TASK_INDEX_SCHEMA_VERSION,
      updatedAt: this.now(),
      activeLimit: this.maxActiveTasks,
      tasks: entries,
    };
    await atomicWriteJson(this.indexPath, payload);
  }

  /**
   * Persist dirty detail files, archive/delete evicted tasks, delete removed
   * task detail files, and atomically update `tasks-index.json`.
   */
  async persist(input: TaskStorePersistInput): Promise<void> {
    for (const detail of input.dirtyDetails) {
      await this.writeTaskDetail(detail);
    }

    if (input.archivedEntries && input.archivedEntries.length > 0) {
      await this.appendArchiveEntries(input.archivedEntries);
      await this.deleteTaskDetailFiles(input.archivedEntries.map((entry) => entry.taskId));
    }

    if (input.deletedTaskIds && input.deletedTaskIds.length > 0) {
      await this.deleteTaskDetailFiles(input.deletedTaskIds);
    }

    await this.writeIndex(input.indexEntries);
  }

  partitionRetention<
    T extends Pick<TaskRecord, 'taskId' | 'status' | 'worktreeState' | 'createdAt' | 'updatedAt'>,
  >(items: T[]): { kept: T[]; archived: T[] } {
    const sorted = [...items].sort(
      (a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt,
    );
    if (sorted.length <= this.maxActiveTasks) {
      return { kept: sorted, archived: [] };
    }

    let overflowCount = sorted.length - this.maxActiveTasks;
    const archivedIds = new Set<string>();
    const archived: T[] = [];

    // Evict oldest non-protected terminal tasks first.
    for (let i = sorted.length - 1; i >= 0 && overflowCount > 0; i -= 1) {
      const candidate = sorted[i]!;
      if (isProtectedFromRetention(candidate)) continue;
      archivedIds.add(candidate.taskId);
      archived.push(candidate);
      overflowCount -= 1;
    }

    // Preserve chronological order (oldest -> newest) when appending to archive.
    archived.sort((a, b) => a.createdAt - b.createdAt || a.updatedAt - b.updatedAt);
    const kept = sorted.filter((item) => !archivedIds.has(item.taskId));
    return { kept, archived };
  }

  async readArchivedEntries(): Promise<TaskArchiveEntry[]> {
    if (!existsSync(this.archivePath)) return [];
    try {
      const raw = await readFile(this.archivePath, 'utf8');
      return parseArchiveLines(raw);
    } catch {
      return [];
    }
  }

  async pruneArchive(now = this.now()): Promise<{ removed: number; remaining: number }> {
    if (!existsSync(this.archivePath)) {
      return { removed: 0, remaining: 0 };
    }
    let raw = '';
    try {
      raw = await readFile(this.archivePath, 'utf8');
    } catch {
      return { removed: 0, remaining: 0 };
    }
    const entries = parseArchiveLines(raw);
    const cutoff = this.archiveRetentionMs > 0 ? now - this.archiveRetentionMs : undefined;
    let filtered =
      cutoff !== undefined
        ? entries.filter((entry) => {
            const ts = entry.archivedAt || entry.completedAt || entry.updatedAt || entry.createdAt;
            return ts >= cutoff;
          })
        : entries;

    if (filtered.length > this.maxArchiveEntries) {
      filtered = filtered.slice(-this.maxArchiveEntries);
    }

    const removed = entries.length - filtered.length;
    if (removed > 0) {
      const content =
        filtered.length > 0
          ? `${filtered.map((entry) => JSON.stringify(entry)).join('\n')}\n`
          : '';
      await atomicWriteText(this.archivePath, content);
    }
    return { removed, remaining: filtered.length };
  }

  private async appendArchiveEntries(entries: TaskIndexEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await mkdir(this.archiveDir, { recursive: true });
    const archivedAt = this.now();
    const archiveRecords: TaskArchiveEntry[] = entries.map((entry) => ({
      ...entry,
      hasDetail: false,
      archivedAt,
    }));
    const lines = `${archiveRecords.map((record) => JSON.stringify(record)).join('\n')}\n`;
    await appendFile(this.archivePath, lines, 'utf8');
    await this.pruneArchive(archivedAt).catch(() => undefined);
  }

  private async deleteTaskDetailFiles(taskIds: string[]): Promise<void> {
    for (const taskId of taskIds) {
      if (!isSafeTaskId(taskId)) continue;
      await unlink(this.detailPath(taskId)).catch(() => undefined);
      await rm(this.taskArtifactsDir(taskId), { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  private async backupLegacyTasksFile(): Promise<string> {
    let target = this.legacyBackupPath;
    if (existsSync(target)) {
      target = `${this.legacyBackupPath}.${this.now()}`;
    }
    await atomicRenameWithRetry(this.legacyTasksPath, target);
    return target;
  }

  private extractIndexEntries(parsed: unknown): unknown[] {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as TaskIndexFile).tasks)) {
      return (parsed as TaskIndexFile).tasks;
    }
    return [];
  }

  private async migrateFromLegacy(orphansCleaned: number): Promise<TaskStoreLoadResult> {
    let parsed: unknown;
    try {
      const raw = await readFile(this.legacyTasksPath, 'utf8');
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to parse legacy tasks.json for migration: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return {
        entries: [],
        migratedFromLegacy: false,
        orphansCleaned,
        archivedCount: 0,
      };
    }

    if (!Array.isArray(parsed)) {
      process.stderr.write(
        '[agent-commander] Legacy tasks.json is not an array; skipping migration.\n',
      );
      return {
        entries: [],
        migratedFromLegacy: false,
        orphansCleaned,
        archivedCount: 0,
      };
    }

    const now = this.now();
    const deduped = new Map<string, TaskRecord>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = structuredClone(item as TaskRecord);
      if (typeof rec.taskId !== 'string' || !isSafeTaskId(rec.taskId)) continue;
      rec.outputText = typeof rec.outputText === 'string' ? rec.outputText : '';
      rec.prompt = typeof rec.prompt === 'string' ? rec.prompt : '';
      rec.toolActivities = Array.isArray(rec.toolActivities) ? rec.toolActivities : [];
      rec.pendingApprovals = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals : [];
      reconcileInterruptedRecord(rec, now);
      const prev = deduped.get(rec.taskId);
      if (!prev || rec.updatedAt >= prev.updatedAt) {
        deduped.set(rec.taskId, rec);
      }
    }

    const allRecords = [...deduped.values()].sort(
      (a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt,
    );
    const { kept, archived } = this.partitionRetention(allRecords);

    // 1. Durably write every kept task detail file first so index never points to missing details.
    for (const rec of kept) {
      await this.writeTaskDetail(rec);
    }

    // 2. Archive any overflow tasks from legacy tasks.json without dropping them.
    const archivedEntries = archived.map((rec) => taskRecordToIndexEntry(rec, false));
    if (archivedEntries.length > 0) {
      await this.appendArchiveEntries(archivedEntries);
    }

    // 3. Atomically write tasks-index.json.
    const indexEntries = kept.map((rec) => taskRecordToIndexEntry(rec, true));
    await this.writeIndex(indexEntries);

    // 4. Safely back up legacy tasks.json -> tasks.json.bak ONLY after index + details succeed.
    const backupPath = await this.backupLegacyTasksFile();

    return {
      entries: indexEntries,
      migratedFromLegacy: true,
      backupPath,
      orphansCleaned,
      archivedCount: archivedEntries.length,
    };
  }
}
