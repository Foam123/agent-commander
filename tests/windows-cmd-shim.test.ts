import { spawn } from 'node:child_process';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliAdapter } from '../src/server/adapters/cli-adapter.js';
import {
  detectCommand,
  parseWindowsCmdShimContent,
  prepareSpawnInvocation,
  resolveNpmCmdShim,
  resolveSpawnSpec,
  resolveWindowsCmdShim,
  type WindowsCmdShimParseOptions,
} from '../src/server/config/presets.js';

const DSH_CMD_DIR = String.raw`C:\Users\tester\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin`;
const DSH_EXE_PATH = String.raw`C:\Users\tester\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe`;
const DSH_CLI_JS = String.raw`C:\Users\tester\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js`;
const DSH_CMD_CONTENT =
  [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "ELECTRON_RUN_AS_NODE=1"',
    String.raw`"%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*`,
    'exit /b %errorlevel%',
  ].join('\r\n') + '\r\n';

const NPM_SHIM_CONTENT =
  [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\my-cli\\bin.js" %*',
  ].join('\r\n') + '\r\n';

const tempRoots: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  process.env[key] = value;
}

function createStubFs(files: string[]): {
  existsSync: (filePath: string) => boolean;
  isFile: (filePath: string) => boolean;
  probed: string[];
} {
  const fileSet = new Set(files.map((filePath) => filePath.toLowerCase()));
  const probed: string[] = [];
  return {
    existsSync: (filePath: string) => {
      probed.push(filePath);
      return fileSet.has(filePath.toLowerCase());
    },
    isFile: (filePath: string) => fileSet.has(filePath.toLowerCase()),
    probed,
  };
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
});

