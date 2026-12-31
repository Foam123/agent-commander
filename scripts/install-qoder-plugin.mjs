#!/usr/bin/env node
/**
 * Installs the packaged Qoder plugin into a Qoder / Qoder CN config directory.
 *
 * Mirrors what `qoder plugins install <dir>` writes, without invoking the CLI:
 *   <config>/plugins/cache/local/<name>/<version>/   plugin files
 *   <config>/plugins/installed_plugins_v2.json       registry entry (<name>@local)
 *   <config>/settings.json                           enabledPlugins[<name>@local] = true
 *
 * `<config>/plugins/data/` is never touched so persisted task state survives upgrades.
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = path.join(rootDir, 'dist', 'qoder-plugin');

const USAGE = `Usage: node scripts/install-qoder-plugin.mjs [options]

Options:
  --edition <cn|global>   Target Qoder edition (cn: ~/.qoder-cn, global: ~/.qoder)
  --config-dir <path>     Explicit Qoder config directory (wins over --edition)
  --dry-run               Print the resolved paths and JSON changes, write nothing
  -h, --help              Show this help

Default resolution: --config-dir -> --edition -> QODER_CONFIG_DIR / QODERCN_CONFIG_DIR
-> ~/.qoder-cn (if it exists) -> ~/.qoder`;

function log(message) {
  console.log(`[install:qoder] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandHome(input) {
  if (input === '~') {
    return os.homedir();
  }
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function parseArgs(argv) {
  const options = { edition: undefined, configDir: undefined, dryRun: false, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--edition' || arg.startsWith('--edition=')) {
      const value = arg === '--edition' ? argv[++index] : arg.slice('--edition='.length);
      if (value !== 'cn' && value !== 'global') {
        fail(`--edition expects "cn" or "global" (received: ${value ?? '<empty>'})`);
      }
      options.edition = value;
      continue;
    }
    if (arg === '--config-dir' || arg.startsWith('--config-dir=')) {
      const value = arg === '--config-dir' ? argv[++index] : arg.slice('--config-dir='.length);
      if (!value || !value.trim()) {
        fail('--config-dir expects a directory path');
      }
      options.configDir = path.resolve(expandHome(value.trim()));
      continue;
    }
    fail(`Unknown argument: ${arg}\n\n${USAGE}`);
  }

  return options;
}

function resolveConfigDir(options) {
  const env = process.env;
  const home = os.homedir();

  if (options.configDir) {
    return { dir: options.configDir, source: '--config-dir' };
  }
  if (options.edition === 'cn') {
    const fromEnv = env.QODERCN_CONFIG_DIR?.trim();
    return {
      dir: path.resolve(fromEnv || path.join(home, '.qoder-cn')),
      source: fromEnv ? 'QODERCN_CONFIG_DIR' : '~/.qoder-cn',
    };
  }
  if (options.edition === 'global') {
    const fromEnv = env.QODER_CONFIG_DIR?.trim();
    return {
      dir: path.resolve(fromEnv || path.join(home, '.qoder')),
      source: fromEnv ? 'QODER_CONFIG_DIR' : '~/.qoder',
    };
  }

  const globalFromEnv = env.QODER_CONFIG_DIR?.trim();
  if (globalFromEnv) {
    return { dir: path.resolve(globalFromEnv), source: 'QODER_CONFIG_DIR (auto)' };
  }
  const cnFromEnv = env.QODERCN_CONFIG_DIR?.trim();
  if (cnFromEnv) {
    return { dir: path.resolve(cnFromEnv), source: 'QODERCN_CONFIG_DIR (auto)' };
  }
  const cnDir = path.join(home, '.qoder-cn');
  if (existsSync(cnDir)) {
    return { dir: cnDir, source: '~/.qoder-cn (auto-detected)' };
  }
  return { dir: path.join(home, '.qoder'), source: '~/.qoder (default)' };
}

async function readJsonIfExists(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  if (!raw.trim()) {
    fail(`${filePath} is empty. Fix or delete it, then re-run this installer.`);
  }
  try {
    // Some editors save JSON with a UTF-8 BOM; JSON.parse rejects it.
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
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

async function readManifest(sourceDir) {
  const manifestPath = path.join(sourceDir, '.qoder-plugin', 'plugin.json');
  if (!existsSync(manifestPath)) {
    fail(
      `Packaged plugin not found at ${sourceDir}.\n` +
        'Run `npm run build` and `npm run build:qoder` first (or `npm run install:qoder`, which does both).',
    );
  }
  const manifest = await readJsonIfExists(manifestPath);
  if (!isPlainObject(manifest) || typeof manifest.name !== 'string' || !manifest.name.trim()) {
    fail(`${manifestPath} must declare a non-empty "name".`);
  }
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    fail(`${manifestPath} must declare a non-empty "version".`);
  }
  // Both values become path segments under plugins/cache/local/.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(manifest.name)) {
    fail(`${manifestPath} has an unsafe "name": ${JSON.stringify(manifest.name)}.`);
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(manifest.version)) {
    fail(`${manifestPath} has an unsafe "version": ${JSON.stringify(manifest.version)}.`);
  }
  return manifest;
}

async function countFiles(dirPath) {
  let total = 0;
  for (const item of await readdir(dirPath, { withFileTypes: true })) {
    if (item.isDirectory()) {
      total += await countFiles(path.join(dirPath, item.name));
    } else if (item.isFile()) {
      total += 1;
    }
  }
  return total;
}

function planInstalledPlugins(existing, { filePath, pluginId, version, installPath, displayName }) {
  let document;
  if (existing === undefined) {
    document = { version: 2, plugins: {} };
  } else {
    if (!isPlainObject(existing)) {
      fail(`${filePath} must contain a JSON object; refusing to overwrite it.`);
    }
    if (existing.version !== undefined && existing.version !== 2) {
      fail(
        `${filePath} declares version ${JSON.stringify(existing.version)}; only the version 2 registry is supported.\n` +
          'Open Qoder once so it migrates the registry, then re-run this installer.',
      );
    }
    if (existing.plugins !== undefined && !isPlainObject(existing.plugins)) {
      fail(`${filePath} has a non-object "plugins" field; refusing to overwrite it.`);
    }
    document = { ...existing, version: 2, plugins: { ...(existing.plugins ?? {}) } };
  }

  // The native registry keeps the original install time across upgrades, so reuse
  // whatever this pluginId already recorded before adding the refreshed entry.
  const previousEntry = Array.isArray(document.plugins[pluginId])
    ? document.plugins[pluginId][0]
    : undefined;
  const previousInstalledAt =
    isPlainObject(previousEntry) && typeof previousEntry.installedAt === 'string' && previousEntry.installedAt
      ? previousEntry.installedAt
      : undefined;
  const now = new Date().toISOString();

  document.plugins[pluginId] = [
    {
      scope: 'user',
      installPath,
      version,
      installedAt: previousInstalledAt ?? now,
      lastUpdated: now,
      displayName,
    },
  ];
  return document;
}

function planSettings(existing, { filePath, pluginId }) {
  if (existing === undefined) {
    return { enabledPlugins: { [pluginId]: true } };
  }
  if (!isPlainObject(existing)) {
    fail(`${filePath} must contain a JSON object; refusing to overwrite it.`);
  }
  if (existing.enabledPlugins !== undefined && !isPlainObject(existing.enabledPlugins)) {
    fail(`${filePath} has a non-object "enabledPlugins" field; refusing to overwrite it.`);
  }
  return {
    ...existing,
    enabledPlugins: { ...(existing.enabledPlugins ?? {}), [pluginId]: true },
  };
}

async function copyPackage({ sourceDir, targetDir }) {
  await mkdir(targetDir, { recursive: true });
  await cp(sourceDir, targetDir, { recursive: true, force: true });
  if (!existsSync(path.join(targetDir, '.qoder-plugin', 'plugin.json'))) {
    fail(`Copying ${sourceDir} into ${targetDir} did not produce .qoder-plugin/plugin.json.`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const manifest = await readManifest(packageDir);
  const { dir: configDir, source } = resolveConfigDir(options);
  const pluginName = manifest.name;
  const displayName = manifest.displayName || manifest.name;
  const version = manifest.version;
  const pluginId = `${pluginName}@local`;
  const installPath = path.join(configDir, 'plugins', 'cache', 'local', pluginName, version);
  const registryPath = path.join(configDir, 'plugins', 'installed_plugins_v2.json');
  const settingsPath = path.join(configDir, 'settings.json');

  const registry = planInstalledPlugins(await readJsonIfExists(registryPath), {
    filePath: registryPath,
    pluginId,
    version,
    installPath,
    displayName,
  });
  const settings = planSettings(await readJsonIfExists(settingsPath), {
    filePath: settingsPath,
    pluginId,
  });

  if (options.dryRun) {
    const files = existsSync(packageDir) ? await countFiles(packageDir) : 0;
    log(`Dry run — config dir: ${configDir} (from ${source})`);
    log(`Would copy ${files} file(s): ${packageDir} -> ${installPath}`);
    log(`Would update ${registryPath}:`);
    log(
      JSON.stringify(
        { version: registry.version, plugins: { [pluginId]: registry.plugins[pluginId] } },
        null,
        2,
      ),
    );
    log(`Would update ${settingsPath}:`);
    log(JSON.stringify({ enabledPlugins: { [pluginId]: settings.enabledPlugins[pluginId] } }, null, 2));
    log('No files were written (--dry-run).');
    return;
  }

  await rm(installPath, { recursive: true, force: true });
  await copyPackage({ sourceDir: packageDir, targetDir: installPath });
  await writeJsonAtomic(registryPath, registry);
  await writeJsonAtomic(settingsPath, settings);

  const installed = await stat(path.join(installPath, '.qoder-plugin', 'plugin.json'));
  log(`Config dir: ${configDir} (from ${source})`);
  log(`Installed ${pluginId} v${version} -> ${installPath} (${installed.size} byte manifest)`);
  log(`Registered in ${path.relative(configDir, registryPath)} (version 2, existing plugins preserved)`);
  log(`Enabled in ${path.relative(configDir, settingsPath)} (enabledPlugins["${pluginId}"] = true)`);
  log('Left <config>/plugins/data/ untouched.');
  log('');
  log('Next steps:');
  log('  1. Restart Qoder, or run `/plugins reload` in the Qoder CLI and start a new session.');
  log('  2. Open the panel from the left sidebar "More -> Agent Commander", or from the session');
  log('     right sidebar "+ -> Apps -> Agent Commander" (or ask Qoder to open it).');
  log('  3. Verify with `qoder plugins list` (Qoder CN CLI: `qoderclicn plugins list`).');
}

main().catch((error) => {
  console.error(`[install:qoder] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
