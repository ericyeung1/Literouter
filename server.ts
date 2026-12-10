import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  createInitialGatewayState,
  DEFAULT_LOGS,
  DEFAULT_MODEL_GROUPS,
  DEFAULT_PROVIDERS,
  DEFAULT_ROUTER_SETTINGS,
} from './src/gateway/catalog.ts';
import {
  buildSemanticCacheKey,
  calculateRequestCost,
  captureMessagesForLog,
  checkKeyRateLimitAndBudget,
  compressMessages,
  computeGatewayTelemetryMetrics,
  computeTokensPerSecond,
  DEFAULT_DOCKER_GUI_PORT,
  DEFAULT_PROXY_PORT,
  formatAnthropicMessageResponse,
  generateDockerComposeContent,
  generateDockerfileContent,
  generateLitellmYaml,
  getEffectiveCircuitState,
  isCommonPort,
  matchAllowedCorsOrigin,
  normalizeCorsOrigin,
  recordProviderOutcome,
  selectCandidateChain,
  translateAnthropicToOpenAI,
  truncatePreview,
  validateDockerGuiPort,
  validateProviderUrl,
  validateProxyPort,
  type AnthropicMessagesRequest,
  type GatewayChatMessage,
} from './src/gateway/engine.ts';
import { ProviderSecretVault } from './src/gateway/vault.ts';
import type {
  ActiveConnection,
  FallbackHopTrace,
  GatewayOverviewResponse,
  GatewayState,
  ModelAliasGroup,
  PromptCompressionMode,
  ProviderConfig,
  ProxyListenerStatus,
  RequestLogEntry,
  RouterSettings,
  VirtualKeyRecord,
} from './src/gateway/types.ts';

const PORT = Number(process.env.PORT || 3000);
const ENV_PROXY_PORT = process.env.PROXY_PORT ? Number(process.env.PROXY_PORT) : undefined;
const ENV_PROXY_PORT_ENABLED =
  process.env.PROXY_PORT_ENABLED === undefined
    ? undefined
    : process.env.PROXY_PORT_ENABLED.toLowerCase() !== 'false';
const DATA_DIR = path.resolve(process.cwd(), process.env.GATEWAY_DATA_DIR || 'data');
const STORE_PATH = path.resolve(DATA_DIR, 'gateway-store.json');
const YAML_PATH = path.resolve(DATA_DIR, 'litellm_config.yaml');
const START_TIME = Date.now();

const secretVault = new ProviderSecretVault(DATA_DIR, process.env.GATEWAY_VAULT_KEY);

interface CachedCompletionEntry {
  content: string;
  model: string;
  providerName: string;
  promptTokens: number;
  completionTokens: number;
  expiresAt: number;
}

const semanticCache = new Map<string, CachedCompletionEntry>();
const idempotencyCache = new Map<string, { status: number; body: unknown; expiresAt: number }>();

function hashVirtualKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function maskVirtualKey(raw: string): string {
  if (raw.length <= 12) return `${raw.slice(0, 4)}...`;
  return `${raw.slice(0, 8)}...${raw.slice(-4)}`;
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * Loads persisted state and seamlessly merges newly introduced catalog providers,
 * zero-key model groups, and OmniRoute router defaults.
 */
function loadGatewayState(): GatewayState {
  ensureDataDir();
  if (fs.existsSync(STORE_PATH)) {
    try {
      const raw = fs.readFileSync(STORE_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<GatewayState>;
      if (Array.isArray(parsed.providers) && Array.isArray(parsed.virtualKeys)) {
        // Backfill requiresApiKey on existing providers and append any new catalog providers
        const existingIds = new Set(parsed.providers.map((p) => p.id));
        const migratedProviders: ProviderConfig[] = parsed.providers.map((p) => ({
          ...p,
          requiresApiKey:
            typeof p.requiresApiKey === 'boolean' ? p.requiresApiKey : true,
          contextWindow:
            p.id === 'openrouter' && p.contextWindow === '128k' ? '200k' : p.contextWindow,
        }));
        const newDefaults = DEFAULT_PROVIDERS.filter((d) => !existingIds.has(d.id));
        const mergedProviders = [...structuredClone(newDefaults), ...migratedProviders];

        // Backfill new model groups (e.g. auto-smart, long-context-free, zero-key-free)
        const existingGroups = Array.isArray(parsed.modelGroups) ? parsed.modelGroups : [];
        const existingAliases = new Set(existingGroups.map((g) => g.alias));
        const newGroups = DEFAULT_MODEL_GROUPS.filter((g) => !existingAliases.has(g.alias));
        const mergedGroups = [...structuredClone(newGroups), ...existingGroups];

        const defaultLogMap = new Map(DEFAULT_LOGS.map((l) => [l.id, l]));
        const migratedLogs: RequestLogEntry[] = (Array.isArray(parsed.logs) ? parsed.logs : []).map(
          (log) => {
            const seed = defaultLogMap.get(log.id);
            const tps =
              typeof log.tokensPerSecond === 'number'
                ? log.tokensPerSecond
                : log.status === 'cache-hit'
                  ? 0
                  : computeTokensPerSecond(log.completionTokens || 0, log.latencyMs || 0);
            return {
              ...log,
              tokensPerSecond: tps,
              promptMessages:
                log.promptMessages && log.promptMessages.length > 0
                  ? log.promptMessages
                  : seed?.promptMessages,
              responsePreview: log.responsePreview ?? seed?.responsePreview,
              temperature: log.temperature ?? seed?.temperature,
            };
          },
        );

        const isPreSmartStore = parsed.router?.autoEscalateLargeContext === undefined;
        const envPortCheck =
          ENV_PROXY_PORT !== undefined ? validateProxyPort(ENV_PROXY_PORT, PORT) : null;
        const persistedProxyPort = parsed.router?.proxyPort;
        const resolvedProxyPort =
          typeof persistedProxyPort === 'number' && validateProxyPort(persistedProxyPort, PORT).valid
            ? persistedProxyPort
            : envPortCheck?.valid && envPortCheck.port
              ? envPortCheck.port
              : DEFAULT_PROXY_PORT;
        const persistedGuiPort = parsed.router?.dockerGuiPort;
        const resolvedDockerGuiPort =
          typeof persistedGuiPort === 'number' &&
          validateDockerGuiPort(persistedGuiPort, resolvedProxyPort).valid
            ? persistedGuiPort
            : DEFAULT_DOCKER_GUI_PORT;
        const legacyCommonCors =
          Array.isArray(parsed.router?.allowedCorsOrigins) &&
          parsed.router.allowedCorsOrigins.length === 3 &&
          parsed.router.allowedCorsOrigins.includes('http://localhost:3000') &&
          parsed.router.allowedCorsOrigins.includes('http://localhost:5173') &&
          parsed.router.allowedCorsOrigins.includes('http://localhost:8080');
        const mergedRouter: RouterSettings = {
          ...DEFAULT_ROUTER_SETTINGS,
          ...(parsed.router ?? {}),
          ...(isPreSmartStore
            ? {
                strategy: 'smart-auto' as const,
                timeoutMs: Math.max(25000, parsed.router?.timeoutMs ?? 25000),
              }
            : {}),
          proxyPort: resolvedProxyPort,
          dockerGuiPort: resolvedDockerGuiPort,
          ...(parsed.router?.proxyPortEnabled === undefined && ENV_PROXY_PORT_ENABLED !== undefined
            ? { proxyPortEnabled: ENV_PROXY_PORT_ENABLED }
            : {}),
          allowedCorsOrigins:
            Array.isArray(parsed.router?.allowedCorsOrigins) && !legacyCommonCors
              ? parsed.router.allowedCorsOrigins
              : [`http://localhost:${resolvedDockerGuiPort}`],
        };

        const migratedKeys: VirtualKeyRecord[] = parsed.virtualKeys.map((k) =>
          k.id === 'vk-local-dev' && k.tpmLimit === 60000
            ? { ...k, tpmLimit: 1_000_000 }
            : k,
        );

        const mergedState: GatewayState = {
          providers: mergedProviders,
          modelGroups: mergedGroups,
          router: mergedRouter,
          virtualKeys: migratedKeys,
          logs: migratedLogs,
          trafficHistory: Array.isArray(parsed.trafficHistory) ? parsed.trafficHistory : [],
          totalCacheHits: typeof parsed.totalCacheHits === 'number' ? parsed.totalCacheHits : 186,
          totalTokensCompressed:
            typeof parsed.totalTokensCompressed === 'number'
              ? parsed.totalTokensCompressed
              : 412800,
        };
        persistGatewayState(mergedState);
        return mergedState;
      }
    } catch (err) {
      console.error('Failed to read gateway store, initializing defaults:', err);
    }
  }
  const initial = createInitialGatewayState();
  const envPortCheck =
    ENV_PROXY_PORT !== undefined ? validateProxyPort(ENV_PROXY_PORT, PORT) : null;
  if (envPortCheck?.valid && envPortCheck.port) {
    initial.router.proxyPort = envPortCheck.port;
  }
  if (ENV_PROXY_PORT_ENABLED !== undefined) {
    initial.router.proxyPortEnabled = ENV_PROXY_PORT_ENABLED;
  }
  initial.virtualKeys = initial.virtualKeys.map((k) => ({
    ...k,
    keyHash: k.demoToken ? hashVirtualKey(k.demoToken) : hashVirtualKey(`seed-${k.id}`),
  }));
  persistGatewayState(initial);
  return initial;
}

function persistGatewayState(state: GatewayState): void {
  try {
    ensureDataDir();
    const tmpPath = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmpPath, STORE_PATH);
    const yaml = generateLitellmYaml(state.providers, state.modelGroups, state.router);
    fs.writeFileSync(YAML_PATH, yaml, 'utf-8');
  } catch (err) {
    console.error('Failed to persist gateway state:', err);
  }
}

function isEnvConfigured(provider: ProviderConfig): boolean {
  const primary = Boolean(process.env[provider.envVarName]?.trim());
  if (!provider.secondaryEnvVar) return primary;
  return primary && Boolean(process.env[provider.secondaryEnvVar]?.trim());
}

function isCredentialReady(provider: ProviderConfig): boolean {
  if (!provider.requiresApiKey) return true;
  if (isEnvConfigured(provider)) return true;
  return secretVault.listMeta(provider.id).length > 0;
}

function getCredentialReadyProviderIds(): Set<string> {
  const ready = new Set<string>();
  for (const p of gatewayState.providers) {
    if (isCredentialReady(p)) ready.add(p.id);
  }
  return ready;
}

const gatewayState: GatewayState = loadGatewayState();
const activeConnections = new Map<string, ActiveConnection>();
const sseClients = new Set<Response>();
let weightedCounter = 0;
let proxyServer: http.Server | null = null;
let proxyListenerStatus: ProxyListenerStatus = {
  enabled: gatewayState.router.proxyPortEnabled,
  listening: false,
  host: '0.0.0.0',
  port: gatewayState.router.proxyPort,
  mainPort: PORT,
  error: null,
};

function pruneCaches(now = Date.now()): void {
  for (const [k, v] of semanticCache.entries()) {
    if (v.expiresAt <= now) semanticCache.delete(k);
  }
  for (const [k, v] of idempotencyCache.entries()) {
    if (v.expiresAt <= now) idempotencyCache.delete(k);
  }
}

function setSemanticCache(key: string, entry: CachedCompletionEntry): void {
  const maxEntries = Math.max(10, gatewayState.router.maxCacheEntries || 250);
  if (semanticCache.size >= maxEntries) {
    const oldestKey = semanticCache.keys().next().value;
    if (oldestKey) semanticCache.delete(oldestKey);
  }
  semanticCache.set(key, entry);
}

function buildOverviewResponse(): GatewayOverviewResponse {
  const now = Date.now();
  pruneCaches(now);

  const providersWithMeta: ProviderConfig[] = gatewayState.providers.map((p) => {
    const vaultSecrets = p.protocol === 'gemini-sdk' ? [] : secretVault.listMeta(p.id);
    const envConfigured = isEnvConfigured(p);
    return {
      ...p,
      circuitState: getEffectiveCircuitState(p, gatewayState.router, now),
      envConfigured,
      vaultSecrets,
      credentialReady: !p.requiresApiKey || envConfigured || vaultSecrets.length > 0,
    };
  });

  const safeKeys: VirtualKeyRecord[] = gatewayState.virtualKeys.map((k) => {
    const { keyHash: _omitted, ...rest } = k;
    const cutoff = now - 60_000;
    return {
      ...rest,
      recentWindow: k.recentWindow.filter((s) => s.timestamp > cutoff),
    };
  });

  const telemetry = computeGatewayTelemetryMetrics(
    gatewayState.logs,
    providersWithMeta,
    safeKeys,
    gatewayState.trafficHistory,
    gatewayState.totalCacheHits,
  );

  const totalSpendUsd = Number(safeKeys.reduce((s, k) => s + k.totalCostUsd, 0).toFixed(4));
  const totalSavedUsd = Number(safeKeys.reduce((s, k) => s + k.estimatedSavedUsd, 0).toFixed(2));

  const enabledProviders = providersWithMeta.filter((p) => p.enabled).length;
  const configuredProviders = providersWithMeta.filter(
    (p) => p.requiresApiKey && (p.envConfigured || (p.vaultSecrets?.length ?? 0) > 0),
  ).length;
  const keylessProviders = providersWithMeta.filter((p) => !p.requiresApiKey && p.enabled).length;
  const healthyProviders = providersWithMeta.filter(
    (p) => p.enabled && !p.simulatedOutage && p.circuitState !== 'open',
  ).length;

  return {
    state: {
      ...gatewayState,
      providers: providersWithMeta,
      virtualKeys: safeKeys,
    },
    activeConnections: Array.from(activeConnections.values()),
    serverTime: now,
    cacheEntryCount: semanticCache.size,
    proxyListener: { ...proxyListenerStatus },
    metrics: {
      activeConnectionCount: activeConnections.size,
      totalRequests24h: telemetry.totalRequests24h,
      successRate: telemetry.successRate,
      errorRatePct: telemetry.errorRatePct,
      fallbacksTriggered: telemetry.fallbacksTriggered,
      avgLatencyMs: telemetry.avgLatencyMs,
      p50LatencyMs: telemetry.p50LatencyMs,
      p95LatencyMs: telemetry.p95LatencyMs,
      totalTokensUsed: telemetry.totalTokensUsed,
      totalPromptTokens: telemetry.totalPromptTokens,
      totalCompletionTokens: telemetry.totalCompletionTokens,
      avgTokensPerRequest: telemetry.avgTokensPerRequest,
      avgTokensPerSecond: telemetry.avgTokensPerSecond,
      totalSpendUsd,
      totalSavedUsd,
      healthyProviders,
      enabledProviders,
      configuredProviders,
      cacheHits: gatewayState.totalCacheHits,
      cacheHitRatePct: telemetry.cacheHitRatePct,
      tokensCompressed: gatewayState.totalTokensCompressed,
      keylessProviders,
    },
  };
}

function broadcastState(): void {
  if (sseClients.size === 0) return;
  const payload = `data: ${JSON.stringify(buildOverviewResponse())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function recordTrafficSample(opts: {
  fallback: boolean;
  error: boolean;
  latencyMs: number;
}): void {
  const lastBucket = gatewayState.trafficHistory[gatewayState.trafficHistory.length - 1];
  if (!lastBucket) return;
  lastBucket.requests += 1;
  if (opts.fallback) lastBucket.fallbacks += 1;
  if (opts.error) lastBucket.errors += 1;
  lastBucket.avgLatencyMs = Math.round(lastBucket.avgLatencyMs * 0.8 + opts.latencyMs * 0.2);
}

function appendLog(entry: RequestLogEntry): void {
  gatewayState.logs.unshift(entry);
  if (gatewayState.logs.length > 150) {
    gatewayState.logs.length = 150;
  }
}

function resolveVirtualKeyFromRequest(req: Request): VirtualKeyRecord | null {
  const auth = req.headers.authorization || '';
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth.trim());
  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  const token = bearerMatch?.[1]?.trim() || xApiKey;
  if (!token) return null;
  const hashed = hashVirtualKey(token);
  return (
    gatewayState.virtualKeys.find(
      (k) => k.keyHash === hashed || (k.demoToken && k.demoToken === token),
    ) ?? null
  );
}

async function dispatchToGemini(
  upstreamModel: string,
  messages: GatewayChatMessage[],
  timeoutMs: number,
): Promise<{ content: string; promptTokens: number; completionTokens: number }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw Object.assign(new Error('GEMINI_API_KEY is not configured in server environment'), {
      statusCode: 401,
    });
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
      timeout: timeoutMs,
    },
  });

  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n')
    .trim();

  const conversationText = messages
    .filter((m) => m.role !== 'system')
    .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`)
    .join('\n');

  const response = await ai.models.generateContent({
    model: upstreamModel,
    contents: conversationText || 'Hello',
    ...(systemText ? { config: { systemInstruction: systemText } } : {}),
  });

  const content = response.text ?? '';
  const usage = response.usageMetadata;
  const promptTokens =
    usage?.promptTokenCount ?? Math.max(12, Math.ceil(conversationText.length / 4));
  const completionTokens =
    usage?.candidatesTokenCount ?? Math.max(8, Math.ceil(content.length / 4));

  return { content, promptTokens, completionTokens };
}

