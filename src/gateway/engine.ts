import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { syncVirtualKeyBudgetRollover } from './quota';
import type {
  CapturedMessage,
  ModelAliasGroup,
  ModelGroupTarget,
  PromptCompressionMode,
  PromptIntent,
  ProviderConfig,
  RequestLogEntry,
  RouterSettings,
  TrafficBucket,
  VirtualKeyRecord,
} from './types';

export interface UrlValidationResult {
  valid: boolean;
  reason?: string;
}

export interface GatewayChatMessage {
  role: string;
  content: string;
}

/**
 * Validates custom upstream provider URLs against SSRF vectors.
 * Requires HTTPS and blocks loopback, link-local metadata, and private RFC1918/IPv6 ranges.
 */
export function validateProviderUrl(rawUrl: string): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Base URL is required.' };
  }

  let parsed: URL;
  try {
    const normalizedForParse = trimmed.replace('{account_id}', 'account-id');
    parsed = new URL(normalizedForParse);
  } catch {
    return { valid: false, reason: 'Enter a valid URL (e.g., https://api.groq.com/openai/v1).' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Only HTTPS endpoints are permitted for upstream providers.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || !host.includes('.')) {
    return { valid: false, reason: 'Hostname must be a public fully-qualified domain name.' };
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return { valid: false, reason: 'Loopback and internal metadata hosts are blocked.' };
  }

  if (
    host === '::1' ||
    host === '::' ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd')
  ) {
    return { valid: false, reason: 'Private or loopback IPv6 addresses are blocked.' };
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    if (isPrivateOrReservedIp(host)) {
      return { valid: false, reason: 'Private, loopback, and metadata IP ranges are blocked.' };
    }
  }

  return { valid: true };
}

/**
 * Checks whether a literal IPv4 or IPv6 address (including IPv4-mapped IPv6 like ::ffff:127.0.0.1)
 * belongs to a loopback, RFC1918 private, link-local/metadata, CGNAT, or reserved range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Strip IPv6 zone index if present
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);

  // Unwrap IPv4-mapped IPv6 addresses (::ffff:a.b.c.d or ::ffff:xxxx:yyyy)
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) {
      ip = mapped;
    } else {
      const hexParts = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped);
      if (hexParts) {
        const hi = parseInt(hexParts[1], 16);
        const lo = parseInt(hexParts[2], 16);
        ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      }
    }
  }

  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    const firstHextet = ip.split(':')[0] || '0';
    const val = parseInt(firstHextet, 16);
    if (!Number.isFinite(val)) return true;
    // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast), 0000::/8
    if ((val & 0xfe00) === 0xfc00) return true;
    if ((val & 0xffc0) === 0xfe80) return true;
    if ((val & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

/**
 * Validates a provider URL syntactically AND resolves its DNS records to block
 * DNS-rebinding SSRF attacks targeting loopback, RFC1918 private, or metadata IPs.
 */
