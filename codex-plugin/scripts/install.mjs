#!/usr/bin/env node
/**
 * Standalone installer for the Agent Commander Codex plugin.
 *
 * Zero dependencies: runs directly from an unzipped Release ZIP via
 * `node scripts/install.mjs`. Never touches `<codexHome>/plugins/data/`.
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
  --codex-home <dir>  Codex home directory (default: CODEX_HOME or ~/.codex)
  --dry-run           Print the resolved paths and TOML block, write nothing
  --uninstall         Remove Agent Commander plugin/skill files and TOML sections
  -h, --help          Show this help

Install (default):
  - Copies the self-contained plugin to <codex-home>/plugins/agent-commander/
  - Installs <codex-home>/skills/agent-commander/SKILL.md
  - Upserts [mcp_servers.commander] and [mcp_servers.commander.env] in
    <codex-home>/config.toml, preserving all comments, top-level keys, and
    other [sections] intact
  - Never touches <codex-home>/plugins/data/`;

function log(message) {
  console.log(`[install:codex] ${message}`);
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
    codexHome: undefined,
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
    if (arg === '--codex-home' || arg.startsWith('--codex-home=')) {
      const value = arg === '--codex-home' ? argv[++index] : arg.slice('--codex-home='.length);
      if (!value || !value.trim()) fail('--codex-home expects a directory path');
      options.codexHome = path.resolve(expandHome(value));
      continue;
    }
    fail(`Unknown argument: ${arg}\n\n${USAGE}`);
  }

  return options;
}

function resolveCodexHome(options) {
  if (options.codexHome) {
    return { dir: options.codexHome, source: '--codex-home' };
  }
  const fromEnv = process.env.CODEX_HOME?.trim();
  if (fromEnv) {
    return { dir: path.resolve(expandHome(fromEnv)), source: 'CODEX_HOME' };
  }
  return { dir: path.join(os.homedir(), '.codex'), source: '~/.codex' };
}

async function readTextIfExists(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeTextAtomic(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  await writeFile(tempPath, content, 'utf8');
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
  const manifestPath = path.join(rootDir, '.codex-plugin', 'plugin.json');
  const serverPath = path.join(rootDir, 'dist', 'server', 'index.mjs');
  const skillPath = path.join(rootDir, 'skills', 'agent-commander', 'SKILL.md');
  for (const [label, filePath] of [
    ['.codex-plugin/plugin.json', manifestPath],
    ['dist/server/index.mjs', serverPath],
    ['skills/agent-commander/SKILL.md', skillPath],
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
  return { manifest, skillPath };
}

function parseTomlKeyPath(raw) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        current += ch;
        index += 1;
        if (index < raw.length) current += raw[index];
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '.') {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts.join('.');
}

function parseTableHeader(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArrayTable = trimmed.startsWith('[[');
  let index = isArrayTable ? 2 : 1;
  let quote = null;
  for (; index < trimmed.length; index += 1) {
    const ch = trimmed[index];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ']') {
      if (isArrayTable) {
        if (trimmed[index + 1] !== ']') continue;
        const rest = trimmed.slice(index + 2).trim();
        if (rest === '' || rest.startsWith('#')) {
          return parseTomlKeyPath(trimmed.slice(2, index));
        }
        continue;
      }
      const rest = trimmed.slice(index + 1).trim();
      if (rest === '' || rest.startsWith('#')) {
        return parseTomlKeyPath(trimmed.slice(1, index));
      }
    }
  }
  return null;
}

function analyzeTomlLine(line, state) {
  if (state.multiline) {
    if (line.includes(state.multiline)) {
      state.multiline = null;
    }
    return { header: null };
  }

  const trimmedStart = line.trimStart();
  if (trimmedStart.startsWith('[')) {
    const header = parseTableHeader(line);
    if (header !== null) {
      return { header };
    }
  }

  let inBasic = false;
  let inLiteral = false;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (inBasic) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '#') break;
    if (ch === '"' && line.startsWith('"""', index)) {
      const closeIndex = line.indexOf('"""', index + 3);
      if (closeIndex >= 0) {
        index = closeIndex + 2;
        continue;
      }
      state.multiline = '"""';
      return { header: null };
    }
    if (ch === "'" && line.startsWith("'''", index)) {
      const closeIndex = line.indexOf("'''", index + 3);
      if (closeIndex >= 0) {
        index = closeIndex + 2;
        continue;
      }
      state.multiline = "'''";
      return { header: null };
    }
    if (ch === '"') {
      inBasic = true;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
    }
  }
  return { header: null };
}

function isCommanderTable(header) {
  return header === 'mcp_servers.commander' || header === 'mcp_servers.commander.env';
}

/**
 * Removes `[mcp_servers.commander]` and `[mcp_servers.commander.env]` sections
 * while preserving all comments, top-level keys, and unrelated sections.
 */