describe('parseWindowsCmdShimContent', () => {
  it('unwraps the DeepSeek Harness Desktop Electron dsh.cmd wrapper', () => {
    const fsStub = createStubFs([DSH_EXE_PATH]);
    const parsed = parseWindowsCmdShimContent(DSH_CMD_CONTENT, DSH_CMD_DIR, {
      existsSync: fsStub.existsSync,
      isFile: fsStub.isFile,
    });

    expect(parsed).toEqual({
      kind: 'executable',
      executable: DSH_EXE_PATH,
      prefixArgs: ['--expose-internals', DSH_CLI_JS],
      suffixArgs: [],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    });
    // app.asar is a file on disk, so the cli.js argument beneath it must not be existence-checked.
    expect(fsStub.probed.some((p) => p.toLowerCase().includes('app.asar'))).toBe(false);
  });

  it('collects static set env vars and skips internal or unresolved batch variables', () => {
    const cmdDir = String.raw`C:\Apps\bin`;
    const exePath = String.raw`C:\Apps\Tool.exe`;
    const content =
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set ELECTRON_RUN_AS_NODE=1',
        'set VSCODE_DEV=',
        'set "QUOTED_EQ=a=b=c"',
        'set UNQUOTED_EQ=x=y',
        'set "DP0_VAL=%~dp0"',
        'set dp0=%~dp0',
        'set "_prog=node"',
        'set PATHEXT=%PATHEXT:;.JS;=;%',
        'set "UNRESOLVED=%SOME_VAR%"',
        'set PATH_WITH_VAR=%dp0%;%PATH%',
        'set /a COUNT=1+1',
        'set /p ANSWER=Prompt:',
        'set "EMPTY_QUOTED="',
        'call "%~dp0\\..\\Tool.exe" %*',
        'set "AFTER_INVOCATION=1"',
      ].join('\r\n') + '\r\n';

    const parsed = parseWindowsCmdShimContent(content, cmdDir, createStubFs([exePath]));

    expect(parsed?.kind).toBe('executable');
    expect(parsed?.executable).toBe(exePath);
    expect(parsed?.env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      VSCODE_DEV: '',
      QUOTED_EQ: 'a=b=c',
      UNQUOTED_EQ: 'x=y',
      DP0_VAL: 'C:\\Apps\\bin\\',
      EMPTY_QUOTED: '',
    });
  });

  it('supports @/call/endlocal prefixes and preserves prefix and suffix args around %*', () => {
    const cmdDir = String.raw`C:\Program Files\My Tool\bin`;
    const exePath = String.raw`C:\Program Files\My Tool\Tool.exe`;
    const content =
      [
        '@echo off',
        'setlocal EnableDelayedExpansion',
        '@set "A=1"',
        'endlocal & set B=2 & @call "%~dp0\\..\\Tool.exe" "--cfg=%~dp0\\config.ini" "%~dp0..\\shared\\data.json" %* --after "%~dp0\\tail.txt"',
      ].join('\r\n') + '\r\n';

    const parsed = parseWindowsCmdShimContent(content, cmdDir, createStubFs([exePath]));

    expect(parsed).toEqual({
      kind: 'executable',
      executable: exePath,
      prefixArgs: [
        '--cfg=C:\\Program Files\\My Tool\\bin\\config.ini',
        'C:\\Program Files\\My Tool\\shared\\data.json',
      ],
      suffixArgs: ['--after', 'C:\\Program Files\\My Tool\\bin\\tail.txt'],
      env: { A: '1', B: '2' },
    });
  });

  it('rejects unquoted redirection on invocation lines while allowing quoted redirection characters', () => {
    const cmdDir = String.raw`C:\Apps\bin`;
    const exePath = String.raw`C:\Apps\bin\Tool.exe`;
    const stub = createStubFs([exePath]);
    const parse = (content: string) => parseWindowsCmdShimContent(content, cmdDir, stub);

    for (const invocation of [
      String.raw`"%~dp0\Tool.exe" %* 2>NUL`,
      String.raw`"%~dp0\Tool.exe" %* 2>&1`,
      String.raw`"%~dp0\Tool.exe" <NUL %*`,
      String.raw`"%~dp0\Tool.exe" %* > out.log`,
    ]) {
      expect(parse(`@echo off\r\n${invocation}\r\n`), invocation).toBeUndefined();
    }

    const quoted = parse('@echo off\r\n"%~dp0\\Tool.exe" "--expr=a>b" --cmp="x<y" %*\r\n');
    expect(quoted).toEqual({
      kind: 'executable',
      executable: exePath,
      prefixArgs: ['--expr=a>b', '--cmp=x<y'],
      suffixArgs: [],
    });
  });

  it('keeps standard npm shims parseable when 2>NUL appears in an earlier segment', () => {
    const cmdDir = String.raw`C:\npm\bin`;
    const entry = String.raw`C:\npm\bin\node_modules\my-cli\bin.js`;
    const parsed = parseWindowsCmdShimContent(NPM_SHIM_CONTENT, cmdDir, createStubFs([entry]));
    expect(parsed).toEqual({
      kind: 'node-script',
      executable: process.execPath,
      prefixArgs: [entry],
      suffixArgs: [],
      scriptPath: entry,
    });
  });

  it('tokenizes mid-token quoted segments without splitting on spaces inside quotes', () => {
    const cmdDir = String.raw`C:\Program Files\My Tool\bin`;
    const exePath = String.raw`C:\Program Files\My Tool\Tool.exe`;
    const content =
      [
        '@echo off',
        String.raw`"%~dp0\..\Tool.exe" --config="%~dp0\my dir\cfg.json" --label=pre"mid dle"post %*`,
      ].join('\r\n') + '\r\n';

    const parsed = parseWindowsCmdShimContent(content, cmdDir, createStubFs([exePath]));
    expect(parsed).toEqual({
      kind: 'executable',
      executable: exePath,
      prefixArgs: [
        String.raw`--config=C:\Program Files\My Tool\bin\my dir\cfg.json`,
        '--label=premid dlepost',
      ],
      suffixArgs: [],
    });

    expect(
      parseWindowsCmdShimContent(
        '@echo off\r\n"%~dp0\\..\\Tool.exe" --config="unterminated %*\r\n',
        cmdDir,
        createStubFs([exePath]),
      ),
    ).toBeUndefined();
  });

  it('skips set commands inside parenthesized conditional blocks while collecting top-level set', () => {
    const cmdDir = String.raw`C:\Apps\bin`;
    const exePath = String.raw`C:\Apps\bin\Tool.exe`;
    const content =
      [
        '@echo off',
        'set "TOP_LEVEL_BEFORE=1"',
        'set "QUOTED_PAREN=(test)"',
        'IF EXIST "%~dp0\\Tool.exe" (',
        '  set "CONDITIONAL_THEN=1"',
        '  set "CONDITIONAL_THEN_TWO=2"',
        ') ELSE (',
        '  set "CONDITIONAL_ELSE=1"',
        ')',
        'IF EXIST x (echo hi & set "CONDITIONAL_INLINE=1")',
        'set "TOP_LEVEL_AFTER=2"',
        '"%~dp0\\Tool.exe" %*',
      ].join('\r\n') + '\r\n';

    const parsed = parseWindowsCmdShimContent(content, cmdDir, createStubFs([exePath]));

    expect(parsed?.kind).toBe('executable');
    expect(parsed?.env).toEqual({
      TOP_LEVEL_BEFORE: '1',
      QUOTED_PAREN: '(test)',
      TOP_LEVEL_AFTER: '2',
    });
  });

  it('expands %~dp0\\..., %~dp0..\\..., and %dp0%\\... without losing drive or base dirs', () => {
    const cmdDir = String.raw`C:\Program Files\My Tool\bin`;
    const exePath = String.raw`C:\Program Files\My Tool\Tool.exe`;
    const stub = createStubFs([exePath]);

    for (const invocation of [
      String.raw`"%~dp0..\Tool.exe" %*`,
      String.raw`"%~dp0\..\Tool.exe" %*`,
      String.raw`"%dp0%\..\Tool.exe" %*`,
      String.raw`"%~DP0\..\Tool.exe" %*`,
    ]) {
      const parsed = parseWindowsCmdShimContent(
        `@echo off\r\n${invocation}\r\n`,
        cmdDir,
        stub,
      );
      expect(parsed?.executable, invocation).toBe(exePath);
      expect(parsed?.prefixArgs, invocation).toEqual([]);
      expect(parsed?.suffixArgs, invocation).toEqual([]);
    }
  });

  it('rejects unresolved batch variables and non-existent or non-regular targets', () => {
    const cmdDir = String.raw`C:\Apps\bin`;
    const exePath = String.raw`C:\Apps\Tool.exe`;
    const stub = createStubFs([exePath]);
    const parse = (content: string, options: WindowsCmdShimParseOptions = stub) =>
      parseWindowsCmdShimContent(content, cmdDir, options);

    expect(parse('@echo off\r\n"%~dp0\\..\\Tool.exe" "%UNRESOLVED%" %*\r\n')).toBeUndefined();
    expect(parse('@echo off\r\n"%TOOL_DIR%\\Tool.exe" %*\r\n')).toBeUndefined();
    expect(parse('@echo off\r\n"%~dp0\\..\\Tool.exe" %* --tail=%TAIL%\r\n')).toBeUndefined();
    expect(parse('@echo off\r\n"%~dp0\\..\\Tool.exe" --no-splat\r\n')).toBeUndefined();
    expect(parse('@echo off\r\n"%~dp0\\..\\Missing.exe" %*\r\n')).toBeUndefined();
    expect(parse('@echo off\r\n"%~dp0\\..\\Tool.cmd" %*\r\n')).toBeUndefined();
    expect(
      parse('@echo off\r\n"%~dp0\\..\\Tool.exe" %*\r\n', {
        existsSync: () => true,
        isFile: () => false,
      }),
    ).toBeUndefined();
  });

  it('preserves explicitly-pathed bundled node.exe and maps only bare node shims to process.execPath', () => {
    const cmdDir = String.raw`C:\Bundled\bin`;
    const bundledNode = String.raw`C:\Bundled\bin\runtime\node.exe`;
    const cliJs = String.raw`C:\Bundled\bin\cli.js`;
    const stub = createStubFs([bundledNode, cliJs]);

    const pathed = parseWindowsCmdShimContent(
      '@echo off\r\n"%~dp0\\runtime\\node.exe" "%~dp0\\cli.js" %*\r\n',
      cmdDir,
      stub,
    );
    expect(pathed).toEqual({
      kind: 'executable',
      executable: bundledNode,
      prefixArgs: [cliJs],
      suffixArgs: [],
    });

    for (const exeToken of ['node', 'node.exe', '"%_prog%"']) {
      const parsed = parseWindowsCmdShimContent(
        `@echo off\r\n${exeToken} "%~dp0\\cli.js" %*\r\n`,
        cmdDir,
        stub,
      );
      expect(parsed, exeToken).toEqual({
        kind: 'node-script',
        executable: process.execPath,
        prefixArgs: [cliJs],
        suffixArgs: [],
        scriptPath: cliJs,
      });
    }
  });
});

