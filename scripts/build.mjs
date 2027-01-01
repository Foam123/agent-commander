import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const serverOut = path.join(distDir, 'server', 'index.mjs');
const uiOut = path.join(distDir, 'ui', 'commander.html');
const powertoolsAdapterOut = path.join(distDir, 'powertools-mod-bundle', 'adapter.mjs');
const swarmGuardOut = path.join(distDir, 'hooks', 'swarm-guard.mjs');

async function main() {
  if (existsSync(distDir)) {
    await rm(distDir, { recursive: true, force: true });
  }
  const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'));
  const define = { __APP_VERSION__: JSON.stringify(String(pkg.version ?? '0.13.0')) };
  await mkdir(path.dirname(serverOut), { recursive: true });
  await mkdir(path.dirname(uiOut), { recursive: true });
  await mkdir(path.dirname(powertoolsAdapterOut), { recursive: true });
  await mkdir(path.dirname(swarmGuardOut), { recursive: true });

  // 1. Bundle Node MCP server
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'server', 'index.ts')],
    outfile: serverOut,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: false,
    define,
    sourcemap: false,
    logLevel: 'info',
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });

  // 2. Bundle browser MCP App UI into single self-contained HTML
  const uiBundle = await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'ui', 'main.ts')],
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'esm',
    minify: true,
    define,
    write: false,
    logLevel: 'info',
  });

  const bundledJsRaw = uiBundle.outputFiles[0]?.text ?? '';
  const safeJs = bundledJsRaw.replace(/<\/script>/gi, '<\\/script>');
  const cssRaw = await readFile(path.join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
  const { code: cssText } = await esbuild.transform(cssRaw, { loader: 'css', minify: true });
  const htmlTemplate = await readFile(path.join(rootDir, 'src', 'ui', 'index.html'), 'utf8');

  const finalHtml = htmlTemplate
    .replace('/*__INLINE_CSS__*/', () => cssText)
    .replace('/*__INLINE_JS__*/', () => safeJs);

  const bytes = Buffer.byteLength(finalHtml, 'utf8');
  if (bytes >= 10 * 1024 * 1024) {
    throw new Error(`Bundled UI HTML exceeds 10 MiB limit (${bytes} bytes)`);
  }
  if (/<script[^>]+src=/i.test(finalHtml) || /<link[^>]+stylesheet/i.test(finalHtml)) {
    throw new Error('Bundled UI HTML contains external script or stylesheet references!');
  }

  await writeFile(uiOut, finalHtml, 'utf8');
  console.log(`Built server bundle: ${serverOut}`);
  console.log(`Built single-file UI: ${uiOut} (${(bytes / 1024).toFixed(1)} KiB)`);

  // 3. Bundle standalone Node entrypoint for Agy Powertools Companion Mod
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'powertools-mod', 'adapter-entry.ts')],
    outfile: powertoolsAdapterOut,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: false,
    define,
    sourcemap: false,
    logLevel: 'info',
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });
  console.log(`Built Powertools companion adapter: ${powertoolsAdapterOut}`);

  // 4. Bundle Antigravity PreToolUse swarm-guard hook
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'hooks', 'swarm-guard.ts')],
    outfile: swarmGuardOut,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: false,
    define,
    sourcemap: false,
    logLevel: 'info',
  });
  console.log(`Built Antigravity swarm-guard hook: ${swarmGuardOut}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
