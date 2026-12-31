#!/usr/bin/env node
/**
 * Standalone installer for the Agent Commander Claude Code plugin.
 *
 * Zero dependencies: runs directly from an unzipped Release ZIP via
 * `node scripts/install.mjs`. Never touches `<configDir>/plugins/data/`.
 */
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_NAME = 'agent-commander';

const USAGE = `Usage: node scripts/install.mjs [options]

Options:
  --config-dir <dir>    Claude config directory (default: CLAUDE_CONFIG_DIR or ~/.claude)
  --claude-json <path>  Claude settings file (default: ~/.claude.json)
  --project <dir>       Install project-scoped files into <dir>:
                        .mcp.json, .claude/skills/agent-commander/SKILL.md,
                        .claude/commands/commander.md
  --dry-run             Print the resolved paths and planned changes, write nothing
  --uninstall           Remove Agent Commander MCP/config/skill/command files
  -h, --help            Show this help

User-scope install (default):
  - Copies the self-contained plugin to <config-dir>/plugins/agent-commander/
  - Installs <config-dir>/skills/agent-commander/SKILL.md
  - Installs <config-dir>/commands/commander.md
  - Upserts mcpServers.commander in ~/.claude.json (all other keys preserved)
  - Never touches <config-dir>/plugins/data/

You can also run the extracted package directly without a global install:
  claude --plugin-dir <extracted-package-dir>`;

