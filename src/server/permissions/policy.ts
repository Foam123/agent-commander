import os from 'node:os';
import path from 'node:path';
import type { CliPermissionTier, PermissionTier } from '../../shared/types.js';

export type CompanionPermissionTier = CliPermissionTier;

export interface PermissionEvaluationInput {
  tier: PermissionTier;
  workspaceRoot: string;
  toolName: string;
  toolKind?: string;
  rawInput?: unknown;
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

const HIGH_RISK_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+-[a-zA-Z]*[rf]|-[a-zA-Z]*(?:rf|fr)[a-zA-Z]*\b|--recursive\b)/i,
    reason: '检测到递归/强制删除命令 (rm -rf)',
  },
  {
    pattern: /\bRemove-Item\b[^;\n]*\b-Recurse\b/i,
    reason: '检测到 PowerShell 递归删除命令 (Remove-Item -Recurse)',
  },
  {
    pattern: /\b(?:rmdir|rd)\s+\/[sq]/i,
    reason: '检测到 Windows 递归目录删除命令 (rmdir /s)',
  },
  {
    pattern: /\bdel\s+(?:\/[sfq]\s+)*\/s\b/i,
    reason: '检测到 Windows 递归文件删除命令 (del /s)',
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
    pattern: /\b(?:reg\s+(?:delete|add)|shutdown|format|diskpart|bcdedit)\b/i,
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
  const pathTokens = command.match(/(?:[a-zA-Z]:[\\/][^\s"'`;&|<>]+|(?:^|\s)\/[a-zA-Z0-9._-]+(?:\/[^\s"'`;&|<>]+)*)/g);
  if (pathTokens) {
    for (const rawToken of pathTokens) {
      const candidate = rawToken.trim();
      if (/^\/[a-zA-Z]{1,2}$/.test(candidate)) continue;
      const sensitive = isCompanionSensitivePath(workspaceRoot, candidate);
      if (sensitive) {
        return sensitive;
      }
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
  for (const candidate of collectPathCandidates(args, skipIndexes)) {
    if (!candidate || isIgnoredPathToken(candidate)) {
      continue;
    }
    if (enforceWorkspaceBoundary && /^(?:\$|%[^%\s]+%|~[^\\/])/.test(candidate)) {
      return true;
    }
    const resolved = path.resolve(baseCwd, expandHomeToken(candidate));
    if (isCompanionSensitivePath(workspaceRoot, resolved)) {
      return true;
    }
    if (enforceWorkspaceBoundary && !isPathInsideRoot(workspaceRoot, resolved)) {
      return true;
    }
  }
  return false;
}

function resolveSafeCdTarget(
  args: string[],
  effectiveCwd: string,
  workspaceRoot: string,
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
  if (!isPathInsideRoot(workspaceRoot, resolved)) {
    return undefined;
  }
  if (isCompanionSensitivePath(workspaceRoot, resolved)) {
    return undefined;
  }
  return resolved;
}

export function isSafeReadOnlyCommand(
  command: string,
  workspaceRoot?: string,
  options?: { enforceWorkspaceBoundary?: boolean },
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
      const nextCwd = resolveSafeCdTarget(tokens.slice(1), effectiveCwd, workspaceRoot);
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
        )
      ) {
        return false;
      }
    }
  }
  return true;
}

function findOutsideDestructivePath(command: string, workspaceRoot: string): string | undefined {
  const commandWithoutStderr = stripHarmlessStderrRedirections(command);
  const hasWriteOrDeleteVerb =
    /\b(?:rm|del|rmdir|rd|mv|cp|Remove-Item|Move-Item|Copy-Item|Set-Content|Out-File|chmod|chown)\b/i.test(
      commandWithoutStderr,
    ) || /(?:^|[^>])>{1,2}\s*\S/.test(commandWithoutStderr);
  if (!hasWriteOrDeleteVerb) {
    return undefined;
  }

  // Match Windows absolute paths (C:\... or C:/...) or Unix root paths (/foo/bar)
  const pathTokens = command.match(/(?:[a-zA-Z]:[\\/][^\s"'`;&|<>]+|(?:^|\s)\/[a-zA-Z0-9._-]+(?:\/[^\s"'`;&|<>]+)*)/g);
  if (!pathTokens) {
    return undefined;
  }
  for (const token of pathTokens) {
    const candidate = token.trim();
    // Ignore flags like /s /f /q on Windows commands
    if (/^\/[a-zA-Z]{1,2}$/.test(candidate) || candidate.toLowerCase() === '/dev/null') {
      continue;
    }
    if (!isPathInsideRoot(workspaceRoot, candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function matchesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(value));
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
      if (!isPathInsideRoot(input.workspaceRoot, p) && input.tier !== 'full-access') {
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

    for (const rule of HIGH_RISK_COMMAND_PATTERNS) {
      if (rule.pattern.test(cmd)) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: rule.reason,
          summary,
        };
      }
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

    if (input.tier === 'read-only') {
      if (isSafeReadOnlyCommand(cmd, input.workspaceRoot)) {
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
      if (input.tier === 'workspace-write' && !isPathInsideRoot(input.workspaceRoot, p)) {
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
  if (input.tier === 'full-access') {
    return {
      action: 'allow',
      riskLevel: 'medium',
      reason: '完全权限模式下放行扩展工具调用',
      summary: tool,
    };
  }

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
  const access = classifyToolAccess(tool, input.toolKind, commandText);

  if (input.tier === 'full-access') {
    return {
      action: 'allow',
      riskLevel: 'medium',
      reason: '完全权限模式 (full-access) 下放行扩展操作',
      summary: targetPaths[0]
        ? `${tool}: ${truncateText(targetPaths[0])}`
        : commandText
          ? `${tool}: ${truncateText(commandText)}`
          : tool,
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

    for (const rule of HIGH_RISK_COMMAND_PATTERNS) {
      if (rule.pattern.test(cmd)) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: rule.reason,
          summary,
        };
      }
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
