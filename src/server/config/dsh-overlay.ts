import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import type { AgentConfig, CliPermissionTier } from '../../shared/types.js';
import { atomicWriteText } from '../storage/atomic-fs.js';

export interface DshOverlayResult {
  overlayPath?: string;
  hash: string;
  providerIds: string[];
  sourceProfiles: string[];
}

export type DshSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface DshSandboxOverlayResult {
  overlayPath: string;
  hash: string;
  roots: string[];
}

const TARGET_LLM_ROW_IDS = new Set(['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account']);
const SIBLING_PROFILES = ['tui', 'qq', 'desktop', 'web'] as const;

const JS_EXPR_MARKER = '__dshJsExpr';

const DSH_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct: () => ({ [JS_EXPR_MARKER]: true }),
  }),
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'sequence',
    construct: () => ({ [JS_EXPR_MARKER]: true }),
  }),
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'mapping',
    construct: () => ({ [JS_EXPR_MARKER]: true }),
  }),
]);

function isJsMarker(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>)[JS_EXPR_MARKER] === true,
  );
}

function stripJsMarkers(value: unknown): unknown {
  if (isJsMarker(value)) return undefined;
  if (Array.isArray(value)) {
    const cleaned = value.map(stripJsMarkers).filter((item) => item !== undefined);
    return cleaned;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = stripJsMarkers(v);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return value;
}

function getCommandBaseName(command: string): string {
  return (command.trim().split(/[\\/]+/).pop() ?? '')
    .replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();
}

export function isDshAcpCommand(config: AgentConfig): boolean {
  if (config.protocol !== 'acp') return false;
  if (config.args.some((arg) => arg === '--patch' || arg.startsWith('--patch='))) {
    return false;
  }
  const baseName = getCommandBaseName(config.command);
  return config.id === 'dsh' || baseName === 'dsh';
}

export function isDshAgentConfig(config: AgentConfig): boolean {
  if (config.protocol !== 'acp') return false;
  const baseName = getCommandBaseName(config.command);
  return config.id === 'dsh' || baseName === 'dsh';
}

export function mapPermissionToDshMode(
  permission?: CliPermissionTier,
): DshSandboxMode | undefined {
  switch (permission) {
    case 'read-only':
      return 'read-only';
    case 'workspace-write':
    case 'workspace-exec':
      return 'workspace-write';
    case 'full-access':
      return 'danger-full-access';
    default:
      return undefined;
  }
}

function canonicalizeWritableRoot(root: string): string {
  const resolved = path.resolve(root);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export async function buildDshSandboxOverlay(options: {
  dataDir: string;
  mode: DshSandboxMode;
  additionalWritableRoots: string[];
  workspaceRootFallback?: string;
}): Promise<DshSandboxOverlayResult> {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const raw of options.additionalWritableRoots) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const canonical = canonicalizeWritableRoot(raw.trim());
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(canonical);
  }

  const yamlText = yaml.dump(
    [
      {
        id: 'sandbox-policy',
        name: '@deepseek-ai/dsh-sandbox-policy',
        config: {
          mode: options.mode,
          workspaceRoot: options.workspaceRootFallback ?? os.tmpdir(),
          additionalWritableRoots: roots,
        },
      },
    ],
    { lineWidth: 120, noRefs: true },
  );
  const hash = createHash('sha256').update(yamlText).digest('hex');
  const overlayPath = path.join(
    options.dataDir,
    `dsh-sandbox-overlay-${hash.slice(0, 12)}.yml`,
  );
  await atomicWriteText(overlayPath, yamlText);

  return { overlayPath, hash, roots };
}

export function resolveDshTargetProfile(args: string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a) continue;
    if (a === '--profile' && args[i + 1]) {
      return args[i + 1]!;
    }
    if (a.startsWith('--profile=')) {
      return a.slice('--profile='.length);
    }
  }
  return 'acp';
}

