import os from 'node:os';
import path from 'node:path';
import type { CliPermissionTier, PermissionTier } from '../../shared/types.js';

export type CompanionPermissionTier = CliPermissionTier;

export function resolveEffectiveTaskPermission(
  requested: PermissionTier | undefined,
  defaultPermission: PermissionTier,
  enforceSettingsPermission = false,
): PermissionTier {
  if (enforceSettingsPermission) {
    return defaultPermission;
  }
  return requested ?? defaultPermission;
}

export function resolveEffectiveCompanionPermission(
  requested: unknown,
  options?: {
    defaultPermission?: PermissionTier;
    enforceSettingsPermission?: boolean;
  },
): CompanionPermissionTier {
  if (options?.enforceSettingsPermission && options.defaultPermission) {
    return options.defaultPermission;
  }
  if (
    requested === 'read-only' ||
    requested === 'workspace-write' ||
    requested === 'workspace-exec' ||
    requested === 'full-access'
  ) {
    return requested;
  }
  return 'read-only';
}

export interface PermissionEvaluationInput {
  tier: PermissionTier;
  workspaceRoot: string;
  toolName: string;
  toolKind?: string;
  rawInput?: unknown;
  additionalDirectories?: readonly string[];
}

export interface CompanionPermissionEvaluationInput {
  tier: CompanionPermissionTier;
  workspaceRoot: string;
  toolName: string;
  toolKind?: string;
  rawInput?: unknown;
}

export interface PermissionEvaluation {
  action: 'allow' | 'ask';
  riskLevel: 'low' | 'medium' | 'high';
  reason: string;
  summary: string;
}

const READ_ONLY_TOOL_PATTERNS = [
  /^read$/i,
  /^read_file$/i,
  /^read_text_file$/i,
  /^read_image$/i,
  /^readfile$/i,
  /^view_file$/i,
  /^view_?file/i,
  /^glob$/i,
  /^glob_files$/i,
  /^grep$/i,
  /^search/i,
  /^find/i,
  /^list_dir$/i,
  /^list_?directory$/i,
  /^list_files$/i,
  /^ls$/i,
  /^web_search$/i,
  /^websearch$/i,
  /^web_fetch$/i,
  /^webfetch$/i,
  /^todo/i,
];

const WRITE_TOOL_PATTERNS = [
  /^write/i,
  /^writefile$/i,
  /^edit/i,
  /^multi_?edit$/i,
  /^notebook_?edit$/i,
  /^str_replace/i,
  /^patch/i,
  /^apply_?patch$/i,
  /^create_file/i,
  /^delete/i,
  /^deletefile$/i,
  /^remove/i,
  /^move/i,
  /^rename/i,
  /^mkdir/i,
  /^fs_write/i,
];

const EXEC_TOOL_PATTERNS = [
  /^bash$/i,
  /^pwsh$/i,
  /^powershell$/i,
  /^shell$/i,
  /^terminal/i,
  /^run_command$/i,
  /^run_?shell/i,
  /^exec$/i,
  /^execute/i,
  /^command$/i,
];

const COMPUTER_USE_READ_ONLY_TOOL_PATTERNS = [
  /^(?:mcp__[^_]+__)?cua_get_api_reference$/i,
  /^(?:mcp__[^_]+__)?(?:take_)?screenshot$/i,
  /^(?:mcp__[^_]+__)?(?:capture_screen|screen_capture|get_screen)$/i,
  /^(?:mcp__[^_]+__)?(?:list_windows|get_windows|list_apps|get_cursor|inspect_ui)$/i,
];

const COMPUTER_USE_RESET_TOOL_PATTERNS = [
  /^(?:mcp__[^_]+__)?cua_reset$/i,
];

const COMPUTER_USE_CODE_TOOL_PATTERNS = [
  /^(?:mcp__[^_]+__)?cua_run_code$/i,
];

const COMPUTER_USE_ACTION_TOOL_PATTERNS = [
  /^(?:mcp__[^_]+__)?computer(?:_use)?$/i,
  /^(?:mcp__[^_]+__)?(?:mouse|keyboard|gui|desktop)_[a-z0-9_]+$/i,
  /^(?:mcp__[^_]+__)?(?:ui_click|ui_type|key_press|hotkey)$/i,
];

const COMPUTER_USE_READ_ONLY_ACTIONS = new Set([
  'screenshot',
  'capture',
  'capture_screen',
  'cursor_position',
  'get_cursor',
  'list_windows',
  'get_windows',
  'list_apps',
  'get_screen',
  'inspect',
]);

const CUA_CODE_MUTATING_PATTERN =
  /\b(?:click|doubleClick|rightClick|middleClick|tripleClick|mouseDown|mouseUp|mouseMove|move|drag|dragTo|drop|scroll|wheel|type|typeText|writeText|inputText|press|key|keyDown|keyUp|hotkey|shortcut|launch|openApp|open|close|quit|terminate|kill|activate|focus|minimize|maximize|resize|setBounds|setClipboard|readClipboard|getClipboard|clipboard|paste|copy|exec|execSync|spawn|spawnSync|writeFile|writeFileSync|appendFile|rm|rmSync|unlink|unlinkSync|rmdir|rename|chmod|fetch|eval|Function)\b/i;

const CUA_CODE_OBSERVE_PATTERN =
  /\b(?:screenshot|capture|snapshot|listApps|getApp|listWindows|getWindows|getWindow|getScreen|listScreens|screens|getCursor|cursor|tree|accessibility|find|locate|getBounds|bounds|title|info|inspect)\b/i;

const HIGH_RISK_COMPUTER_USE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(?:regedit|diskpart|bcdedit|powershell|pwsh|cmd\.exe|terminal|sudo|uac)\b/i,
    reason: '检测到 Computer Use 涉及系统终端或特权配置界面',
  },
  {
    pattern: /\b(?:1password|bitwarden|keepass|keychain|credential|password\s*manager)\b/i,
    reason: '检测到 Computer Use 涉及凭据或密码管理器',
  },
  {
    pattern: /\b(?:ctrl\+alt\+del|alt\+f4|win\+r|meta\+r|command\+q)\b/i,
    reason: '检测到高危系统快捷键组合',
  },
  {
    pattern: /\b(?:payment|checkout|pay\s*now|wire\s*transfer|delete\s*account|format\s*disk)\b/i,
    reason: '检测到 Computer Use 涉及支付、转账或不可逆删除操作',
  },
];

const HIGH_RISK_COMMAND_PATTERNS: Array<{
  pattern: RegExp;
  reason: string;
  kind?: 'recursive-delete';
}> = [
  {
    pattern: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+-[a-zA-Z]*[rf]|-[a-zA-Z]*(?:rf|fr)[a-zA-Z]*\b|--recursive\b)/i,
    reason: '检测到递归/强制删除命令 (rm -rf)',
    kind: 'recursive-delete',
  },
  {
    pattern: /\bRemove-Item\b[^;\n]*\s-Recurse\b/i,
    reason: '检测到 PowerShell 递归删除命令 (Remove-Item -Recurse)',
    kind: 'recursive-delete',
  },
  {
    pattern: /\b(?:rmdir|rd)\s+\/[sq]/i,
    reason: '检测到 Windows 递归目录删除命令 (rmdir /s)',
    kind: 'recursive-delete',
  },
  {
    pattern: /\bdel\s+(?:\/[sfq]\s+)*\/s\b/i,
    reason: '检测到 Windows 递归文件删除命令 (del /s)',
    kind: 'recursive-delete',
  },
  {
    pattern: /\bgit\s+push\b/i,
    reason: '检测到远程推送操作 (git push)',
  },
  {
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: '检测到破坏性 Git 重置命令 (git reset --hard)',
  },
  {
    pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/i,
    reason: '检测到破坏性 Git 清理命令 (git clean -f)',
  },
  {
    pattern: /\bgit\s+checkout\s+--\s+\./i,
    reason: '检测到覆盖全部工作区修改命令 (git checkout -- .)',
  },
  {
    pattern: /\bgit\s+branch\s+-D\b/,
    reason: '检测到强制删除分支命令 (git branch -D)',
  },
  {
    pattern: /(?:^|[;&|]\s*)sudo\b/i,
    reason: '检测到提权命令 (sudo)',
  },
  {
    pattern: /\b(?:npm|pnpm|yarn)\s+(?:install|i|add)\b[^;\n]*(?:\s-g\b|\s--global\b)/i,
    reason: '检测到全局包安装命令',
  },
  {
    pattern: /\b(?:winget|choco|scoop)\s+(?:install|uninstall|upgrade)\b/i,
    reason: '检测到系统级软件管理命令',
  },
  {
    pattern: /(?:^|[;&|\r\n]\s*)reg(?:\.exe)?\s+(?:delete|add)\b/i,
    reason: '检测到高危系统配置或磁盘命令',
  },
  {
    pattern: /(?:^|[;&|\r\n]\s*)(?:shutdown|diskpart|bcdedit)(?:\.exe)?(?:\s|$|[;&|\r\n])/i,
    reason: '检测到高危系统配置或磁盘命令',
  },
  {
    pattern: /(?:^|[;&|\r\n]\s*)format(?:\.com|\.exe)?\s+[a-zA-Z]:/i,
    reason: '检测到高危系统配置或磁盘命令',
  },
  {
    pattern: /\b(?:curl|wget|irm|iwr)\b[^|;\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex)\b/i,
    reason: '检测到远程脚本管道执行命令',
  },
  {
    pattern: /\bInvoke-Expression\b|(?:^|[;&|\s])iex\s+/i,
    reason: '检测到 PowerShell 动态执行命令 (Invoke-Expression / iex)',
  },
];

