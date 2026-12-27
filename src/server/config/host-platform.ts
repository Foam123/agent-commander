export type HostPlatform = 'antigravity' | 'qoder' | 'claude' | 'codex' | 'opencode';

const HOST_HINT_ALIASES: Record<string, HostPlatform> = {
  antigravity: 'antigravity',
  agy: 'antigravity',
  qoder: 'qoder',
  'qoder-cn': 'qoder',
  qodercn: 'qoder',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  cc: 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  'openai-codex': 'codex',
  opencode: 'opencode',
  'open-code': 'opencode',
  oc: 'opencode',
};

interface HostDetectionRule {
  host: HostPlatform;
  /** Env vars injected by a specific host process when launching its own plugins. */
  pluginEnvKeys: string[];
  /** Installation directory pattern for plugins owned by this host. */
  moduleDirPattern: RegExp;
  /** User-global config directory env vars that may coexist across installed tools. */
  globalEnvKeys: string[];
}

const HOST_DETECTION_RULES: HostDetectionRule[] = [
  {
    host: 'antigravity',
    pluginEnvKeys: ['ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_PLUGIN_ROOT'],
    moduleDirPattern: /(?:^|\/)\.gemini\/(?:config\/plugins|antigravity\/plugins)\//i,
    globalEnvKeys: [],
  },
  {
    host: 'qoder',
    pluginEnvKeys: ['QODER_PLUGIN_ROOT', 'QODER_PLUGIN_DATA'],
    moduleDirPattern: /(?:^|\/)\.qoder(?:-cn)?\/plugins\/(?:cache\/)?/i,
    globalEnvKeys: ['QODER_CONFIG_DIR', 'QODERCN_CONFIG_DIR', 'QODER_HOME'],
  },
  {
    host: 'claude',
    pluginEnvKeys: ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA'],
    moduleDirPattern: /(?:^|\/)\.claude\/plugins\//i,
    globalEnvKeys: ['CLAUDE_CONFIG_DIR'],
  },
  {
    host: 'codex',
    pluginEnvKeys: ['CODEX_PLUGIN_ROOT'],
    moduleDirPattern: /(?:^|\/)\.codex\/plugins\//i,
    globalEnvKeys: ['CODEX_HOME'],
  },
  {
    host: 'opencode',
    pluginEnvKeys: [],
    moduleDirPattern: /(?:^|\/)opencode\/plugins\//i,
    globalEnvKeys: ['OPENCODE_CONFIG_DIR'],
  },
];

/**
 * Hosts may pass unexpanded `${VAR}` templates through env vars. Those must be
 * treated as unset instead of being interpreted as host hints or paths.
 */
function cleanHostSetting(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('${')) return undefined;
  return trimmed;
}

export function normalizeHostHint(raw?: string): HostPlatform | undefined {
  const cleaned = cleanHostSetting(raw);
  if (!cleaned) return undefined;
  return HOST_HINT_ALIASES[cleaned.toLowerCase()];
}

export function detectHostPlatform(
  options: {
    hostHint?: string;
    env?: NodeJS.ProcessEnv;
    moduleDir?: string;
  } = {},
): HostPlatform {
  const explicitHint = normalizeHostHint(options.hostHint);
  if (explicitHint) return explicitHint;

  const env = options.env ?? process.env;
  const envHint = normalizeHostHint(env.AGENT_COMMANDER_HOST);
  if (envHint) return envHint;

  const cleanedModuleDir = cleanHostSetting(options.moduleDir);
  const normalizedModuleDir = cleanedModuleDir?.replace(/\\/g, '/');

  // 1. Host-injected plugin runtime env vars (strongest automatic signal).
  for (const rule of HOST_DETECTION_RULES) {
    if (rule.pluginEnvKeys.some((key) => cleanHostSetting(env[key]) !== undefined)) {
      return rule.host;
    }
  }

  // 2. Host-specific plugin installation path (immune to unrelated global env vars like CODEX_HOME).
  if (normalizedModuleDir) {
    for (const rule of HOST_DETECTION_RULES) {
      if (rule.moduleDirPattern.test(normalizedModuleDir)) {
        return rule.host;
      }
    }
  }

  // 3. Fallback to user-global config directory env vars.
  for (const rule of HOST_DETECTION_RULES) {
    if (rule.globalEnvKeys.some((key) => cleanHostSetting(env[key]) !== undefined)) {
      return rule.host;
    }
  }

  return 'antigravity';
}

export function supportsAntigravityHostSubagent(host: HostPlatform): boolean {
  return host === 'antigravity';
}

export function prefersWebPanelFallback(
  host: HostPlatform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = env.AGENT_COMMANDER_WEB_UI?.trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  return host === 'claude' || host === 'codex' || host === 'opencode';
}
