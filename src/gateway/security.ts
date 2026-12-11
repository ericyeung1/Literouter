import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * Request fields that could steer upstream destinations or inject caller credentials.
 * Explicitly rejected (HTTP 400) on all inference endpoints.
 */
export const FORBIDDEN_REQUEST_OVERRIDE_FIELDS = [
  'base_url',
  'api_base',
  'api_key',
  'provider_url',
  'custom_llm_provider',
  'upstream_url',
  'extra_headers',
  'upstream_headers',
] as const;

export function detectForbiddenRequestOverrides(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const record = body as Record<string, unknown>;
  const found: string[] = [];
  for (const field of FORBIDDEN_REQUEST_OVERRIDE_FIELDS) {
    if (record[field] !== undefined && record[field] !== null && record[field] !== '') {
      found.push(field);
    }
  }
  return found;
}

/**
 * Timing-safe token equality using SHA-256 digests so length differences cannot leak timing.
 */
export function timingSafeTokenEquals(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const hashA = crypto.createHash('sha256').update(candidate).digest();
  const hashB = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Scrubs common API key patterns and explicit secret canaries from logs and error payloads.
 */
export function redactSecrets(input: string, knownSecrets: Iterable<string> = []): string {
  if (!input) return input;
  let out = input;

  for (const raw of knownSecrets) {
    const trimmed = raw?.trim();
    if (trimmed && trimmed.length >= 6) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }

  // Common bearer / API key prefixes (OpenAI, Groq, LiteGate, Google AI, Anthropic, GitHub, HuggingFace)
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  out = out.replace(/\b(sk|gsk|lgw|adm|ghp|hf|xai|csk|nvapi)-[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]');
  out = out.replace(/\b(lgw|gsk|adm)_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED]');
  return out;
}

/**
 * Parses Express `trust proxy` configuration explicitly from TRUSTED_PROXIES env var.
 * Defaults to `false` so X-Forwarded-For is never blindly trusted.
 */
export function parseTrustedProxies(
  raw: string | undefined,
): boolean | number | string | string[] {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'false' || trimmed === '0') return false;
  if (trimmed.toLowerCase() === 'true') return 1; // Bounded single hop rather than unbounded true
  if (
    trimmed === 'loopback' ||
    trimmed === 'linklocal' ||
    trimmed === 'uniquelocal'
  ) {
    return trimmed;
  }
  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Math.min(10, Number(trimmed)));
  }
  const list = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : false;
}

/**
 * Loads provider/gateway secrets exclusively from injected environment variables
 * and an optional mounted secrets file (e.g., Docker /run/secrets/literoute.json or .env format).
 * Never loads secrets from committed repository configuration files.
 */
export function loadInjectedSecrets(
  env: Record<string, string | undefined>,
  secretsFilePath?: string,
): Record<string, string> {
  const merged: Record<string, string> = {};

  if (secretsFilePath && secretsFilePath.trim()) {
    const resolved = secretsFilePath.trim();
    if (fs.existsSync(resolved)) {
      const content = fs.readFileSync(resolved, 'utf8').trim();
      if (content.startsWith('{')) {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            merged[k] = v.trim();
          }
        }
      } else {
        for (const line of content.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean || clean.startsWith('#')) continue;
          const eq = clean.indexOf('=');
          if (eq <= 0) continue;
          const key = clean.slice(0, eq).trim();
          const val = clean.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (key && val) merged[key] = val;
        }
      }
    }
  }

  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && v.trim()) {
      merged[k] = v.trim();
    }
  }

  return merged;
}