const SAFE_READ_COMMAND_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git show',
  'git branch',
  'git rev-parse',
  'git ls-files',
  'git ls-tree',
  'git grep',
  'git describe',
  'rg',
  'ripgrep',
  'grep',
  'egrep',
  'fgrep',
  'find',
  'fd',
  'fdfind',
  'ls',
  'dir',
  'tree',
  'pwd',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'nl',
  'cut',
  'sort',
  'uniq',
  'tr',
  'realpath',
  'readlink',
  'dirname',
  'basename',
  'du',
  'get-childitem',
  'get-content',
  'select-string',
  'get-item',
  'get-location',
  'test-path',
  'measure-object',
  'select-object',
  'format-table',
  'which',
  'where',
  'where.exe',
  'command -v',
  'echo',
  'printf',
  'sed',
  'node -v',
  'node --version',
  'npm -v',
  'npm --version',
  'pnpm -v',
  'pnpm --version',
  'yarn -v',
  'yarn --version',
  'bun -v',
  'bun --version',
  'git --version',
  'git -v',
  'mvn -v',
  'mvn --version',
  'gradle -v',
  'gradle --version',
  'java -version',
  'java --version',
  'javac -version',
  'javac --version',
  'python --version',
  'python -V',
  'python3 --version',
  'python3 -V',
  'pip --version',
  'pip -V',
  'pip3 --version',
  'pip3 -V',
  'go version',
  'rustc --version',
  'rustc -V',
  'cargo --version',
  'cargo -V',
  'dotnet --version',
  'dotnet --info',
  'tsc --version',
  'tsc -v',
  'docker --version',
];

const SIMPLE_READ_COMMANDS = new Set(
  SAFE_READ_COMMAND_PREFIXES.filter((prefix) => !prefix.includes(' ')),
);

const VERSION_COMMAND_ARGS: Record<string, readonly string[]> = {
  node: ['-v', '--version'],
  npm: ['-v', '--version'],
  pnpm: ['-v', '--version'],
  yarn: ['-v', '--version'],
  bun: ['-v', '--version'],
  git: ['--version', '-v'],
  mvn: ['-v', '--version'],
  gradle: ['-v', '--version'],
  java: ['-version', '--version'],
  javac: ['-version', '--version'],
  python: ['--version', '-V'],
  python3: ['--version', '-V'],
  pip: ['--version', '-V'],
  pip3: ['--version', '-V'],
  go: ['version'],
  rustc: ['--version', '-V'],
  cargo: ['--version', '-V'],
  dotnet: ['--version', '--info'],
  tsc: ['--version', '-v'],
  docker: ['--version'],
};

const GIT_READ_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'grep',
  'describe',
]);

const GIT_BRANCH_DANGEROUS_LONG_OPTIONS = [
  '--delete',
  '--move',
  '--copy',
  '--set-upstream-to',
  '--unset-upstream',
  '--edit-description',
];

const GIT_BRANCH_VALUE_OPTIONS = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
  '--color',
  '--column',
]);

const FIND_DANGEROUS_ARGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fls',
  '-fprint',
  '-fprint0',
  '-fprintf',
]);

const SEARCH_LONG_VALUE_OPTIONS = new Set([
  '--after-context',
  '--before-context',
  '--context',
  '--max-count',
  '--include',
  '--exclude',
  '--exclude-dir',
  '--exclude-from',
  '--label',
  '--binary-files',
  '--devices',
  '--directories',
  '--group-separator',
  '--glob',
  '--iglob',
  '--type',
  '--type-not',
  '--type-add',
  '--type-clear',
  '--max-depth',
  '--max-filesize',
  '--encoding',
  '--engine',
  '--sort',
  '--sortr',
  '--path-separator',
  '--colors',
  '--context-separator',
  '--field-context-separator',
  '--field-match-separator',
  '--replace',
  '--pre',
  '--pre-glob',
  '--ignore-file',
  '--threads',
  '--max-columns',
  '--dfa-size-limit',
  '--regex-size-limit',
]);

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideRoot(root: string, target: string): boolean {
  const normRoot = normalizeForCompare(root);
  const normTarget = normalizeForCompare(path.resolve(root, target));
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeAdditionalDirectories(additionalDirectories?: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const dir of additionalDirectories ?? []) {
    if (typeof dir === 'string' && dir.trim().length > 0) {
      dirs.push(path.resolve(dir));
    }
  }
  return dirs;
}

function buildAllowedRoots(
  workspaceRoot: string,
  additionalDirectories?: readonly string[],
): string[] {
  return [workspaceRoot, ...normalizeAdditionalDirectories(additionalDirectories)];
}

function findContainingAllowedRoot(
  roots: readonly string[],
  resolvedTarget: string,
): string | undefined {
  for (const root of roots) {
    if (isPathInsideRoot(root, resolvedTarget)) {
      return root;
    }
  }
  return undefined;
}

function isAllowedRootEqual(roots: readonly string[], resolvedTarget: string): boolean {
  const normalizedTarget = normalizeForCompare(resolvedTarget);
  return roots.some((root) => normalizeForCompare(root) === normalizedTarget);
}

function findStrictAllowedRoot(
  roots: readonly string[],
  resolvedTarget: string,
): string | undefined {
  for (const root of roots) {
    if (isStrictlyInsideWorkspace(root, resolvedTarget)) {
      return root;
    }
  }
  return undefined;
}

function isSensitivePath(root: string, target: string): string | undefined {
  const resolved = path.resolve(root, target);
  const normalizedSlashes = resolved.replace(/\\/g, '/').toLowerCase();
  const homeSlashes = os.homedir().replace(/\\/g, '/').toLowerCase();

  if (normalizedSlashes.includes('/.git/hooks') || normalizedSlashes.endsWith('/.git/config')) {
    return '目标路径涉及受保护的 .git/hooks 或 .git/config';
  }
  const sensitiveUserDirs = ['/.ssh', '/.aws', '/.gnupg', '/.kube'];
  for (const dir of sensitiveUserDirs) {
    if (normalizedSlashes.startsWith(`${homeSlashes}${dir}`)) {
      return `目标路径涉及用户敏感凭据目录 (${dir.slice(1)})`;
    }
  }
  if (
    normalizedSlashes.startsWith('c:/windows') ||
    normalizedSlashes.startsWith('/etc/') ||
    normalizedSlashes === '/etc' ||
    normalizedSlashes.startsWith('/usr/')
  ) {
    return '目标路径涉及系统目录';
  }
  return undefined;
}

export function isCompanionSensitivePath(root: string, target: string): string | undefined {
  const baseSensitive = isSensitivePath(root, target);
  if (baseSensitive) {
    return baseSensitive;
  }

  const resolved = path.resolve(root, target);
  const normalizedSlashes = resolved.replace(/\\/g, '/').toLowerCase();
  const homeSlashes = os.homedir().replace(/\\/g, '/').toLowerCase();
  const baseName = path.posix.basename(normalizedSlashes);

  if (
    normalizedSlashes === `${homeSlashes}/.gemini/antigravity` ||
    normalizedSlashes.startsWith(`${homeSlashes}/.gemini/antigravity/`)
  ) {
    return '目标路径涉及 Antigravity / Powertools 私有配置数据目录 (~/.gemini/antigravity)';
  }
  if (baseName === '.env' || baseName.startsWith('.env.')) {
    return `目标路径涉及敏感环境变量文件 (${path.basename(resolved)})`;
  }
  return undefined;
}

