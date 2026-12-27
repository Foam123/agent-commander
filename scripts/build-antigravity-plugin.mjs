#!/usr/bin/env node
/**
 * Builds the Antigravity plugin package.
 *
 * Inputs:  plugin/ (plugin sources), dist/server/index.mjs, dist/ui/commander.html, LICENSE
 * Outputs: dist/antigravity-plugin/, dist/agent-commander-antigravity-<version>.zip, .zip.sha256
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoForbiddenArtifacts,
  collectTree,
  copyTree,
  validateSingleFileUi,
  validateSkillsDir,
  writeSha256File,
  writeZipArchive,
} from './lib/zip.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const sourceDir = path.join(rootDir, 'plugin');
const packageDir = path.join(distDir, 'antigravity-plugin');
const serverBundlePath = path.join(distDir, 'server', 'index.mjs');
const uiBundlePath = path.join(distDir, 'ui', 'commander.html');
const swarmGuardBundlePath = path.join(distDir, 'hooks', 'swarm-guard.mjs');
const licensePath = path.join(rootDir, 'LICENSE');
const ARCHIVE_PREFIX = 'agent-commander-antigravity-';
const REQUIRED_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'assets/logo.svg',
  'rules/AGENTS.md',
  'skills/agent-commander/SKILL.md',
  'skills/commander-swarm/SKILL.md',
  'dist/server/index.mjs',
  'dist/ui/commander.html',
  'dist/hooks/swarm-guard.mjs',
  'LICENSE',
];

function log(message) {
  console.log(`[build:antigravity] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

async function requireFile(filePath, hint) {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`Missing build input: ${filePath}${hint ? `\n${hint}` : ''}`);
    }
    throw error;
  }
  if (!info.isFile()) fail(`Expected a file but found something else: ${filePath}`);
}

async function requireDir(dirPath) {
  if (!existsSync(dirPath)) fail(`Missing directory: ${dirPath}`);
}

async function readJson(filePath, label) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`${label} is missing: ${filePath}`);
    throw error;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    fail(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function removeStaleArchives() {
  await mkdir(distDir, { recursive: true });
  const items = await readdir(distDir, { withFileTypes: true });
  for (const item of items) {
    if (
      item.isFile() &&
      item.name.startsWith(ARCHIVE_PREFIX) &&
      (item.name.endsWith('.zip') || item.name.endsWith('.zip.sha256'))
    ) {
      await rm(path.join(distDir, item.name), { force: true });
      log(`Removed stale archive: ${item.name}`);
    }
  }
}

async function validatePackage(entries, manifest) {
  const entrySet = new Set(entries.filter((entry) => entry.type === 'file').map((entry) => entry.path));
  for (const required of REQUIRED_ENTRIES) {
    if (!entrySet.has(required)) fail(`Missing required package file: ${required}`);
  }

  if (manifest?.name !== 'agent-commander') {
    fail(`plugin/plugin.json must declare "name": "agent-commander" (got ${JSON.stringify(manifest?.name)}).`);
  }
  if (typeof manifest.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(manifest.version)) {
    fail(`plugin/plugin.json has an unusable version: ${JSON.stringify(manifest.version)}.`);
  }
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) {
    fail('plugin/plugin.json must declare a non-empty description.');
  }

  const mcpConfig = await readJson(path.join(packageDir, 'mcp_config.json'), 'mcp_config.json');
  const commander = mcpConfig?.mcpServers?.commander;
  if (!commander || typeof commander !== 'object' || Array.isArray(commander)) {
    fail('mcp_config.json must declare mcpServers.commander.');
  }
  if (typeof commander.command !== 'string' || !commander.command.trim()) {
    fail('mcp_config.json: mcpServers.commander.command must be a non-empty string.');
  }
  if (!Array.isArray(commander.args) || commander.args.some((arg) => typeof arg !== 'string')) {
    fail('mcp_config.json: mcpServers.commander.args must be an array of strings.');
  }
  if (!commander.args.some((arg) => arg.includes('dist/server/index.mjs'))) {
    fail('mcp_config.json must reference dist/server/index.mjs.');
  }
  if (!commander.args.includes('--host=antigravity')) {
    fail('mcp_config.json must pass --host=antigravity so global env vars (e.g. CODEX_HOME) cannot misdetect the host.');
  }

  const hooksConfig = await readJson(path.join(packageDir, 'hooks.json'), 'hooks.json');
  const swarmGuard = hooksConfig?.['agent-commander/swarm-guard'];
  const preToolUse = Array.isArray(swarmGuard?.PreToolUse) ? swarmGuard.PreToolUse : [];
  const hasSwarmGuardCmd = preToolUse.some(
    (group) =>
      group &&
      typeof group === 'object' &&
      Array.isArray(group.hooks) &&
      group.hooks.some(
        (handler) =>
          handler &&
          typeof handler.command === 'string' &&
          handler.command.includes('dist/hooks/swarm-guard.mjs'),
      ),
  );
  if (!hasSwarmGuardCmd) {
    fail('hooks.json must register agent-commander/swarm-guard PreToolUse referencing dist/hooks/swarm-guard.mjs.');
  }

  const skills = await validateSkillsDir(path.join(packageDir, 'skills'));
  const uiHtml = await readFile(path.join(packageDir, 'dist', 'ui', 'commander.html'), 'utf8');
  validateSingleFileUi(uiHtml, { label: 'dist/ui/commander.html' });

  return { skills };
}

async function main() {
  await requireFile(
    serverBundlePath,
    'Run `npm run build` (scripts/build.mjs) before building the Antigravity plugin package.',
  );
  await requireFile(
    uiBundlePath,
    'Run `npm run build` (scripts/build.mjs) before building the Antigravity plugin package.',
  );
  await requireFile(
    swarmGuardBundlePath,
    'Run `npm run build` (scripts/build.mjs) before building the Antigravity plugin package.',
  );
  await requireFile(licensePath, 'Root LICENSE file is required.');
  await requireDir(sourceDir);

  const manifest = await readJson(path.join(sourceDir, 'plugin.json'), 'plugin/plugin.json');
  await rm(packageDir, { recursive: true, force: true });
  await copyTree(sourceDir, packageDir, []);

  await mkdir(path.join(packageDir, 'dist', 'server'), { recursive: true });
  await mkdir(path.join(packageDir, 'dist', 'ui'), { recursive: true });
  await mkdir(path.join(packageDir, 'dist', 'hooks'), { recursive: true });
  await cp(serverBundlePath, path.join(packageDir, 'dist', 'server', 'index.mjs'));
  await cp(uiBundlePath, path.join(packageDir, 'dist', 'ui', 'commander.html'));
  await cp(swarmGuardBundlePath, path.join(packageDir, 'dist', 'hooks', 'swarm-guard.mjs'));
  await cp(licensePath, path.join(packageDir, 'LICENSE'));

  const entries = await collectTree(packageDir);
  assertNoForbiddenArtifacts(entries);
  const { skills } = await validatePackage(entries, manifest);

  await removeStaleArchives();
  const zipName = `${ARCHIVE_PREFIX}${manifest.version}.zip`;
  const zipPath = path.join(distDir, zipName);
  const verification = await writeZipArchive(zipPath, entries, { requiredEntries: REQUIRED_ENTRIES });
  const checksum = await writeSha256File(zipPath);

  const files = entries.filter((entry) => entry.type === 'file');
  const packagedBytes = files.reduce((total, entry) => total + (entry.size ?? 0), 0);
  log(
    `Package directory: ${path.relative(rootDir, packageDir)} (${files.length} files, ${(packagedBytes / 1024).toFixed(1)} KiB)`,
  );
  log(
    `Archive: ${path.relative(rootDir, zipPath)} (${verification.names.length} entries, ${(verification.bytes / 1024).toFixed(1)} KiB)`,
  );
  log(`Checksum: ${path.relative(rootDir, checksum.checksumPath)} (${checksum.sha256})`);
  log(`Validated: ${skills.length} skill(s), single-file UI, deterministic DFS ZIP entries`);
}

main().catch((error) => {
  console.error(`[build:antigravity] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
