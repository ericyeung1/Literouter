import type { VirtualKeyRecord } from './types';

/**
 * Identity headers that end-user clients or untrusted reverse proxies might forge.
 * The gateway ALWAYS discards these and NEVER forwards them to upstream providers.
 */
export const UNTRUSTED_IDENTITY_HEADERS = [
  'x-user-id',
  'x-forwarded-user',
  'x-remote-user',
  'x-end-user',
  'x-auth-user',
  'x-authenticated-user',
  'x-client-user',
  'x-impersonate-user',
  'x-forwarded-email',
  // Retired ecosystem headers (ECOSYSTEM_CONTRACTS.md §3)
  'x-user-subject',
  'x-app-id',
  'x-terminal-user',
  'x-terminal-client',
] as const;

const SAFE_APP_USER_ID_RE = /^[a-zA-Z0-9._@-]{1,128}$/;

export interface AttributionResult {
  valid: boolean;
  attributedUser?: string;
  discardedHeaders: string[];
  error?: string;
}

/**
 * Resolves per-user attribution ONLY from an authenticated app backend key (`allowUserAttribution === true`)
 * via the `X-App-User-Id` header, forcibly namespaced by the key's `appId` and `environment`
 * so one application cannot spoof another application or environment.
 * All client-supplied identity headers are explicitly discarded.
 */
export function resolveBackendUserAttribution(
  headers: Record<string, string | string[] | undefined>,
  virtualKey: VirtualKeyRecord,
): AttributionResult {
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const keyLower = k.toLowerCase();
    const val = Array.isArray(v) ? v[0] : v;
    if (typeof val === 'string') {
      normalized[keyLower] = val;
    }
  }

  const discardedHeaders: string[] = [];
  for (const untrusted of UNTRUSTED_IDENTITY_HEADERS) {
    if (normalized[untrusted] !== undefined && normalized[untrusted].trim() !== '') {
      discardedHeaders.push(untrusted);
    }
  }

  const rawAppUser = normalized['x-app-user-id'];
  if (rawAppUser === undefined || rawAppUser.trim() === '') {
    return { valid: true, attributedUser: undefined, discardedHeaders };
  }

  if (!virtualKey.allowUserAttribution) {
    discardedHeaders.push('x-app-user-id');
    return { valid: true, attributedUser: undefined, discardedHeaders };
  }

  // Reject CRLF, whitespace, colons (namespace delimiter), or oversized identifiers
  if (/[\r\n\s:]/.test(rawAppUser) || !SAFE_APP_USER_ID_RE.test(rawAppUser)) {
    return {
      valid: false,
      discardedHeaders,
      error:
        'Invalid X-App-User-Id header. Must match /^[a-zA-Z0-9._@-]{1,128}$/ without colons or whitespace.',
    };
  }

  const appScope = (virtualKey.appId || virtualKey.id).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const envScope = (virtualKey.environment || 'local').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return {
    valid: true,
    attributedUser: `${appScope}:${envScope}:${rawAppUser}`,
    discardedHeaders,
  };
}