function log(message) {
  console.log(`[install:claude] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandHome(input) {
  const value = input.trim();
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function parseArgs(argv) {
  const options = {
    configDir: undefined,
    claudeJson: undefined,
    project: undefined,
    dryRun: false,
    uninstall: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) continue;
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--uninstall') {
      options.uninstall = true;
      continue;
    }
    if (arg === '--config-dir' || arg.startsWith('--config-dir=')) {
      const value = arg === '--config-dir' ? argv[++index] : arg.slice('--config-dir='.length);
      if (!value || !value.trim()) fail('--config-dir expects a directory path');
      options.configDir = path.resolve(expandHome(value));
      continue;
    }
    if (arg === '--claude-json' || arg.startsWith('--claude-json=')) {
      const value = arg === '--claude-json' ? argv[++index] : arg.slice('--claude-json='.length);
      if (!value || !value.trim()) fail('--claude-json expects a file path');
      options.claudeJson = path.resolve(expandHome(value));
      continue;
    }
    if (arg === '--project' || arg.startsWith('--project=')) {
      const value = arg === '--project' ? argv[++index] : arg.slice('--project='.length);
      if (!value || !value.trim()) fail('--project expects a project directory');
      options.project = path.resolve(expandHome(value));
      continue;
    }
    fail(`Unknown argument: ${arg}\n\n${USAGE}`);
  }

  return options;
}

function resolveConfigDir(options) {
  if (options.configDir) {
    return { dir: options.configDir, source: '--config-dir' };
  }
  const fromEnv = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) {
    return { dir: path.resolve(expandHome(fromEnv)), source: 'CLAUDE_CONFIG_DIR' };
  }
  return { dir: path.join(os.homedir(), '.claude'), source: '~/.claude' };
}

function resolveClaudeJsonPath(options) {
  if (options.claudeJson) {
    return { path: options.claudeJson, source: '--claude-json' };
  }
  return { path: path.join(os.homedir(), '.claude.json'), source: '~/.claude.json' };
}

async function readJsonIfExists(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  const text = raw.replace(/^\uFEFF/, '');
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writeJsonAtomic(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    await renameWithRetry(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithRetry(sourcePath, targetPath) {
  let lastError;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      await rename(sourcePath, targetPath);
      return;
    } catch (error) {
      lastError = error;
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt === 6) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15 * attempt));
    }
  }
  throw lastError;
}

async function requirePackage(rootDir) {
  const manifestPath = path.join(rootDir, '.claude-plugin', 'plugin.json');
  const serverPath = path.join(rootDir, 'dist', 'server', 'index.mjs');
  const skillPath = path.join(rootDir, 'skills', 'agent-commander', 'SKILL.md');
  const commandPath = path.join(rootDir, 'commands', 'commander.md');
  for (const [label, filePath] of [
    ['.claude-plugin/plugin.json', manifestPath],
    ['dist/server/index.mjs', serverPath],
    ['skills/agent-commander/SKILL.md', skillPath],
    ['commands/commander.md', commandPath],
  ]) {
    if (!existsSync(filePath)) {
      fail(`Packaged plugin is missing ${label}: ${filePath}`);
    }
  }
  const manifest = await readJsonIfExists(manifestPath);
  if (!isPlainObject(manifest) || manifest.name !== PLUGIN_NAME) {
    fail(`${manifestPath} must declare "name": "${PLUGIN_NAME}".`);
  }
  return { manifest, skillPath, commandPath };
}

function buildMcpEntry(runtimeDir) {
  return {
    command: 'node',
    args: [path.resolve(runtimeDir, 'dist', 'server', 'index.mjs'), '--host=claude'],
    env: { NODE_USE_ENV_PROXY: '0' },
  };
}

function upsertMcpServers(existing, filePath, entry) {
  if (existing === undefined) {
    return { mcpServers: { commander: entry } };
  }
  if (!isPlainObject(existing)) {
    fail(`${filePath} must contain a JSON object; refusing to overwrite it.`);
  }
  if (existing.mcpServers !== undefined && !isPlainObject(existing.mcpServers)) {
    fail(`${filePath} has a non-object "mcpServers" field; refusing to overwrite it.`);
  }
  return {
    ...existing,
    mcpServers: { ...(existing.mcpServers ?? {}), commander: entry },
  };
}

function removeMcpCommander(existing, filePath) {
  if (existing === undefined) return { changed: false, data: undefined };
  if (!isPlainObject(existing)) {
    fail(`${filePath} must contain a JSON object; refusing to overwrite it.`);
  }
  if (!isPlainObject(existing.mcpServers) || !('commander' in existing.mcpServers)) {
    return { changed: false, data: existing };
  }
  const mcpServers = { ...existing.mcpServers };
  delete mcpServers.commander;
  const next = { ...existing };
  if (Object.keys(mcpServers).length === 0) {
    delete next.mcpServers;
  } else {
    next.mcpServers = mcpServers;
  }
  return { changed: true, data: next };
}

async function copyRuntimePackage(sourceRoot, targetDir) {
  const normSource = resolveRealPathForCompare(sourceRoot);
  const normTarget = resolveRealPathForCompare(targetDir);
  if (normSource === normTarget) {
    return false;
  }
  const relative = path.relative(normSource, normTarget);
  if (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  ) {
    fail(`Refusing to install into a subdirectory of the extracted plugin package (${targetDir})`);
  }
  await rm(targetDir, { recursive: true, force: true });
  await mkdir(path.dirname(targetDir), { recursive: true });
  await cp(sourceRoot, targetDir, { recursive: true, force: true });
  return true;
}

function resolveRealPathForCompare(targetPath) {
  let current = path.resolve(targetPath);
  const trailing = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    trailing.unshift(path.basename(current));
    current = parent;
  }
  let realBase = current;
  try {
    realBase = realpathSync.native(current);
  } catch {
    realBase = current;
  }
  return normalizePathForCompare(trailing.length > 0 ? path.join(realBase, ...trailing) : realBase);
}

function normalizePathForCompare(targetPath) {
  let normalized = path.resolve(targetPath);
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && /[\\/]$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

async function installProject(options, { dryRun, uninstall }) {
  const projectDir = options.project;
  const runtimeDir = path.join(projectDir, '.claude', 'plugins', PLUGIN_NAME);
  const skillDir = path.join(projectDir, '.claude', 'skills', PLUGIN_NAME);
  const skillPath = path.join(skillDir, 'SKILL.md');
  const commandDir = path.join(projectDir, '.claude', 'commands');
  const commandPath = path.join(commandDir, 'commander.md');
  const mcpPath = path.join(projectDir, '.mcp.json');

  if (uninstall) {
    const existing = await readJsonIfExists(mcpPath);
    const removal = removeMcpCommander(existing, mcpPath);
    if (dryRun) {
      log(`Dry run — project: ${projectDir}`);
      log(`Would remove mcpServers.commander from ${mcpPath}`);
      log(`Would remove ${runtimeDir}, ${skillDir}, ${commandPath}`);
      log('No files were written (--dry-run).');
      return;
    }
    if (removal.changed) {
      await writeJsonAtomic(mcpPath, removal.data);
    }
    await rm(runtimeDir, { recursive: true, force: true });
    await rm(skillDir, { recursive: true, force: true });
    await rm(commandPath, { force: true });
    log(`Removed Agent Commander project files from ${projectDir}.`);
    log('Left <project>/.claude/plugins/data/ and other user files untouched.');
    return;
  }

  const { manifest, skillPath: sourceSkillPath, commandPath: sourceCommandPath } =
    await requirePackage(PACKAGE_ROOT);
  const entry = buildMcpEntry(runtimeDir);
  const existing = await readJsonIfExists(mcpPath);
  const nextConfig = upsertMcpServers(existing, mcpPath, entry);

  if (dryRun) {
    log(`Dry run — project: ${projectDir}`);
    log(`Would copy package into ${runtimeDir} (v${manifest.version})`);
    log(`Would install ${skillPath}`);
    log(`Would install ${commandPath}`);
    log(`Would update ${mcpPath}:`);
    log(JSON.stringify({ mcpServers: { commander: entry } }, null, 2));
    log('No files were written (--dry-run).');
    return;
  }

  await copyRuntimePackage(PACKAGE_ROOT, runtimeDir);
  await mkdir(skillDir, { recursive: true });
  await cp(sourceSkillPath, skillPath, { force: true });
  await mkdir(commandDir, { recursive: true });
  await cp(sourceCommandPath, commandPath, { force: true });
  await writeJsonAtomic(mcpPath, nextConfig);

  log(`Project: ${projectDir}`);
  log(`Copied plugin runtime -> ${runtimeDir}`);
  log(`Installed ${skillPath}`);
  log(`Installed ${commandPath}`);
  log(`Upserted mcpServers.commander in ${mcpPath}`);
  log(`Hint: you can also run \`claude --plugin-dir "${PACKAGE_ROOT}"\` directly without a global install.`);
}

