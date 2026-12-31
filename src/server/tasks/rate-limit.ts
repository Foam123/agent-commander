export type UpstreamRateLimitKind = 'transient_rate_limit' | 'hard_quota_exhausted';

export interface UpstreamRateLimitClassification {
  kind: UpstreamRateLimitKind;
  retryAfterMs?: number;
  summary: string;
}

const MIN_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 120_000;
const DEFAULT_RETRY_DELAY_MS = 15_000;

const HARD_QUOTA_PATTERNS: RegExp[] = [
  /insufficient[_\s]quota/i,
  /billing\s+hard\s+limit/i,
  /credit balance is too low/i,
  /quota exceeded for agent/i,
  /enforcement\s*=\s*block/i,
  /individual quota reached/i,
  /\bresets?\s+in\s+\d+\s*h(?:ours?)?\b/i,
  /\bdaily\s+(?:token|cost)\s+limit\b/i,
  /\bmonthly\s+(?:token|cost)\s+limit\b/i,
];

const TRANSIENT_RATE_LIMIT_PATTERNS: RegExp[] = [
  /\b429\b/,
  /rate[_\s-]?limit[_\s-]?error/i,
  /\btpm[_\s-]?limited\b/i,
  /\brpm[_\s-]?limited\b/i,
  /too many requests/i,
  /rate limit exceeded/i,
  /\bresource[_\s-]?exhausted\b/i,
];

function clampRetryDelayMs(ms: number): number {
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, Math.round(ms)));
}

function parseRetryAfterMs(message: string): number | undefined {
  const retryAfterHeader = /Retry-After\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(message);
  if (retryAfterHeader?.[1]) {
    const seconds = Number.parseFloat(retryAfterHeader[1]);
    if (Number.isFinite(seconds)) {
      return clampRetryDelayMs(seconds * 1000);
    }
  }

  const retryIn = /retry in\s+(\d+(?:\.\d+)?)\s*(ms|seconds?|secs?|s)\b/i.exec(message);
  if (retryIn?.[1] && retryIn[2]) {
    const value = Number.parseFloat(retryIn[1]);
    const unit = retryIn[2].toLowerCase();
    if (Number.isFinite(value)) {
      return clampRetryDelayMs(unit === 'ms' ? value : value * 1000);
    }
  }

  const resetsIn = /resets in\s+(\d+)\s*s\b/i.exec(message);
  if (resetsIn?.[1]) {
    const seconds = Number.parseInt(resetsIn[1], 10);
    if (Number.isFinite(seconds)) {
      return clampRetryDelayMs(seconds * 1000);
    }
  }

  return undefined;
}

export function classifyUpstreamRateLimit(
  errorMessage?: string,
): UpstreamRateLimitClassification | undefined {
  const message = typeof errorMessage === 'string' ? errorMessage.trim() : '';
  if (!message) {
    return undefined;
  }

  if (HARD_QUOTA_PATTERNS.some((pattern) => pattern.test(message))) {
    return {
      kind: 'hard_quota_exhausted',
      summary:
        'Upstream hard quota exhausted (hard_quota_exhausted); switch to another agent or wait for the quota reset.',
    };
  }

  if (TRANSIENT_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(message))) {
    const retryAfterMs = parseRetryAfterMs(message) ?? DEFAULT_RETRY_DELAY_MS;
    return {
      kind: 'transient_rate_limit',
      retryAfterMs,
      summary: `Upstream transient rate limit (transient_rate_limit); retry after approximately ${retryAfterMs}ms.`,
    };
  }

  return undefined;
}