function removeCommanderSections(raw) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const state = { multiline: null };
  const output = [];
  let removing = false;
  let removed = false;

  for (const line of lines) {
    const { header } = analyzeTomlLine(line, state);
    if (header !== null) {
      removing = isCommanderTable(header);
      if (removing) {
        removed = true;
        continue;
      }
      output.push(line);
      continue;
    }
    if (removing) {
      // Preserve comments even if they lived inside the replaced section.
      if (line.trim().startsWith('#')) {
        output.push(line);
      }
      continue;
    }
    output.push(line);
  }

  let text = output.join(eol).replace(/(?:\r?\n)+$/, '');
  if (text.trim() === '') {
    text = '';
  } else {
    text += eol;
  }
  return { text, eol, removed };
}

function buildCommanderBlock(serverRelativePath) {
  const forwardPath = path.resolve(serverRelativePath).replace(/\\/g, '/');
  return [
    '[mcp_servers.commander]',
    'command = "node"',
    `args = [${JSON.stringify(forwardPath)}, "--host=codex"]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 180',
    '',
    '[mcp_servers.commander.env]',
    'NODE_USE_ENV_PROXY = "0"',
  ];
}

function mergeCommanderSections(existingRaw, serverPath) {
  const raw = existingRaw ?? '';
  const { text: base, eol } = removeCommanderSections(raw);
  const block = buildCommanderBlock(serverPath).join(eol) + eol;
  if (!base) return block;
  const separator = base.endsWith(`${eol}${eol}`) ? '' : base.endsWith(eol) ? eol : `${eol}${eol}`;
  return `${base}${separator}${block}`;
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const { dir: codexHome, source } = resolveCodexHome(options);
  const pluginDir = path.join(codexHome, 'plugins', PLUGIN_NAME);
  const skillDir = path.join(codexHome, 'skills', PLUGIN_NAME);
  const skillPath = path.join(skillDir, 'SKILL.md');
  const configPath = path.join(codexHome, 'config.toml');
  const serverPath = path.join(pluginDir, 'dist', 'server', 'index.mjs');

  if (options.uninstall) {
    const existingConfig = await readTextIfExists(configPath);
    const removal = existingConfig === undefined ? undefined : removeCommanderSections(existingConfig);
    if (options.dryRun) {
      log(`Dry run — Codex home: ${codexHome} (from ${source})`);
      log(`Would remove [mcp_servers.commander] and [mcp_servers.commander.env] from ${configPath}`);
      log(`Would remove ${pluginDir} and ${skillDir}`);
      log('No files were written (--dry-run).');
      return;
    }
    if (removal?.removed) {
      await writeTextAtomic(configPath, removal.text);
    }
    await rm(pluginDir, { recursive: true, force: true });
    await rm(skillDir, { recursive: true, force: true });
    log(`Codex home: ${codexHome} (from ${source})`);
    log(`Removed Agent Commander sections from ${configPath} (comments and other sections preserved).`);
    log(`Removed ${pluginDir} and ${skillDir}.`);
    log('Left <codex-home>/plugins/data/ untouched.');
    return;
  }

  const { manifest, skillPath: sourceSkillPath } = await requirePackage(PACKAGE_ROOT);
  const existingConfig = await readTextIfExists(configPath);
  const mergedConfig = mergeCommanderSections(existingConfig, serverPath);

  if (options.dryRun) {
    log(`Dry run — Codex home: ${codexHome} (from ${source})`);
    log(`Would copy package into ${pluginDir} (v${manifest.version})`);
    log(`Would install ${skillPath}`);
    log(`Would update ${configPath} with:`);
    log(buildCommanderBlock(serverPath).join('\n'));
    log('No files were written (--dry-run).');
    return;
  }

  await copyRuntimePackage(PACKAGE_ROOT, pluginDir);
  await mkdir(skillDir, { recursive: true });
  await cp(sourceSkillPath, skillPath, { force: true });
  await writeTextAtomic(configPath, mergedConfig);

  log(`Codex home: ${codexHome} (from ${source})`);
  log(`Installed Agent Commander v${manifest.version} -> ${pluginDir}`);
  log(`Installed ${skillPath}`);
  log(`Upserted [mcp_servers.commander] and [mcp_servers.commander.env] in ${configPath}.`);
  log('Preserved existing TOML comments, top-level keys, and other sections.');
  log('Left <codex-home>/plugins/data/ untouched.');
}

main().catch((error) => {
  console.error(`[install:codex] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