export async function validateProviderUrlWithDns(
  rawUrl: string,
  opts?: { lookup?: DnsLookupFn },
): Promise<UrlValidationResult> {
  const staticCheck = validateProviderUrl(rawUrl);
  if (!staticCheck.valid) return staticCheck;

  const parsed = new URL(rawUrl.trim().replace('{account_id}', 'account-id'));
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { valid: false, reason: 'Resolved IP address is in a blocked private/loopback range.' };
    }
    return { valid: true };
  }

  const lookupFn: DnsLookupFn =
    opts?.lookup ?? ((hostname) => dns.lookup(hostname, { all: true, verbatim: true }));

  try {
    const records = await lookupFn(host);
    if (!Array.isArray(records) || records.length === 0) {
      return { valid: false, reason: `DNS lookup returned no addresses for '${host}'.` };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return {
          valid: false,
          reason: `DNS resolution for '${host}' returned blocked private/loopback IP (${rec.address}).`,
        };
      }
    }
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      reason: `DNS lookup failed for '${host}': ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
}

export {
  COMMON_PORTS_BLOCKLIST,
  DEFAULT_DOCKER_GUI_PORT,
  DEFAULT_PROXY_PORT,
  isCommonPort,
  pickRandomUncommonPort,
  validateDockerGuiPort,
  validateProxyPort,
} from './ports';
import {
  DEFAULT_DOCKER_GUI_PORT,
  DEFAULT_PROXY_PORT,
  validateDockerGuiPort,
  validateProxyPort,
} from './ports';

/**
 * Normalizes a single allowed CORS origin (strict http/https scheme + host[:port], never wildcard '*').
 */
export function normalizeCorsOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Checks whether an incoming request Origin matches the exact configured CORS allowlist.
 * Never returns wildcard '*' for authenticated gateway endpoints.
 */
export function matchAllowedCorsOrigin(
  requestOrigin: string | undefined,
  allowedOrigins: string[],
): string | null {
  if (!requestOrigin) return null;
  const normalizedReq = normalizeCorsOrigin(requestOrigin);
  if (!normalizedReq) return null;
  for (const entry of allowedOrigins) {
    const normalizedAllowed = normalizeCorsOrigin(entry);
    if (normalizedAllowed && normalizedAllowed === normalizedReq) {
      return normalizedAllowed;
    }
  }
  return null;
}

/**
 * OmniRoute-inspired prompt compression: trims redundant whitespace, duplicate blank lines,
 * and verbose boilerplate filler before dispatching to free-tier providers with tight TPM limits.
 */
export function compressMessages(
  messages: GatewayChatMessage[],
  mode: PromptCompressionMode,
): { messages: GatewayChatMessage[]; tokensSaved: number; originalChars: number; compressedChars: number } {
  const originalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  if (mode === 'off') {
    return { messages, tokensSaved: 0, originalChars, compressedChars: originalChars };
  }

  const compressed = messages.map((m) => {
    let text = m.content;
    // Balanced: normalize line endings, collapse repeated spaces/tabs, cap blank lines to 1
    text = text.replace(/\r\n/g, '\n');
    text = text.replace(/[ \t]{2,}/g, ' ');
    text = text.replace(/\n{3,}/g, '\n\n');
    text = text
      .split('\n')
      .map((line) => line.trimEnd())
      .join('\n')
      .trim();

    if (mode === 'aggressive') {
      // Strip decorative ASCII divider rules (===, ---, ***) and conversational filler phrases
      text = text.replace(/^[-=*_]{5,}$/gm, '');
      text = text.replace(
        /\b(please note that|kindly be aware that|as an ai language model,?)\b/gi,
        '',
      );
      text = text.replace(/\n{2,}/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
    }

    return { role: m.role, content: text || m.content.trim() };
  });

  const compressedChars = compressed.reduce((sum, m) => sum + m.content.length, 0);
  const savedChars = Math.max(0, originalChars - compressedChars);
  const tokensSaved = Math.floor(savedChars / 4);

  return { messages: compressed, tokensSaved, originalChars, compressedChars };
}

export interface SemanticCacheTenantScope {
  virtualKeyId?: string;
  appId?: string;
  attributedUser?: string;
}

/**
 * Builds a deterministic normalized cache key for OmniRoute-style semantic/deterministic caching,
 * strictly isolated by tenant scope (`virtualKeyId`, `appId`, `attributedUser`) to prevent cross-tenant leaks.
 */
export function buildSemanticCacheKey(
  alias: string,
  messages: GatewayChatMessage[],
  temperature: number | undefined,
  tenant?: SemanticCacheTenantScope,
): string {
  const normalized = messages.map((m) => ({
    r: m.role.toLowerCase(),
    c: m.content.trim().replace(/\s+/g, ' ').toLowerCase(),
  }));
  const payload = JSON.stringify({
    a: alias.toLowerCase(),
    t: typeof temperature === 'number' ? Number(temperature.toFixed(2)) : 0,
    ...(tenant
      ? {
          k: tenant.virtualKeyId ?? '',
          app: tenant.appId ?? '',
          u: tenant.attributedUser ?? '',
        }
      : {}),
    m: normalized,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export interface AnthropicMessagesRequest {
  model?: string;
  system?: string | Array<{ type: string; text?: string }>;
  messages?: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string }>;
  }>;
  max_tokens?: number;
  temperature?: number;
}

/**
 * Translates an Anthropic `/v1/messages` request (used by Claude Code and Anthropic SDKs)
 * into LiteGate's normalized OpenAI-style messages payload.
 */
export function translateAnthropicToOpenAI(body: AnthropicMessagesRequest): {
  model: string;
  messages: GatewayChatMessage[];
  maxTokens?: number;
  temperature?: number;
} {
  const messages: GatewayChatMessage[] = [];

  if (typeof body.system === 'string' && body.system.trim()) {
    messages.push({ role: 'system', content: body.system.trim() });
  } else if (Array.isArray(body.system)) {
    const sysText = body.system
      .map((b) => (typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || typeof msg.role !== 'string') continue;
      if (typeof msg.content === 'string') {
        messages.push({ role: msg.role, content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const text = msg.content
          .map((part) => (typeof part.text === 'string' ? part.text : ''))
          .filter(Boolean)
          .join('\n');
        if (text) messages.push({ role: msg.role, content: text });
      }
    }
  }

  return {
    model:
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : 'coding-free',
    messages,
    maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
    temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
  };
}

/**
 * Formats an upstream completion into an Anthropic `/v1/messages` compatible response body.
 */
export function formatAnthropicMessageResponse(params: {
  requestId: string;
  model: string;
  content: string;
  promptTokens: number;
  completionTokens: number;
  xLitegate: Record<string, unknown>;
}) {
  return {
    id: `msg_${params.requestId}`,
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: [{ type: 'text', text: params.content }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: params.promptTokens,
      output_tokens: params.completionTokens,
    },
    x_litegate: params.xLitegate,
  };
}

/**
 * Evaluates effective circuit breaker state at timestamp `now`.
 */
export function getEffectiveCircuitState(
  provider: ProviderConfig,
  router: RouterSettings,
  now: number,
): 'closed' | 'open' | 'half-open' {
  if (provider.circuitState !== 'open' || provider.circuitOpenedAt === null) {
    return provider.circuitState;
  }
  const cooldownMs = Math.max(5, router.circuitCooldownSec) * 1000;
  if (now - provider.circuitOpenedAt >= cooldownMs) {
    return 'half-open';
  }
  return 'open';
}

export function getCircuitRemainingSec(
  provider: ProviderConfig,
  router: RouterSettings,
  now: number,
): number {
  if (provider.circuitState !== 'open' || provider.circuitOpenedAt === null) {
    return 0;
  }
  const cooldownMs = Math.max(5, router.circuitCooldownSec) * 1000;
  const remaining = cooldownMs - (now - provider.circuitOpenedAt);
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

/**
 * Computes effective provider requests in the trailing 60-second window (decaying stale timestamps).
 */
export function getEffectiveRequestsLastMinute(provider: ProviderConfig, now: number): number {
  const cutoff = now - 60_000;
  if (Array.isArray(provider.recentRequestTimestamps)) {
    return provider.recentRequestTimestamps.filter((ts) => ts > cutoff).length;
  }
  if (typeof provider.lastUsedAt === 'number' && provider.lastUsedAt <= cutoff) {
    return 0;
  }
  return provider.requestsLastMinute || 0;
}

/**
 * Updates provider health, rolling latency, decaying 60s request rate, and circuit breaker state after an attempt.
 */
export function recordProviderOutcome(
  provider: ProviderConfig,
  outcome: { success: boolean; latencyMs: number; tokensUsed?: number; errorMessage?: string },
  router: RouterSettings,
  now: number,
): ProviderConfig {
  const next = { ...provider };
  const cutoff = now - 60_000;
  const freshTimestamps = (Array.isArray(next.recentRequestTimestamps)
    ? next.recentRequestTimestamps
    : []
  ).filter((ts) => ts > cutoff);
  freshTimestamps.push(now);
  next.recentRequestTimestamps = freshTimestamps;
  next.lastUsedAt = now;
  next.totalRequests += 1;
  next.requestsLastMinute = freshTimestamps.length;

  if (outcome.success) {
    next.consecutiveFailures = 0;
    next.circuitState = 'closed';
    next.circuitOpenedAt = null;
    next.lastError = null;
    next.totalTokens += outcome.tokensUsed ?? 0;
    next.avgLatencyMs =
      next.avgLatencyMs > 0
        ? Math.round(next.avgLatencyMs * 0.75 + outcome.latencyMs * 0.25)
        : Math.round(outcome.latencyMs);
  } else {
    next.totalErrors += 1;
    next.consecutiveFailures += 1;
    next.lastError = outcome.errorMessage ?? 'Upstream provider error';
    if (next.consecutiveFailures >= Math.max(1, router.circuitFailureThreshold)) {
      next.circuitState = 'open';
      next.circuitOpenedAt = now;
    }
  }

  return next;
}

export interface RoutedCandidate {
  target: ModelGroupTarget;
  provider: ProviderConfig;
  skippedReason?: string;
}

export interface SmartRouteContext {
  messages?: GatewayChatMessage[];
  estimatedInputTokens?: number;
  maxTokens?: number;
  credentialReadyIds?: Set<string>;
  requiresTools?: boolean;
  requiresStructuredOutput?: boolean;
  requiresStreaming?: boolean;
}

/**
 * Parses human-readable context window strings ("32k", "128k", "256k", "1M", "2M")
 * into exact token capacities.
 */
export function parseContextWindowTokens(contextWindow: string): number {
  const cleaned = (contextWindow || '').trim().toUpperCase();
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!match) return 64_000;
  const num = Number(match[1]);
  const unit = match[2];
  if (unit === 'M') return Math.round(num * 1_000_000);
  if (unit === 'K') return Math.round(num * 1_000);
  return Math.max(4_096, Math.round(num));
}

function formatTokenCountShort(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(tokens);
}

/**
 * Deterministically classifies prompt intent to power smart multi-provider routing.
 */
export function classifyPromptIntent(
  messages: GatewayChatMessage[] | undefined,
  estimatedInputTokens = 0,
): PromptIntent {
  if (estimatedInputTokens >= 24_000) {
    return 'long-context';
  }
  const combined = (messages ?? []).map((m) => m.content || '').join('\n');
  if (combined.length >= 96_000) {
    return 'long-context';
  }
  const lower = combined.toLowerCase();
  const codingSignals =
    /```|\bfunction\b|\bconst\b|\bimport\b|\bclass\b|\btypescript\b|\bpython\b|\brust\b|\bdockerfile\b|\bsql\b|\brefactor\b|\bstack trace\b|\bregex\b|\bapi endpoint\b|\bunit test\b|\bgit diff\b/;
  if (codingSignals.test(lower)) {
    return 'coding';
  }
  const reasoningSignals =
    /\bstep[- ]by[- ]step\b|\broot cause\b|\bprove\b|\bderive\b|\btrade[- ]?offs?\b|\barchitecture\b|\bcompare\b|\bdebug\b|\banalyze\b|\btheorem\b|\bmath\b|\balgorithm\b/;
  if (reasoningSignals.test(lower)) {
    return 'reasoning';
  }
  return 'fast-chat';
}

