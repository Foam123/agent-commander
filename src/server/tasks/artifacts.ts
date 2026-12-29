import type { TaskMode } from '../../shared/types.js';

export interface ImageArtifactClassificationInput {
  source: 'tool_result' | 'assistant_message';
  toolName?: string;
}

const LOCAL_IMAGE_READ_TOOLS = new Set([
  'read_image',
  'view_image',
  'load_image',
  'open_image',
  'inspect_image',
  'read_file',
  'read',
]);

function normalizeToolName(toolName?: string): string {
  return (toolName ?? '').trim().toLowerCase();
}

function bareToolName(toolName: string): string {
  const parts = toolName.split('__');
  return parts[parts.length - 1] || toolName;
}

export function isLocalImageReadTool(toolName?: string): boolean {
  const normalized = normalizeToolName(toolName);
  if (!normalized) return false;
  if (LOCAL_IMAGE_READ_TOOLS.has(normalized)) return true;
  return LOCAL_IMAGE_READ_TOOLS.has(bareToolName(normalized));
}

function matchesScreenshotCaptureTool(toolName: string): boolean {
  if (toolName === 'cua_run_code' || toolName === 'computer' || toolName === 'computer_use') {
    return true;
  }
  if (toolName.startsWith('cua_')) return true;
  return (
    toolName.includes('screenshot') ||
    toolName.includes('screen_capture') ||
    toolName.includes('screencapture')
  );
}

export function isScreenshotCaptureTool(toolName?: string): boolean {
  const normalized = normalizeToolName(toolName);
  if (!normalized) return false;
  if (matchesScreenshotCaptureTool(normalized)) return true;
  const bare = bareToolName(normalized);
  return bare !== normalized && matchesScreenshotCaptureTool(bare);
}

export function shouldPersistTaskImageArtifact(
  mode: TaskMode | undefined,
  artifact: ImageArtifactClassificationInput,
): boolean {
  if (
    mode !== 'computer-use' &&
    artifact.source === 'tool_result' &&
    isLocalImageReadTool(artifact.toolName)
  ) {
    return false;
  }
  return true;
}

export function isAutoInlineImageArtifact(
  mode: TaskMode | undefined,
  artifact: ImageArtifactClassificationInput,
): boolean {
  if (
    artifact.source === 'tool_result' &&
    isLocalImageReadTool(artifact.toolName)
  ) {
    return false;
  }
  if (mode === 'computer-use') return true;
  return artifact.source === 'assistant_message' || isScreenshotCaptureTool(artifact.toolName);
}
