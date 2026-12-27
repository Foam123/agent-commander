import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginSrcDir = path.join(rootDir, 'plugin');
const distSrcDir = path.join(rootDir, 'dist');
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-commander');

async function main() {
  const serverBundle = path.join(distSrcDir, 'server', 'index.mjs');
  const uiBundle = path.join(distSrcDir, 'ui', 'commander.html');
  const swarmGuardBundle = path.join(distSrcDir, 'hooks', 'swarm-guard.mjs');
  if (!existsSync(serverBundle) || !existsSync(uiBundle) || !existsSync(swarmGuardBundle)) {
    throw new Error('Build outputs missing. Run `npm run build` first.');
  }

  await mkdir(targetDir, { recursive: true });

  // Copy plugin metadata, rules, skills, assets, and mcp_config.json
  await cp(pluginSrcDir, targetDir, { recursive: true, force: true });

  // Cleanly replace target dist/ without touching any persistent plugin data directories
  const targetDistDir = path.join(targetDir, 'dist');
  if (existsSync(targetDistDir)) {
    await rm(targetDistDir, { recursive: true, force: true });
  }
  await cp(distSrcDir, targetDistDir, { recursive: true, force: true });

  console.log(`Installed agent-commander plugin to: ${targetDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