const CODING_PROVIDER_IDS = new Set([
  'mistral',
  'cloudflare',
  'groq',
  'hyperbolic',
  'deepinfra',
  'fireworks',
  'scaleway',
  'gemini',
  'openrouter',
  'github-models',
]);

const REASONING_PROVIDER_IDS = new Set([
  'groq',
  'sambanova',
  'together',
  'openrouter',
  'chutes',
  'novita',
  'nebius',
  'gemini',
  'fireworks',
  'dashscope-qwen',
]);

function scoreSmartCandidate(
  candidate: RoutedCandidate,
  intent: PromptIntent,
  requiredTokens: number,
  credentialReadyIds?: Set<string>,
): { score: number; reason: string } {
  const { provider } = candidate;
  const ctxTokens = parseContextWindowTokens(provider.contextWindow);
  const isReady = credentialReadyIds
    ? credentialReadyIds.has(provider.id)
    : !provider.requiresApiKey || Boolean(provider.credentialReady);

  let score = 0;
  const reasons: string[] = [];

  // 1. Strongly prefer pools that are actually ready to serve live traffic (keyless or configured secret)
  if (isReady) {
    score += 40;
    reasons.push(provider.requiresApiKey ? 'secret ready' : 'zero-key ready');
  } else {
    score -= 20;
  }

  // 2. Intent affinity
  if (intent === 'long-context') {
    if (ctxTokens >= 1_000_000) {
      score += 55;
      reasons.push('1M ctx window');
    } else if (ctxTokens >= 200_000) {
      score += 42;
      reasons.push(`${provider.contextWindow} ctx window`);
    } else if (ctxTokens >= 128_000) {
      score += 28;
      reasons.push('128k ctx fit');
    }
  } else if (intent === 'coding') {
    if (CODING_PROVIDER_IDS.has(provider.id)) {
      score += 24;
      reasons.push('coding specialist');
    }
  } else if (intent === 'reasoning') {
    if (REASONING_PROVIDER_IDS.has(provider.id)) {
      score += 24;
      reasons.push('reasoning pool');
    }
  } else {
    // fast-chat prefers ultra-low latency LPU/wafer hosts
    if (provider.category === 'lpu-wafer') {
      score += 22;
      reasons.push('ultra-low latency');
    }
  }

  // 3. Context headroom bonus when prompt is sizable (> 16k tokens)
  if (requiredTokens >= 16_000 && ctxTokens >= requiredTokens * 1.5) {
    score += 12;
  }

  // 4. Latency & RPM saturation penalties
  const latencyPenalty = Math.min(25, Math.round(provider.avgLatencyMs / 40));
  score -= latencyPenalty;

  const rpmSaturation = provider.requestsLastMinute / Math.max(1, provider.rpmLimit);
  score -= Math.round(rpmSaturation * 20);
  if (rpmSaturation < 0.35) {
    reasons.push(`${provider.avgLatencyMs}ms avg`);
  }

  // 5. Recent failure penalty & priority tie-breaker
  score -= provider.consecutiveFailures * 15;
  score -= provider.priority * 2;

  return {
    score,
    reason: `Smart [${intent}] · ${reasons.slice(0, 3).join(' · ') || `${provider.avgLatencyMs}ms avg`}`,
  };
}