describe('resolveWindowsCmdShim and resolveNpmCmdShim', () => {
  it('resolves the exact DeepSeek wrapper from a real uppercase .CMD with app.asar as a file', async () => {
    const root = tempDir('ac-dsh-resolve-');
    const appDir = path.join(root, 'Programs', 'DeepSeek Harness');
    const binDir = path.join(appDir, 'resources', 'runtime', 'cli', 'bin');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(path.join(appDir, 'resources'), { recursive: true });
    const exePath = path.join(appDir, 'DeepSeek Harness.exe');
    writeFileSync(exePath, 'MZ fake electron', 'utf8');
    // app.asar is a regular file, so cli.js beneath it cannot be stat'ed as a file.
    writeFileSync(path.join(appDir, 'resources', 'app.asar'), 'asar archive placeholder', 'utf8');
    const cmdPath = path.join(binDir, 'dsh.CMD');
    writeFileSync(cmdPath, DSH_CMD_CONTENT, 'utf8');

    const parsed = await resolveWindowsCmdShim(cmdPath);
    const expectedCliJs = path.join(
      appDir,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js',
    );

    expect(parsed).toEqual({
      kind: 'executable',
      executable: exePath,
      prefixArgs: ['--expose-internals', expectedCliJs],
      suffixArgs: [],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    });
    expect(await resolveNpmCmdShim(cmdPath)).toBeUndefined();
  });

  it('supports .cmd, .bat, and case-insensitive extensions', async () => {
    const dir = tempDir('ac-shim-ext-');
    const exePath = path.join(dir, 'tool.exe');
    writeFileSync(exePath, 'MZ', 'utf8');
    const content = '@echo off\r\n"%~dp0\\tool.exe" %*\r\n';

    for (const name of ['tool.cmd', 'tool.CMD', 'tool.bat', 'tool.BAT']) {
      const shimPath = path.join(dir, name);
      writeFileSync(shimPath, content, 'utf8');
      const parsed = await resolveWindowsCmdShim(shimPath);
      expect(parsed?.kind, name).toBe('executable');
      expect(parsed?.executable, name).toBe(exePath);
    }

    const notShim = path.join(dir, 'tool.txt');
    writeFileSync(notShim, content, 'utf8');
    expect(await resolveWindowsCmdShim(notShim)).toBeUndefined();
  });

  it('keeps standard npm .cmd shim resolution working', async () => {
    const dir = tempDir('ac-npm-shim-');
    const entry = path.join(dir, 'node_modules', 'my-cli', 'bin.js');
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, 'console.log("ok");\n', 'utf8');
    const cmdPath = path.join(dir, 'mycli.cmd');
    writeFileSync(cmdPath, NPM_SHIM_CONTENT, 'utf8');

    expect(await resolveNpmCmdShim(cmdPath)).toBe(entry);
    expect(await resolveWindowsCmdShim(cmdPath)).toEqual({
      kind: 'node-script',
      executable: process.execPath,
      prefixArgs: [entry],
      suffixArgs: [],
      scriptPath: entry,
    });
  });

  it('unwraps node / node.exe JS shims and preserves node flags, env, and suffix args', async () => {
    const dir = tempDir('ac-node-shim-');
    const mjs = path.join(dir, 'cli.mjs');
    writeFileSync(mjs, 'console.log("mjs");\n', 'utf8');
    const cjs = path.join(dir, 'cli.cjs');
    writeFileSync(cjs, 'console.log("cjs");\n', 'utf8');

    const nodeMjs = path.join(dir, 'tool-mjs.cmd');
    writeFileSync(
      nodeMjs,
      ['@echo off', 'set "NODE_ENV=test"', 'node "%~dp0\\cli.mjs" %* --suffix'].join('\r\n') +
        '\r\n',
      'utf8',
    );
    expect(await resolveNpmCmdShim(nodeMjs)).toBe(mjs);
    expect(await resolveWindowsCmdShim(nodeMjs)).toEqual({
      kind: 'node-script',
      executable: process.execPath,
      prefixArgs: [mjs],
      suffixArgs: ['--suffix'],
      env: { NODE_ENV: 'test' },
      scriptPath: mjs,
    });

    const nodeExeCjs = path.join(dir, 'tool-cjs.BAT');
    writeFileSync(
      nodeExeCjs,
      ['@echo off', 'node.exe --no-warnings "%dp0%\\cli.cjs" %*'].join('\r\n') + '\r\n',
      'utf8',
    );
    expect(await resolveNpmCmdShim(nodeExeCjs)).toBe(cjs);
    expect(await resolveWindowsCmdShim(nodeExeCjs)).toEqual({
      kind: 'node-script',
      executable: process.execPath,
      prefixArgs: ['--no-warnings', cjs],
      suffixArgs: [],
      scriptPath: cjs,
    });
  });

  it('rejects node shims whose JS entry does not exist on disk', async () => {
    const dir = tempDir('ac-node-missing-');
    const cmdPath = path.join(dir, 'missing.cmd');
    writeFileSync(cmdPath, '@echo off\r\nnode "%~dp0\\missing.mjs" %*\r\n', 'utf8');

    expect(await resolveWindowsCmdShim(cmdPath)).toBeUndefined();
    expect(await resolveNpmCmdShim(cmdPath)).toBeUndefined();
  });

  it('honors injected nodeExecutable in parser options', () => {
    const cmdDir = String.raw`C:\Tools\bin`;
    const script = String.raw`C:\Tools\bin\cli.mjs`;
    const stub = createStubFs([script]);
    const parsed = parseWindowsCmdShimContent(
      '@echo off\r\nnode "%~dp0\\cli.mjs" %*\r\n',
      cmdDir,
      { ...stub, nodeExecutable: String.raw`C:\CustomNode\node.exe` },
    );

    expect(parsed?.executable).toBe(String.raw`C:\CustomNode\node.exe`);
  });
});

