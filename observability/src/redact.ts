/**
 * Redaction and capture policy.
 *
 * Prompts, page snapshots and tool output can hold credentials and personal
 * data. Everything written to a span goes through `CapturePolicy` first.
 */

export type CaptureMode = 'full' | 'metadata-only';

export interface CapturePolicy {
  mode: CaptureMode;
  /** Strings longer than this are truncated (default 200_000 chars). */
  maxStringChars: number;
  /** Extra patterns to redact, on top of the built-in secret patterns. */
  extraPatterns: RegExp[];
}

const BUILT_IN_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:pk|sk)-lf-[A-Za-z0-9-]{16,}/g,
  /((?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

const DATA_URI = /data:(image|video|audio|application)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

export function defaultCapturePolicy(env: NodeJS.ProcessEnv = process.env): CapturePolicy {
  const configured = env.OBSERVABILITY_CAPTURE;
  if (configured !== undefined && configured !== 'metadata-only' && configured !== 'full') {
    throw new Error('OBSERVABILITY_CAPTURE must be "metadata-only" or "full"');
  }
  const mode = configured ?? 'metadata-only';
  return { mode, maxStringChars: 200_000, extraPatterns: [] };
}

export function redactString(text: string, extraPatterns: RegExp[] = []): string {
  let out = text.replace(DATA_URI, (m) => `[media omitted: ${m.length} chars]`);
  for (const pattern of [...BUILT_IN_PATTERNS, ...extraPatterns]) {
    out = out.replace(pattern, (...args) => {
      // Keep the key for "password: x" style matches so the output stays readable.
      const keyGroup = typeof args[1] === 'string' && args[1].length < args[0].length ? args[1] : '';
      return `${keyGroup}[REDACTED]`;
    });
  }
  return out;
}

/** Deep-redacts any JSON-like value. Does not mutate the input. */
export function redactDeep(value: unknown, extraPatterns: RegExp[] = [], maxChars = Infinity): unknown {
  if (typeof value === 'string') {
    const redacted = redactString(value, extraPatterns);
    return redacted.length > maxChars
      ? `${redacted.slice(0, maxChars)}…[truncated ${redacted.length - maxChars} chars]`
      : redacted;
  }
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, extraPatterns, maxChars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, extraPatterns, maxChars)]),
    );
  }
  return value;
}

/** Value to attach as a span input/output/content field. */
export function capture(policy: CapturePolicy, value: unknown): unknown {
  if (policy.mode === 'metadata-only') return summarizeShape(value);
  return redactDeep(value, policy.extraPatterns, policy.maxStringChars);
}

export function captureError(policy: CapturePolicy, message: string): string {
  if (policy.mode === 'metadata-only') return '[error details omitted]';
  const redacted = redactString(message, policy.extraPatterns);
  return redacted.length > policy.maxStringChars
    ? `${redacted.slice(0, policy.maxStringChars)}…[truncated ${redacted.length - policy.maxStringChars} chars]`
    : redacted;
}

/** Keeps value sizes but drops content, including arbitrary object keys. */
function summarizeShape(value: unknown): unknown {
  if (typeof value === 'string') return `[omitted: ${value.length} chars]`;
  if (Array.isArray(value)) return `[omitted: ${value.length} items]`;
  if (value && typeof value === 'object') return `[omitted: ${Object.keys(value).length} fields]`;
  return value == null ? value : '[omitted]';
}