/**
 * Builds the ordered execution chain for a requested model alias or direct provider/model ID.
 * Supports context-window filtering, automatic large-context escalation, and intent-aware smart routing.
 */
export function selectCandidateChain(
  requestedModel: string,
  modelGroups: ModelAliasGroup[],
  providers: ProviderConfig[],
  router: RouterSettings,
  now: number,
  seedIndex = 0,
  smartContext?: SmartRouteContext,
): {
  eligible: RoutedCandidate[];
  skipped: RoutedCandidate[];
  resolvedAlias: string;
  detectedIntent: PromptIntent;
  routingReason?: string;
  unsupportedCapabilityReason?: string;
} {
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const group = modelGroups.find(
    (g) => g.alias.toLowerCase() === requestedModel.trim().toLowerCase(),
  );

  const estimatedInputTokens = smartContext?.estimatedInputTokens ?? 0;
  const requiredTokens = estimatedInputTokens + Math.min(8_192, smartContext?.maxTokens ?? 0);
  const detectedIntent = classifyPromptIntent(smartContext?.messages, estimatedInputTokens);
  const requiresTools = smartContext?.requiresTools === true;
  const requiresStructuredOutput = smartContext?.requiresStructuredOutput === true;
  const requiresStreaming = smartContext?.requiresStreaming === true;

  let rawTargets: ModelGroupTarget[] = [];
  let resolvedAlias = requestedModel.trim();

  if (group) {
    rawTargets = [...group.targets];
    resolvedAlias = group.alias;
  } else {
    const slashIdx = requestedModel.indexOf('/');
    if (slashIdx > 0) {
      const prefix = requestedModel.slice(0, slashIdx).toLowerCase();
      const rest = requestedModel.slice(slashIdx + 1);
      if (providerMap.has(prefix)) {
        rawTargets = [{ providerId: prefix, upstreamModel: rest }];
      }
    }
    if (rawTargets.length === 0) {
      const matchedProviders = providers.filter(
        (p) =>
          p.defaultModel === requestedModel ||
          p.recommendedModels.includes(requestedModel),
      );
      if (matchedProviders.length > 0) {
        rawTargets = matchedProviders.map((p) => ({
          providerId: p.id,
          upstreamModel: requestedModel,
        }));
      }
    }
  }

  // Never auto-escalate strict/private policy aliases onto unapproved external pools
  const isStrictPolicyGroup = Boolean(
    group?.strictTargets || group?.privacyClass === 'private-no-cache',
  );

  const shouldAutoEscalate =
    !isStrictPolicyGroup &&
    router.autoEscalateLargeContext !== false &&
    (requiredTokens >= 24_000 || resolvedAlias === 'auto-smart' || resolvedAlias === 'long-context-free');

  if (shouldAutoEscalate) {
    const existingIds = new Set(rawTargets.map((t) => t.providerId));
    const overflowProviders = providers
      .filter((p) => {
        if (existingIds.has(p.id) || !p.enabled) return false;
        const cap = parseContextWindowTokens(p.contextWindow);
        return requiredTokens > 0 ? cap >= requiredTokens : cap >= 128_000;
      })
      .sort(
        (a, b) =>
          parseContextWindowTokens(b.contextWindow) - parseContextWindowTokens(a.contextWindow) ||
          a.priority - b.priority,
      );
    for (const p of overflowProviders) {
      rawTargets.push({ providerId: p.id, upstreamModel: p.defaultModel });
    }
  }

  const eligible: RoutedCandidate[] = [];
  const skipped: RoutedCandidate[] = [];
  let skippedForCapabilityCount = 0;

  for (const target of rawTargets) {
    const provider = providerMap.get(target.providerId);
    if (!provider) continue;

    if (!provider.enabled) {
      skipped.push({ target, provider, skippedReason: 'Provider disabled in gateway settings' });
      continue;
    }

    const circuit = getEffectiveCircuitState(provider, router, now);
    if (circuit === 'open') {
      const rem = getCircuitRemainingSec(provider, router, now);
      skipped.push({
        target,
        provider,
        skippedReason: `Circuit breaker open (${rem}s cooldown remaining)`,
      });
      continue;
    }

    // Hard capability guard: fallbacks MUST NOT silently drop tool calling, structured output, or streaming
    const targetSupportsTools = target.supportsTools ?? group?.capabilities?.tools ?? false;
    const targetSupportsStructured =
      target.supportsStructuredOutput ?? group?.capabilities?.structuredOutput ?? false;
    const targetSupportsStreaming = target.supportsStreaming ?? group?.capabilities?.streaming ?? true;

    if (requiresTools && !targetSupportsTools) {
      skippedForCapabilityCount += 1;
      skipped.push({ target, provider, skippedReason: 'Lacks required tool calling support' });
      continue;
    }
    if (requiresStructuredOutput && !targetSupportsStructured) {
      skippedForCapabilityCount += 1;
      skipped.push({ target, provider, skippedReason: 'Lacks required structured output support' });
      continue;
    }
    if (requiresStreaming && !targetSupportsStreaming) {
      skippedForCapabilityCount += 1;
      skipped.push({ target, provider, skippedReason: 'Lacks required streaming support' });
      continue;
    }

    // Hard context-window fit guard when large context is detected
    const providerCtxTokens = parseContextWindowTokens(provider.contextWindow);
    if (requiredTokens > 0 && requiredTokens > providerCtxTokens) {
      skipped.push({
        target,
        provider,
        skippedReason: `Context too large (${formatTokenCountShort(requiredTokens)} tok > ${provider.contextWindow} window)`,
      });
      continue;
    }

    eligible.push({ target, provider });
  }

  let unsupportedCapabilityReason: string | undefined;
  if (eligible.length === 0 && skippedForCapabilityCount > 0) {
    const missing: string[] = [];
    if (requiresTools) missing.push('tools');
    if (requiresStructuredOutput) missing.push('structured_output');
    if (requiresStreaming) missing.push('streaming');
    unsupportedCapabilityReason = `No eligible provider for alias '${resolvedAlias}' supports required capability: ${missing.join(', ')}.`;
  }

  let routingReason: string | undefined;
  const useSmartScoring = router.strategy === 'smart-auto' || resolvedAlias === 'auto-smart';

  if (useSmartScoring) {
    const scored = eligible.map((cand) => ({
      cand,
      ...scoreSmartCandidate(cand, detectedIntent, requiredTokens, smartContext?.credentialReadyIds),
    }));
    scored.sort((a, b) => b.score - a.score);
    eligible.length = 0;
    for (const item of scored) {
      eligible.push(item.cand);
    }
    if (scored[0]) {
      routingReason =
        requiredTokens >= 24_000
          ? `${scored[0].reason} · ${formatTokenCountShort(requiredTokens)} tok context fitted`
          : scored[0].reason;
    }
  } else if (router.strategy === 'lowest-latency') {
    eligible.sort((a, b) => a.provider.avgLatencyMs - b.provider.avgLatencyMs);
  } else if (router.strategy === 'least-used') {
    eligible.sort((a, b) => {
      const utilA = a.provider.requestsLastMinute / Math.max(1, a.provider.rpmLimit);
      const utilB = b.provider.requestsLastMinute / Math.max(1, b.provider.rpmLimit);
      return utilA - utilB || a.provider.priority - b.provider.priority;
    });
  } else if (router.strategy === 'weighted' && eligible.length > 1) {
    const totalWeight = eligible.reduce((sum, c) => sum + Math.max(1, c.provider.weight), 0);
    let cursor = Math.abs(seedIndex) % totalWeight;
    let pickIdx = 0;
    for (let i = 0; i < eligible.length; i++) {
      cursor -= Math.max(1, eligible[i].provider.weight);
      if (cursor < 0) {
        pickIdx = i;
        break;
      }
    }
    if (pickIdx > 0) {
      const [chosen] = eligible.splice(pickIdx, 1);
      eligible.unshift(chosen);
    }
  } else {
    eligible.sort((a, b) => {
      if (group) {
        const idxA = group.targets.findIndex((t) => t.providerId === a.target.providerId);
        const idxB = group.targets.findIndex((t) => t.providerId === b.target.providerId);
        const safeA = idxA === -1 ? 999 : idxA;
        const safeB = idxB === -1 ? 999 : idxB;
        return safeA - safeB;
      }
      return a.provider.priority - b.provider.priority;
    });
  }

  return {
    eligible,
    skipped,
    resolvedAlias,
    detectedIntent,
    routingReason,
    unsupportedCapabilityReason,
  };
}