describe('prepareSpawnInvocation', () => {
  it('merges env with process.env < spec.env < caller env precedence', () => {
    setEnv('AC_SPEC_ENV_TEST', 'from-process');
    setEnv('AC_CALLER_ENV_TEST', 'from-process');

    const prepared = prepareSpawnInvocation(
      {
        executable: 'fake-tool',
        args: ['--flag'],
        env: { AC_SPEC_ENV_TEST: 'from-spec', AC_SPEC_ONLY: 'spec' },
      },
      { env: { AC_SPEC_ENV_TEST: 'from-caller', AC_CALLER_ENV_TEST: 'from-caller' } },
    );

    expect(prepared.executable).toBe('fake-tool');
    expect(prepared.args).toEqual(['--flag']);
    expect(prepared.shell).toBe(false);
    expect(prepared.windowsVerbatimArguments).toBeUndefined();
    expect(prepared.env.AC_SPEC_ENV_TEST).toBe('from-caller');
    expect(prepared.env.AC_CALLER_ENV_TEST).toBe('from-caller');
    expect(prepared.env.AC_SPEC_ONLY).toBe('spec');
    expect(prepared.env.PATH).toBe(process.env.PATH);
  });

  it('merges env case-insensitively on win32 without duplicate differently-cased keys', () => {
    setEnv('AC_WIN_CASE_TEST', 'from-process');
    setEnv('AC_WIN_CASE_SPEC', 'from-process');

    const prepared = prepareSpawnInvocation(
      {
        executable: 'fake-tool',
        args: [],
        env: { ac_win_case_test: 'from-spec', Ac_Win_Case_Spec: 'from-spec' },
      },
      {
        platform: 'win32',
        env: { AC_WIN_CASE_TEST: 'from-caller' },
      },
    );

    const keysFor = (name: string) =>
      Object.keys(prepared.env).filter((key) => key.toLowerCase() === name);
    expect(keysFor('ac_win_case_test')).toEqual(['AC_WIN_CASE_TEST']);
    expect(keysFor('ac_win_case_spec')).toEqual(['Ac_Win_Case_Spec']);
    expect(prepared.env.AC_WIN_CASE_TEST).toBe('from-caller');
    expect(prepared.env.Ac_Win_Case_Spec).toBe('from-spec');
  });

  it('does not use the Windows .cmd fallback on non-Windows platforms', () => {
    const prepared = prepareSpawnInvocation(
      { executable: String.raw`C:\Tools\x.cmd`, args: ['a b'] },
      { platform: 'linux', env: {} },
    );
    expect(prepared.executable).toBe(String.raw`C:\Tools\x.cmd`);
    expect(prepared.args).toEqual(['a b']);
    expect(prepared.shell).toBe(false);
    expect(prepared.windowsVerbatimArguments).toBeUndefined();
  });

  it('wraps un-unwrappable .cmd/.bat through ComSpec with verbatim arguments', () => {
    const prepared = prepareSpawnInvocation(
      {
        executable: String.raw`C:\Program Files\My Tool\tool.cmd`,
        args: ['hello world', 'plain', 'a&b', '', 'tail\\'],
        env: { SPEC_MARK: '1' },
      },
      {
        platform: 'win32',
        comSpec: String.raw`C:\Windows\System32\cmd.exe`,
        env: { CALLER_MARK: '2' },
      },
    );

    expect(prepared.executable).toBe(String.raw`C:\Windows\System32\cmd.exe`);
    expect(prepared.shell).toBe(false);
    expect(prepared.windowsVerbatimArguments).toBe(true);
    expect(prepared.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(prepared.args[3]).toBe(
      String.raw`""C:\Program Files\My Tool\tool.cmd" ^^^"hello world^^^" ^^^"plain^^^" ^^^"a^^^&b^^^" ^^^"^^^" ^^^"tail\\^^^""`,
    );
    expect(prepared.env.SPEC_MARK).toBe('1');
    expect(prepared.env.CALLER_MARK).toBe('2');
  });

  it('rejects raw CR/LF/NUL characters on the .cmd fallback path', () => {
    for (const badArg of ['line1\r\nline2', 'line1\nline2', 'line1\rline2', 'nul\0byte']) {
      expect(() =>
        prepareSpawnInvocation(
          { executable: String.raw`C:\Tools\tool.cmd`, args: ['ok', badArg] },
          { platform: 'win32', comSpec: 'cmd.exe', env: {} },
        ),
      ).toThrow(/CR\/LF\/NUL/);
    }
    expect(() =>
      prepareSpawnInvocation(
        { executable: 'C:\\Tools\\bad\n.cmd', args: [] },
        { platform: 'win32', comSpec: 'cmd.exe', env: {} },
      ),
    ).toThrow(/CR\/LF\/NUL/);
  });
});

describe.skipIf(process.platform !== 'win32')('Windows .cmd integration', () => {
  it('detects and resolves the DeepSeek Harness Desktop shim on PATH', async () => {
    const root = tempDir('ac-dsh-path-');
    const appDir = path.join(root, 'Programs', 'DeepSeek Harness');
    const binDir = path.join(appDir, 'resources', 'runtime', 'cli', 'bin');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(path.join(appDir, 'resources'), { recursive: true });
    const exePath = path.join(appDir, 'DeepSeek Harness.exe');
    writeFileSync(exePath, 'MZ fake electron', 'utf8');
    writeFileSync(path.join(appDir, 'resources', 'app.asar'), 'asar archive', 'utf8');
    const cmdPath = path.join(binDir, 'dsh.CMD');
    writeFileSync(cmdPath, DSH_CMD_CONTENT, 'utf8');

    setEnv('PATH', binDir);
    setEnv('PATHEXT', '.CMD;.EXE;.BAT;.COM');

    expect(await detectCommand('dsh')).toEqual({
      installed: true,
      resolvedExecutable: exePath,
    });

    const expectedCliJs = path.join(
      appDir,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js',
    );
    expect(await resolveSpawnSpec('dsh', ['--profile', 'acp'])).toEqual({
      executable: exePath,
      args: ['--expose-internals', expectedCliJs, '--profile', 'acp'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      resolvedFrom: cmdPath,
    });
  });

  it('detects and resolves standard npm .cmd shims on PATH', async () => {
    const dir = tempDir('ac-npm-path-');
    const entry = path.join(dir, 'node_modules', 'my-cli', 'bin.js');
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, 'console.log("ok");\n', 'utf8');
    const cmdPath = path.join(dir, 'mycli.CMD');
    writeFileSync(cmdPath, NPM_SHIM_CONTENT, 'utf8');

    setEnv('PATH', dir);
    setEnv('PATHEXT', '.CMD;.EXE;.BAT;.COM');

    expect(await detectCommand('mycli')).toEqual({
      installed: true,
      resolvedExecutable: entry,
    });
    expect(await resolveSpawnSpec('mycli', ['--acp'])).toEqual({
      executable: process.execPath,
      args: [entry, '--acp'],
      resolvedFrom: cmdPath,
    });
  });

  it('runs an Electron-style .cmd through CliAdapter with shim env and without EINVAL', async () => {
    const root = tempDir('ac-dsh-e2e-');
    const appDir = path.join(root, 'Programs', 'DeepSeek Harness');
    const binDir = path.join(appDir, 'resources', 'runtime', 'cli', 'bin');
    const scriptDir = path.join(
      appDir,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
    );
    mkdirSync(binDir, { recursive: true });
    mkdirSync(scriptDir, { recursive: true });
    const exePath = path.join(appDir, 'DeepSeek Harness.exe');
    try {
      linkSync(process.execPath, exePath);
    } catch {
      copyFileSync(process.execPath, exePath);
    }
    const scriptPath = path.join(scriptDir, 'cli.js');
    writeFileSync(
      scriptPath,
      [
        'const payload = {',
        '  argv: process.argv.slice(2),',
        '  execArgv: process.execArgv,',
        '  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,',
        '  agentEnv: process.env.AC_AGENT_ENV ?? null,',
        '  shimOverride: process.env.AC_SHIM_OVERRIDE ?? null,',
        '};',
        'process.stdout.write(JSON.stringify(payload) + "\\n");',
      ].join('\n'),
      'utf8',
    );
    const cmdPath = path.join(binDir, 'dsh.CMD');
    const wrapper =
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set "ELECTRON_RUN_AS_NODE=1"',
        'set "AC_SHIM_OVERRIDE=from-shim"',
        String.raw`"%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*`,
        'exit /b %errorlevel%',
      ].join('\r\n') + '\r\n';
    writeFileSync(cmdPath, wrapper, 'utf8');

    setEnv('PATH', binDir);
    setEnv('PATHEXT', '.CMD;.EXE;.BAT;.COM');

    const adapter = new CliAdapter({
      id: 'dsh-win-shim-test',
      name: 'DSH Windows Shim Test',
      protocol: 'cli',
      command: 'dsh',
      args: [],
      enabled: true,
      env: { AC_AGENT_ENV: 'from-config', AC_SHIM_OVERRIDE: 'from-config' },
      cliOptions: {
        promptVia: 'arg',
        argsTemplate: ['--turn', '{{prompt}}'],
        outputFormat: 'text',
      },
    });
    try {
      const res = await adapter.runTurn(
        { cwd: root, prompt: 'hello world' },
        { onPermissionRequest: async () => 'allow' },
      );
      const payload = JSON.parse(res.outputText.trim()) as {
        argv: string[];
        execArgv: string[];
        electronRunAsNode: string | null;
        agentEnv: string | null;
        shimOverride: string | null;
      };
      expect(payload.argv).toEqual(['--turn', 'hello world']);
      expect(payload.execArgv).toContain('--expose-internals');
      expect(payload.electronRunAsNode).toBe('1');
      expect(payload.agentEnv).toBe('from-config');
      expect(payload.shimOverride).toBe('from-config');
    } finally {
      await adapter.dispose();
    }
  });

  it('executes an un-unwrappable .cmd with spaces in path and args via the fallback without EINVAL', async () => {
    const dir = tempDir('ac cmd fallback ');
    const scriptPath = path.join(dir, 'echo-args.cjs');
    writeFileSync(
      scriptPath,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), mark: process.env.AC_FALLBACK_MARK ?? null }) + "\\n");\n',
      'utf8',
    );
    const cmdPath = path.join(dir, 'my tool.cmd');
    const cmdContent =
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set "SCRIPT=%~dp0\\echo-args.cjs"',
        '"%AC_NODE_EXE%" "%SCRIPT%" %*',
      ].join('\r\n') + '\r\n';
    writeFileSync(cmdPath, cmdContent, 'utf8');

    expect(await resolveWindowsCmdShim(cmdPath)).toBeUndefined();
    const args = ['hello world', 'a&b', 'with space\\', 'plain'];
    const spec = await resolveSpawnSpec(cmdPath, args);
    expect(spec).toEqual({ executable: cmdPath, args });

    const prepared = prepareSpawnInvocation(
      { ...spec, env: { AC_FALLBACK_MARK: 'from-spec', AC_NODE_EXE: process.execPath } },
      { env: { AC_FALLBACK_MARK: 'from-caller' } },
    );
    expect(prepared.shell).toBe(false);
    expect(prepared.windowsVerbatimArguments).toBe(true);

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(prepared.executable, prepared.args, {
          cwd: dir,
          shell: prepared.shell,
          windowsHide: true,
          ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          env: prepared.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      },
    );

    expect(result.code, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout.trim()) as { argv: string[]; mark: string | null };
    expect(payload.argv).toEqual(args);
    expect(payload.mark).toBe('from-caller');
  });

  it('escapes quotes and cmd.exe metacharacters on the fallback without argument injection', async () => {
    const dir = tempDir('ac cmd injection ');
    const scriptPath = path.join(dir, 'echo-args.cjs');
    writeFileSync(
      scriptPath,
      'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n',
      'utf8',
    );
    const cmdPath = path.join(dir, 'my tool.cmd');
    const cmdContent =
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set "SCRIPT=%~dp0\\echo-args.cjs"',
        '"%AC_NODE_EXE%" "%SCRIPT%" %*',
      ].join('\r\n') + '\r\n';
    writeFileSync(cmdPath, cmdContent, 'utf8');

    const args = ['say "hi" & echo INJECTED', 'a&b', 'hello world', 'with space\\', '', 'plain'];
    const spec = await resolveSpawnSpec(cmdPath, args);
    expect(spec).toEqual({ executable: cmdPath, args });
    const prepared = prepareSpawnInvocation(
      { ...spec, env: { AC_NODE_EXE: process.execPath } },
      { env: {} },
    );
    expect(prepared.shell).toBe(false);
    expect(prepared.windowsVerbatimArguments).toBe(true);

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(prepared.executable, prepared.args, {
          cwd: dir,
          shell: prepared.shell,
          windowsHide: true,
          ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          env: prepared.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      },
    );

    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toBe('INJECTED');
    expect(JSON.parse(lines[0]!)).toEqual(args);
    expect(result.stderr).toBe('');
  });

  it('passes percent variables, pipes, and parentheses literally through the .cmd fallback', async () => {
    const dir = tempDir('ac cmd metachar ');
    const scriptPath = path.join(dir, 'echo-args.cjs');
    writeFileSync(
      scriptPath,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), os: process.env.OS ?? null }) + "\\n");\n',
      'utf8',
    );
    const cmdPath = path.join(dir, 'my tool.cmd');
    const cmdContent =
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set "SCRIPT=%~dp0\\echo-args.cjs"',
        '"%AC_NODE_EXE%" "%SCRIPT%" %*',
      ].join('\r\n') + '\r\n';
    writeFileSync(cmdPath, cmdContent, 'utf8');

    expect(await resolveWindowsCmdShim(cmdPath)).toBeUndefined();
    const args = ['%OS%', '100%', 'a|b', '(test)'];
    const spec = await resolveSpawnSpec(cmdPath, args);
    expect(spec).toEqual({ executable: cmdPath, args });

    const prepared = prepareSpawnInvocation(
      { ...spec, env: { AC_NODE_EXE: process.execPath } },
      { env: {} },
    );
    expect(prepared.shell).toBe(false);
    expect(prepared.windowsVerbatimArguments).toBe(true);

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(prepared.executable, prepared.args, {
          cwd: dir,
          shell: prepared.shell,
          windowsHide: true,
          ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          env: prepared.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      },
    );

    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0]!) as { argv: string[]; os: string | null };
    expect(payload.argv).toEqual(args);
    expect(payload.os).toBe(process.env.OS ?? null);
    expect(result.stderr).toBe('');
  });
});