function extractAbsolutePathTokens(command: string): string[] {
  const tokens: string[] = [];
  const drivePattern = /(?:^|[^a-zA-Z0-9+.-])([a-zA-Z]:[\\/](?!\/)[^\s"'`;&|<>]+)/g;
  let driveMatch: RegExpExecArray | null;
  while ((driveMatch = drivePattern.exec(command)) !== null) {
    if (driveMatch[1]) {
      tokens.push(driveMatch[1]);
    }
  }
  const unixPattern = /(?:^|[\s"'=<>])(\/[a-zA-Z0-9._-]+(?:\/[^\s"'`;&|<>]*)*)/g;
  let unixMatch: RegExpExecArray | null;
  while ((unixMatch = unixPattern.exec(command)) !== null) {
    if (unixMatch[1]) {
      tokens.push(unixMatch[1]);
    }
  }
  return tokens;
}

function findSensitiveCommandReference(command: string, workspaceRoot: string): string | undefined {
  const normalized = command.replace(/\\/g, '/');
  if (/(?:^|[\s"'=])(?:\S*\/)?\.git\/(?:hooks(?:\/|$)|config(?=$|[\s"'&;|]))/i.test(normalized)) {
    return '命令涉及受保护的 .git/hooks 或 .git/config';
  }
  if (/(?:~|\/)\.gemini\/antigravity(?:\/|$|[\s"'&;|])/i.test(normalized)) {
    return '命令涉及受保护的 ~/.gemini/antigravity 目录';
  }
  if (/(?:~|\/)\.(?:ssh|aws|gnupg|kube)(?:\/|$|[\s"'&;|])/i.test(normalized)) {
    return '命令涉及用户敏感凭据目录';
  }
  if (/(?:^|[\s"'=/])\.env(?:\.[a-zA-Z0-9_-]+)?(?=$|[\s"'&;|])/i.test(normalized)) {
    return '命令涉及敏感环境变量文件 (.env)';
  }

  // Also check explicit path tokens inside the command
  const pathTokens = extractAbsolutePathTokens(command);
  for (const rawToken of pathTokens) {
    const candidate = rawToken.trim();
    if (/^\/[a-zA-Z]{1,2}$/.test(candidate)) continue;
    const sensitive = isCompanionSensitivePath(workspaceRoot, candidate);
    if (sensitive) {
      return sensitive;
    }
  }
  return undefined;
}

function extractStringsByKeys(value: unknown, keys: Set<string>, out: string[], depth = 0): void {
  if (depth > 4 || value == null) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractStringsByKeys(item, keys, out, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (keys.has(k.toLowerCase())) {
        if (typeof v === 'string' && v.trim()) {
          out.push(v.trim());
        } else if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === 'string' && item.trim()) {
              out.push(item.trim());
            }
          }
        }
      }
      if (typeof v === 'object' && v !== null) {
        extractStringsByKeys(v, keys, out, depth + 1);
      }
    }
  }
}

const PATH_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'target',
  'target_file',
  'targetfile',
  'destination',
  'dest',
  'src',
  'source',
  'cwd',
  'directory',
  'dir',
  'files',
  'paths',
]);

const COMMAND_KEYS = new Set(['command', 'cmd', 'commandline', 'script', 'command_line']);

export function extractTargetPaths(rawInput: unknown): string[] {
  const paths: string[] = [];
  extractStringsByKeys(rawInput, PATH_KEYS, paths);
  return [...new Set(paths)];
}

export function extractCommandText(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return rawInput.trim();
  }
  const cmds: string[] = [];
  extractStringsByKeys(rawInput, COMMAND_KEYS, cmds);
  if (cmds.length > 0) {
    return cmds.join(' && ');
  }
  return undefined;
}

function stripHarmlessStderrRedirections(command: string): string {
  return command.replace(
    /(^|\s)2>\s*(?:&\s*1|\/dev\/null|nul|\$null)(?=\s|$|[;&|])/gi,
    ' ',
  );
}

function splitCompoundCommand(command: string): string[] | null {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === ')') {
      return null;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '&') {
      return null;
    }
    if (ch === ';' || ch === '|') {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) {
    return null;
  }
  segments.push(current.trim());
  return segments.filter(Boolean);
}

function tokenizeCommandSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) {
    return null;
  }
  if (started) {
    tokens.push(current);
  }
  return tokens;
}

function isVersionCheckCommand(cmd: string, args: string[]): boolean {
  if (args.length !== 1) {
    return false;
  }
  const allowed = VERSION_COMMAND_ARGS[cmd];
  return allowed !== undefined && allowed.includes(args[0]!);
}

function isSafeGitBranch(args: string[]): boolean {
  let listMode = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (lower === '--') {
      return false;
    }
    if (lower.startsWith('--')) {
      const eqIndex = lower.indexOf('=');
      const name = eqIndex >= 0 ? lower.slice(0, eqIndex) : lower;
      if (
        GIT_BRANCH_DANGEROUS_LONG_OPTIONS.some(
          (dangerous) => name === dangerous || (name.length >= 3 && dangerous.startsWith(name)),
        )
      ) {
        return false;
      }
      if (name === '--list') {
        listMode = true;
        continue;
      }
      if (
        name === '--all' ||
        name === '--remotes' ||
        name === '--verbose' ||
        name === '--show-current' ||
        name === '--no-color' ||
        name === '--color' ||
        name === '--column' ||
        name === '--no-column' ||
        name === '--ignore-case' ||
        name === '--quiet'
      ) {
        continue;
      }
      if (GIT_BRANCH_VALUE_OPTIONS.has(name)) {
        if (eqIndex < 0 && args[i + 1] !== undefined) {
          i += 1;
        }
        continue;
      }
      return false;
    }
    if (arg.startsWith('-')) {
      if (arg === '-') {
        return false;
      }
      const flags = arg.slice(1);
      if (/[dDmMcC]/.test(flags) || /[uU]/.test(flags)) {
        return false;
      }
      if (!/^[alrvqi]+$/.test(flags)) {
        return false;
      }
      if (flags.includes('l')) {
        listMode = true;
      }
      continue;
    }
    if (!listMode) {
      return false;
    }
  }
  return true;
}

function isSafeSed(args: string[]): boolean {
  let quiet = false;
  let expression: string | undefined;
  let endOfOptions = false;
  for (const arg of args) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-') && arg !== '-') {
      const lower = arg.toLowerCase();
      if (
        lower === '-i' ||
        lower.startsWith('--in-place') ||
        lower === '-e' ||
        lower === '--expression' ||
        lower.startsWith('--expression=') ||
        lower === '-f' ||
        lower === '--file' ||
        lower.startsWith('--file=')
      ) {
        return false;
      }
      if (lower === '-n' || lower === '--quiet' || lower === '--silent') {
        quiet = true;
        continue;
      }
      return false;
    }
    if (expression === undefined) {
      expression = arg;
    }
  }
  if (!quiet || expression === undefined) {
    return false;
  }
  return /^\d+(?:,(?:\d+|\$))?p$/.test(expression);
}

function isDangerousRgArg(arg: string): boolean {
  const lower = arg.toLowerCase();
  return lower === '--pre' || lower.startsWith('--pre=');
}

function isDangerousFindArg(arg: string): boolean {
  return FIND_DANGEROUS_ARGS.has(arg.toLowerCase());
}

function isDangerousFdArg(arg: string): boolean {
  if (arg.startsWith('--')) {
    const lower = arg.toLowerCase();
    return (
      lower === '--exec' ||
      lower.startsWith('--exec=') ||
      lower === '--exec-batch' ||
      lower.startsWith('--exec-batch=')
    );
  }
  if (arg.startsWith('-') && arg !== '-') {
    const flags = arg.slice(1);
    return flags.includes('x') || flags.includes('X');
  }
  return false;
}

function isDangerousSortArg(arg: string): boolean {
  if (arg === '-') {
    return false;
  }
  if (arg.startsWith('--')) {
    const lower = arg.toLowerCase();
    return (
      lower === '--output' ||
      lower.startsWith('--output=') ||
      lower === '--compress-program' ||
      lower.startsWith('--compress-program=')
    );
  }
  if (arg.startsWith('-')) {
    return arg.slice(1).includes('o');
  }
  return false;
}

function isAllowedReadCommandTokens(tokens: string[]): boolean {
  const cmd = tokens[0]!.toLowerCase();
  const args = tokens.slice(1);

  if (cmd === 'git') {
    if (isVersionCheckCommand(cmd, args)) {
      return true;
    }
    const sub = args[0]?.toLowerCase();
    if (!sub) {
      return false;
    }
    if (sub === 'branch') {
      return isSafeGitBranch(args.slice(1));
    }
    if (!GIT_READ_SUBCOMMANDS.has(sub)) {
      return false;
    }
    if (
      (sub === 'diff' || sub === 'log' || sub === 'show') &&
      args.slice(1).some((arg) => {
        const lower = arg.toLowerCase();
        return lower === '--output' || lower.startsWith('--output=');
      })
    ) {
      return false;
    }
    return true;
  }

  if (Object.hasOwn(VERSION_COMMAND_ARGS, cmd)) {
    return isVersionCheckCommand(cmd, args);
  }
  if (cmd === 'sed') {
    return isSafeSed(args);
  }
  if (cmd === 'command') {
    return args.length >= 2 && args[0]?.toLowerCase() === '-v';
  }
  if (cmd === 'rg' || cmd === 'ripgrep') {
    return !args.some(isDangerousRgArg);
  }
  if (cmd === 'find') {
    return !args.some(isDangerousFindArg);
  }
  if (cmd === 'fd' || cmd === 'fdfind') {
    return !args.some(isDangerousFdArg);
  }
  if (cmd === 'sort') {
    return !args.some(isDangerousSortArg);
  }
  return SIMPLE_READ_COMMANDS.has(cmd);
}

function isIgnoredPathToken(token: string): boolean {
  return token.toLowerCase() === '/dev/null' || /^\/[a-zA-Z]{1,2}$/.test(token);
}