export interface RateLimitCheckResult {
  allowed: boolean;
  httpStatus: number;
  reason?: string;
  retryAfterSec?: number;
  currentRpm: number;
  currentTpm: number;
  prunedWindow: VirtualKeyRecord['recentWindow'];
}

export function checkKeyRateLimitAndBudget(
  key: VirtualKeyRecord,
  requestedAlias: string,
  estimatedTokens: number,
  router: RouterSettings,
  now: number,
): RateLimitCheckResult {
  const cutoff = now - 60_000;
  const prunedWindow = key.recentWindow.filter((s) => s.timestamp > cutoff);
  const currentRpm = prunedWindow.length;
  const currentTpm = prunedWindow.reduce((sum, s) => sum + s.tokens, 0);

  if (!key.active) {
    return {
      allowed: false,
      httpStatus: 401,
      reason: 'Virtual API key has been revoked or disabled.',
      currentRpm,
      currentTpm,
      prunedWindow,
    };
  }

  if (
    !key.allowedAliases.includes('*') &&
    !key.allowedAliases.some((a) => a.toLowerCase() === requestedAlias.toLowerCase())
  ) {
    return {
      allowed: false,
      httpStatus: 403,
      reason: `Virtual key '${key.name}' is not permitted to access model alias '${requestedAlias}'.`,
      currentRpm,
      currentTpm,
      prunedWindow,
    };
  }

  if (router.enableRateLimiting) {
    if (currentRpm >= key.rpmLimit) {
      const oldest = prunedWindow[0]?.timestamp ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
      return {
        allowed: false,
        httpStatus: 429,
        reason: `Virtual key RPM limit (${key.rpmLimit} req/min) exceeded. Retry in ${retryAfterSec}s.`,
        retryAfterSec,
        currentRpm,
        currentTpm,
        prunedWindow,
      };
    }

    if (currentTpm + estimatedTokens > key.tpmLimit) {
      const oldest = prunedWindow[0]?.timestamp ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
      return {
        allowed: false,
        httpStatus: 429,
        reason: `Virtual key TPM limit (${key.tpmLimit.toLocaleString()} tok/min) exceeded. Retry in ${retryAfterSec}s.`,
        retryAfterSec,
        currentRpm,
        currentTpm,
        prunedWindow,
      };
    }
  }

  if (router.enableCostTracking && key.hardBudgetCap) {
    syncVirtualKeyBudgetRollover(key, now);
    if (key.dailyCostUsd >= key.dailyBudgetUsd) {
      return {
        allowed: false,
        httpStatus: 402,
        reason: `Daily budget cap ($${key.dailyBudgetUsd.toFixed(2)}) reached for key '${key.name}'.`,
        currentRpm,
        currentTpm,
        prunedWindow,
      };
    }
    if (key.monthlyCostUsd >= key.monthlyBudgetUsd) {
      return {
        allowed: false,
        httpStatus: 402,
        reason: `Monthly budget cap ($${key.monthlyBudgetUsd.toFixed(2)}) reached for key '${key.name}'.`,
        currentRpm,
        currentTpm,
        prunedWindow,
      };
    }
  }

  return {
    allowed: true,
    httpStatus: 200,
    currentRpm,
    currentTpm,
    prunedWindow,
  };
}

