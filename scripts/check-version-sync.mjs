#!/usr/bin/env node
/**
 * Verifies (and optionally synchronizes) every version location in the repository.
 *
 * Usage:
 *   node scripts/check-version-sync.mjs
 *   node scripts/check-version-sync.mjs --set <semver>
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const JSON_VERSION_FILES = [
  {
    file: 'package.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
    ],
  },
  {
    file: 'package-lock.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
      {
        label: 'packages[""].version',
        get: (doc) => doc.packages?.['']?.version,
        set: (doc, version) => {
          if (!doc.packages || typeof doc.packages !== 'object' || !doc.packages['']) {
            throw new Error('package-lock.json is missing packages[""]');
          }
          doc.packages[''].version = version;
        },
      },
    ],
  },
  {
    file: 'plugin/plugin.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
    ],
  },
  {
    file: 'claude-plugin/.claude-plugin/plugin.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
    ],
  },
  {
    file: 'codex-plugin/.codex-plugin/plugin.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
    ],
  },
  {
    file: 'opencode-plugin/opencode-plugin.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
    ],
  },
  {
    file: 'qoder-plugin/.qoder-plugin/plugin.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
    ],
  },
  {
    file: 'powertools-mod/plugin.json',
    fields: [
      {
        label: 'version',
        get: (doc) => doc.version,
        set: (doc, version) => {
          doc.version = version;
        },
      },
    ],
  },
];

const TEXT_VERSION_FILES = [
  {
    file: 'src/shared/version.ts',
    label: 'fallback version',
    pattern: /(:\s*')([^']+)(';\s*$)/m,
  },
  {
    file: 'scripts/build.mjs',
    label: 'fallback version',
    pattern: /(pkg\.version\s*\?\?\s*')([^']+)(')/,
  },
];

async function readJsonFile(relativePath) {
  const filePath = path.join(rootDir, relativePath);
  const raw = await readFile(filePath, 'utf8');
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${relativePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readExpectedVersion() {
  const pkg = await readJsonFile('package.json');
  if (typeof pkg.version !== 'string' || !pkg.version.trim()) {
    throw new Error('package.json is missing a version string');
  }
  return pkg.version;
}

async function collectVersionChecks(expectedVersion) {
  const results = [];
  for (const definition of JSON_VERSION_FILES) {
    const doc = await readJsonFile(definition.file);
    for (const field of definition.fields) {
      const actual = field.get(doc);
      results.push({
        file: definition.file,
        label: field.label,
        actual,
        ok: actual === expectedVersion,
      });
    }
  }
  for (const definition of TEXT_VERSION_FILES) {
    const raw = await readFile(path.join(rootDir, definition.file), 'utf8');
    const match = definition.pattern.exec(raw);
    const actual = match?.[2];
    results.push({
      file: definition.file,
      label: definition.label,
      actual,
      ok: actual === expectedVersion,
    });
  }
  return results;
}

async function setVersion(nextVersion) {
  if (!SEMVER_RE.test(nextVersion)) {
    throw new Error(`Invalid semver version: ${nextVersion}`);
  }
  const pendingWrites = [];

  for (const definition of JSON_VERSION_FILES) {
    const filePath = path.join(rootDir, definition.file);
    const raw = await readFile(filePath, 'utf8');
    let doc;
    try {
      doc = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(
        `${definition.file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const field of definition.fields) {
      field.set(doc, nextVersion);
    }
    pendingWrites.push({ filePath, content: `${JSON.stringify(doc, null, 2)}\n` });
  }

  for (const definition of TEXT_VERSION_FILES) {
    const filePath = path.join(rootDir, definition.file);
    const raw = await readFile(filePath, 'utf8');
    if (!definition.pattern.test(raw)) {
      throw new Error(`Could not locate the version fallback string in ${definition.file}`);
    }
    const updated = raw.replace(
      definition.pattern,
      (_match, prefix, _oldVersion, suffix) => `${prefix}${nextVersion}${suffix}`,
    );
    pendingWrites.push({ filePath, content: updated });
  }

  for (const write of pendingWrites) {
    await writeFile(write.filePath, write.content, 'utf8');
  }

  const results = await collectVersionChecks(nextVersion);
  const mismatches = results.filter((result) => !result.ok);
  if (mismatches.length > 0) {
    throw new Error(
      `Version synchronization failed: ${mismatches
        .map((result) => `${result.file} (${result.label})=${String(result.actual)}`)
        .join(', ')}`,
    );
  }
  console.log(
    `[check-version] Synchronized ${results.length} version fields across ${
      JSON_VERSION_FILES.length + TEXT_VERSION_FILES.length
    } files to ${nextVersion}.`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  let nextVersion;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/check-version-sync.mjs [--set <semver>]');
      return;
    }
    if (arg === '--set' || arg?.startsWith('--set=')) {
      nextVersion = arg === '--set' ? args[++index] : arg.slice('--set='.length);
      if (!nextVersion) {
        throw new Error('--set expects a semver version');
      }
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (nextVersion !== undefined) {
    await setVersion(nextVersion);
    return;
  }

  const expectedVersion = await readExpectedVersion();
  const results = await collectVersionChecks(expectedVersion);
  const mismatches = results.filter((result) => !result.ok);
  if (mismatches.length > 0) {
    console.error(
      `[check-version] Version drift detected (expected ${expectedVersion} from package.json):`,
    );
    for (const mismatch of mismatches) {
      console.error(
        `  - ${mismatch.file} (${mismatch.label}): ${String(mismatch.actual ?? '<missing>')} != ${expectedVersion}`,
      );
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `[check-version] OK: ${results.length} version fields across ${
      JSON_VERSION_FILES.length + TEXT_VERSION_FILES.length
    } files match ${expectedVersion}.`,
  );
}

main().catch((error) => {
  console.error(`[check-version] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