function expandHomeToken(token: string): string {
  if (token === '~') {
    return os.homedir();
  }
  if (token.startsWith('~/') || token.startsWith('~\\')) {
    return path.join(os.homedir(), token.slice(2));
  }
  return token;
}

function getSearchPatternSkipIndexes(
  searchCommand: string,
  args: string[],
  argsStart: number,
): Set<number> {
  const skip = new Set<number>();
  const isRg = searchCommand === 'rg' || searchCommand === 'ripgrep';
  const shortValueChars = isRg
    ? new Set(['A', 'B', 'C', 'm', 'e', 'f', 'g', 't', 'T', 'j', 'M', 'd', 'E', 'r'])
    : new Set(['A', 'B', 'C', 'm', 'e', 'f', 'd', 'D']);
  const positionalIndexes: number[] = [];
  let hasPatternSource = false;
  let endOfOptions = false;

  for (let i = argsStart; i < args.length; i += 1) {
    const token = args[i]!;
    if (!endOfOptions && token === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && token.startsWith('--')) {
      const eqIndex = token.indexOf('=');
      const name = (eqIndex >= 0 ? token.slice(0, eqIndex) : token).toLowerCase();
      if (name === '--regexp') {
        hasPatternSource = true;
        if (eqIndex >= 0) {
          skip.add(i);
        } else if (i + 1 < args.length) {
          skip.add(i + 1);
          i += 1;
        }
        continue;
      }
      if (name === '--file') {
        hasPatternSource = true;
        if (eqIndex < 0 && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      if (eqIndex < 0 && SEARCH_LONG_VALUE_OPTIONS.has(name) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    if (!endOfOptions && token.startsWith('-') && token !== '-') {
      const chars = token.slice(1);
      for (let c = 0; c < chars.length; c += 1) {
        const ch = chars[c]!;
        if (!shortValueChars.has(ch)) {
          continue;
        }
        const attached = chars.slice(c + 1);
        const isPattern = ch === 'e';
        if (isPattern || ch === 'f') {
          hasPatternSource = true;
        }
        if (attached.length > 0) {
          if (isPattern) {
            skip.add(i);
          }
          break;
        }
        if (i + 1 < args.length) {
          if (isPattern) {
            skip.add(i + 1);
          }
          i += 1;
        }
        break;
      }
      continue;
    }
    positionalIndexes.push(i);
  }

  if (!hasPatternSource && positionalIndexes.length > 0) {
    skip.add(positionalIndexes[0]!);
  }
  return skip;
}

function collectPathCandidates(tokens: string[], skipIndexes?: Set<number>): string[] {
  const candidates: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (skipIndexes?.has(i)) {
      continue;
    }
    const token = tokens[i]!;
    if (!token) {
      continue;
    }
    if (token.startsWith('-')) {
      const eqIndex = token.indexOf('=');
      if (eqIndex > 0) {
        const value = token.slice(eqIndex + 1).trim();
        if (value) {
          candidates.push(value);
        }
        continue;
      }
      if (!token.startsWith('--')) {
        const sepIndex = token.search(/[\\/]/);
        if (sepIndex > 0) {
          candidates.push(token.slice(sepIndex));
        }
      }
      continue;
    }
    candidates.push(token);
  }
  return candidates;
}

function containsUnsafeReadPathTokens(
  tokens: string[],
  workspaceRoot: string,
  effectiveCwd: string | undefined,
  enforceWorkspaceBoundary: boolean,
  additionalDirectories?: readonly string[],
): boolean {
  const cmd = tokens[0]!.toLowerCase();
  if (cmd === 'echo' || cmd === 'printf') {
    return false;
  }
  const args = tokens.slice(1);
  let skipIndexes: Set<number> | undefined;
  if (
    cmd === 'rg' ||
    cmd === 'ripgrep' ||
    cmd === 'grep' ||
    cmd === 'egrep' ||
    cmd === 'fgrep'
  ) {
    skipIndexes = getSearchPatternSkipIndexes(cmd, args, 0);
  } else if (cmd === 'git' && args[0]?.toLowerCase() === 'grep') {
    skipIndexes = getSearchPatternSkipIndexes('git-grep', args, 1);
    skipIndexes.add(0);
  }
  const baseCwd = effectiveCwd ?? path.resolve(workspaceRoot);
  const roots = buildAllowedRoots(workspaceRoot, additionalDirectories);
  for (const candidate of collectPathCandidates(args, skipIndexes)) {
    if (!candidate || isIgnoredPathToken(candidate)) {
      continue;
    }
    if (enforceWorkspaceBoundary && /^(?:\$|%[^%\s]+%|~[^\\/])/.test(candidate)) {
      return true;
    }
    const resolved = path.resolve(baseCwd, expandHomeToken(candidate));
    const matchedRoot = findContainingAllowedRoot(roots, resolved) ?? workspaceRoot;
    if (isCompanionSensitivePath(matchedRoot, resolved)) {
      return true;
    }
    if (enforceWorkspaceBoundary && !roots.some((root) => isPathInsideRoot(root, resolved))) {
      return true;
    }
  }
  return false;
}

function resolveSafeCdTarget(
  args: string[],
  effectiveCwd: string,
  workspaceRoot: string,
  additionalDirectories?: readonly string[],
): string | undefined {
  const rest = [...args];
  if (rest.length > 1 && rest[0]!.toLowerCase() === '/d') {
    rest.shift();
  }
  if (rest[0] === '--') {
    rest.shift();
  }
  if (rest.length !== 1) {
    return undefined;
  }
  const target = rest[0]!.trim();
  if (!target) {
    return undefined;
  }
  if (target === '-' || target.startsWith('-')) {
    return undefined;
  }
  if (target.startsWith('~')) {
    return undefined;
  }
  if (target.includes('$') || /%[^%\s]+%/.test(target)) {
    return undefined;
  }
  const resolved = path.resolve(effectiveCwd, target);
  const roots = buildAllowedRoots(workspaceRoot, additionalDirectories);
  const matchedRoot = findContainingAllowedRoot(roots, resolved);
  if (!matchedRoot) {
    return undefined;
  }
  if (isCompanionSensitivePath(matchedRoot, resolved)) {
    return undefined;
  }
  return resolved;
}

export function isSafeReadOnlyCommand(
  command: string,
  workspaceRoot?: string,
  options?: { enforceWorkspaceBoundary?: boolean; additionalDirectories?: readonly string[] },
): boolean {
  if (/[\r\n]/.test(command)) {
    return false;
  }
  const stripped = stripHarmlessStderrRedirections(command);
  if (/[<>`]|\$\(/.test(stripped)) {
    return false;
  }
  const segments = splitCompoundCommand(stripped);
  if (!segments || segments.length === 0) {
    return false;
  }
  const enforceWorkspaceBoundary = options?.enforceWorkspaceBoundary === true;
  let effectiveCwd = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
  for (const segment of segments) {
    const tokens = tokenizeCommandSegment(segment);
    if (!tokens || tokens.length === 0) {
      return false;
    }
    const cmd = tokens[0]!.toLowerCase();
    if (cmd === 'cd' || cmd === 'set-location' || cmd === 'push-location') {
      if (!workspaceRoot || !effectiveCwd) {
        return false;
      }
      const nextCwd = resolveSafeCdTarget(
        tokens.slice(1),
        effectiveCwd,
        workspaceRoot,
        options?.additionalDirectories,
      );
      if (!nextCwd) {
        return false;
      }
      effectiveCwd = nextCwd;
      continue;
    }
    if (!isAllowedReadCommandTokens(tokens)) {
      return false;
    }
    if (workspaceRoot) {
      if (
        containsUnsafeReadPathTokens(
          tokens,
          workspaceRoot,
          effectiveCwd,
          enforceWorkspaceBoundary,
          options?.additionalDirectories,
        )
      ) {
        return false;
      }
    }
  }
  return true;
}

const WRITE_DELETE_VERBS = new Set([
  'rm',
  'del',
  'erase',
  'rmdir',
  'rd',
  'mv',
  'move',
  'cp',
  'copy',
  'remove-item',
  'move-item',
  'copy-item',
  'set-content',
  'out-file',
  'chmod',
  'chown',
]);

const DELETE_VERBS = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item']);

const PS_TARGET_OPTIONS = new Set([
  'path',
  'literalpath',
  'lp',
  'pspath',
  'filepath',
  'destination',
]);

const PS_VALUE_OPTIONS = new Set([
  'path',
  'literalpath',
  'lp',
  'pspath',
  'filepath',
  'destination',
  'filter',
  'include',
  'exclude',
  'value',
  'encoding',
  'inputobject',
  'width',
  'delimiter',
  'stream',
  'credential',
  'erroraction',
  'ea',
  'warningaction',
  'wa',
  'informationaction',
  'ia',
  'errorvariable',
  'ev',
  'warningvariable',
  'wv',
  'outvariable',
  'ov',
  'outbuffer',
  'ob',
  'pipelinevariable',
  'pv',
  'conflictaction',
]);

function splitLogicalCommandSegments(command: string): string[] | null {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      if (command[i + 1] === '\n') {
        i += 1;
      }
      segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|') {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) {
    return null;
  }
  segments.push(current.trim());
  return segments.filter(Boolean);
}

interface SegmentRedirectionParse {
  cleanCommand: string;
  targets: string[];
  valid: boolean;
}

function parseSegmentRedirections(segment: string): SegmentRedirectionParse {
  let cleanCommand = '';
  const targets: string[] = [];
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      cleanCommand += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cleanCommand += ch;
      continue;
    }
    if (ch !== '>') {
      cleanCommand += ch;
      continue;
    }
    const prev = i > 0 ? segment[i - 1]! : '';
    const next = i + 1 < segment.length ? segment[i + 1]! : '';
    if (prev === '-' || prev === '=' || next === '=') {
      cleanCommand += ch;
      continue;
    }
    const hasFdPrefix =
      i > 0 && /[0-9]/.test(prev) && (i === 1 || /\s/.test(segment[i - 2]!));
    if (hasFdPrefix) {
      cleanCommand = cleanCommand.slice(0, -1);
    }
    if (next === '&') {
      cleanCommand += ' ';
      i += 1;
      while (i + 1 < segment.length && /[0-9]/.test(segment[i + 1]!)) {
        i += 1;
      }
      continue;
    }
    let j = i + (next === '>' ? 2 : 1);
    while (j < segment.length && /\s/.test(segment[j]!)) {
      j += 1;
    }
    let target = '';
    if (j < segment.length) {
      const targetStart = segment[j]!;
      if (targetStart === '"' || targetStart === "'") {
        j += 1;
        while (j < segment.length && segment[j] !== targetStart) {
          target += segment[j];
          j += 1;
        }
        if (j < segment.length) {
          j += 1;
        }
      } else {
        while (j < segment.length && !/[\s;&|<>]/.test(segment[j]!)) {
          target += segment[j];
          j += 1;
        }
      }
    }
    targets.push(target);
    cleanCommand += ' ';
    i = j - 1;
  }
  return { cleanCommand, targets, valid: quote === null };
}

function stripCommandWrappers(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (
      token === '&' ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
    ) {
      index += 1;
      continue;
    }
    break;
  }
  const rest = tokens.slice(index);
  if (rest.length > 0 && rest[0]!.startsWith('&') && rest[0]!.length > 1) {
    rest[0] = rest[0]!.slice(1);
  }
  return rest;
}

function getCommandVerb(token: string): string {
  let value = token.trim();
  const slashIndex = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  if (slashIndex >= 0) {
    value = value.slice(slashIndex + 1);
  }
  value = value.toLowerCase();
  if (
    value.endsWith('.exe') ||
    value.endsWith('.com') ||
    value.endsWith('.cmd') ||
    value.endsWith('.bat')
  ) {
    value = value.slice(0, value.lastIndexOf('.'));
  }
  return value;
}

function parseOptionToken(token: string): { name: string; value?: string } | null {
  if (!token.startsWith('-') || token === '-' || token === '--') {
    return null;
  }
  const body = token.startsWith('--') ? token.slice(2) : token.slice(1);
  if (!body) {
    return null;
  }
  const sepIndex = body.search(/[:=]/);
  if (sepIndex >= 0) {
    return {
      name: body.slice(0, sepIndex).toLowerCase(),
      value: body.slice(sepIndex + 1),
    };
  }
  return { name: body.toLowerCase() };
}

function extractWriteVerbTargets(verb: string, args: string[]): string[] {
  if (verb === 'copy-item' || verb === 'cp' || verb === 'copy') {
    const positionals: string[] = [];
    let destination: string | undefined;
    let hasSourceOption = false;
    let endOfOptions = false;
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      if (!endOfOptions && token === '--') {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions) {
        if (verb === 'copy' && /^\/[a-zA-Z]{1,2}$/.test(token)) {
          continue;
        }
        if (token === '-t' || token === '--target-directory') {
          const next = args[i + 1];
          if (next !== undefined) {
            destination = next;
            i += 1;
          }
          continue;
        }
        if (token.startsWith('--target-directory=')) {
          destination = token.slice('--target-directory='.length);
          continue;
        }
        const opt = parseOptionToken(token);
        if (opt) {
          if (verb === 'copy-item' && opt.name === 'destination') {
            if (opt.value !== undefined) {
              destination = opt.value;
            } else if (args[i + 1] !== undefined) {
              destination = args[i + 1]!;
              i += 1;
            }
            continue;
          }
          if (
            verb === 'copy-item' &&
            (opt.name === 'path' ||
              opt.name === 'literalpath' ||
              opt.name === 'lp' ||
              opt.name === 'pspath')
          ) {
            hasSourceOption = true;
          }
          if (
            PS_VALUE_OPTIONS.has(opt.name) &&
            opt.value === undefined &&
            args[i + 1] !== undefined
          ) {
            i += 1;
          }
          continue;
        }
      }
      positionals.push(token);
    }
    if (destination !== undefined) {
      return destination ? [destination] : [];
    }
    if (positionals.length >= 2) {
      return [positionals[positionals.length - 1]!];
    }
    if (positionals.length === 1 && hasSourceOption) {
      return [positionals[0]!];
    }
    return [];
  }

  if (verb === 'set-content' || verb === 'out-file') {
    const positionals: string[] = [];
    const explicitTargets: string[] = [];
    let endOfOptions = false;
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      if (!endOfOptions && token === '--') {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions) {
        const opt = parseOptionToken(token);
        if (opt) {
          if (PS_TARGET_OPTIONS.has(opt.name)) {
            if (opt.value !== undefined) {
              if (opt.value) {
                explicitTargets.push(opt.value);
              }
            } else if (args[i + 1] !== undefined) {
              explicitTargets.push(args[i + 1]!);
              i += 1;
            }
            continue;
          }
          if (
            PS_VALUE_OPTIONS.has(opt.name) &&
            opt.value === undefined &&
            args[i + 1] !== undefined
          ) {
            i += 1;
          }
          continue;
        }
      }
      positionals.push(token);
    }
    if (explicitTargets.length > 0) {
      return explicitTargets;
    }
    return positionals.length > 0 ? [positionals[0]!] : [];
  }

  if (verb === 'remove-item' || verb === 'move-item' || verb === 'mv' || verb === 'move') {
    const targets: string[] = [];
    let endOfOptions = false;
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      if (!endOfOptions && token === '--') {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions) {
        if (verb === 'move' && /^\/[a-zA-Z]{1,2}$/.test(token)) {
          continue;
        }
        if (token === '-t' || token === '--target-directory') {
          const next = args[i + 1];
          if (next !== undefined) {
            targets.push(next);
            i += 1;
          }
          continue;
        }
        if (token.startsWith('--target-directory=')) {
          targets.push(token.slice('--target-directory='.length));
          continue;
        }
        const opt = parseOptionToken(token);
        if (opt) {
          if (PS_TARGET_OPTIONS.has(opt.name)) {
            if (opt.value !== undefined) {
              if (opt.value) {
                targets.push(opt.value);
              }
            } else if (args[i + 1] !== undefined) {
              targets.push(args[i + 1]!);
              i += 1;
            }
            continue;
          }
          if (
            PS_VALUE_OPTIONS.has(opt.name) &&
            opt.value === undefined &&
            args[i + 1] !== undefined
          ) {
            i += 1;
          }
          continue;
        }
      }
      targets.push(token);
    }
    return targets;
  }

  if (
    verb === 'rm' ||
    verb === 'del' ||
    verb === 'erase' ||
    verb === 'rmdir' ||
    verb === 'rd' ||
    verb === 'chmod' ||
    verb === 'chown'
  ) {
    const targets: string[] = [];
    let endOfOptions = false;
    for (const token of args) {
      if (!endOfOptions && token === '--') {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions && token.startsWith('-') && token !== '-') {
        continue;
      }
      if (
        !endOfOptions &&
        (verb === 'rmdir' || verb === 'rd' || verb === 'del' || verb === 'erase') &&
        (/^\/[a-zA-Z]{1,2}$/.test(token) || /^\/[a-zA-Z]:/.test(token))
      ) {
        continue;
      }
      targets.push(token);
    }
    if ((verb === 'chmod' || verb === 'chown') && targets.length > 1) {
      return targets.slice(1);
    }
    return targets;
  }

  return [];
}

function isIgnoredTarget(target: string): boolean {
  const lower = target.toLowerCase();
  return (
    lower === '/dev/null' ||
    lower === '/dev/stdout' ||
    lower === '/dev/stderr' ||
    lower === 'nul' ||
    lower === '$null' ||
    lower === '-' ||
    /^&\d+$/.test(target)
  );
}

function isStandardTempPath(raw: string, resolved: string): boolean {
  if (isPathInsideRoot(os.tmpdir(), resolved)) {
    return true;
  }
  const normalizedRaw = raw.replace(/\\/g, '/').toLowerCase();
  if (normalizedRaw === '/tmp' || normalizedRaw.startsWith('/tmp/')) {
    return true;
  }
  if (normalizedRaw === '/private/tmp' || normalizedRaw.startsWith('/private/tmp/')) {
    return true;
  }
  const normalizedResolved = resolved.replace(/\\/g, '/').toLowerCase();
  if (normalizedResolved === '/tmp' || normalizedResolved.startsWith('/tmp/')) {
    return true;
  }
  if (
    normalizedResolved === '/private/tmp' ||
    normalizedResolved.startsWith('/private/tmp/')
  ) {
    return true;
  }
  return false;
}

function isForeignWindowsDrivePath(value: string): boolean {
  return process.platform !== 'win32' && /^[a-zA-Z]:[\\/]/.test(value);
}

function isAbsoluteLikePath(value: string): boolean {
  return path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function findOutsideWorkspaceTarget(
  rawTarget: string,
  workspaceRoot: string,
  baseCwd: string | undefined = workspaceRoot,
  additionalDirectories?: readonly string[],
): string | undefined {
  const target = rawTarget.trim();
  if (!target || isIgnoredTarget(target)) {
    return undefined;
  }
  if (target.startsWith('~') || /[$`]/.test(target) || /%[^%\s]+%/.test(target)) {
    return target;
  }
  if (baseCwd === undefined && !isAbsoluteLikePath(target)) {
    return target;
  }
  const expanded = expandHomeToken(target);
  const resolved = path.resolve(baseCwd ?? workspaceRoot, expanded);
  if (isStandardTempPath(target, resolved)) {
    return undefined;
  }
  const additionalRoots = normalizeAdditionalDirectories(additionalDirectories);
  if (isForeignWindowsDrivePath(target)) {
    // Check allowed additional roots first: on Windows a workspace may live on
    // C:\ while an additionalDirectory is on D:\.
    if (!additionalRoots.some((root) => isPathInsideRoot(root, resolved))) {
      return target;
    }
    return undefined;
  }
  const roots = [workspaceRoot, ...additionalRoots];
  if (!roots.some((root) => isPathInsideRoot(root, resolved))) {
    return target;
  }
  return undefined;
}

function findGlobIndex(value: string): number {
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '*' || ch === '?' || ch === '[') {
      return i;
    }
  }
  return -1;
}

function isStrictlyInsideWorkspace(root: string, target: string): boolean {
  const resolved = path.resolve(root, target);
  if (!isPathInsideRoot(root, resolved)) {
    return false;
  }
  return normalizeForCompare(resolved) !== normalizeForCompare(root);
}

function isDeleteSensitivePath(workspaceRoot: string, resolved: string): boolean {
  if (isCompanionSensitivePath(workspaceRoot, resolved)) {
    return true;
  }
  const relative = path.relative(normalizeForCompare(workspaceRoot), normalizeForCompare(resolved));
  const parts = relative.split(/[\\/]+/).filter(Boolean);
  for (const part of parts) {
    if (part.toLowerCase() === '.git') {
      return true;
    }
  }
  const baseName = (parts[parts.length - 1] ?? '').toLowerCase();
  return baseName.startsWith('.env');
}

function evaluateDeleteTargetSafety(
  rawTarget: string,
  workspaceRoot: string,
  baseCwd: string = workspaceRoot,
  additionalDirectories?: readonly string[],
): { safe: boolean; reason?: string } {
  const target = rawTarget.trim();
  if (!target) {
    return { safe: false, reason: '递归删除命令缺少明确目标' };
  }
  if (target.startsWith('~') || /[$`]/.test(target) || /%[^%\s]+%/.test(target)) {
    return { safe: false, reason: `递归删除目标包含动态路径 (${target})` };
  }
  const normalizedSlashes = target.replace(/\\/g, '/');
  const additionalRoots = normalizeAdditionalDirectories(additionalDirectories);
  if (isForeignWindowsDrivePath(normalizedSlashes)) {
    const normalizedTarget = normalizedSlashes.toLowerCase();
    const matchesAdditional = additionalRoots.some((root) => {
      if (!/^[a-zA-Z]:[\\/]/.test(root)) return false;
      const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`);
    });
    if (!matchesAdditional) {
      return { safe: false, reason: `递归删除目标越出当前工作区 (${target})` };
    }
  }
  const allowedRoots = [workspaceRoot, ...additionalRoots];
  const globIndex = findGlobIndex(normalizedSlashes);
  if (globIndex >= 0) {
    if (/(?:^|\/)\.\.(?:\/|$)/.test(normalizedSlashes)) {
      return {
        safe: false,
        reason: `递归删除通配符目标包含父目录跳转 (${target})`,
      };
    }
    const prefix = normalizedSlashes.slice(0, globIndex);
    let dirPart: string;
    if (prefix.endsWith('/')) {
      dirPart = prefix;
    } else {
      const slashIndex = prefix.lastIndexOf('/');
      dirPart = slashIndex >= 0 ? prefix.slice(0, slashIndex + 1) : '';
    }
    if (!dirPart) {
      return {
        safe: false,
        reason: `拒绝在工作区根目录使用通配符递归删除 (${target})`,
      };
    }
    const basePrefix = prefix.slice(prefix.lastIndexOf('/') + 1).toLowerCase();
    if (
      basePrefix === '.git' ||
      basePrefix.startsWith('.git.') ||
      basePrefix.startsWith('.env')
    ) {
      return { safe: false, reason: `递归删除目标涉及敏感路径 (${target})` };
    }
    const resolvedDir = path.resolve(baseCwd, dirPart);
    if (isAllowedRootEqual(allowedRoots, resolvedDir)) {
      return {
        safe: false,
        reason: `拒绝在工作区根目录使用通配符递归删除 (${target})`,
      };
    }
    const matchedRoot = findStrictAllowedRoot(allowedRoots, resolvedDir);
    if (!matchedRoot) {
      return {
        safe: false,
        reason: `递归删除目标越出当前工作区 (${target})`,
      };
    }
    if (isDeleteSensitivePath(matchedRoot, resolvedDir)) {
      return { safe: false, reason: `递归删除目标涉及敏感路径 (${target})` };
    }
    return { safe: true };
  }
  const resolved = path.resolve(baseCwd, normalizedSlashes);
  if (isAllowedRootEqual(allowedRoots, resolved)) {
    return { safe: false, reason: `递归删除目标越出当前工作区 (${target})` };
  }
  const matchedRoot = findStrictAllowedRoot(allowedRoots, resolved);
  if (!matchedRoot) {
    return { safe: false, reason: `递归删除目标越出当前工作区 (${target})` };
  }
  if (isDeleteSensitivePath(matchedRoot, resolved)) {
    return { safe: false, reason: `递归删除目标涉及敏感路径 (${target})` };
  }
  return { safe: true };
}