export function calculateRequestCost(
  promptTokens: number,
  completionTokens: number,
  provider: ProviderConfig,
): { costUsd: number; savedUsd: number } {
  const inputCost = (promptTokens / 1_000_000) * provider.inputCostPer1M;
  const outputCost = (completionTokens / 1_000_000) * provider.outputCostPer1M;
  const costUsd = Number((inputCost + outputCost).toFixed(6));

  const commercialEquivalent =
    ((promptTokens + completionTokens) / 1_000_000) * provider.commercialBaselinePer1M;
  const savedUsd = Number(Math.max(0, commercialEquivalent - costUsd).toFixed(6));

  return { costUsd, savedUsd };
}

export function generateLitellmYaml(
  providers: ProviderConfig[],
  modelGroups: ModelAliasGroup[],
  router: RouterSettings,
): string {
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const lines: string[] = [
    '# Auto-generated by LiteGate Control Plane',
    '# Compatible with LiteLLM Proxy, OmniRoute patterns & LiteGate Docker Container',
    '',
    'model_list:',
  ];

  for (const group of modelGroups) {
    for (const target of group.targets) {
      const p = providerMap.get(target.providerId);
      if (!p || !p.enabled) continue;
      const litellmModel =
        p.protocol === 'gemini-sdk'
          ? `gemini/${target.upstreamModel}`
          : `openai/${target.upstreamModel}`;
      lines.push(`  - model_name: ${group.alias}`);
      lines.push('    litellm_params:');
      lines.push(`      model: ${litellmModel}`);
      if (p.protocol !== 'gemini-sdk') {
        lines.push(`      api_base: ${p.baseUrl}`);
      }
      lines.push(
        p.requiresApiKey
          ? `      api_key: os.environ/${p.envVarName}`
          : '      api_key: not-required',
      );
      lines.push(`      rpm: ${p.rpmLimit}`);
      lines.push(`      weight: ${p.weight}`);
      lines.push(`      timeout: ${Math.round(router.timeoutMs / 1000)}`);
    }
  }

  const strategyMap: Record<RouterSettings['strategy'], string> = {
    'smart-auto': 'usage-based-routing-v2',
    priority: 'simple-shuffle',
    'lowest-latency': 'latency-based-routing',
    weighted: 'usage-based-routing-v2',
    'least-used': 'least-busy',
  };

  lines.push('');
  lines.push('router_settings:');
  lines.push(`  routing_strategy: ${strategyMap[router.strategy]}`);
  lines.push(`  num_retries: ${router.maxRetriesPerProvider}`);
  lines.push(`  timeout: ${Math.round(router.timeoutMs / 1000)}`);
  lines.push(`  allowed_fails: ${router.circuitFailureThreshold}`);
  lines.push(`  cooldown_time: ${router.circuitCooldownSec}`);
  lines.push(`  semantic_cache: ${router.enableSemanticCache}`);
  lines.push(`  cache_ttl_sec: ${router.cacheTtlSec}`);
  lines.push(`  idempotency_dedup: ${router.enableIdempotency}`);
  lines.push(`  prompt_compression: ${router.promptCompression}`);
  lines.push(`  auto_escalate_large_context: ${router.autoEscalateLargeContext}`);
  lines.push(`  max_context_tokens: ${router.maxContextTokens}`);
  lines.push('  enable_pre_call_checks: true');
  lines.push('');
  lines.push('general_settings:');
  lines.push('  disable_spend_logs: false');
  lines.push('  ui_access_mode: open_local_docker # No login UI');
  lines.push(`  enable_rate_limiting: ${router.enableRateLimiting}`);
  lines.push(`  enable_cost_tracking: ${router.enableCostTracking}`);

  return lines.join('\n') + '\n';
}