async function callSingleOpenAIEndpoint(params: {
  provider: ProviderConfig;
  upstreamModel: string;
  messages: GatewayChatMessage[];
  timeoutMs: number;
  apiKey?: string;
  maxTokens?: number;
  temperature?: number;
}): Promise<{ content: string; promptTokens: number; completionTokens: number }> {
  const { provider, upstreamModel, messages, timeoutMs, apiKey, maxTokens, temperature } = params;

  let baseUrl = provider.baseUrl;
  if (baseUrl.includes('{account_id}')) {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    if (!accountId) {
      throw Object.assign(
        new Error('CLOUDFLARE_ACCOUNT_ID is not configured in server environment'),
        { statusCode: 401 },
      );
    }
    baseUrl = baseUrl.replace('{account_id}', encodeURIComponent(accountId));
  }

  if (provider.localNetworkOnly) {
    if (process.env.ALLOW_LOCAL_PROVIDERS !== 'true') {
      throw Object.assign(
        new Error(
          'Local sidecar providers require ALLOW_LOCAL_PROVIDERS=true in your Docker environment.',
        ),
        { statusCode: 503 },
      );
    }
  } else {
    const check = validateProviderUrl(baseUrl);
    if (!check.valid) {
      throw Object.assign(new Error(`Blocked upstream URL: ${check.reason}`), {
        statusCode: 400,
      });
    }
  }

  // Pollinations /openai root already ends in /openai; standard providers end in /v1
  const cleanBase = baseUrl.replace(/\/$/, '');
  const endpoint = cleanBase.endsWith('/openai')
    ? `${cleanBase}/chat/completions`
    : `${cleanBase}/chat/completions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  } else if (!provider.requiresApiKey) {
    headers.Authorization = 'Bearer unused';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const upstreamRes = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: upstreamModel,
        messages,
        ...(typeof maxTokens === 'number' && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
        ...(typeof temperature === 'number' ? { temperature } : {}),
      }),
      signal: controller.signal,
    });

    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text().catch(() => '');
      throw Object.assign(
        new Error(
          `HTTP ${upstreamRes.status} from ${provider.name}${errText ? `: ${errText.slice(0, 140)}` : ''}`,
        ),
        { statusCode: upstreamRes.status },
      );
    }

    const data = (await upstreamRes.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = data.choices?.[0]?.message?.content ?? '';
    const promptTokens =
      data.usage?.prompt_tokens ??
      Math.max(12, Math.ceil(JSON.stringify(messages).length / 4));
    const completionTokens =
      data.usage?.completion_tokens ?? Math.max(8, Math.ceil(content.length / 4));

    return { content, promptTokens, completionTokens };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw Object.assign(new Error(`Upstream timeout after ${timeoutMs}ms`), {
        statusCode: 504,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Dispatches to an OpenAI-compatible provider with OmniRoute-style multi-key rotation
 * across UI Vault secrets + server .env fallback, or anonymous keyless dispatch.
 */
async function dispatchToOpenAICompatibleWithRotation(
  provider: ProviderConfig,
  upstreamModel: string,
  messages: GatewayChatMessage[],
  timeoutMs: number,
  maxTokens?: number,
  temperature?: number,
): Promise<{ content: string; promptTokens: number; completionTokens: number; keySource: string }> {
  const vaultKeys = secretVault.getRotatedSecrets(provider.id);
  const envKey = process.env[provider.envVarName]?.trim();

  const keyAttempts: Array<{ id?: string; label: string; secret?: string }> = vaultKeys.map(
    (vk) => ({ id: vk.id, label: `Vault: ${vk.label}`, secret: vk.secret }),
  );
  if (envKey) {
    keyAttempts.push({ label: `Env: ${provider.envVarName}`, secret: envKey });
  }

  if (keyAttempts.length === 0) {
    if (!provider.requiresApiKey) {
      const res = await callSingleOpenAIEndpoint({
        provider,
        upstreamModel,
        messages,
        timeoutMs,
        maxTokens,
        temperature,
      });
      return { ...res, keySource: 'Anonymous (No Key)' };
    }
    throw Object.assign(
      new Error(
        `No credential configured for ${provider.name} (set in UI Secret Vault or ${provider.envVarName})`,
      ),
      { statusCode: 401 },
    );
  }

  let lastErr: unknown = null;
  for (const attempt of keyAttempts) {
    try {
      const res = await callSingleOpenAIEndpoint({
        provider,
        upstreamModel,
        messages,
        timeoutMs,
        apiKey: attempt.secret,
        maxTokens,
        temperature,
      });
      if (attempt.id) {
        secretVault.markSecretUsed(provider.id, attempt.id, false);
      }
      return { ...res, keySource: attempt.label };
    } catch (err: unknown) {
      lastErr = err;
      const statusCode =
        typeof (err as { statusCode?: number }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 502;
      if (attempt.id && statusCode === 429) {
        secretVault.markSecretUsed(provider.id, attempt.id, true);
        continue; // Rotate immediately to the next vault/env key for the same provider!
      }
      if (statusCode === 401 || statusCode === 403) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error(`All credentials failed for ${provider.name}`);
}

function shouldFallbackForStatus(statusCode: number, router: RouterSettings): boolean {
  if (statusCode === 429) return router.fallbackOn429;
  if (statusCode === 504 || statusCode === 408) return router.fallbackOnTimeout;
  if (statusCode === 401 || statusCode === 403) return router.fallbackOnAuthError;
  if (statusCode >= 500) return router.fallbackOn5xx;
  return true;
}

interface UnifiedCompletionParams {
  req: Request;
  res: Response;
  protocol: 'openai' | 'anthropic';
  requestedModel: string;
  messages: GatewayChatMessage[];
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
}

/**
 * Emits an OpenAI-compliant Server-Sent Events (`text/event-stream`) response
 * so external SDKs (OpenAI Python/Node, Open WebUI, LangChain, Cursor, n8n) using `stream: true` work seamlessly.
 */
function sendOpenAISseCompletion(
  res: Response,
  params: {
    requestId: string;
    model: string;
    content: string;
    promptTokens: number;
    completionTokens: number;
    xLitegate: Record<string, unknown>;
  },
): void {
  const created = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-${params.requestId}`;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const roleChunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model: params.model,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  };
  res.write(`data: ${JSON.stringify(roleChunk)}\n\n`);

  const text = params.content || '';
  const chunkSize = 48;
  for (let i = 0; i < text.length; i += chunkSize) {
    const piece = text.slice(i, i + chunkSize);
    const deltaChunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model: params.model,
      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(deltaChunk)}\n\n`);
  }

  const endChunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model: params.model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: params.promptTokens,
      completion_tokens: params.completionTokens,
      total_tokens: params.promptTokens + params.completionTokens,
    },
    x_litegate: params.xLitegate,
  };
  res.write(`data: ${JSON.stringify(endChunk)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function executeUnifiedCompletion(params: UnifiedCompletionParams): Promise<void> {
  const { req, res, protocol, requestedModel, messages, maxTokens, temperature, stream } = params;
  const startMs = Date.now();
  const requestId = `req_${crypto.randomBytes(4).toString('hex')}`;

  const virtualKey = resolveVirtualKeyFromRequest(req);
  if (!virtualKey) {
    res.status(401).json({
      error: {
        message:
          'Missing or invalid virtual API key. Pass Authorization: Bearer <key> or x-api-key header.',
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      },
    });
    return;
  }

  if (messages.length === 0) {
    res.status(400).json({
      error: {
        message: 'Field "messages" must be a non-empty array of messages.',
        type: 'invalid_request_error',
      },
    });
    return;
  }

  // 1. OmniRoute Request Idempotency Deduplication (scoped per virtualKey.id)
  const rawIdemKey =
    (typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()) ||
    (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()) ||
    '';
  const scopedIdemKey = rawIdemKey ? `${virtualKey.id}:${protocol}:${rawIdemKey}` : '';
  if (gatewayState.router.enableIdempotency && scopedIdemKey) {
    pruneCaches();
    const cachedIdem = idempotencyCache.get(scopedIdemKey);
    if (cachedIdem && cachedIdem.expiresAt > Date.now()) {
      res.setHeader('X-LiteGate-Idempotent-Replay', 'true');
      res.status(cachedIdem.status).json(cachedIdem.body);
      return;
    }
  }

  // 2. OmniRoute Prompt Compression
  const compressed = compressMessages(messages, gatewayState.router.promptCompression);
  const workingMessages = compressed.messages;
  const tokensSavedByCompression = compressed.tokensSaved;

  const estimatedPromptTokens = Math.max(
    16,
    Math.ceil(workingMessages.reduce((sum, m) => sum + m.content.length, 0) / 4),
  );
  const estimatedTokens = estimatedPromptTokens + Math.min(4096, maxTokens ?? 128);

  if (estimatedPromptTokens > gatewayState.router.maxContextTokens) {
    res.status(413).json({
      error: {
        message: `Prompt size (~${estimatedPromptTokens.toLocaleString()} tokens) exceeds configured gateway max context limit (${gatewayState.router.maxContextTokens.toLocaleString()} tokens). Raise Max Context Limit in Routing settings to allow larger payloads.`,
        type: 'invalid_request_error',
        code: 'context_length_exceeded',
      },
      x_litegate: { request_id: requestId },
    });
    return;
  }

  // 3. Per-Key Rate Limit & Budget Check
  const limitCheck = checkKeyRateLimitAndBudget(
    virtualKey,
    requestedModel,
    estimatedTokens,
    gatewayState.router,
    Date.now(),
  );
  virtualKey.recentWindow = limitCheck.prunedWindow;

  const capturedPrompt = captureMessagesForLog(workingMessages);

  if (!limitCheck.allowed) {
    const logEntry: RequestLogEntry = {
      id: requestId,
      timestamp: Date.now(),
      virtualKeyId: virtualKey.id,
      virtualKeyName: virtualKey.name,
      requestedAlias: requestedModel,
      routedProviderId: null,
      routedProviderName: limitCheck.httpStatus === 402 ? 'Budget Guard' : 'Rate Limiter',
      upstreamModel: '—',
      status: limitCheck.httpStatus === 402 ? 'budget-exceeded' : 'rate-limited',
      httpStatus: limitCheck.httpStatus,
      latencyMs: Date.now() - startMs,
      promptTokens: 0,
      completionTokens: 0,
      tokensSavedByCompression,
      tokensPerSecond: 0,
      costUsd: 0,
      savedUsd: 0,
      fallbackCount: 0,
      mode: 'live',
      protocol,
      temperature,
      maxTokens,
      promptMessages: capturedPrompt,
      hops: [],
      errorMessage: limitCheck.reason,
    };
    appendLog(logEntry);
    recordTrafficSample({ fallback: false, error: true, latencyMs: logEntry.latencyMs });
    persistGatewayState(gatewayState);
    broadcastState();

    if (limitCheck.retryAfterSec) {
      res.setHeader('Retry-After', String(limitCheck.retryAfterSec));
    }
    res.status(limitCheck.httpStatus).json({
      error: {
        message: limitCheck.reason,
        type: limitCheck.httpStatus === 429 ? 'rate_limit_error' : 'policy_error',
      },
      x_litegate: { request_id: requestId },
    });
    return;
  }

  // 4. OmniRoute Semantic / Deterministic Response Cache Lookup
  const cacheEligible =
    gatewayState.router.enableSemanticCache &&
    (temperature === undefined || temperature <= 0.2);
  const cacheKey = cacheEligible
    ? buildSemanticCacheKey(requestedModel, workingMessages, temperature)
    : '';

  if (cacheEligible && cacheKey) {
    pruneCaches();
    const cached = semanticCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      const totalLatency = Math.max(1, Date.now() - startMs);
      gatewayState.totalCacheHits += 1;
      gatewayState.totalTokensCompressed += tokensSavedByCompression;

      const xLitegate = {
        request_id: requestId,
        requested_alias: requestedModel,
        routed_provider: 'Semantic Cache',
        cache_hit: true,
        fallback_count: 0,
        latency_ms: totalLatency,
        tokens_saved_by_compression: tokensSavedByCompression,
        cost_usd: 0,
        hops: [
          {
            providerId: 'cache',
            providerName: 'Semantic Response Cache',
            upstreamModel: cached.model,
            outcome: 'cache-hit' as const,
            statusCode: 200,
            latencyMs: totalLatency,
            reason: `Served from cache (origin: ${cached.providerName})`,
          },
        ],
      };

      const logEntry: RequestLogEntry = {
        id: requestId,
        timestamp: Date.now(),
        virtualKeyId: virtualKey.id,
        virtualKeyName: virtualKey.name,
        requestedAlias: requestedModel,
        routedProviderId: 'cache',
        routedProviderName: 'Semantic Cache',
        upstreamModel: `${cached.model} (cached)`,
        status: 'cache-hit',
        httpStatus: 200,
        latencyMs: totalLatency,
        promptTokens: cached.promptTokens,
        completionTokens: cached.completionTokens,
        tokensSavedByCompression,
        tokensPerSecond: 0,
        costUsd: 0,
        savedUsd: Number((((cached.promptTokens + cached.completionTokens) / 1_000_000) * 2.5).toFixed(6)),
        fallbackCount: 0,
        mode: 'live',
        protocol,
        temperature,
        maxTokens,
        promptMessages: capturedPrompt,
        responsePreview: truncatePreview(cached.content),
        hops: xLitegate.hops,
      };
      appendLog(logEntry);
      recordTrafficSample({ fallback: false, error: false, latencyMs: totalLatency });
      persistGatewayState(gatewayState);
      broadcastState();

      const responseBody =
        protocol === 'anthropic'
          ? formatAnthropicMessageResponse({
              requestId,
              model: cached.model,
              content: cached.content,
              promptTokens: cached.promptTokens,
              completionTokens: cached.completionTokens,
              xLitegate,
            })
          : {
              id: `chatcmpl-${requestId}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: cached.model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: cached.content },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: cached.promptTokens,
                completion_tokens: cached.completionTokens,
                total_tokens: cached.promptTokens + cached.completionTokens,
              },
              x_litegate: xLitegate,
            };

      res.setHeader('X-LiteGate-Cache', 'HIT');
      res.setHeader('X-LiteGate-Provider', 'Semantic Cache');
      res.setHeader('X-LiteGate-Request-Id', requestId);
      if (stream && protocol === 'openai') {
        sendOpenAISseCompletion(res, {
          requestId,
          model: cached.model,
          content: cached.content,
          promptTokens: cached.promptTokens,
          completionTokens: cached.completionTokens,
          xLitegate,
        });
        return;
      }
      res.json(responseBody);
      return;
    }
  }

  // 5. Build Smart Context-Aware Candidate Failover Chain
  const { eligible, skipped, resolvedAlias, detectedIntent, routingReason } = selectCandidateChain(
    requestedModel,
    gatewayState.modelGroups,
    gatewayState.providers,
    gatewayState.router,
    Date.now(),
    weightedCounter++,
    {
      messages: workingMessages,
      estimatedInputTokens: estimatedPromptTokens,
      maxTokens,
      credentialReadyIds: getCredentialReadyProviderIds(),
    },
  );

  const hops: FallbackHopTrace[] = skipped.map((s) => ({
    providerId: s.provider.id,
    providerName: s.provider.name,
    upstreamModel: s.target.upstreamModel,
    outcome: 'skipped',
    latencyMs: 0,
    reason: s.skippedReason,
  }));

  activeConnections.set(requestId, {
    id: requestId,
    startedAt: startMs,
    virtualKeyName: virtualKey.name,
    requestedAlias: resolvedAlias,
    currentProvider: eligible[0]?.provider.name ?? 'None',
    mode: 'live',
  });
  broadcastState();

  let failedAttempts = 0;

  try {
    for (const candidate of eligible) {
      const providerIdx = gatewayState.providers.findIndex((p) => p.id === candidate.provider.id);
      if (providerIdx < 0) continue;

      const conn = activeConnections.get(requestId);
      if (conn) {
        conn.currentProvider = candidate.provider.name;
        broadcastState();
      }

      const hopStart = Date.now();

      if (candidate.provider.simulatedOutage) {
        const hopLatency = 42;
        hops.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          upstreamModel: candidate.target.upstreamModel,
          outcome: 'failed',
          statusCode: 503,
          latencyMs: hopLatency,
          reason: 'Simulated outage active on provider',
        });
        gatewayState.providers[providerIdx] = recordProviderOutcome(
          gatewayState.providers[providerIdx],
          { success: false, latencyMs: hopLatency, errorMessage: 'Simulated outage (503)' },
          gatewayState.router,
          Date.now(),
        );
        failedAttempts += 1;
        continue;
      }

      try {
        let content = '';
        let promptTokens = 0;
        let completionTokens = 0;
        let keySource = 'Server Env';

        if (candidate.provider.protocol === 'gemini-sdk') {
          const gemRes = await dispatchToGemini(
            candidate.target.upstreamModel,
            workingMessages,
            gatewayState.router.timeoutMs,
          );
          content = gemRes.content;
          promptTokens = gemRes.promptTokens;
          completionTokens = gemRes.completionTokens;
          keySource = 'Env: GEMINI_API_KEY';
        } else {
          const oaiRes = await dispatchToOpenAICompatibleWithRotation(
            candidate.provider,
            candidate.target.upstreamModel,
            workingMessages,
            gatewayState.router.timeoutMs,
            maxTokens,
            temperature,
          );
          content = oaiRes.content;
          promptTokens = oaiRes.promptTokens;
          completionTokens = oaiRes.completionTokens;
          keySource = oaiRes.keySource;
        }

        const hopLatency = Date.now() - hopStart;
        const totalLatency = Date.now() - startMs;
        const totalTokens = promptTokens + completionTokens;
        const { costUsd, savedUsd } = calculateRequestCost(
          promptTokens,
          completionTokens,
          candidate.provider,
        );

        hops.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          upstreamModel: candidate.target.upstreamModel,
          outcome: 'success',
          statusCode: 200,
          latencyMs: hopLatency,
          reason: keySource,
        });

        gatewayState.providers[providerIdx] = recordProviderOutcome(
          gatewayState.providers[providerIdx],
          { success: true, latencyMs: hopLatency, tokensUsed: totalTokens },
          gatewayState.router,
          Date.now(),
        );
        gatewayState.totalTokensCompressed += tokensSavedByCompression;

        virtualKey.totalRequests += 1;
        virtualKey.totalTokens += totalTokens;
        virtualKey.totalCostUsd = Number((virtualKey.totalCostUsd + costUsd).toFixed(6));
        virtualKey.dailyCostUsd = Number((virtualKey.dailyCostUsd + costUsd).toFixed(6));
        virtualKey.monthlyCostUsd = Number((virtualKey.monthlyCostUsd + costUsd).toFixed(6));
        virtualKey.estimatedSavedUsd = Number(
          (virtualKey.estimatedSavedUsd + savedUsd).toFixed(6),
        );
        virtualKey.lastUsedAt = Date.now();
        virtualKey.recentWindow.push({ timestamp: Date.now(), tokens: totalTokens });

        if (cacheEligible && cacheKey && content) {
          setSemanticCache(cacheKey, {
            content,
            model: candidate.target.upstreamModel,
            providerName: candidate.provider.name,
            promptTokens,
            completionTokens,
            expiresAt: Date.now() + Math.max(10, gatewayState.router.cacheTtlSec) * 1000,
          });
        }

        const xLitegate = {
          request_id: requestId,
          requested_alias: resolvedAlias,
          routed_provider: candidate.provider.name,
          key_source: keySource,
          cache_hit: false,
          fallback_count: failedAttempts,
          latency_ms: totalLatency,
          tokens_saved_by_compression: tokensSavedByCompression,
          detected_intent: detectedIntent,
          routing_reason: routingReason,
          cost_usd: costUsd,
          saved_usd: savedUsd,
          hops,
        };

        const logEntry: RequestLogEntry = {
          id: requestId,
          timestamp: Date.now(),
          virtualKeyId: virtualKey.id,
          virtualKeyName: virtualKey.name,
          requestedAlias: resolvedAlias,
          routedProviderId: candidate.provider.id,
          routedProviderName: candidate.provider.name,
          upstreamModel: candidate.target.upstreamModel,
          status: failedAttempts > 0 ? 'fallback-success' : 'success',
          httpStatus: 200,
          latencyMs: totalLatency,
          promptTokens,
          completionTokens,
          tokensSavedByCompression,
          tokensPerSecond: computeTokensPerSecond(completionTokens, totalLatency),
          costUsd,
          savedUsd,
          fallbackCount: failedAttempts,
          mode: 'live',
          protocol,
          temperature,
          maxTokens,
          detectedIntent,
          routingReason,
          promptMessages: capturedPrompt,
          responsePreview: truncatePreview(content),
          hops,
        };

        appendLog(logEntry);
        recordTrafficSample({
          fallback: failedAttempts > 0,
          error: false,
          latencyMs: totalLatency,
        });
        persistGatewayState(gatewayState);

        const responseBody =
          protocol === 'anthropic'
            ? formatAnthropicMessageResponse({
                requestId,
                model: candidate.target.upstreamModel,
                content,
                promptTokens,
                completionTokens,
                xLitegate,
              })
            : {
                id: `chatcmpl-${requestId}`,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: candidate.target.upstreamModel,
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content },
                    finish_reason: 'stop',
                  },
                ],
                usage: {
                  prompt_tokens: promptTokens,
                  completion_tokens: completionTokens,
                  total_tokens: totalTokens,
                },
                x_litegate: xLitegate,
              };

        if (gatewayState.router.enableIdempotency && scopedIdemKey) {
          idempotencyCache.set(scopedIdemKey, {
            status: 200,
            body: responseBody,
            expiresAt: Date.now() + 300_000,
          });
        }

        res.setHeader('X-LiteGate-Cache', 'MISS');
        res.setHeader('X-LiteGate-Provider', candidate.provider.name);
        res.setHeader('X-LiteGate-Request-Id', requestId);
        if (stream && protocol === 'openai') {
          sendOpenAISseCompletion(res, {
            requestId,
            model: candidate.target.upstreamModel,
            content,
            promptTokens,
            completionTokens,
            xLitegate,
          });
          return;
        }
        res.json(responseBody);
        return;
      } catch (err: unknown) {
        const hopLatency = Date.now() - hopStart;
        const statusCode =
          typeof (err as { statusCode?: number }).statusCode === 'number'
            ? (err as { statusCode: number }).statusCode
            : 502;
        const errMessage = err instanceof Error ? err.message : 'Upstream request failed';

        hops.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          upstreamModel: candidate.target.upstreamModel,
          outcome: 'failed',
          statusCode,
          latencyMs: hopLatency,
          reason: errMessage,
        });

        if (statusCode !== 401 || isCredentialReady(candidate.provider)) {
          gatewayState.providers[providerIdx] = recordProviderOutcome(
            gatewayState.providers[providerIdx],
            { success: false, latencyMs: hopLatency, errorMessage: errMessage },
            gatewayState.router,
            Date.now(),
          );
        }

        failedAttempts += 1;
        if (!shouldFallbackForStatus(statusCode, gatewayState.router)) {
          break;
        }
      }
    }

    const totalLatency = Date.now() - startMs;
    const failLog: RequestLogEntry = {
      id: requestId,
      timestamp: Date.now(),
      virtualKeyId: virtualKey.id,
      virtualKeyName: virtualKey.name,
      requestedAlias: resolvedAlias,
      routedProviderId: null,
      routedProviderName: 'All Providers Exhausted',
      upstreamModel: '—',
      status: 'failed',
      httpStatus: 503,
      latencyMs: totalLatency,
      promptTokens: 0,
      completionTokens: 0,
      tokensSavedByCompression,
      tokensPerSecond: 0,
      costUsd: 0,
      savedUsd: 0,
      fallbackCount: failedAttempts,
      mode: 'live',
      protocol,
      temperature,
      maxTokens,
      detectedIntent,
      routingReason,
      promptMessages: capturedPrompt,
      hops,
      errorMessage:
        hops.length === 0
          ? `No enabled providers mapped to alias '${resolvedAlias}'.`
          : 'All candidate providers failed, exceeded context window, or lack configured credentials.',
    };
    appendLog(failLog);
    recordTrafficSample({ fallback: failedAttempts > 0, error: true, latencyMs: totalLatency });
    persistGatewayState(gatewayState);

    res.status(503).json({
      error: {
        message: failLog.errorMessage,
        type: 'upstream_exhausted',
      },
      x_litegate: {
        request_id: requestId,
        requested_alias: resolvedAlias,
        detected_intent: detectedIntent,
        routing_reason: routingReason,
        fallback_count: failedAttempts,
        hops,
      },
    });
  } finally {
    activeConnections.delete(requestId);
    broadcastState();
  }
}

function proxyCorsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const appUrlOrigin = process.env.APP_URL ? normalizeCorsOrigin(process.env.APP_URL) : null;
  const allowlist = [
    ...gatewayState.router.allowedCorsOrigins,
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    ...(appUrlOrigin ? [appUrlOrigin] : []),
  ];
  const matchedOrigin = matchAllowedCorsOrigin(reqOrigin, allowlist);
  if (matchedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', matchedOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-api-key, Idempotency-Key, X-Request-Id, anthropic-version',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'X-LiteGate-Cache, X-LiteGate-Idempotent-Replay, X-LiteGate-Provider, X-LiteGate-Request-Id',
    );
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

function mountProxyRoutes(
  targetApp: express.Express,
  listenerRole: 'main' | 'external-proxy',
): void {
  targetApp.use(['/v1', '/health'], proxyCorsMiddleware);

  targetApp.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'litegate-gateway',
      role: listenerRole,
      port: listenerRole === 'external-proxy' ? proxyListenerStatus.port : PORT,
      proxyPort: proxyListenerStatus.enabled ? proxyListenerStatus.port : null,
      proxyListening: proxyListenerStatus.listening,
      uptimeSec: Math.floor((Date.now() - START_TIME) / 1000),
      activeConnections: activeConnections.size,
      enabledProviders: gatewayState.providers.filter((p) => p.enabled).length,
      cacheEntries: semanticCache.size,
    });
  });

  targetApp.get('/v1/models', (_req: Request, res: Response) => {
    const created = Math.floor(START_TIME / 1000);
    res.json({
      object: 'list',
      data: gatewayState.modelGroups.map((g) => ({
        id: g.alias,
        object: 'model',
        created,
        owned_by: 'litegate-router',
      })),
    });
  });

  // OpenAI-compatible Chat Completions endpoint (supports stream: true & stream: false)
  targetApp.post('/v1/chat/completions', async (req: Request, res: Response) => {
    const body = req.body as {
      model?: string;
      messages?: GatewayChatMessage[];
      max_tokens?: number;
      temperature?: number;
      stream?: boolean;
    };
    const requestedModel =
      typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'auto-smart';
    const messages = Array.isArray(body.messages)
      ? body.messages.filter(
          (m): m is GatewayChatMessage =>
            Boolean(m && typeof m.role === 'string' && typeof m.content === 'string'),
        )
      : [];

    await executeUnifiedCompletion({
      req,
      res,
      protocol: 'openai',
      requestedModel,
      messages,
      maxTokens: body.max_tokens,
      temperature: body.temperature,
      stream: body.stream === true,
    });
  });

  // Anthropic Messages API compatible endpoint (OmniRoute protocol translation for Claude Code / Anthropic SDKs)
  targetApp.post('/v1/messages', async (req: Request, res: Response) => {
    const rawBody = req.body as AnthropicMessagesRequest & { stream?: boolean };
    const translated = translateAnthropicToOpenAI(rawBody);
    await executeUnifiedCompletion({
      req,
      res,
      protocol: 'anthropic',
      requestedModel: translated.model,
      messages: translated.messages,
      maxTokens: translated.maxTokens,
      temperature: translated.temperature,
      stream: false,
    });
  });
}

async function stopProxyListener(): Promise<void> {
  if (!proxyServer) return;
  const serverToClose = proxyServer;
  proxyServer = null;
  await new Promise<void>((resolve) => {
    serverToClose.close(() => resolve());
    if (typeof serverToClose.closeAllConnections === 'function') {
      serverToClose.closeAllConnections();
    }
  });
}

/**
 * Starts, stops, or re-binds the dedicated external API proxy port (default 0.0.0.0:18440).
 * Exposes ONLY /health and /v1/* proxy routes so external platforms cannot reach admin GUI routes.
 */
async function reconcileProxyListener(): Promise<ProxyListenerStatus> {
  const { proxyPortEnabled, proxyPort, dockerGuiPort } = gatewayState.router;
  if (!proxyPortEnabled) {
    await stopProxyListener();
    proxyListenerStatus = {
      enabled: false,
      listening: false,
      host: '0.0.0.0',
      port: proxyPort,
      mainPort: PORT,
      error: null,
    };
    return proxyListenerStatus;
  }

  const check = validateProxyPort(proxyPort, PORT, dockerGuiPort);
  if (!check.valid || !check.port) {
    await stopProxyListener();
    proxyListenerStatus = {
      enabled: true,
      listening: false,
      host: '0.0.0.0',
      port: proxyPort,
      mainPort: PORT,
      error: check.reason ?? 'Invalid proxy port.',
    };
    return proxyListenerStatus;
  }

  if (proxyServer && proxyListenerStatus.listening && proxyListenerStatus.port === check.port) {
    return proxyListenerStatus;
  }

  await stopProxyListener();

  const proxyApp = express();
  proxyApp.use(express.json({ limit: '12mb' }));
  mountProxyRoutes(proxyApp, 'external-proxy');
  proxyApp.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        message: `Port ${check.port} serves LiteGate API proxy endpoints only (/v1/chat/completions, /v1/messages, /v1/models, /health). Access the Web GUI on port ${PORT}.`,
        type: 'invalid_request_error',
      },
    });
  });

  const server = http.createServer(proxyApp);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(check.port, '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    });
    proxyServer = server;
    proxyListenerStatus = {
      enabled: true,
      listening: true,
      host: '0.0.0.0',
      port: check.port,
      mainPort: PORT,
      error: null,
    };
    console.log(
      `LiteGate Dedicated External API Proxy listening on http://0.0.0.0:${check.port}/v1`,
    );
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : `Unable to bind port ${check.port}`;
    proxyServer = null;
    proxyListenerStatus = {
      enabled: true,
      listening: false,
      host: '0.0.0.0',
      port: check.port,
      mainPort: PORT,
      error: errMsg,
    };
    console.error(`Failed to open external proxy port ${check.port}:`, errMsg);
  }

  return proxyListenerStatus;
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));
  mountProxyRoutes(app, 'main');

  // Explicit Dry-Run Routing Trace (exercises rate limits, compression, cache, multi-key vault detection, and failover)
  app.post('/api/gateway/dry-run', async (req: Request, res: Response) => {
    const startMs = Date.now();
    const requestId = `dry_${crypto.randomBytes(4).toString('hex')}`;
    const body = req.body as {
      virtualKeyId?: string;
      modelAlias?: string;
      prompt?: string;
      protocol?: 'openai' | 'anthropic';
    };

    const virtualKey =
      gatewayState.virtualKeys.find((k) => k.id === body.virtualKeyId) ??
      gatewayState.virtualKeys[0];
    if (!virtualKey) {
      res.status(400).json({ error: 'No virtual key available for dry-run.' });
      return;
    }

    const requestedAlias =
      typeof body.modelAlias === 'string' && body.modelAlias.trim()
        ? body.modelAlias.trim()
        : 'open-70b-fast';
    const prompt =
      typeof body.prompt === 'string' && body.prompt.trim()
        ? body.prompt.trim()
        : 'Dry-run routing verification probe';
    const protocol: 'openai' | 'anthropic' =
      body.protocol === 'anthropic' ? 'anthropic' : 'openai';

    const compressed = compressMessages(
      [{ role: 'user', content: prompt }],
      gatewayState.router.promptCompression,
    );
    const tokensSavedByCompression = compressed.tokensSaved;
    const promptTokens = Math.max(16, Math.ceil(compressed.compressedChars / 4));
    const completionTokens = 180;
    const totalTokens = promptTokens + completionTokens;

    if (promptTokens > gatewayState.router.maxContextTokens) {
      res.status(413).json({
        error: `Prompt size (~${promptTokens.toLocaleString()} tokens) exceeds configured gateway max context limit (${gatewayState.router.maxContextTokens.toLocaleString()} tokens).`,
      });
      return;
    }

    const limitCheck = checkKeyRateLimitAndBudget(
      virtualKey,
      requestedAlias,
      totalTokens,
      gatewayState.router,
      Date.now(),
    );
    virtualKey.recentWindow = limitCheck.prunedWindow;

    const capturedDryPrompt = captureMessagesForLog(compressed.messages);

    if (!limitCheck.allowed) {
      const blockedLog: RequestLogEntry = {
        id: requestId,
        timestamp: Date.now(),
        virtualKeyId: virtualKey.id,
        virtualKeyName: virtualKey.name,
        requestedAlias,
        routedProviderId: null,
        routedProviderName: limitCheck.httpStatus === 402 ? 'Budget Guard' : 'Rate Limiter',
        upstreamModel: '—',
        status: limitCheck.httpStatus === 402 ? 'budget-exceeded' : 'rate-limited',
        httpStatus: limitCheck.httpStatus,
        latencyMs: Date.now() - startMs,
        promptTokens: 0,
        completionTokens: 0,
        tokensSavedByCompression,
        tokensPerSecond: 0,
        costUsd: 0,
        savedUsd: 0,
        fallbackCount: 0,
        mode: 'dry-run',
        protocol,
        promptMessages: capturedDryPrompt,
        hops: [],
        errorMessage: limitCheck.reason,
      };
      appendLog(blockedLog);
      recordTrafficSample({ fallback: false, error: true, latencyMs: blockedLog.latencyMs });
      persistGatewayState(gatewayState);
      broadcastState();
      res.status(limitCheck.httpStatus).json({ log: blockedLog, error: limitCheck.reason });
      return;
    }

    const { eligible, skipped, resolvedAlias, detectedIntent, routingReason } = selectCandidateChain(
      requestedAlias,
      gatewayState.modelGroups,
      gatewayState.providers,
      gatewayState.router,
      Date.now(),
      weightedCounter++,
      {
        messages: compressed.messages,
        estimatedInputTokens: promptTokens,
        maxTokens: 512,
        credentialReadyIds: getCredentialReadyProviderIds(),
      },
    );

    activeConnections.set(requestId, {
      id: requestId,
      startedAt: startMs,
      virtualKeyName: virtualKey.name,
      requestedAlias: resolvedAlias,
      currentProvider: eligible[0]?.provider.name ?? 'None',
      mode: 'dry-run',
    });
    broadcastState();

    await new Promise((resolve) => setTimeout(resolve, 120));

    const hops: FallbackHopTrace[] = skipped.map((s) => ({
      providerId: s.provider.id,
      providerName: s.provider.name,
      upstreamModel: s.target.upstreamModel,
      outcome: 'skipped',
      latencyMs: 0,
      reason: s.skippedReason,
    }));

    let failedAttempts = 0;
    let winner: { provider: ProviderConfig; upstreamModel: string; latencyMs: number } | null =
      null;

    for (const candidate of eligible) {
      const providerIdx = gatewayState.providers.findIndex((p) => p.id === candidate.provider.id);
      if (providerIdx < 0) continue;

      if (candidate.provider.simulatedOutage) {
        const failLatency = 55;
        hops.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          upstreamModel: candidate.target.upstreamModel,
          outcome: 'failed',
          statusCode: 503,
          latencyMs: failLatency,
          reason: 'Simulated outage triggered automatic failover',
        });
        gatewayState.providers[providerIdx] = recordProviderOutcome(
          gatewayState.providers[providerIdx],
          { success: false, latencyMs: failLatency, errorMessage: 'Simulated outage (503)' },
          gatewayState.router,
          Date.now(),
        );
        failedAttempts += 1;
        continue;
      }

      const simLatency = Math.max(95, Math.round(candidate.provider.avgLatencyMs * 0.92));
      const vaultCount = secretVault.listMeta(candidate.provider.id).length;
      const credNote = !candidate.provider.requiresApiKey
        ? 'Keyless / No API key needed'
        : vaultCount > 0
          ? `Encrypted Vault (${vaultCount} key${vaultCount > 1 ? 's' : ''} rotating)`
          : isEnvConfigured(candidate.provider)
            ? `Server Env (${candidate.provider.envVarName})`
            : 'Dry-run verified (add secret in UI Vault or .env for live traffic)';

      hops.push({
        providerId: candidate.provider.id,
        providerName: candidate.provider.name,
        upstreamModel: candidate.target.upstreamModel,
        outcome: 'success',
        statusCode: 200,
        latencyMs: simLatency,
        reason: credNote,
      });
      gatewayState.providers[providerIdx] = recordProviderOutcome(
        gatewayState.providers[providerIdx],
        { success: true, latencyMs: simLatency, tokensUsed: totalTokens },
        gatewayState.router,
        Date.now(),
      );
      winner = {
        provider: gatewayState.providers[providerIdx],
        upstreamModel: candidate.target.upstreamModel,
        latencyMs: simLatency,
      };
      break;
    }

    activeConnections.delete(requestId);
    const totalLatency = hops.reduce((sum, h) => sum + h.latencyMs, 0) || Date.now() - startMs;

    if (!winner) {
      const failLog: RequestLogEntry = {
        id: requestId,
        timestamp: Date.now(),
        virtualKeyId: virtualKey.id,
        virtualKeyName: virtualKey.name,
        requestedAlias: resolvedAlias,
        routedProviderId: null,
        routedProviderName: 'No Healthy Provider',
        upstreamModel: '—',
        status: 'failed',
        httpStatus: 503,
        latencyMs: totalLatency,
        promptTokens: 0,
        completionTokens: 0,
        tokensSavedByCompression,
        tokensPerSecond: 0,
        costUsd: 0,
        savedUsd: 0,
        fallbackCount: failedAttempts,
        mode: 'dry-run',
        protocol,
        detectedIntent,
        routingReason,
        promptMessages: capturedDryPrompt,
        hops,
        errorMessage:
          'No eligible provider could handle this request (disabled, circuit-open, or context window too small).',
      };
      appendLog(failLog);
      recordTrafficSample({ fallback: failedAttempts > 0, error: true, latencyMs: totalLatency });
      persistGatewayState(gatewayState);
      broadcastState();
      res.status(503).json({ log: failLog, error: failLog.errorMessage });
      return;
    }

    const { costUsd, savedUsd } = calculateRequestCost(
      promptTokens,
      completionTokens,
      winner.provider,
    );
    gatewayState.totalTokensCompressed += tokensSavedByCompression;
    virtualKey.totalRequests += 1;
    virtualKey.totalTokens += totalTokens;
    virtualKey.totalCostUsd = Number((virtualKey.totalCostUsd + costUsd).toFixed(6));
    virtualKey.dailyCostUsd = Number((virtualKey.dailyCostUsd + costUsd).toFixed(6));
    virtualKey.monthlyCostUsd = Number((virtualKey.monthlyCostUsd + costUsd).toFixed(6));
    virtualKey.estimatedSavedUsd = Number((virtualKey.estimatedSavedUsd + savedUsd).toFixed(6));
    virtualKey.lastUsedAt = Date.now();
    virtualKey.recentWindow.push({ timestamp: Date.now(), tokens: totalTokens });

    const logEntry: RequestLogEntry = {
      id: requestId,
      timestamp: Date.now(),
      virtualKeyId: virtualKey.id,
      virtualKeyName: virtualKey.name,
      requestedAlias: resolvedAlias,
      routedProviderId: winner.provider.id,
      routedProviderName: winner.provider.name,
      upstreamModel: winner.upstreamModel,
      status: failedAttempts > 0 ? 'fallback-success' : 'success',
      httpStatus: 200,
      latencyMs: totalLatency,
      promptTokens,
      completionTokens,
      tokensSavedByCompression,
      tokensPerSecond: computeTokensPerSecond(completionTokens, totalLatency),
      costUsd,
      savedUsd,
      fallbackCount: failedAttempts,
      mode: 'dry-run',
      protocol,
      detectedIntent,
      routingReason,
      promptMessages: capturedDryPrompt,
      responsePreview: `[Dry-Run Simulation] Routed via ${winner.provider.name} (${winner.upstreamModel}, ${winner.provider.contextWindow} ctx) in ${totalLatency}ms using ${protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions'}.${routingReason ? ` ${routingReason}.` : ''}`,
      hops,
    };

    appendLog(logEntry);
    recordTrafficSample({
      fallback: failedAttempts > 0,
      error: false,
      latencyMs: totalLatency,
    });
    persistGatewayState(gatewayState);
    broadcastState();

    res.json({ log: logEntry, overview: buildOverviewResponse() });
  });

  // --- Admin Web GUI API Routes ---

  app.get('/api/gateway/overview', (_req: Request, res: Response) => {
    res.json(buildOverviewResponse());
  });

  app.get('/api/gateway/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.write(`data: ${JSON.stringify(buildOverviewResponse())}\n\n`);
    sseClients.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 20_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  // Encrypted UI Secret Vault endpoints (Write-only, AES-256-GCM at rest, blocks Gemini so GEMINI_API_KEY stays strictly server-env managed)
  app.post('/api/gateway/providers/:id/secrets', (req: Request, res: Response) => {
    const provider = gatewayState.providers.find((p) => p.id === req.params.id);
    if (!provider) {
      res.status(404).json({ error: 'Provider not found.' });
      return;
    }
    if (provider.protocol === 'gemini-sdk') {
      res.status(400).json({
        error:
          'Google Gemini credentials are managed automatically via the server GEMINI_API_KEY environment variable.',
      });
      return;
    }

    const body = req.body as { label?: string; secret?: string };
    const secret = typeof body.secret === 'string' ? body.secret.trim() : '';
    const label = typeof body.label === 'string' ? body.label.trim() : '';

    if (secret.length < 4) {
      res.status(400).json({ error: 'Secret value must be at least 4 characters.' });
      return;
    }

    try {
      const meta = secretVault.addSecret(provider.id, label, secret);
      broadcastState();
      res.status(201).json({ secretMeta: meta, overview: buildOverviewResponse() });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to save secret.' });
    }
  });

  app.delete('/api/gateway/providers/:id/secrets/:secretId', (req: Request, res: Response) => {
    const provider = gatewayState.providers.find((p) => p.id === req.params.id);
    if (!provider) {
      res.status(404).json({ error: 'Provider not found.' });
      return;
    }
    const removed = secretVault.removeSecret(provider.id, req.params.secretId);
    if (!removed) {
      res.status(404).json({ error: 'Vault secret not found.' });
      return;
    }
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.post('/api/gateway/cache/clear', (_req: Request, res: Response) => {
    semanticCache.clear();
    idempotencyCache.clear();
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.patch('/api/gateway/providers/:id', (req: Request, res: Response) => {
    const idx = gatewayState.providers.findIndex((p) => p.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Provider not found.' });
      return;
    }

    const body = req.body as Partial<ProviderConfig> & { resetCircuit?: boolean };
    const current = { ...gatewayState.providers[idx] };

    if (typeof body.enabled === 'boolean') current.enabled = body.enabled;
    if (typeof body.simulatedOutage === 'boolean') current.simulatedOutage = body.simulatedOutage;
    if (typeof body.priority === 'number' && Number.isFinite(body.priority)) {
      current.priority = Math.max(1, Math.min(10, Math.round(body.priority)));
    }
    if (typeof body.weight === 'number' && Number.isFinite(body.weight)) {
      current.weight = Math.max(1, Math.min(100, Math.round(body.weight)));
    }
    if (typeof body.rpmLimit === 'number' && Number.isFinite(body.rpmLimit)) {
      current.rpmLimit = Math.max(1, Math.min(10000, Math.round(body.rpmLimit)));
    }
    if (typeof body.defaultModel === 'string' && body.defaultModel.trim()) {
      current.defaultModel = body.defaultModel.trim();
    }
    if (body.resetCircuit) {
      current.circuitState = 'closed';
      current.circuitOpenedAt = null;
      current.consecutiveFailures = 0;
      current.lastError = null;
      current.simulatedOutage = false;
    }

    gatewayState.providers[idx] = current;
    persistGatewayState(gatewayState);
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.post('/api/gateway/providers', (req: Request, res: Response) => {
    const body = req.body as {
      name?: string;
      baseUrl?: string;
      envVarName?: string;
      defaultModel?: string;
      rpmLimit?: number;
      freeTierSummary?: string;
      requiresApiKey?: boolean;
    };

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    const requiresApiKey = body.requiresApiKey !== false;
    const envVarName =
      typeof body.envVarName === 'string' && body.envVarName.trim()
        ? body.envVarName.trim().toUpperCase()
        : requiresApiKey
          ? ''
          : 'OPTIONAL_KEY';
    const defaultModel = typeof body.defaultModel === 'string' ? body.defaultModel.trim() : '';

    if (!name || name.length < 2) {
      res.status(400).json({ error: 'Provider name must be at least 2 characters.' });
      return;
    }
    const urlValidation = validateProviderUrl(baseUrl);
    if (!urlValidation.valid) {
      res.status(400).json({ error: urlValidation.reason });
      return;
    }
    if (requiresApiKey && !/^[A-Z][A-Z0-9_]{2,60}$/.test(envVarName)) {
      res.status(400).json({
        error:
          'Environment variable name must use uppercase letters, numbers, and underscores (e.g., CUSTOM_PROVIDER_KEY).',
      });
      return;
    }
    if (!defaultModel) {
      res.status(400).json({ error: 'Default model ID is required.' });
      return;
    }

    const id =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 32) || `custom-${Date.now()}`;

    if (gatewayState.providers.some((p) => p.id === id)) {
      res.status(409).json({ error: `A provider with ID '${id}' already exists.` });
      return;
    }

    const newProvider: ProviderConfig = {
      id,
      name,
      protocol: 'openai-compatible',
      category: requiresApiKey ? 'open-source-host' : 'no-api-key',
      baseUrl,
      envVarName,
      requiresApiKey,
      docsUrl: baseUrl,
      freeTierSummary:
        typeof body.freeTierSummary === 'string' && body.freeTierSummary.trim()
          ? body.freeTierSummary.trim()
          : requiresApiKey
            ? 'Custom OpenAI-compatible free endpoint'
            : 'Custom anonymous OpenAI-compatible endpoint (no key required)',
      recommendedModels: [defaultModel],
      defaultModel,
      enabled: true,
      priority: 3,
      weight: 10,
      rpmLimit: Math.max(1, Math.min(10000, Number(body.rpmLimit) || 20)),
      rpdLimit: 1000,
      contextWindow: '64k',
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      commercialBaselinePer1M: 2.0,
      simulatedOutage: false,
      avgLatencyMs: 450,
      consecutiveFailures: 0,
      circuitState: 'closed',
      circuitOpenedAt: null,
      requestsLastMinute: 0,
      totalRequests: 0,
      totalErrors: 0,
      totalTokens: 0,
      lastError: null,
      lastUsedAt: null,
    };

    gatewayState.providers.push(newProvider);
    persistGatewayState(gatewayState);
    broadcastState();
    res.status(201).json(buildOverviewResponse());
  });

  app.put('/api/gateway/router', async (req: Request, res: Response) => {
    const body = req.body as Partial<RouterSettings>;
    const validStrategies = new Set([
      'smart-auto',
      'priority',
      'lowest-latency',
      'weighted',
      'least-used',
    ]);
    const validCompress = new Set<PromptCompressionMode>(['off', 'balanced', 'aggressive']);
    const next: RouterSettings = { ...gatewayState.router };
    let proxyConfigChanged = false;

    if (body.strategy && validStrategies.has(body.strategy)) {
      next.strategy = body.strategy;
    }
    if (body.promptCompression && validCompress.has(body.promptCompression)) {
      next.promptCompression = body.promptCompression;
    }
    if (typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)) {
      next.timeoutMs = Math.max(1000, Math.min(120000, Math.round(body.timeoutMs)));
    }
    if (typeof body.maxRetriesPerProvider === 'number') {
      next.maxRetriesPerProvider = Math.max(0, Math.min(5, Math.round(body.maxRetriesPerProvider)));
    }
    if (typeof body.retryBackoffMs === 'number') {
      next.retryBackoffMs = Math.max(100, Math.min(10000, Math.round(body.retryBackoffMs)));
    }
    if (typeof body.circuitFailureThreshold === 'number') {
      next.circuitFailureThreshold = Math.max(
        1,
        Math.min(20, Math.round(body.circuitFailureThreshold)),
      );
    }
    if (typeof body.circuitCooldownSec === 'number') {
      next.circuitCooldownSec = Math.max(5, Math.min(600, Math.round(body.circuitCooldownSec)));
    }
    if (typeof body.cacheTtlSec === 'number' && Number.isFinite(body.cacheTtlSec)) {
      next.cacheTtlSec = Math.max(10, Math.min(86400, Math.round(body.cacheTtlSec)));
    }
    if (typeof body.maxCacheEntries === 'number' && Number.isFinite(body.maxCacheEntries)) {
      next.maxCacheEntries = Math.max(10, Math.min(5000, Math.round(body.maxCacheEntries)));
    }
    if (typeof body.autoEscalateLargeContext === 'boolean') {
      next.autoEscalateLargeContext = body.autoEscalateLargeContext;
    }
    if (typeof body.maxContextTokens === 'number' && Number.isFinite(body.maxContextTokens)) {
      next.maxContextTokens = Math.max(16_000, Math.min(2_000_000, Math.round(body.maxContextTokens)));
    }
    if (typeof body.proxyPortEnabled === 'boolean') {
      if (next.proxyPortEnabled !== body.proxyPortEnabled) proxyConfigChanged = true;
      next.proxyPortEnabled = body.proxyPortEnabled;
    }
    const candidateGuiPort =
      body.dockerGuiPort !== undefined ? Number(body.dockerGuiPort) : next.dockerGuiPort;
    const candidateProxyPort =
      body.proxyPort !== undefined ? Number(body.proxyPort) : next.proxyPort;

    if (body.dockerGuiPort !== undefined) {
      const guiCheck = validateDockerGuiPort(body.dockerGuiPort, candidateProxyPort);
      if (!guiCheck.valid || !guiCheck.port) {
        res.status(400).json({ error: guiCheck.reason ?? 'Invalid Docker GUI port.' });
        return;
      }
      next.dockerGuiPort = guiCheck.port;
    }
    if (body.proxyPort !== undefined) {
      const portCheck = validateProxyPort(body.proxyPort, PORT, candidateGuiPort);
      if (!portCheck.valid || !portCheck.port) {
        res.status(400).json({ error: portCheck.reason ?? 'Invalid proxy port.' });
        return;
      }
      if (next.proxyPort !== portCheck.port) proxyConfigChanged = true;
      next.proxyPort = portCheck.port;
    }
    if (isCommonPort(next.proxyPort)) {
      res.status(400).json({
        error: `Port ${next.proxyPort} is a common port and is blocked to avoid conflicts.`,
      });
      return;
    }
    if (Array.isArray(body.allowedCorsOrigins)) {
      const cleaned: string[] = [];
      for (const raw of body.allowedCorsOrigins) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const normalized = normalizeCorsOrigin(raw);
        if (!normalized) {
          res.status(400).json({
            error: `Invalid CORS origin "${raw}". Enter full http:// or https:// origins (wildcards like "*" are blocked for security).`,
          });
          return;
        }
        if (!cleaned.includes(normalized)) cleaned.push(normalized);
      }
      next.allowedCorsOrigins = cleaned.slice(0, 32);
    }
    if (typeof body.fallbackOn429 === 'boolean') next.fallbackOn429 = body.fallbackOn429;
    if (typeof body.fallbackOn5xx === 'boolean') next.fallbackOn5xx = body.fallbackOn5xx;
    if (typeof body.fallbackOnTimeout === 'boolean') next.fallbackOnTimeout = body.fallbackOnTimeout;
    if (typeof body.fallbackOnAuthError === 'boolean') {
      next.fallbackOnAuthError = body.fallbackOnAuthError;
    }
    if (typeof body.enableCostTracking === 'boolean') {
      next.enableCostTracking = body.enableCostTracking;
    }
    if (typeof body.enableRateLimiting === 'boolean') {
      next.enableRateLimiting = body.enableRateLimiting;
    }
    if (typeof body.enableSemanticCache === 'boolean') {
      next.enableSemanticCache = body.enableSemanticCache;
    }
    if (typeof body.enableIdempotency === 'boolean') {
      next.enableIdempotency = body.enableIdempotency;
    }

    gatewayState.router = next;
    if (proxyConfigChanged) {
      await reconcileProxyListener();
    }
    persistGatewayState(gatewayState);
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.post('/api/gateway/model-groups', (req: Request, res: Response) => {
    const body = req.body as Partial<ModelAliasGroup>;
    const alias = typeof body.alias === 'string' ? body.alias.trim().toLowerCase() : '';
    const description = typeof body.description === 'string' ? body.description.trim() : '';

    if (!alias || !/^[a-z0-9._-]{2,48}$/.test(alias)) {
      res.status(400).json({
        error: 'Alias must be 2–48 lowercase characters (letters, numbers, hyphens, dots).',
      });
      return;
    }
    if (gatewayState.modelGroups.some((g) => g.alias.toLowerCase() === alias)) {
      res.status(409).json({ error: `Model alias '${alias}' already exists.` });
      return;
    }
    const targets = Array.isArray(body.targets)
      ? body.targets.filter(
          (t) =>
            t &&
            typeof t.providerId === 'string' &&
            typeof t.upstreamModel === 'string' &&
            t.upstreamModel.trim().length > 0 &&
            gatewayState.providers.some((p) => p.id === t.providerId),
        )
      : [];

    if (targets.length === 0) {
      res.status(400).json({ error: 'Select at least one fallback provider target.' });
      return;
    }

    gatewayState.modelGroups.push({
      id: `grp-${crypto.randomBytes(3).toString('hex')}`,
      alias,
      description: description || `Auto-routed free model group for ${alias}`,
      targets,
    });
    persistGatewayState(gatewayState);
    broadcastState();
    res.status(201).json(buildOverviewResponse());
  });

  app.put('/api/gateway/model-groups/:id', (req: Request, res: Response) => {
    const idx = gatewayState.modelGroups.findIndex((g) => g.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Model alias group not found.' });
      return;
    }
    const body = req.body as Partial<ModelAliasGroup>;
    const current = { ...gatewayState.modelGroups[idx] };

    if (typeof body.description === 'string') {
      current.description = body.description.trim();
    }
    if (Array.isArray(body.targets)) {
      const validTargets = body.targets.filter(
        (t) =>
          t &&
          typeof t.providerId === 'string' &&
          typeof t.upstreamModel === 'string' &&
          t.upstreamModel.trim().length > 0 &&
          gatewayState.providers.some((p) => p.id === t.providerId),
      );
      if (validTargets.length === 0) {
        res.status(400).json({ error: 'A model group must keep at least one target.' });
        return;
      }
      current.targets = validTargets;
    }

    gatewayState.modelGroups[idx] = current;
    persistGatewayState(gatewayState);
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.delete('/api/gateway/model-groups/:id', (req: Request, res: Response) => {
    if (gatewayState.modelGroups.length <= 1) {
      res.status(400).json({ error: 'At least one model alias group must remain configured.' });
      return;
    }
    const idx = gatewayState.modelGroups.findIndex((g) => g.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Model alias group not found.' });
      return;
    }
    gatewayState.modelGroups.splice(idx, 1);
    persistGatewayState(gatewayState);
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.post('/api/gateway/keys', (req: Request, res: Response) => {
    const body = req.body as {
      name?: string;
      team?: string;
      rpmLimit?: number;
      tpmLimit?: number;
      dailyBudgetUsd?: number;
      monthlyBudgetUsd?: number;
      hardBudgetCap?: boolean;
      allowedAliases?: string[];
    };

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length < 2) {
      res.status(400).json({ error: 'Key label is required (minimum 2 characters).' });
      return;
    }

    const rpmLimit = Number(body.rpmLimit);
    const tpmLimit = Number(body.tpmLimit);
    const dailyBudgetUsd = Number(body.dailyBudgetUsd);
    const monthlyBudgetUsd = Number(body.monthlyBudgetUsd);

    if (!Number.isFinite(rpmLimit) || rpmLimit < 1) {
      res.status(400).json({ error: 'RPM limit must be at least 1.' });
      return;
    }
    if (!Number.isFinite(tpmLimit) || tpmLimit < 100) {
      res.status(400).json({ error: 'TPM limit must be at least 100.' });
      return;
    }

    const rawToken = `lgw_${crypto.randomBytes(18).toString('hex')}`;
    const newKey: VirtualKeyRecord = {
      id: `vk-${crypto.randomBytes(4).toString('hex')}`,
      name,
      team: typeof body.team === 'string' && body.team.trim() ? body.team.trim() : 'General',
      keyPrefix: maskVirtualKey(rawToken),
      keyHash: hashVirtualKey(rawToken),
      active: true,
      rpmLimit: Math.round(rpmLimit),
      tpmLimit: Math.round(tpmLimit),
      dailyBudgetUsd: Number.isFinite(dailyBudgetUsd) && dailyBudgetUsd >= 0 ? dailyBudgetUsd : 5,
      monthlyBudgetUsd:
        Number.isFinite(monthlyBudgetUsd) && monthlyBudgetUsd >= 0 ? monthlyBudgetUsd : 50,
      hardBudgetCap: body.hardBudgetCap !== false,
      allowedAliases:
        Array.isArray(body.allowedAliases) && body.allowedAliases.length > 0
          ? body.allowedAliases
          : ['*'],
      createdAt: Date.now(),
      lastUsedAt: null,
      totalRequests: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      dailyCostUsd: 0,
      monthlyCostUsd: 0,
      estimatedSavedUsd: 0,
      recentWindow: [],
    };

    gatewayState.virtualKeys.unshift(newKey);
    persistGatewayState(gatewayState);
    broadcastState();

    res.status(201).json({
      createdToken: rawToken,
      keyId: newKey.id,
      overview: buildOverviewResponse(),
    });
  });

  app.patch('/api/gateway/keys/:id', (req: Request, res: Response) => {
    const idx = gatewayState.virtualKeys.findIndex((k) => k.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Virtual key not found.' });
      return;
    }
    const body = req.body as Partial<VirtualKeyRecord> & { resetUsage?: boolean };
    const current = { ...gatewayState.virtualKeys[idx] };

    if (typeof body.active === 'boolean') current.active = body.active;
    if (typeof body.rpmLimit === 'number' && body.rpmLimit >= 1) {
      current.rpmLimit = Math.round(body.rpmLimit);
    }
    if (typeof body.tpmLimit === 'number' && body.tpmLimit >= 100) {
      current.tpmLimit = Math.round(body.tpmLimit);
    }
    if (typeof body.dailyBudgetUsd === 'number' && body.dailyBudgetUsd >= 0) {
      current.dailyBudgetUsd = body.dailyBudgetUsd;
    }
    if (typeof body.monthlyBudgetUsd === 'number' && body.monthlyBudgetUsd >= 0) {
      current.monthlyBudgetUsd = body.monthlyBudgetUsd;
    }
    if (typeof body.hardBudgetCap === 'boolean') {
      current.hardBudgetCap = body.hardBudgetCap;
    }
    if (body.resetUsage) {
      current.recentWindow = [];
      current.dailyCostUsd = 0;
    }

    gatewayState.virtualKeys[idx] = current;
    persistGatewayState(gatewayState);
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.delete('/api/gateway/keys/:id', (req: Request, res: Response) => {
    const idx = gatewayState.virtualKeys.findIndex((k) => k.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Virtual key not found.' });
      return;
    }
    if (gatewayState.virtualKeys[idx].id === 'vk-local-dev') {
      res
        .status(400)
        .json({ error: 'The built-in Local Playground Key cannot be deleted; disable it instead.' });
      return;
    }
    gatewayState.virtualKeys.splice(idx, 1);
    persistGatewayState(gatewayState);
    broadcastState();
    res.json(buildOverviewResponse());
  });

  app.get('/api/gateway/export', (_req: Request, res: Response) => {
    const envExamplePath = path.resolve(process.cwd(), '.env.example');
    const rawEnvExample = fs.existsSync(envExamplePath)
      ? fs.readFileSync(envExamplePath, 'utf-8')
      : '';
    const syncedEnvExample = rawEnvExample
      .replace(/^PORT=\d+$/m, `PORT=${gatewayState.router.dockerGuiPort}`)
      .replace(/^PROXY_PORT=\d+$/m, `PROXY_PORT=${gatewayState.router.proxyPort}`)
      .replace(
        /^APP_URL="http:\/\/localhost:\d+"$/m,
        `APP_URL="http://localhost:${gatewayState.router.dockerGuiPort}"`,
      );
    res.json({
      litellmYaml: generateLitellmYaml(
        gatewayState.providers,
        gatewayState.modelGroups,
        gatewayState.router,
      ),
      dockerfile: generateDockerfileContent(
        gatewayState.router.proxyPort,
        gatewayState.router.dockerGuiPort,
      ),
      dockerCompose: generateDockerComposeContent(
        gatewayState.router.proxyPort,
        gatewayState.router.dockerGuiPort,
      ),
      envExample: syncedEnvExample,
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`LiteGate Control Plane listening on http://0.0.0.0:${PORT}`);
  });

  await reconcileProxyListener();
}

createApp().catch((err) => {
  console.error('Failed to start LiteGate server:', err);
  process.exit(1);
});
