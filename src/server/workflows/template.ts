import type { ChangedFileEntry, DiffSummary } from '../../shared/types.js';

export interface TemplateDepData {
  outputText?: string;
  changedFiles?: ChangedFileEntry[];
  diffSummary?: DiffSummary;
}

export interface TemplateContext {
  deps?: Record<string, TemplateDepData>;
  item?: unknown;
}

export interface RenderPromptTemplateOptions {
  maxDepChars?: number;
  maxTotalChars?: number;
}

const DEFAULT_MAX_DEP_CHARS = 8000;
const DEFAULT_MAX_TOTAL_CHARS = 24000;
const PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const DEP_TOKEN_PATTERN = /^deps\.(.+)\.(output|changedFiles|diffStat|diff)$/;

export function truncateWithHeadTail(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || text.length <= maxChars) return text;
  const budget = Math.floor(maxChars);
  if (budget <= 0) return '';
  const headChars = Math.floor(budget * 0.6);
  const tailChars = budget - headChars;
  const omitted = text.length - headChars - tailChars;
  const marker = `\n... [truncated ${omitted} chars] ...\n`;
  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : '';
  return `${head}${marker}${tail}`;
}

function formatChangedFiles(files: ChangedFileEntry[] | undefined): string {
  if (!files || files.length === 0) return '(none)';
  return files.map((file) => `${file.status} ${file.path}`).join('\n');
}

function stringifyValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // Circular or otherwise non-serializable values fall back to String().
  }
  return String(value);
}

function lookupItemPath(
  item: unknown,
  propPath: string,
): { found: boolean; value: unknown } {
  let current: unknown = item;
  for (const segment of propPath.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

function normalizeBudget(value: number | undefined, fallback: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.max(0, value);
}

export function renderPromptTemplate(
  template: string,
  context: TemplateContext,
  options?: RenderPromptTemplateOptions,
): string {
  const maxDepChars = normalizeBudget(options?.maxDepChars, DEFAULT_MAX_DEP_CHARS);
  const maxTotalChars = normalizeBudget(options?.maxTotalChars, DEFAULT_MAX_TOTAL_CHARS);
  let injectedChars = 0;

  const inject = (text: string, perTokenLimit?: number): string => {
    if (text.length === 0) return '';
    const remaining = maxTotalChars - injectedChars;
    if (remaining <= 0) return '';
    const cap =
      perTokenLimit === undefined ? remaining : Math.min(remaining, Math.max(0, perTokenLimit));
    if (cap <= 0) return '';
    const out = text.length <= cap ? text : truncateWithHeadTail(text, cap);
    injectedChars += Math.min(text.length, cap);
    return out;
  };

  return template.replace(PLACEHOLDER_PATTERN, (match, token: string) => {
    if (token === 'item') {
      const rendered = stringifyValue(context.item);
      if (rendered === undefined) return match;
      return inject(rendered);
    }

    if (token.startsWith('item.')) {
      const propPath = token.slice('item.'.length);
      if (!propPath) return match;
      const result = lookupItemPath(context.item, propPath);
      if (!result.found) return match;
      const rendered = stringifyValue(result.value);
      if (rendered === undefined) return match;
      return inject(rendered);
    }

    const depMatch = DEP_TOKEN_PATTERN.exec(token);
    if (!depMatch) return match;

    const nodeId = depMatch[1]!;
    const field = depMatch[2]!;
    const dep = context.deps?.[nodeId];
    let raw: string;
    switch (field) {
      case 'output':
        raw = dep?.outputText ?? '';
        break;
      case 'changedFiles':
        raw = formatChangedFiles(dep?.changedFiles);
        break;
      case 'diffStat':
        raw = dep?.diffSummary?.statText ?? 'No changes.';
        break;
      case 'diff':
        raw = dep?.diffSummary?.diffPreview ?? '';
        break;
      default:
        return match;
    }
    return inject(raw, maxDepChars);
  });
}