async function installUser(options, { dryRun, uninstall }) {
  const { dir: configDir, source } = resolveConfigDir(options);
  const claudeJsonInfo = resolveClaudeJsonPath(options);
  const claudeJsonPath = claudeJsonInfo.path;
  const pluginDir = path.join(configDir, 'plugins', PLUGIN_NAME);
  const skillDir = path.join(configDir, 'skills', PLUGIN_NAME);
  const skillPath = path.join(skillDir, 'SKILL.md');
  const commandDir = path.join(configDir, 'commands');
  const commandPath = path.join(commandDir, 'commander.md');

  if (uninstall) {
    const existing = await readJsonIfExists(claudeJsonPath);
    const removal = removeMcpCommander(existing, claudeJsonPath);
    if (dryRun) {
      log(`Dry run — config dir: ${configDir} (from ${source})`);
      log(`Would remove mcpServers.commander from ${claudeJsonPath}`);
      log(`Would remove ${pluginDir}, ${skillDir}, ${commandPath}`);
      log('No files were written (--dry-run).');
      return;
    }
    if (removal.changed) {
      await writeJsonAtomic(claudeJsonPath, removal.data);
    }
    await rm(pluginDir, { recursive: true, force: true });
    await rm(skillDir, { recursive: true, force: true });
    await rm(commandPath, { force: true });
    log(`Config dir: ${configDir} (from ${source})`);
    log(`Removed mcpServers.commander from ${claudeJsonPath} (other keys preserved).`);
    log(`Removed ${pluginDir}, ${skillDir}, ${commandPath}.`);
    log('Left <config-dir>/plugins/data/ untouched.');
    return;
  }

  const { manifest, skillPath: sourceSkillPath, commandPath: sourceCommandPath } =
    await requirePackage(PACKAGE_ROOT);
  const entry = buildMcpEntry(pluginDir);
  const existing = await readJsonIfExists(claudeJsonPath);
  const nextConfig = upsertMcpServers(existing, claudeJsonPath, entry);

  if (dryRun) {
    log(`Dry run — config dir: ${configDir} (from ${source})`);
    log(`Would copy package into ${pluginDir} (v${manifest.version})`);
    log(`Would install ${skillPath}`);
    log(`Would install ${commandPath}`);
    log(`Would update ${claudeJsonPath}:`);
    log(JSON.stringify({ mcpServers: { commander: entry } }, null, 2));
    log('No files were written (--dry-run).');
    return;
  }

  await copyRuntimePackage(PACKAGE_ROOT, pluginDir);
  await mkdir(skillDir, { recursive: true });
  await cp(sourceSkillPath, skillPath, { force: true });
  await mkdir(commandDir, { recursive: true });
  await cp(sourceCommandPath, commandPath, { force: true });
  await writeJsonAtomic(claudeJsonPath, nextConfig);

  log(`Config dir: ${configDir} (from ${source})`);
  log(`Installed Agent Commander v${manifest.version} -> ${pluginDir}`);
  log(`Installed ${skillPath}`);
  log(`Installed ${commandPath}`);
  log(`Upserted mcpServers.commander in ${claudeJsonPath} (all other keys preserved).`);
  log(`Hint: you can also run \`claude --plugin-dir "${PACKAGE_ROOT}"\` directly without a global install.`);
  log('Left <config-dir>/plugins/data/ untouched.');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.project) {
    await installProject(options, { dryRun: options.dryRun, uninstall: options.uninstall });
    return;
  }
  await installUser(options, { dryRun: options.dryRun, uninstall: options.uninstall });
}

main().catch((error) => {
  console.error(`[install:claude] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