function evaluateRecursiveDeleteCommand(
  command: string,
  workspaceRoot: string,
  tier: CliPermissionTier,
  additionalDirectories?: readonly string[],
): { allowed: boolean; reason?: string } {
  if (tier === 'read-only') {
    return { allowed: false };
  }
  const sanitized = stripHarmlessStderrRedirections(command);
  const segments = splitLogicalCommandSegments(sanitized);
  if (!segments) {
    return { allowed: false, reason: '无法可靠解析递归删除命令' };
  }
  let effectiveCwd = path.resolve(workspaceRoot);
  let sawDelete = false;
  for (const segment of segments) {
    const parsed = parseSegmentRedirections(segment);
    const tokens = tokenizeCommandSegment(parsed.cleanCommand);
    if (!tokens || tokens.length === 0) {
      continue;
    }
    const unwrapped = stripCommandWrappers(tokens);
    if (unwrapped.length === 0) {
      continue;
    }
    const verb = getCommandVerb(unwrapped[0]!);
    if (verb === 'cd' || verb === 'set-location' || verb === 'push-location') {
      const nextCwd = resolveSafeCdTarget(
        unwrapped.slice(1),
        effectiveCwd,
        workspaceRoot,
        additionalDirectories,
      );
      if (!nextCwd) {
        return { allowed: false, reason: '递归删除命令包含越界目录切换' };
      }
      effectiveCwd = nextCwd;
      continue;
    }
    if (!DELETE_VERBS.has(verb)) {
      continue;
    }
    sawDelete = true;
    const targets = extractWriteVerbTargets(verb, unwrapped.slice(1));
    if (targets.length === 0) {
      return { allowed: false, reason: `递归删除命令缺少明确目标 (${verb})` };
    }
    for (const target of targets) {
      if (isIgnoredTarget(target)) {
        continue;
      }
      const safety = evaluateDeleteTargetSafety(
        target,
        workspaceRoot,
        effectiveCwd,
        additionalDirectories,
      );
      if (!safety.safe) {
        return { allowed: false, reason: safety.reason };
      }
    }
  }
  if (!sawDelete) {
    return { allowed: false, reason: '无法可靠解析递归删除命令' };
  }
  return { allowed: true };
}