export function generateDockerfileContent(
  proxyPort = DEFAULT_PROXY_PORT,
  guiPort = DEFAULT_DOCKER_GUI_PORT,
): string {
  const safeGuiPort = validateDockerGuiPort(guiPort).valid ? guiPort : DEFAULT_DOCKER_GUI_PORT;
  const safeProxyPort = validateProxyPort(proxyPort, safeGuiPort).valid
    ? proxyPort
    : DEFAULT_PROXY_PORT;
  return `# LiteGate / Literoute — Pinned Self-Hosted AI Gateway Image
FROM node:22.14.0-alpine3.21 AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22.14.0-alpine3.21 AS runner
WORKDIR /app

ENV NODE_ENV=production
# Uncommon high ports by default to avoid conflicts with standard local services
ENV PORT=${safeGuiPort}
ENV PROXY_PORT=${safeProxyPort}
ENV PROXY_PORT_ENABLED=true
ENV DISABLE_INFERENCE_ON_ADMIN_PORT=true
ENV REQUIRE_ADMIN_AUTH=true
ENV DISABLE_DEMO_KEY=true
ENV LOCK_UPSTREAM_CATALOG=true
ENV TRUSTED_PROXIES=loopback
ENV MAX_REQUEST_BODY_BYTES=2097152
ENV SHUTDOWN_DRAIN_MS=10000
ENV GATEWAY_DATA_DIR=/data

COPY --from=builder /app/package*.json ./
RUN npm ci --omit=dev && npm install -g tsx@4.21.0

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/src/gateway ./src/gateway
COPY --from=builder /app/scripts ./scripts

RUN mkdir -p /data && chmod 700 /data && chown -R node:node /data /app
USER node

# ${safeGuiPort}: Admin Control Plane (private/loopback)  |  ${safeProxyPort}: Dedicated Inference Proxy (proxy-only)
EXPOSE ${safeGuiPort} ${safeProxyPort}

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \\
  CMD wget -qO- http://127.0.0.1:${safeProxyPort}/health/ready || exit 1

CMD ["tsx", "server.ts"]
`;
}

export function generateDockerComposeContent(
  proxyPort = DEFAULT_PROXY_PORT,
  guiPort = DEFAULT_DOCKER_GUI_PORT,
): string {
  const safeGuiPort = validateDockerGuiPort(guiPort).valid ? guiPort : DEFAULT_DOCKER_GUI_PORT;
  const safeProxyPort = validateProxyPort(proxyPort, safeGuiPort).valid
    ? proxyPort
    : DEFAULT_PROXY_PORT;
  const ollamaHostPort = safeGuiPort === 18434 || safeProxyPort === 18434 ? 18435 : 18434;
  return `services:
  litegate:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: literoute-gateway
    restart: unless-stopped
    ports:
      # Control Plane Admin GUI bound to loopback only
      - "127.0.0.1:${safeGuiPort}:${safeGuiPort}"
      # Dedicated External Platform API Port (OpenAI /v1/chat/completions + Anthropic /v1/messages only)
      - "${safeProxyPort}:${safeProxyPort}"
    env_file:
      - .env
    environment:
      - NODE_ENV=production
      - PORT=${safeGuiPort}
      - PROXY_PORT=${safeProxyPort}
      - PROXY_PORT_ENABLED=true
      - DISABLE_INFERENCE_ON_ADMIN_PORT=true
      - REQUIRE_ADMIN_AUTH=true
      - DISABLE_DEMO_KEY=true
      - LOCK_UPSTREAM_CATALOG=true
      - TRUSTED_PROXIES=loopback
      - MAX_REQUEST_BODY_BYTES=2097152
      - SHUTDOWN_DRAIN_MS=10000
      - GATEWAY_DATA_DIR=/data
      - ALLOW_LOCAL_PROVIDERS=\${ALLOW_LOCAL_PROVIDERS:-false}
    volumes:
      - litegate_data:/data
    networks:
      - literoute_internal
    stop_grace_period: 15s
    read_only: true
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:${safeProxyPort}/health/ready"]
      interval: 30s
      timeout: 5s
      retries: 3

  # Optional pinned zero-key local open-weight model sidecar:
  # Run with: docker compose --profile local-ai up -d
  ollama:
    image: ollama/ollama:0.6.2
    container_name: literoute-ollama
    profiles: ["local-ai"]
    restart: unless-stopped
    ports:
      # Bound to loopback on uncommon host port ${ollamaHostPort}
      - "127.0.0.1:${ollamaHostPort}:11434"
    volumes:
      - ollama_models:/root/.ollama
    networks:
      - literoute_internal

networks:
  literoute_internal:
    driver: bridge

volumes:
  litegate_data:
    driver: local
  ollama_models:
    driver: local
`;
}