export async function buildDshLlmOverlay(options: {
  dataDir: string;
  dshHome?: string;
  targetProfile?: string;
}): Promise<DshOverlayResult> {
  const dshHome = path.resolve(
    options.dshHome ??
      (process.env.DSH_HOME && process.env.DSH_HOME.trim()
        ? process.env.DSH_HOME.trim()
        : path.join(os.homedir(), '.dsh')),
  );
  const targetProfile = (options.targetProfile ?? 'acp').toLowerCase();

  const mergedPiAiProviders: Record<string, Record<string, unknown>> = {};
  let piAiRowName = '@deepseek-ai/dsh-llm-pi-ai';
  let hasPiAi = false;

  const latestOtherRows = new Map<string, Record<string, unknown>>();
  const sourceProfiles: string[] = [];

  for (const profile of SIBLING_PROFILES) {
    if (profile.toLowerCase() === targetProfile) continue;
    const patchPath = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
    if (!existsSync(patchPath)) continue;

    let parsed: unknown;
    try {
      const content = await readFile(patchPath, 'utf8');
      parsed = yaml.load(content, { schema: DSH_YAML_SCHEMA });
    } catch (error) {
      process.stderr.write(
        `[agent-commander] Failed to parse DSH patch ${patchPath}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      continue;
    }

    if (!Array.isArray(parsed)) continue;

    let profileContributed = false;
    for (const rawRow of parsed) {
      if (!rawRow || typeof rawRow !== 'object') continue;
      const row = rawRow as Record<string, unknown>;
      const id = typeof row.id === 'string' ? row.id : '';
      if (!TARGET_LLM_ROW_IDS.has(id)) continue;

      const cleanedConfig = stripJsMarkers(row.config);
      if (
        !cleanedConfig ||
        typeof cleanedConfig !== 'object' ||
        Array.isArray(cleanedConfig) ||
        Object.keys(cleanedConfig as Record<string, unknown>).length === 0
      ) {
        continue;
      }

      if (id === 'llm-pi-ai') {
        const cfgObj = cleanedConfig as Record<string, unknown>;
        const providers = cfgObj.providers;
        if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
          if (typeof row.name === 'string' && row.name) {
            piAiRowName = row.name;
          }
          for (const [providerId, providerCfg] of Object.entries(
            providers as Record<string, unknown>,
          )) {
            if (providerCfg && typeof providerCfg === 'object' && !Array.isArray(providerCfg)) {
              mergedPiAiProviders[providerId] = providerCfg as Record<string, unknown>;
              hasPiAi = true;
              profileContributed = true;
            }
          }
        }
      } else {
        const entry: Record<string, unknown> = {
          id,
          ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
          config: cleanedConfig,
        };
        latestOtherRows.set(id, entry);
        profileContributed = true;
      }
    }

    if (profileContributed) {
      sourceProfiles.push(profile);
    }
  }

  const outputRows: Record<string, unknown>[] = [];
  const providerIds = Object.keys(mergedPiAiProviders);

  if (hasPiAi && providerIds.length > 0) {
    outputRows.push({
      id: 'llm-pi-ai',
      name: piAiRowName,
      config: {
        providers: mergedPiAiProviders,
      },
    });
  }

  for (const rowId of ['llm-deepseek', 'llm-deepseek-account']) {
    const row = latestOtherRows.get(rowId);
    if (row) {
      outputRows.push(row);
    }
  }

  if (outputRows.length === 0) {
    return {
      hash: 'empty',
      providerIds: [],
      sourceProfiles: [],
    };
  }

  const yamlText = `# Auto-generated by agent-commander from DSH profiles (${sourceProfiles.join(', ')})\n${yaml.dump(
    outputRows,
    { lineWidth: 120, noRefs: true },
  )}`;
  const hash = createHash('sha256').update(yamlText).digest('hex');
  const overlayPath = path.join(options.dataDir, 'dsh-llm-overlay.yml');
  await atomicWriteText(overlayPath, yamlText);

  return {
    overlayPath,
    hash,
    providerIds,
    sourceProfiles,
  };
}