function getHighRiskCommandReason(
  command: string,
  workspaceRoot: string,
  tier: CliPermissionTier,
  additionalDirectories?: readonly string[],
): string | undefined {
  for (const rule of HIGH_RISK_COMMAND_PATTERNS) {
    if (!rule.pattern.test(command)) {
      continue;
    }
    if (rule.kind === 'recursive-delete') {
      if (tier === 'read-only') {
        return rule.reason;
      }
      const result = evaluateRecursiveDeleteCommand(
        command,
        workspaceRoot,
        tier,
        additionalDirectories,
      );
      if (!result.allowed) {
        return result.reason ?? rule.reason;
      }
      continue;
    }
    return rule.reason;
  }
  return undefined;
}

function findOutsideDestructivePath(
  command: string,
  workspaceRoot: string,
  additionalDirectories?: readonly string[],
): string | undefined {
  const sanitized = stripHarmlessStderrRedirections(command);
  const segments = splitLogicalCommandSegments(sanitized) ?? [sanitized];
  let effectiveCwd: string | undefined = path.resolve(workspaceRoot);
  for (const segment of segments) {
    const parsed = parseSegmentRedirections(segment);
    for (const rawTarget of parsed.targets) {
      if (!rawTarget) {
        continue;
      }
      const outside = findOutsideWorkspaceTarget(
        rawTarget,
        workspaceRoot,
        effectiveCwd,
        additionalDirectories,
      );
      if (outside) {
        return outside;
      }
    }
    const tokens = tokenizeCommandSegment(parsed.cleanCommand);
    if (!tokens || tokens.length === 0) {
      continue;
    }
    const unwrapped = stripCommandWrappers(tokens);
    if (unwrapped.length === 0) {
      continue;
    }
    const verb = getCommandVerb(unwrapped[0]!);
    if (verb === 'cd' || verb === 'set-location' || verb === 'push-location') {
      effectiveCwd =
        effectiveCwd === undefined
          ? undefined
          : resolveSafeCdTarget(
              unwrapped.slice(1),
              effectiveCwd,
              workspaceRoot,
              additionalDirectories,
            );
      continue;
    }
    if (!WRITE_DELETE_VERBS.has(verb)) {
      continue;
    }
    const targets = extractWriteVerbTargets(verb, unwrapped.slice(1));
    for (const rawTarget of targets) {
      if (!rawTarget) {
        continue;
      }
      const outside = findOutsideWorkspaceTarget(
        rawTarget,
        workspaceRoot,
        effectiveCwd,
        additionalDirectories,
      );
      if (outside) {
        return outside;
      }
    }
  }
  return undefined;
}

function matchesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(value));
}

function extractComputerUseCode(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return undefined;
  }
  const rec = rawInput as Record<string, unknown>;
  for (const key of ['code', 'program', 'script', 'source']) {
    if (typeof rec[key] === 'string' && rec[key]!.trim()) {
      return rec[key]!.trim();
    }
  }
  return undefined;
}

function extractComputerUseActionName(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return undefined;
  }
  const rec = rawInput as Record<string, unknown>;
  for (const key of ['action', 'operation', 'op']) {
    if (typeof rec[key] === 'string' && rec[key]!.trim()) {
      return rec[key]!.trim().toLowerCase();
    }
  }
  return undefined;
}

function formatComputerUseSummary(tool: string, rawInput: unknown): string {
  const code = extractComputerUseCode(rawInput);
  if (code) {
    const compact = code.replace(/\s+/g, ' ').trim();
    return `${tool}: ${truncateText(compact, 120)}`;
  }
  const action = extractComputerUseActionName(rawInput);
  if (action) {
    const rec = rawInput as Record<string, unknown>;
    const detailParts: string[] = [];
    if (Array.isArray(rec.coordinate) && rec.coordinate.length >= 2) {
      detailParts.push(`(${String(rec.coordinate[0])}, ${String(rec.coordinate[1])})`);
    } else if (typeof rec.x === 'number' && typeof rec.y === 'number') {
      detailParts.push(`(${rec.x}, ${rec.y})`);
    }
    if (typeof rec.text === 'string' && rec.text.trim()) {
      detailParts.push(JSON.stringify(truncateText(rec.text.trim(), 40)));
    }
    const suffix = detailParts.length > 0 ? ` ${detailParts.join(' ')}` : '';
    return `${tool} (${action}${suffix})`;
  }
  if (rawInput !== undefined) {
    try {
      const serialized = JSON.stringify(rawInput);
      if (serialized && serialized !== '{}') {
        return `${tool}: ${truncateText(serialized, 120)}`;
      }
    } catch {
      // ignore serialization failure
    }
  }
  return tool;
}

function findHighRiskComputerUseReason(rawInput: unknown): string | undefined {
  if (rawInput === undefined || rawInput === null) return undefined;
  let text = '';
  if (typeof rawInput === 'string') {
    text = rawInput;
  } else {
    try {
      text = JSON.stringify(rawInput) ?? '';
    } catch {
      text = String(rawInput);
    }
  }
  for (const rule of HIGH_RISK_COMPUTER_USE_PATTERNS) {
    if (rule.pattern.test(text)) {
      return rule.reason;
    }
  }
  return undefined;
}

type ComputerUseClassification = 'none' | 'read-only' | 'reset' | 'action';

function classifyComputerUseTool(tool: string, rawInput: unknown): ComputerUseClassification {
  if (matchesAny(tool, COMPUTER_USE_READ_ONLY_TOOL_PATTERNS)) {
    return 'read-only';
  }
  if (matchesAny(tool, COMPUTER_USE_RESET_TOOL_PATTERNS)) {
    return 'reset';
  }
  if (matchesAny(tool, COMPUTER_USE_CODE_TOOL_PATTERNS)) {
    const code = extractComputerUseCode(rawInput);
    if (code && !CUA_CODE_MUTATING_PATTERN.test(code) && CUA_CODE_OBSERVE_PATTERN.test(code)) {
      return 'read-only';
    }
    return 'action';
  }
  if (matchesAny(tool, COMPUTER_USE_ACTION_TOOL_PATTERNS)) {
    const action = extractComputerUseActionName(rawInput);
    if (action && COMPUTER_USE_READ_ONLY_ACTIONS.has(action)) {
      return 'read-only';
    }
    return 'action';
  }
  return 'none';
}

function classifyToolAccess(
  tool: string,
  toolKind: string | undefined,
  commandText: string | undefined,
): { readOnly: boolean; exec: boolean; write: boolean } {
  const normalizedKind = (toolKind ?? '').trim().toLowerCase();
  const matchesReadOnly = matchesAny(tool, READ_ONLY_TOOL_PATTERNS);
  const isWriteTool =
    matchesAny(tool, WRITE_TOOL_PATTERNS) ||
    normalizedKind === 'edit' ||
    normalizedKind === 'delete' ||
    normalizedKind === 'move';
  const isExecTool =
    matchesAny(tool, EXEC_TOOL_PATTERNS) ||
    normalizedKind === 'execute' ||
    (Boolean(commandText) && !isWriteTool);
  const kindReadOnly =
    (normalizedKind === 'read' ||
      normalizedKind === 'search' ||
      normalizedKind === 'fetch' ||
      normalizedKind === 'think') &&
    !isExecTool &&
    !isWriteTool &&
    !commandText;
  const readOnlyTool =
    (matchesReadOnly && normalizedKind !== 'execute' && !(isExecTool && commandText)) ||
    kindReadOnly;
  return {
    readOnly: readOnlyTool,
    exec: isExecTool,
    write: isWriteTool,
  };
}

function truncateText(text: string, maxLen = 140): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}