/**
 * Safely normalizes and truncates chat messages for request log inspection so
 * prompt history stays readable without bloating memory or disk persistence.
 */
export function captureMessagesForLog(
  messages: GatewayChatMessage[],
  maxMessages = 16,
  maxCharsPerMessage = 4000,
): CapturedMessage[] {
  return messages.slice(0, maxMessages).map((msg) => {
    const raw = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
    const content =
      raw.length > maxCharsPerMessage ? `${raw.slice(0, maxCharsPerMessage)}… [truncated]` : raw;
    return {
      role: typeof msg.role === 'string' && msg.role.trim() ? msg.role.trim() : 'user',
      content,
    };
  });
}

export function truncatePreview(text: string | undefined, maxChars = 4000): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}… [truncated]` : trimmed;
}

export function computeTokensPerSecond(completionTokens: number, latencyMs: number): number {
  if (completionTokens <= 0 || latencyMs <= 0) return 0;
  return Number((completionTokens / (latencyMs / 1000)).toFixed(1));
}

export interface TelemetrySummary {
  totalRequests24h: number;
  successRate: number;
  errorRatePct: number;
  fallbacksTriggered: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalTokensUsed: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  avgTokensPerRequest: number;
  avgTokensPerSecond: number;
  cacheHitRatePct: number;
}

function computePercentile(sortedAsc: number[], percentile: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sortedAsc.length) - 1),
  );
  return Math.round(sortedAsc[idx]);
}

/**
 * Aggregates gateway-wide token usage, input/output distribution, latency percentiles (P50/P95),
 * generation throughput (tokens/sec), cache hit rate, and error rate from live logs and state.
 */
export function computeGatewayTelemetryMetrics(
  logs: RequestLogEntry[],
  providers: ProviderConfig[],
  virtualKeys: VirtualKeyRecord[],
  trafficHistory: TrafficBucket[],
  totalCacheHits: number,
): TelemetrySummary {
  const totalRequests24h = trafficHistory.reduce((s, b) => s + b.requests, 0);
  const totalErrors24h = trafficHistory.reduce((s, b) => s + b.errors, 0);
  const fallbacksTriggered = trafficHistory.reduce((s, b) => s + b.fallbacks, 0);
  const successRate =
    totalRequests24h > 0
      ? Number((((totalRequests24h - totalErrors24h) / totalRequests24h) * 100).toFixed(1))
      : 100;
  const errorRatePct = Number((100 - successRate).toFixed(1));

  const recentLogs = logs.slice(0, 100);
  const latencies = recentLogs
    .map((l) => l.latencyMs)
    .filter((ms) => Number.isFinite(ms) && ms > 0)
    .sort((a, b) => a - b);

  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length)
      : 280;
  const p50LatencyMs = latencies.length > 0 ? computePercentile(latencies, 50) : avgLatencyMs;
  const p95LatencyMs = latencies.length > 0 ? computePercentile(latencies, 95) : avgLatencyMs;

  // Token accounting across all virtual keys / providers, with input/output ratio from observed logs
  const keyTokensTotal = virtualKeys.reduce((s, k) => s + (k.totalTokens || 0), 0);
  const providerTokensTotal = providers.reduce((s, p) => s + (p.totalTokens || 0), 0);
  const logPromptSum = logs.reduce((s, l) => s + (l.promptTokens || 0), 0);
  const logCompletionSum = logs.reduce((s, l) => s + (l.completionTokens || 0), 0);
  const logTokensTotal = logPromptSum + logCompletionSum;

  const totalTokensUsed = Math.max(keyTokensTotal, providerTokensTotal, logTokensTotal);
  const promptShare = logTokensTotal > 0 ? logPromptSum / logTokensTotal : 0.62;
  const totalPromptTokens = Math.round(totalTokensUsed * promptShare);
  const totalCompletionTokens = Math.max(0, totalTokensUsed - totalPromptTokens);

  const totalReqsForAvg = Math.max(
    1,
    totalRequests24h || virtualKeys.reduce((s, k) => s + k.totalRequests, 0) || logs.length,
  );
  const avgTokensPerRequest = Math.round(totalTokensUsed / totalReqsForAvg);

  // Average throughput (tok/s) across non-cache successful completions
  const throughputSamples = recentLogs
    .filter(
      (l) =>
        (l.status === 'success' || l.status === 'fallback-success') &&
        l.completionTokens > 0 &&
        l.latencyMs > 0,
    )
    .map((l) =>
      typeof l.tokensPerSecond === 'number' && l.tokensPerSecond > 0
        ? l.tokensPerSecond
        : computeTokensPerSecond(l.completionTokens, l.latencyMs),
    );
  const avgTokensPerSecond =
    throughputSamples.length > 0
      ? Number(
          (throughputSamples.reduce((s, v) => s + v, 0) / throughputSamples.length).toFixed(1),
        )
      : 0;

  const cacheHitRatePct =
    totalRequests24h > 0
      ? Number(Math.min(100, (totalCacheHits / totalRequests24h) * 100).toFixed(1))
      : 0;

  return {
    totalRequests24h,
    successRate,
    errorRatePct,
    fallbacksTriggered,
    avgLatencyMs,
    p50LatencyMs,
    p95LatencyMs,
    totalTokensUsed,
    totalPromptTokens,
    totalCompletionTokens,
    avgTokensPerRequest,
    avgTokensPerSecond,
    cacheHitRatePct,
  };
}
