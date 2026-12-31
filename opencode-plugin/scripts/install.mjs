#!/usr/bin/env node
/**
 * Standalone installer for the Agent Commander OpenCode plugin.
 *
 * Zero dependencies: runs directly from an unzipped Release ZIP via
 * `node scripts/install.mjs`. Never touches `<configDir>/plugin-data/`.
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
  --config-dir <dir>   OpenCode config directory (default: OPENCODE_CONFIG_DIR,
                       then $XDG_CONFIG_HOME/opencode, then ~/.config/opencode)
  --project <dir>      Install project-scoped files into <dir>:
                       .opencode/skills/agent-commander/SKILL.md,
                       .opencode/commands/commander.md, and <dir>/opencode.json
  --legacy-schema      Write deprecated flat mcp.commander (enabled: true,
                       numeric timeout: 180000) for older OpenCode v1
  --dry-run            Print the resolved paths and JSON changes, write nothing
  --uninstall          Remove the commander config entry and installed files
  -h, --help           Show this help

Install (default):
  - Copies the self-contained plugin to <config-dir>/plugins/agent-commander/
  - Installs skills/agent-commander/SKILL.md and commands/commander.md
  - Safely parses existing opencode.json (JSONC comments and trailing commas),
    merges mcp.servers.commander (or mcp.commander with --legacy-schema),
    preserves all other keys, and writes atomically
  - Never touches <config-dir>/plugin-data/`;

function log(message) {
  console.log(`[install:opencode] ${message}`);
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
    project: undefined,
    legacySchema: false,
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
    if (arg === '--legacy-schema') {
      options.legacySchema = true;
      continue;
    }
    if (arg === '--config-dir' || arg.startsWith('--config-dir=')) {
      const value = arg === '--config-dir' ? argv[++index] : arg.slice('--config-dir='.length);
      if (!value || !value.trim()) fail('--config-dir expects a directory path');
      options.configDir = path.resolve(expandHome(value));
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
  const fromEnv = process.env.OPENCODE_CONFIG_DIR?.trim();
  if (fromEnv) {
    return { dir: path.resolve(expandHome(fromEnv)), source: 'OPENCODE_CONFIG_DIR' };
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    return {
      dir: path.join(path.resolve(expandHome(xdgConfigHome)), 'opencode'),
      source: '$XDG_CONFIG_HOME/opencode',
    };
  }
  return {
    dir: path.join(os.homedir(), '.config', 'opencode'),
    source: '~/.config/opencode',
  };
}

function stripJsonComments(text) {
  let output = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const ch = text[index];
    if (inString) {
      output += ch;
      if (ch === '\\') {
        if (index + 1 < text.length) {
          output += text[index + 1];
          index += 2;
          continue;
        }
        index += 1;
        continue;
      }
      if (ch === '"') inString = false;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      index += 1;
      continue;
    }
    if (ch === '/' && text[index + 1] === '/') {
      index += 2;
      while (index < text.length && text[index] !== '\n' && text[index] !== '\r') {
        index += 1;
      }
      continue;
    }
    if (ch === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length) {
        if (text[index] === '*' && text[index + 1] === '/') {
          index += 2;
          break;
        }
        if (text[index] === '\n' || text[index] === '\r') {
          output += text[index];
        } else {
          output += ' ';
        }
        index += 1;
      }
      continue;
    }
    output += ch;
    index += 1;
  }
  return output;
}

function removeTrailingCommas(text) {
  let output = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const ch = text[index];
    if (inString) {
      output += ch;
      if (ch === '\\') {
        if (index + 1 < text.length) {
          output += text[index + 1];
          index += 2;
          continue;
        }
        index += 1;
        continue;
      }
      if (ch === '"') inString = false;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      index += 1;
      continue;
    }
    if (ch === ',') {
      let lookahead = index + 1;
      while (lookahead < text.length && /\s/.test(text[lookahead])) {
        lookahead += 1;
      }
      if (text[lookahead] === '}' || text[lookahead] === ']') {
        index += 1;
        continue;
      }
    }
    output += ch;
    index += 1;
  }
  return output;
}

function parseJsonc(raw, filePath) {
  const text = raw.replace(/^\uFEFF/, '');
  if (!text.trim()) return undefined;
  const cleaned = removeTrailingCommas(stripJsonComments(text));
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    fail(`${filePath} is not valid JSON/JSONC: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readJsoncIfExists(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  return parseJsonc(raw, filePath);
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
  const manifestPath = path.join(rootDir, 'opencode-plugin.json');
  const serverPath = path.join(rootDir, 'dist', 'server', 'index.mjs');
  const skillPath = path.join(rootDir, 'skills', 'agent-commander', 'SKILL.md');
  const commandPath = path.join(rootDir, 'commands', 'commander.md');
  for (const [label, filePath] of [
    ['opencode-plugin.json', manifestPath],
    ['dist/server/index.mjs', serverPath],
    ['skills/agent-commander/SKILL.md', skillPath],
    ['commands/commander.md', commandPath],
  ]) {
    if (!existsSync(filePath)) {
      fail(`Packaged plugin is missing ${label}: ${filePath}`);
    }
  }
  let manifest;
  try {
    manifest = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    fail(`${manifestPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(manifest) || manifest.name !== PLUGIN_NAME) {
    fail(`${manifestPath} must declare "name": "${PLUGIN_NAME}".`);
  }
  return { manifest, skillPath, commandPath };
}

function buildMcpEntry(installDir, legacySchema) {
  const serverPath = path.resolve(installDir, 'dist', 'server', 'index.mjs');
  const command = ['node', serverPath, '--host=opencode'];
  const environment = { NODE_USE_ENV_PROXY: '0' };
  if (legacySchema) {
    return {
      type: 'local',
      command,
      environment,
      enabled: true,
      timeout: 180000,
    };
  }
  return {
    type: 'local',
    command,
    environment,
    disabled: false,
    timeout: {
      startup: 30000,
      execution: 180000,
    },
  };
}

function upsertOpenCodeConfig(existing, filePath, entry, legacySchema) {
  if (existing !== undefined && !isPlainObject(existing)) {
    fail(`${filePath} must contain a JSON object; refusing to overwrite it.`);
  }
  const source = existing ?? {};
  if (source.mcp !== undefined && !isPlainObject(source.mcp)) {
    fail(`${filePath} has a non-object "mcp" field; refusing to overwrite it.`);
  }
  const mcp = { ...(source.mcp ?? {}) };

  if (legacySchema) {
    if (mcp.servers !== undefined) {
      if (!isPlainObject(mcp.servers)) {
        fail(`${filePath} has a non-object "mcp.servers" field; refusing to overwrite it.`);
      }
      const servers = { ...mcp.servers };
      delete servers.commander;
      if (Object.keys(servers).length === 0) {
        delete mcp.servers;
      } else {
        mcp.servers = servers;
      }
    }
    mcp.commander = entry;
  } else {
    if (mcp.servers !== undefined && !isPlainObject(mcp.servers)) {
      fail(`${filePath} has a non-object "mcp.servers" field; refusing to overwrite it.`);
    }
    mcp.servers = { ...(mcp.servers ?? {}), commander: entry };
    delete mcp.commander;
  }

  return { ...source, mcp };
}

function removeOpenCodeCommander(existing, filePath) {
  if (existing === undefined) return { changed: false, data: undefined };
  if (!isPlainObject(existing)) {
    fail(`${filePath} must contain a JSON object; refusing to overwrite it.`);
  }
  if (!isPlainObject(existing.mcp)) {
    return { changed: false, data: existing };
  }
  const mcp = { ...existing.mcp };
  let changed = false;

  if (isPlainObject(mcp.servers) && 'commander' in mcp.servers) {
    const servers = { ...mcp.servers };
    delete servers.commander;
    changed = true;
    if (Object.keys(servers).length === 0) {
      delete mcp.servers;
    } else {
      mcp.servers = servers;
    }
  }
  if ('commander' in mcp) {
    delete mcp.commander;
    changed = true;
  }
  if (!changed) return { changed: false, data: existing };

  const next = { ...existing };
  if (Object.keys(mcp).length === 0) {
    delete next.mcp;
  } else {
    next.mcp = mcp;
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

async function installGlobal(options) {
  const { dir: configDir, source } = resolveConfigDir(options);
  const pluginDir = path.join(configDir, 'plugins', PLUGIN_NAME);
  const skillDir = path.join(configDir, 'skills', PLUGIN_NAME);
  const skillPath = path.join(skillDir, 'SKILL.md');
  const commandDir = path.join(configDir, 'commands');
  const commandPath = path.join(commandDir, 'commander.md');
  const configPath = path.join(configDir, 'opencode.json');

  if (options.uninstall) {
    const existing = await readJsoncIfExists(configPath);
    const removal = removeOpenCodeCommander(existing, configPath);
    if (options.dryRun) {
      log(`Dry run — config dir: ${configDir} (from ${source})`);
      log(`Would remove commander from mcp in ${configPath}`);
      log(`Would remove ${pluginDir}, ${skillDir}, ${commandPath}`);
      log('No files were written (--dry-run).');
      return;
    }
    if (removal.changed) {
      await writeJsonAtomic(configPath, removal.data);
    }
    await rm(pluginDir, { recursive: true, force: true });
    await rm(skillDir, { recursive: true, force: true });
    await rm(commandPath, { force: true });
    log(`Config dir: ${configDir} (from ${source})`);
    log(`Removed commander entry from ${configPath} (other keys preserved).`);
    log(`Removed ${pluginDir}, ${skillDir}, ${commandPath}.`);
    log('Left <config-dir>/plugin-data/ untouched.');
    return;
  }

  const { manifest, skillPath: sourceSkillPath, commandPath: sourceCommandPath } =
    await requirePackage(PACKAGE_ROOT);
  const entry = buildMcpEntry(pluginDir, options.legacySchema);
  const existing = await readJsoncIfExists(configPath);
  const nextConfig = upsertOpenCodeConfig(existing, configPath, entry, options.legacySchema);

  if (options.dryRun) {
    log(`Dry run — config dir: ${configDir} (from ${source})`);
    log(`Would copy package into ${pluginDir} (v${manifest.version})`);
    log(`Would install ${skillPath}`);
    log(`Would install ${commandPath}`);
    log(`Would update ${configPath} (${options.legacySchema ? 'legacy flat mcp.commander' : 'v2 mcp.servers.commander'}):`);
    log(JSON.stringify({ mcp: options.legacySchema ? { commander: entry } : { servers: { commander: entry } } }, null, 2));
    log('No files were written (--dry-run).');
    return;
  }

  await copyRuntimePackage(PACKAGE_ROOT, pluginDir);
  await mkdir(skillDir, { recursive: true });
  await cp(sourceSkillPath, skillPath, { force: true });
  await mkdir(commandDir, { recursive: true });
  await cp(sourceCommandPath, commandPath, { force: true });
  await writeJsonAtomic(configPath, nextConfig);

  log(`Config dir: ${configDir} (from ${source})`);
  log(`Installed Agent Commander v${manifest.version} -> ${pluginDir}`);
  log(`Installed ${skillPath}`);
  log(`Installed ${commandPath}`);
  log(
    `Updated ${configPath} (${options.legacySchema ? 'legacy flat mcp.commander' : 'v2 mcp.servers.commander'}; other keys preserved).`,
  );
  log('Left <config-dir>/plugin-data/ untouched.');
}

async function installProject(options) {
  const projectDir = options.project;
  const runtimeDir = path.join(projectDir, '.opencode', 'plugins', PLUGIN_NAME);
  const skillDir = path.join(projectDir, '.opencode', 'skills', PLUGIN_NAME);
  const skillPath = path.join(skillDir, 'SKILL.md');
  const commandDir = path.join(projectDir, '.opencode', 'commands');
  const commandPath = path.join(commandDir, 'commander.md');
  const configPath = path.join(projectDir, 'opencode.json');

  if (options.uninstall) {
    const existing = await readJsoncIfExists(configPath);
    const removal = removeOpenCodeCommander(existing, configPath);
    if (options.dryRun) {
      log(`Dry run — project: ${projectDir}`);
      log(`Would remove commander from mcp in ${configPath}`);
      log(`Would remove ${runtimeDir}, ${skillDir}, ${commandPath}`);
      log('No files were written (--dry-run).');
      return;
    }
    if (removal.changed) {
      await writeJsonAtomic(configPath, removal.data);
    }
    await rm(runtimeDir, { recursive: true, force: true });
    await rm(skillDir, { recursive: true, force: true });
    await rm(commandPath, { force: true });
    log(`Project: ${projectDir}`);
    log(`Removed commander entry from ${configPath} (other keys preserved).`);
    log(`Removed ${runtimeDir}, ${skillDir}, ${commandPath}.`);
    return;
  }

  const { manifest, skillPath: sourceSkillPath, commandPath: sourceCommandPath } =
    await requirePackage(PACKAGE_ROOT);
  const entry = buildMcpEntry(runtimeDir, options.legacySchema);
  const existing = await readJsoncIfExists(configPath);
  const nextConfig = upsertOpenCodeConfig(existing, configPath, entry, options.legacySchema);

  if (options.dryRun) {
    log(`Dry run — project: ${projectDir}`);
    log(`Would copy package into ${runtimeDir} (v${manifest.version})`);
    log(`Would install ${skillPath}`);
    log(`Would install ${commandPath}`);
    log(`Would update ${configPath} (${options.legacySchema ? 'legacy flat mcp.commander' : 'v2 mcp.servers.commander'}):`);
    log(JSON.stringify({ mcp: options.legacySchema ? { commander: entry } : { servers: { commander: entry } } }, null, 2));
    log('No files were written (--dry-run).');
    return;
  }

  await copyRuntimePackage(PACKAGE_ROOT, runtimeDir);
  await mkdir(skillDir, { recursive: true });
  await cp(sourceSkillPath, skillPath, { force: true });
  await mkdir(commandDir, { recursive: true });
  await cp(sourceCommandPath, commandPath, { force: true });
  await writeJsonAtomic(configPath, nextConfig);

  log(`Project: ${projectDir}`);
  log(`Installed Agent Commander v${manifest.version} -> ${runtimeDir}`);
  log(`Installed ${skillPath}`);
  log(`Installed ${commandPath}`);
  log(
    `Updated ${configPath} (${options.legacySchema ? 'legacy flat mcp.commander' : 'v2 mcp.servers.commander'}; other keys preserved).`,
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.project) {
    await installProject(options);
    return;
  }
  await installGlobal(options);
}

main().catch((error) => {
  console.error(`[install:opencode] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