export function evaluatePermission(input: PermissionEvaluationInput): PermissionEvaluation {
  const tool = input.toolName.trim() || 'unknown_tool';
  const targetPaths = extractTargetPaths(input.rawInput);
  const commandText = extractCommandText(input.rawInput);
  const computerUseClass = classifyComputerUseTool(tool, input.rawInput);

  if (input.tier === 'full-access') {
    const summary =
      computerUseClass !== 'none'
        ? formatComputerUseSummary(tool, input.rawInput)
        : targetPaths[0]
          ? `${tool}: ${truncateText(targetPaths[0])}`
          : commandText
            ? `${tool}: ${truncateText(commandText)}`
            : tool;
    return {
      action: 'allow',
      riskLevel: 'medium',
      reason: '完全权限模式 (full-access) 下自动放行',
      summary,
    };
  }

  // 0. Computer Use / Desktop GUI tools (DSH cua_run_code / generic computer use)
  if (computerUseClass !== 'none') {
    const summary = formatComputerUseSummary(tool, input.rawInput);
    if (computerUseClass === 'read-only') {
      return {
        action: 'allow',
        riskLevel: 'low',
        reason: 'Computer Use 只读观测工具自动放行',
        summary,
      };
    }
    if (computerUseClass === 'reset') {
      if (input.tier === 'read-only') {
        return {
          action: 'ask',
          riskLevel: 'medium',
          reason: '当前权限等级为「只读 (read-only)」，重置 Computer Use 运行环境需要确认',
          summary,
        };
      }
      return {
        action: 'allow',
        riskLevel: 'low',
        reason: '重置 Computer Use 隔离脚本环境自动放行',
        summary,
      };
    }
    const highRiskReason = findHighRiskComputerUseReason(input.rawInput);
    if (highRiskReason) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: highRiskReason,
        summary,
      };
    }
    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: `Computer Use 桌面交互操作作用于工作区边界之外，在当前权限等级 (${input.tier}) 下需要确认`,
      summary,
    };
  }

  const access = classifyToolAccess(tool, input.toolKind, commandText);

  // 1. Read-only tools
  if (access.readOnly) {
    for (const p of targetPaths) {
      const sensitive = isSensitivePath(input.workspaceRoot, p);
      if (sensitive) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: sensitive,
          summary: `${tool}: ${truncateText(p)}`,
        };
      }
      if (!isPathInsideRoot(input.workspaceRoot, p)) {
        return {
          action: 'allow',
          riskLevel: 'low',
          reason: '只读工具读取工作区外常规路径自动放行',
          summary: `${tool}: ${truncateText(p)}`,
        };
      }
    }
    return {
      action: 'allow',
      riskLevel: 'low',
      reason: '只读工具自动放行',
      summary: targetPaths[0] ? `${tool}: ${truncateText(targetPaths[0])}` : tool,
    };
  }

  // 2. Shell / command execution tools
  if (access.exec) {
    const cmd = commandText ?? JSON.stringify(input.rawInput ?? '');
    const summary = `${tool}: ${truncateText(cmd)}`;

    const highRiskReason = getHighRiskCommandReason(
      cmd,
      input.workspaceRoot,
      input.tier,
      input.additionalDirectories,
    );
    if (highRiskReason) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: highRiskReason,
        summary,
      };
    }

    const outsidePath = findOutsideDestructivePath(
      cmd,
      input.workspaceRoot,
      input.additionalDirectories,
    );
    if (outsidePath) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `命令涉及工作区外路径 (${outsidePath})`,
        summary,
      };
    }

    if (input.tier === 'read-only') {
      if (
        isSafeReadOnlyCommand(cmd, input.workspaceRoot, {
          additionalDirectories: input.additionalDirectories,
        })
      ) {
        return {
          action: 'allow',
          riskLevel: 'low',
          reason: '只读安全查询命令自动放行',
          summary,
        };
      }
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: '当前权限等级为「只读 (read-only)」，执行命令需要确认',
        summary,
      };
    }

    return {
      action: 'allow',
      riskLevel: 'low',
      reason: `在 ${input.tier} 权限下自动放行常规命令`,
      summary,
    };
  }

  // 3. Write / edit / delete tools
  if (access.write) {
    const targetSummary = targetPaths.length > 0 ? targetPaths.map((p) => truncateText(p, 80)).join(', ') : tool;
    const summary = `${tool}: ${targetSummary}`;

    if (input.tier === 'read-only') {
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: '当前权限等级为「只读 (read-only)」，文件写入操作需要确认',
        summary,
      };
    }

    const allowedWriteRoots = [
      input.workspaceRoot,
      ...(input.additionalDirectories ?? []).filter(
        (dir): dir is string => typeof dir === 'string' && dir.trim().length > 0,
      ),
    ];
    for (const p of targetPaths) {
      const sensitive = isSensitivePath(input.workspaceRoot, p);
      if (sensitive) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: sensitive,
          summary,
        };
      }
      if (
        input.tier === 'workspace-write' &&
        !allowedWriteRoots.some((root) => isPathInsideRoot(root, p))
      ) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: `写入目标越出当前工作区/Worktree 边界 (${p})`,
          summary,
        };
      }
    }

    return {
      action: 'allow',
      riskLevel: 'low',
      reason: `在 ${input.tier} 权限下工作区内文件修改自动放行`,
      summary,
    };
  }

  // 4. Unknown tools
  return {
    action: 'ask',
    riskLevel: 'medium',
    reason: `未分类工具「${tool}」在当前权限等级 (${input.tier}) 下需要确认`,
    summary: tool,
  };
}

export function evaluateCompanionPermission(
  input: CompanionPermissionEvaluationInput,
): PermissionEvaluation {
  const tool = input.toolName.trim() || 'unknown_tool';
  const targetPaths = extractTargetPaths(input.rawInput);
  const commandText = extractCommandText(input.rawInput);
  const computerUseClass = classifyComputerUseTool(tool, input.rawInput);
  const access = classifyToolAccess(tool, input.toolKind, commandText);

  if (input.tier === 'full-access') {
    const summary =
      computerUseClass !== 'none'
        ? formatComputerUseSummary(tool, input.rawInput)
        : targetPaths[0]
          ? `${tool}: ${truncateText(targetPaths[0])}`
          : commandText
            ? `${tool}: ${truncateText(commandText)}`
            : tool;
    return {
      action: 'allow',
      riskLevel: 'medium',
      reason: '完全权限模式 (full-access) 下放行扩展操作',
      summary,
    };
  }

  for (const p of targetPaths) {
    const sensitive = isCompanionSensitivePath(input.workspaceRoot, p);
    if (sensitive) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: sensitive,
        summary: `${tool}: ${truncateText(p)}`,
      };
    }
  }

  if (commandText) {
    const sensitiveCmd = findSensitiveCommandReference(commandText, input.workspaceRoot);
    if (sensitiveCmd) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: sensitiveCmd,
        summary: `${tool}: ${truncateText(commandText)}`,
      };
    }
  }

  if (input.tier === 'workspace-exec') {
    return evaluatePermission({
      tier: 'workspace-write',
      workspaceRoot: input.workspaceRoot,
      toolName: input.toolName,
      toolKind: input.toolKind,
      rawInput: input.rawInput,
    });
  }

  if (computerUseClass !== 'none') {
    const summary = formatComputerUseSummary(tool, input.rawInput);
    if (computerUseClass === 'read-only') {
      return {
        action: 'allow',
        riskLevel: 'low',
        reason: 'Computer Use 只读观测工具自动放行',
        summary,
      };
    }
    if (computerUseClass === 'reset') {
      if (input.tier === 'read-only') {
        return {
          action: 'ask',
          riskLevel: 'medium',
          reason: '当前权限等级为「只读 (read-only)」，禁止重置 Computer Use 运行环境',
          summary,
        };
      }
      return {
        action: 'allow',
        riskLevel: 'low',
        reason: '重置 Computer Use 隔离脚本环境自动放行',
        summary,
      };
    }
    const highRiskReason = findHighRiskComputerUseReason(input.rawInput);
    if (highRiskReason) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: highRiskReason,
        summary,
      };
    }
    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: `Computer Use 桌面交互操作作用于工作区边界之外，在伴生权限等级 (${input.tier}) 下禁止自动执行`,
      summary,
    };
  }

  // read-only and workspace-write headless tiers
  if (access.readOnly) {
    if (input.tier === 'read-only') {
      for (const p of targetPaths) {
        if (!isPathInsideRoot(input.workspaceRoot, p)) {
          return {
            action: 'ask',
            riskLevel: 'high',
            reason: `只读模式禁止读取工作区外路径 (${p})`,
            summary: `${tool}: ${truncateText(p)}`,
          };
        }
      }
    }
    return {
      action: 'allow',
      riskLevel: 'low',
      reason: '只读工具自动放行',
      summary: targetPaths[0] ? `${tool}: ${truncateText(targetPaths[0])}` : tool,
    };
  }

  if (access.exec) {
    const cmd = commandText ?? JSON.stringify(input.rawInput ?? '');
    const summary = `${tool}: ${truncateText(cmd)}`;

    const highRiskReason = getHighRiskCommandReason(cmd, input.workspaceRoot, input.tier);
    if (highRiskReason) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: highRiskReason,
        summary,
      };
    }

    const outsidePath = findOutsideDestructivePath(cmd, input.workspaceRoot);
    if (outsidePath) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `命令涉及工作区外路径 (${outsidePath})`,
        summary,
      };
    }

    if (
      isSafeReadOnlyCommand(cmd, input.workspaceRoot, {
        enforceWorkspaceBoundary: input.tier === 'read-only',
      })
    ) {
      return {
        action: 'allow',
        riskLevel: 'low',
        reason: '只读安全查询命令自动放行',
        summary,
      };
    }

    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: `当前伴生权限 (${input.tier}) 不允许执行非只读终端命令`,
      summary,
    };
  }

  if (access.write) {
    const targetSummary =
      targetPaths.length > 0 ? targetPaths.map((p) => truncateText(p, 80)).join(', ') : tool;
    const summary = `${tool}: ${targetSummary}`;

    if (input.tier === 'read-only') {
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: '当前权限等级为「只读 (read-only)」，禁止文件写入操作',
        summary,
      };
    }

    for (const p of targetPaths) {
      if (!isPathInsideRoot(input.workspaceRoot, p)) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: `写入目标越出当前工作区边界 (${p})`,
          summary,
        };
      }
    }

    return {
      action: 'allow',
      riskLevel: 'low',
      reason: '在 workspace-write 权限下工作区内文件修改自动放行',
      summary,
    };
  }

  return {
    action: 'ask',
    riskLevel: 'medium',
    reason: `未分类工具「${tool}」在伴生权限等级 (${input.tier}) 下禁止自动执行`,
    summary: tool,
  };
}
