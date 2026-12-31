import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_VERSION } from '../src/shared/version.js';

const ROOT_DIR = path.resolve('.');
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function runNode(args: string[], cwd = ROOT_DIR) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
}

async function copyClaudePluginWithStub(): Promise<string> {
  const tempRoot = await makeTempDir('ac-installer-');
  const pluginDir = path.join(tempRoot, 'claude-plugin');
  await cp(path.join(ROOT_DIR, 'claude-plugin'), pluginDir, { recursive: true, force: true });
  await mkdir(path.join(pluginDir, 'dist', 'server'), { recursive: true });
  await writeFile(path.join(pluginDir, 'dist', 'server', 'index.mjs'), '// stub server\n', 'utf8');
  return pluginDir;
}

describe('version sync guard', () => {
  it('passes check-version-sync and keeps APP_VERSION in sync with package.json', async () => {
    const result = runNode(['scripts/check-version-sync.mjs']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('OK');

    const pkg = JSON.parse(
      await readFile(path.join(ROOT_DIR, 'package.json'), 'utf8'),
    ) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
    expect(result.stdout).toContain(pkg.version);
  });
});

describe('standalone plugin installer safety', () => {
  it('rejects installing project files into a subdirectory of the extracted package without deleting it', async () => {
    const pluginDir = await copyClaudePluginWithStub();
    const nestedProject = path.join(pluginDir, 'nested-project');
    const result = runNode(
      [path.join(pluginDir, 'scripts', 'install.mjs'), '--project', nestedProject],
      pluginDir,
    );
    expect(result.status).not.toBe(0);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain(
      'Refusing to install into a subdirectory of the extracted plugin package',
    );
    expect(output).toContain(nestedProject);

    expect(existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(path.join(pluginDir, 'skills', 'agent-commander', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(pluginDir, 'dist', 'server', 'index.mjs'))).toBe(true);
    expect(existsSync(path.join(pluginDir, 'scripts', 'install.mjs'))).toBe(true);
  });

  it('treats case-varied same-directory paths as identical on Windows without deleting the package', async () => {
    if (process.platform !== 'win32') return;
    const tempRoot = await makeTempDir('ac-installer-case-');
    const projectDir = path.join(tempRoot, 'case-project');
    const packageDir = path.join(projectDir, '.claude', 'plugins', 'agent-commander');
    await mkdir(path.dirname(packageDir), { recursive: true });
    await cp(path.join(ROOT_DIR, 'claude-plugin'), packageDir, {
      recursive: true,
      force: true,
    });
    await mkdir(path.join(packageDir, 'dist', 'server'), { recursive: true });
    await writeFile(path.join(packageDir, 'dist', 'server', 'index.mjs'), '// stub server\n', 'utf8');
    const sentinel = path.join(packageDir, 'sentinel-keep.txt');
    await writeFile(sentinel, 'keep', 'utf8');

    const caseVariedProject = path.join(tempRoot, 'CASE-PROJECT');
    const result = runNode(
      [path.join(packageDir, 'scripts', 'install.mjs'), '--project', caseVariedProject],
      tempRoot,
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(sentinel)).toBe(true);
    expect(existsSync(path.join(packageDir, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(path.join(packageDir, 'scripts', 'install.mjs'))).toBe(true);
  });
});
