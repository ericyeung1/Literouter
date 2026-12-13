import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  applyConfiguredModelOverrides,
  createEmptyTrafficHistory,
  createInitialGatewayState,
  DEFAULT_LOGS,
  DEFAULT_MODEL_GROUPS,
  DEFAULT_PROVIDERS,
  DEFAULT_ROUTER_SETTINGS,
  validateCatalogModelIds,
} from './catalog.ts';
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
  getEffectiveRequestsLastMinute,
  isCommonPort,
  matchAllowedCorsOrigin,
  normalizeCorsOrigin,
  recordProviderOutcome,
  selectCandidateChain,
  translateAnthropicToOpenAI,
  truncatePreview,
  validateDockerGuiPort,
  validateProviderUrl,
  validateProviderUrlWithDns,
  validateProxyPort,
  type AnthropicMessagesRequest,
  type DnsLookupFn,
  type GatewayChatMessage,
} from './engine.ts';
import { resolveBackendUserAttribution } from './attribution.ts';
import {
  AlertWebhookDispatcher,
  classifyRequestCost,
  computeObservabilityMetrics,
  DEFAULT_ALERT_THRESHOLDS,
  evaluateGatewayAlerts,
  PRICING_VERSION,
  renderPrometheusMetrics,
  type AlertWebhookFormat,
  type SecurityEvent,
  type SecurityEventType,
} from './observability.ts';
import { QuotaReservationManager, syncVirtualKeyBudgetRollover } from './quota.ts';
import {
  detectForbiddenRequestOverrides,
  parseTrustedProxies,
  redactSecrets,
  timingSafeTokenEquals,
} from './security.ts';
import {
  computeRetryBackoffMs,
  isRetryableUpstreamStatus,
  SseFrameParser,
  writeSseFrameWithBackpressure,
} from './streaming.ts';
import { GatewaySqliteStore } from './db.ts';
import { ProviderSecretVault } from './vault.ts';
import type {
  ActiveConnection,
  AuditEvent,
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
} from './types.ts';

export const ECOSYSTEM_CONTRACT_VERSION = '1.0.0';
const MAX_IDEMPOTENCY_ENTRIES = 1000;

export interface GatewayServerOptions {
  port?: number;
  host?: string;
  proxyPort?: number;
  proxyHost?: string;
  proxyPortEnabled?: boolean;
  dataDir?: string;
  adminToken?: string;
  requireAdminAuth?: boolean;
  disableInferenceOnAdminPort?: boolean;
  disableDemoKey?: boolean;
  disableUiSecretVault?: boolean;
  lockUpstreamCatalog?: boolean;
  trustedProxies?: string | boolean | number | string[];
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  headersTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  shutdownDrainMs?: number;
  mountFrontend?: boolean;
  allowFakeLocalhostProviders?: boolean;
  injectedSecrets?: Record<string, string>;
  vaultKey?: string;
  appUrl?: string;
  /** Optional custom DNS resolver for deterministic SSRF testing */
  dnsLookup?: DnsLookupFn;
}

export interface TestProviderRegistration {
  id: string;
  name: string;
  baseUrl: string;
  envVarName: string;
  defaultModel: string;
  alias?: string;
  requiresApiKey?: boolean;
  priority?: number;
  contextWindow?: string;
  supportsTools?: boolean;
  supportsStructuredOutput?: boolean;
  supportsStreaming?: boolean;
  inputCostPer1M?: number;
  outputCostPer1M?: number;
}

export interface GatewayServerHandle {
  mainPort: number;
  proxyPort: number | null;
  beginDrain: () => void;
  close: () => Promise<void>;
  getState: () => GatewayState;
  registerTestProvider: (provider: TestProviderRegistration) => void;
}

interface CachedCompletionEntry {
  content: string;
  model: string;
  providerName: string;
  promptTokens: number;
  completionTokens: number;
  expiresAt: number;
}

function hashVirtualKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function maskVirtualKey(raw: string): string {
  if (raw.length <= 12) return `${raw.slice(0, 4)}...`;
  return `${raw.slice(0, 8)}...${raw.slice(-4)}`;
}

function resolveTrustProxySetting(
  input: GatewayServerOptions['trustedProxies'],
): boolean | number | string | string[] {
  if (input === undefined) return false;
  if (typeof input === 'string') return parseTrustedProxies(input);
  return input;
}

export async function createGatewayServer(
  options: GatewayServerOptions = {},
): Promise<GatewayServerHandle> {
  const configuredPort = options.port ?? 3000;
  const host = options.host ?? '0.0.0.0';
  const proxyHost = options.proxyHost ?? '0.0.0.0';
  const envProxyPort = options.proxyPort;
  const envProxyPortEnabled = options.proxyPortEnabled;
  const dataDir = path.resolve(options.dataDir || path.resolve(process.cwd(), 'data'));
  const storePath = path.resolve(dataDir, 'gateway-store.json');
  const startTime = Date.now();

  const adminToken = options.adminToken?.trim() || '';
  const requireAdminAuth = Boolean(options.requireAdminAuth || adminToken);
  const disableInferenceOnAdminPort = Boolean(options.disableInferenceOnAdminPort);
  const disableDemoKey = Boolean(options.disableDemoKey);
  const disableUiSecretVault = Boolean(options.disableUiSecretVault);
  const lockUpstreamCatalog = Boolean(options.lockUpstreamCatalog);
  const trustProxySetting = resolveTrustProxySetting(options.trustedProxies);
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? 2 * 1024 * 1024);
  const requestTimeoutMs = Math.max(5000, options.requestTimeoutMs ?? 120_000);
  const headersTimeoutMs = Math.max(5000, options.headersTimeoutMs ?? 30_000);
  const keepAliveTimeoutMs = Math.max(1000, options.keepAliveTimeoutMs ?? 65_000);
  const shutdownDrainMs = Math.max(50, options.shutdownDrainMs ?? 5000);
  const mountFrontend = options.mountFrontend !== false;
  const allowFakeLocalhostProviders = Boolean(options.allowFakeLocalhostProviders);
  const injectedSecrets: Record<string, string> = { ...(options.injectedSecrets ?? {}) };
  const testProviderIds = new Set<string>();

  const sqliteStore = new GatewaySqliteStore(dataDir);
  const secretVault = new ProviderSecretVault(dataDir, options.vaultKey ?? injectedSecrets.GATEWAY_VAULT_KEY);
  const quotaManager = new QuotaReservationManager();
  const alertDispatcher = new AlertWebhookDispatcher({
    allowLocalhost: allowFakeLocalhostProviders,
    dnsLookup: options.dnsLookup,
  });

  const semanticCache = new Map<string, CachedCompletionEntry>();
  const idempotencyCache = new Map<
    string,
    { status: number; body: unknown; payloadHash: string; expiresAt: number }
  >();
  const activeConnections = new Map<string, ActiveConnection>();
  const earlyErrorCodeCounts = new Map<string, number>();
  const sseClients = new Set<Response>();
  const securityEvents: SecurityEvent[] = [];
  const auditEvents: AuditEvent[] = [];
  let weightedCounter = 0;
  let isDraining = false;
  let actualMainPort = configuredPort;
  let mainServer: http.Server | null = null;
  let proxyServer: http.Server | null = null;

  function recordEarlyErrorMetric(
    errorCode: string,
    httpStatus: number,
    alias = 'unknown',
    appId = 'unscoped',
  ): void {
    const clean = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    const key = `error_code="${clean(errorCode)}",http_status="${httpStatus}",alias="${clean(alias)}",app="${clean(appId)}"`;
    earlyErrorCodeCounts.set(key, (earlyErrorCodeCounts.get(key) ?? 0) + 1);
  }

  function maybeDispatchAlertWebhooks(now = Date.now()): void {
    const webhookUrl = gatewayState.router.alertWebhookUrl?.trim();
    if (!webhookUrl) return;
    const alerts = evaluateGatewayAlerts({
      logs: gatewayState.logs,
      keys: gatewayState.virtualKeys,
      providers: gatewayState.providers,
      securityEvents,
      now,
    });
    if (alerts.length === 0) return;
    void alertDispatcher
      .dispatch({
        webhookUrl,
        format: gatewayState.router.alertWebhookFormat || 'generic',
        alerts,
        now,
      })
      .catch(() => {
        // Never crash inference path on webhook failure
      });
  }

  function getSecretValue(envVarName: string): string {
    const fromInjected = injectedSecrets[envVarName]?.trim();
    if (fromInjected) return fromInjected;
    return process.env[envVarName]?.trim() || '';
  }

  function collectKnownSecrets(extraSecrets: string[] = []): string[] {
    const out = new Set<string>();
    if (adminToken) out.add(adminToken);
    if (options.vaultKey) out.add(options.vaultKey);
    for (const s of extraSecrets) {
      if (s && s.trim().length >= 6) out.add(s.trim());
    }
    for (const v of Object.values(injectedSecrets)) {
      if (v && v.length >= 6) out.add(v);
    }
    for (const p of gatewayState.providers) {
      const envVal = getSecretValue(p.envVarName);
      if (envVal && envVal.length >= 6) out.add(envVal);
      if (p.secondaryEnvVar) {
        const secVal = getSecretValue(p.secondaryEnvVar);
        if (secVal && secVal.length >= 6) out.add(secVal);
      }
    }
    if (!disableUiSecretVault) {
      // Read-only cached plaintext list: never invokes getRotatedSecrets() or corrupts cursors
      for (const secret of secretVault.getCachedPlaintextSecrets()) {
        out.add(secret);
      }
    }
    return Array.from(out);
  }

  function scrubText(text: string, extraSecrets: string[] = []): string {
    return redactSecrets(text, collectKnownSecrets(extraSecrets));
  }

  function recordSecurityEvent(params: {
    type: SecurityEventType;
    detail: string;
    keyId?: string;
    appId?: string;
    requestId?: string;
    extraSecrets?: string[];
  }): void {
    const ev: SecurityEvent = {
      id: `sec_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: Date.now(),
      type: params.type,
      ...(params.keyId ? { keyId: params.keyId } : {}),
      ...(params.appId ? { appId: params.appId } : {}),
      ...(params.requestId ? { requestId: params.requestId } : {}),
      detail: scrubText(params.detail, params.extraSecrets),
    };
    securityEvents.unshift(ev);
    if (securityEvents.length > 500) {
      securityEvents.length = 500;
    }
    try {
      sqliteStore.insertSecurityEvent(ev);
    } catch {
      // Never throw on telemetry logging
    }
  }

  function recordAuditEvent(params: {
    actor?: string;
    action: string;
    targetId?: string;
    detail: string;
    extraSecrets?: string[];
  }): void {
    const ev: AuditEvent = {
      id: `aud_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: Date.now(),
      actor: params.actor || (requireAdminAuth ? 'admin-token' : 'local-admin'),
      action: params.action,
      ...(params.targetId ? { targetId: params.targetId } : {}),
      detail: scrubText(params.detail, params.extraSecrets),
    };
    auditEvents.unshift(ev);
    if (auditEvents.length > 200) {
      auditEvents.length = 200;
    }
    try {
      sqliteStore.insertAuditEvent(ev);
    } catch {
      // Never throw on audit logging
    }
  }

  function ensureDataDir(): void {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }
  }

  function persistGatewayState(state: GatewayState): void {
    try {
      ensureDataDir();
      sqliteStore.saveFullState(state);
    } catch (err) {
      const safeErr = scrubText(err instanceof Error ? err.message : String(err));
      recordSecurityEvent({
        type: 'storage_failure',
        detail: `Failed to persist gateway state to SQLite: ${safeErr}`,
      });
      console.error('Failed to persist gateway state:', safeErr);
    }
  }

  function persistHotPathMetrics(): void {
    try {
      sqliteStore.saveRuntimeMetrics(gatewayState, quotaManager.exportUserWindows(Date.now()));
    } catch (err) {
      const safeErr = scrubText(err instanceof Error ? err.message : String(err));
      console.error('Failed to persist runtime metrics to SQLite WAL:', safeErr);
    }
  }

  function sanitizeKeysForMode(keys: VirtualKeyRecord[]): VirtualKeyRecord[] {
    if (!disableDemoKey) return keys;
    return keys
      .filter((k) => k.id !== 'vk-local-dev')
      .map((k) => {
        const { demoToken: _removed, ...rest } = k;
        return rest;
      });
  }

  function loadGatewayState(): GatewayState {
    ensureDataDir();
    let parsed: Partial<GatewayState> | null = null;
    let loadedFromLegacyJson = false;

    if (sqliteStore.hasPersistedConfig()) {
      const snap = sqliteStore.loadSnapshot(150);
      parsed = {
        providers: snap.providers,
        modelGroups: snap.modelGroups,
        router: snap.router,
        virtualKeys: snap.virtualKeys,
        logs: snap.logs,
        trafficHistory: snap.trafficHistory,
        totalCacheHits: snap.totalCacheHits,
        totalTokensCompressed: snap.totalTokensCompressed,
      };
      if (snap.auditEvents.length > 0) {
        auditEvents.push(...snap.auditEvents.slice(0, 200));
      }
      if (snap.securityEvents.length > 0) {
        securityEvents.push(...snap.securityEvents.slice(0, 500));
      }
      if (Object.keys(snap.userRateWindows).length > 0) {
        quotaManager.importUserWindows(snap.userRateWindows, Date.now());
      }
    } else if (fs.existsSync(storePath)) {
      try {
        const raw = fs.readFileSync(storePath, 'utf-8');
        parsed = JSON.parse(raw) as Partial<GatewayState>;
        loadedFromLegacyJson = true;
      } catch (err) {
        console.error('Failed to read legacy gateway store, initializing defaults:', err);
      }
    }

    if (parsed) {
      try {
        if (Array.isArray(parsed.providers) && Array.isArray(parsed.virtualKeys)) {
          const existingIds = new Set(parsed.providers.map((p) => p.id));
          const migratedProviders: ProviderConfig[] = parsed.providers.map((p) => ({
            ...p,
            requiresApiKey: typeof p.requiresApiKey === 'boolean' ? p.requiresApiKey : true,
            contextWindow:
              p.id === 'openrouter' && p.contextWindow === '128k' ? '200k' : p.contextWindow,
          }));
          const newDefaults = DEFAULT_PROVIDERS.filter((d) => !existingIds.has(d.id));
          const mergedProviders = [...structuredClone(newDefaults), ...migratedProviders];

          const existingGroups = Array.isArray(parsed.modelGroups) ? parsed.modelGroups : [];
          const existingAliases = new Set(existingGroups.map((g) => g.alias));
          const newGroups = DEFAULT_MODEL_GROUPS.filter((g) => !existingAliases.has(g.alias));
          const mergedGroups = [...structuredClone(newGroups), ...existingGroups];

          const defaultLogMap = new Map(DEFAULT_LOGS.map((l) => [l.id, l]));
          const migratedLogs: RequestLogEntry[] = (
            Array.isArray(parsed.logs) ? parsed.logs : []
          ).map((log) => {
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
          });

          const isPreSmartStore = parsed.router?.autoEscalateLargeContext === undefined;
          const envPortCheck =
            envProxyPort !== undefined && envProxyPort !== 0
              ? validateProxyPort(envProxyPort, configuredPort)
              : null;
          const persistedProxyPort = parsed.router?.proxyPort;
          const resolvedProxyPort =
            envProxyPort === 0
              ? 0
              : typeof persistedProxyPort === 'number' &&
                  validateProxyPort(persistedProxyPort, configuredPort).valid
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
            ...(envProxyPortEnabled !== undefined ? { proxyPortEnabled: envProxyPortEnabled } : {}),
            allowedCorsOrigins:
              Array.isArray(parsed.router?.allowedCorsOrigins) && !legacyCommonCors
                ? parsed.router.allowedCorsOrigins
                : [`http://localhost:${resolvedDockerGuiPort}`],
          };

          const migratedKeys: VirtualKeyRecord[] = sanitizeKeysForMode(
            parsed.virtualKeys.map((k) =>
              k.id === 'vk-local-dev' && k.tpmLimit === 60000 ? { ...k, tpmLimit: 1_000_000 } : k,
            ),
          );

          const mergedState: GatewayState = {
            providers: mergedProviders,
            modelGroups: mergedGroups,
            router: mergedRouter,
            virtualKeys: migratedKeys,
            logs: migratedLogs,
            trafficHistory:
              Array.isArray(parsed.trafficHistory) && parsed.trafficHistory.length > 0
                ? parsed.trafficHistory
                : createEmptyTrafficHistory(),
            totalCacheHits: typeof parsed.totalCacheHits === 'number' ? parsed.totalCacheHits : 0,
            totalTokensCompressed:
              typeof parsed.totalTokensCompressed === 'number'
                ? parsed.totalTokensCompressed
                : 0,
          };
          const overrideRes = applyConfiguredModelOverrides(
            mergedState.providers,
            mergedState.modelGroups,
            { ...process.env, ...injectedSecrets },
          );
          for (const w of overrideRes.warnings) console.warn(`[Literouter] ${w}`);
          persistGatewayState(mergedState);
          if (loadedFromLegacyJson && mergedState.logs.length > 0) {
            sqliteStore.replaceLogs(mergedState.logs);
          }
          return mergedState;
        }
      } catch (err) {
        console.error('Failed to read gateway store, initializing defaults:', err);
      }
    }

    const initial = createInitialGatewayState({ ...process.env, ...injectedSecrets });
    if (envProxyPort === 0) {
      initial.router.proxyPort = 0;
    } else if (envProxyPort !== undefined) {
      const envPortCheck = validateProxyPort(envProxyPort, configuredPort);
      if (envPortCheck.valid && envPortCheck.port) {
        initial.router.proxyPort = envPortCheck.port;
      }
    }
    if (envProxyPortEnabled !== undefined) {
      initial.router.proxyPortEnabled = envProxyPortEnabled;
    }
    initial.virtualKeys = sanitizeKeysForMode(
      initial.virtualKeys.map((k) => ({
        ...k,
        keyHash: k.demoToken ? hashVirtualKey(k.demoToken) : hashVirtualKey(`seed-${k.id}`),
      })),
    );
    persistGatewayState(initial);
    return initial;
  }

  const gatewayState: GatewayState = loadGatewayState();
  for (const modelWarning of validateCatalogModelIds(
    gatewayState.providers,
    gatewayState.modelGroups,
  )) {
    console.warn(`[Literouter startup model validation] ${modelWarning}`);
  }

  let proxyListenerStatus: ProxyListenerStatus = {
    enabled: gatewayState.router.proxyPortEnabled,
    listening: false,
    host: proxyHost,
    port: gatewayState.router.proxyPort,
    mainPort: actualMainPort,
    error: null,
  };

  function isEnvConfigured(provider: ProviderConfig): boolean {
    const primary = Boolean(getSecretValue(provider.envVarName));
    if (!provider.secondaryEnvVar) return primary;
    return primary && Boolean(getSecretValue(provider.secondaryEnvVar));
  }

  function isCredentialReady(provider: ProviderConfig): boolean {
    if (!provider.requiresApiKey) return true;
    if (isEnvConfigured(provider)) return true;
    if (disableUiSecretVault) return false;
    return secretVault.listMeta(provider.id).length > 0;
  }

  function getCredentialReadyProviderIds(): Set<string> {
    const ready = new Set<string>();
    for (const p of gatewayState.providers) {
      if (isCredentialReady(p)) ready.add(p.id);
    }
    return ready;
  }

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

  function setIdempotencyCache(
    key: string,
    entry: { status: number; body: unknown; payloadHash: string; expiresAt: number },
  ): void {
    if (idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
      const oldestKey = idempotencyCache.keys().next().value;
      if (oldestKey) idempotencyCache.delete(oldestKey);
    }
    idempotencyCache.set(key, entry);
  }

  function buildOverviewResponse(): GatewayOverviewResponse {
    const now = Date.now();
    pruneCaches(now);

    const providersWithMeta: ProviderConfig[] = gatewayState.providers.map((p) => {
      const vaultSecrets =
        disableUiSecretVault || p.protocol === 'gemini-sdk' ? [] : secretVault.listMeta(p.id);
      const envConfigured = isEnvConfigured(p);
      return {
        ...p,
        requestsLastMinute: getEffectiveRequestsLastMinute(p, now),
        circuitState: getEffectiveCircuitState(p, gatewayState.router, now),
        envConfigured,
        vaultSecrets,
        credentialReady: !p.requiresApiKey || envConfigured || vaultSecrets.length > 0,
      };
    });

    const safeKeys: VirtualKeyRecord[] = gatewayState.virtualKeys.map((k) => {
      syncVirtualKeyBudgetRollover(k, now);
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
      proxyListener: { ...proxyListenerStatus, mainPort: actualMainPort },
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

  function broadcastDelta(latestLog?: RequestLogEntry): void {
    if (sseClients.size === 0) return;
    const overview = buildOverviewResponse();
    const delta = {
      type: 'delta',
      serverTime: overview.serverTime,
      metrics: overview.metrics,
      activeConnections: overview.activeConnections,
      cacheEntryCount: overview.cacheEntryCount,
      trafficHistory: gatewayState.trafficHistory,
      ...(latestLog ? { latestLog } : {}),
    };
    const payload = `event: delta\ndata: ${JSON.stringify(delta)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function recordTrafficSample(
    opts: {
      fallback: boolean;
      error: boolean;
      latencyMs: number;
    },
    now = Date.now(),
  ): void {
    if (gatewayState.trafficHistory.length === 0) {
      gatewayState.trafficHistory = createEmptyTrafficHistory(now);
    }
    const d = new Date(now);
    const bucketHour = Math.floor(d.getUTCHours() / 2) * 2;
    const currentLabel = `${String(bucketHour).padStart(2, '0')}:00`;
    let lastBucket = gatewayState.trafficHistory[gatewayState.trafficHistory.length - 1];
    if (lastBucket && lastBucket.label !== currentLabel) {
      gatewayState.trafficHistory.push({
        label: currentLabel,
        requests: 0,
        fallbacks: 0,
        errors: 0,
        avgLatencyMs: 0,
      });
      while (gatewayState.trafficHistory.length > 12) {
        gatewayState.trafficHistory.shift();
      }
      lastBucket = gatewayState.trafficHistory[gatewayState.trafficHistory.length - 1];
    }
    if (!lastBucket) return;
    lastBucket.requests += 1;
    if (opts.fallback) lastBucket.fallbacks += 1;
    if (opts.error) lastBucket.errors += 1;
    lastBucket.avgLatencyMs =
      lastBucket.requests === 1
        ? Math.round(opts.latencyMs)
        : Math.round(lastBucket.avgLatencyMs * 0.8 + opts.latencyMs * 0.2);
  }

  function appendLog(entry: RequestLogEntry): void {
    gatewayState.logs.unshift(entry);
    if (gatewayState.logs.length > 150) {
      gatewayState.logs.length = 150;
    }
    try {
      sqliteStore.insertRequestLog(entry);
    } catch (err) {
      console.error('Failed to insert request log into SQLite:', err);
    }
  }

  function extractBearerOrApiKey(req: Request): string {
    const auth = req.headers.authorization || '';
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth.trim());
    const xApiKey =
      typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    const xAdminToken =
      typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'].trim() : '';
    return bearerMatch?.[1]?.trim() || xAdminToken || xApiKey || '';
  }

  function resolveVirtualKeyFromRequest(req: Request): VirtualKeyRecord | null {
    const auth = req.headers.authorization || '';
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth.trim());
    const xApiKey =
      typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    const token = bearerMatch?.[1]?.trim() || xApiKey;
    if (!token) return null;
    const hashed = hashVirtualKey(token);
    return (
      gatewayState.virtualKeys.find(
        (k) =>
          k.keyHash === hashed || (!disableDemoKey && Boolean(k.demoToken) && k.demoToken === token),
      ) ?? null
    );
  }

  function authenticateInferenceKey(
    req: Request,
  ):
    | { ok: true; key: VirtualKeyRecord }
    | { ok: false; status: 401; code: string; message: string } {
    const key = resolveVirtualKeyFromRequest(req);
    if (!key) {
      return {
        ok: false,
        status: 401,
        code: 'invalid_api_key',
        message:
          'Missing or invalid virtual API key. Pass Authorization: Bearer <key> or x-api-key header.',
      };
    }
    if (!key.active) {
      return {
        ok: false,
        status: 401,
        code: 'key_revoked',
        message: `Virtual key '${key.name}' has been revoked or disabled.`,
      };
    }
    if (typeof key.expiresAt === 'number' && Date.now() >= key.expiresAt) {
      return {
        ok: false,
        status: 401,
        code: 'key_expired',
        message: `Virtual key '${key.name}' has expired after its rotation overlap window.`,
      };
    }
    return { ok: true, key };
  }

  function isAliasAllowedForKey(
    key: VirtualKeyRecord,
    requestedModel: string,
  ): { allowed: boolean; reason?: string } {
    const isWildcard = key.allowedAliases.includes('*');
    if (isWildcard) {
      return { allowed: true };
    }
    // Reject raw provider/model bypasses and unauthorized aliases strictly
    if (requestedModel.includes('/')) {
      return {
        allowed: false,
        reason: `Direct upstream model identifiers ('${requestedModel}') are forbidden for scoped key '${key.name}'. Use an approved alias.`,
      };
    }
    const normalized = requestedModel.trim().toLowerCase();
    const explicitlyAllowed = key.allowedAliases.some((a) => a.toLowerCase() === normalized);
    const existsInCatalog = gatewayState.modelGroups.some(
      (g) => g.alias.toLowerCase() === normalized,
    );
    if (!explicitlyAllowed || !existsInCatalog) {
      return {
        allowed: false,
        reason: `Key '${key.name}' is not permitted to use alias '${requestedModel}'. Approved aliases: ${key.allowedAliases.join(', ')}.`,
      };
    }
    return { allowed: true };
  }

  function adminAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (!requireAdminAuth) {
      next();
      return;
    }
    const token = extractBearerOrApiKey(req);
    if (!token) {
      res.status(401).json({
        error: {
          message: 'Admin authentication required. Supply Authorization: Bearer <GATEWAY_ADMIN_TOKEN>.',
          type: 'authentication_error',
          code: 'admin_auth_required',
        },
      });
      return;
    }

    if (adminToken && timingSafeTokenEquals(token, adminToken)) {
      next();
      return;
    }

    const hashed = hashVirtualKey(token);
    const isInferenceKey =
      token.startsWith('lgw_') ||
      gatewayState.virtualKeys.some(
        (k) => k.keyHash === hashed || (!disableDemoKey && k.demoToken === token),
      );
    if (isInferenceKey) {
      res.status(403).json({
        error: {
          message: 'Non-admin inference keys are forbidden from accessing gateway admin routes.',
          type: 'permission_error',
          code: 'admin_forbidden',
        },
      });
      return;
    }

    res.status(401).json({
      error: {
        message: 'Invalid admin token.',
        type: 'authentication_error',
        code: 'invalid_admin_token',
      },
    });
  }

  function jsonBodyErrorHandler(
    err: unknown,
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    if (!err) {
      next();
      return;
    }
    const reqId =
      typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
        ? req.headers['x-request-id'].trim().slice(0, 64)
        : `gw_${crypto.randomBytes(6).toString('hex')}`;
    res.setHeader('X-Request-Id', reqId);
    const status = (err as { status?: number; statusCode?: number }).status ??
      (err as { statusCode?: number }).statusCode;
    const errType = (err as { type?: string }).type;
    if (errType === 'entity.too.large' || status === 413) {
      res.status(413).json({
        error: {
          message: `Request body exceeds maximum allowed size (${maxBodyBytes} bytes).`,
          type: 'invalid_request_error',
          code: 'payload_too_large',
          request_id: reqId,
        },
      });
      return;
    }
    if (errType === 'entity.parse.failed' || status === 400) {
      res.status(400).json({
        error: {
          message: 'Malformed JSON request body.',
          type: 'invalid_request_error',
          code: 'invalid_json',
          request_id: reqId,
        },
      });
      return;
    }
    res.status(500).json({
      error: {
        message: 'Internal gateway error.',
        type: 'server_error',
        code: 'internal_error',
        request_id: reqId,
      },
    });
  }

  function buildGeminiRequestConfig(params: {
    messages: GatewayChatMessage[];
    maxTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
    abortSignal?: AbortSignal;
  }): { contents: string; config: Record<string, unknown> } {
    const systemText = params.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n')
      .trim();

    const conversationText = params.messages
      .filter((m) => m.role !== 'system')
      .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`)
      .join('\n');

    const config: Record<string, unknown> = {};
    if (systemText) config.systemInstruction = systemText;
    if (typeof params.maxTokens === 'number' && params.maxTokens > 0) {
      config.maxOutputTokens = params.maxTokens;
    }
    if (typeof params.temperature === 'number') {
      config.temperature = params.temperature;
    }
    if (params.abortSignal) {
      config.abortSignal = params.abortSignal;
    }

    if (Array.isArray(params.tools) && params.tools.length > 0) {
      const fnDecls = params.tools
        .map((t) => {
          const fn = (t as { function?: { name?: string; description?: string; parameters?: Record<string, unknown> } })
            ?.function;
          if (!fn || typeof fn.name !== 'string') return null;
          return {
            name: fn.name,
            ...(fn.description ? { description: fn.description } : {}),
            ...(fn.parameters ? { parametersJsonSchema: fn.parameters } : {}),
          };
        })
        .filter(Boolean);
      if (fnDecls.length > 0) {
        config.tools = [{ functionDeclarations: fnDecls }];
      }
    }

    if (params.toolChoice !== undefined) {
      if (params.toolChoice === 'none') {
        config.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      } else if (params.toolChoice === 'required') {
        config.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
      } else if (params.toolChoice === 'auto') {
        config.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
      } else if (
        typeof params.toolChoice === 'object' &&
        params.toolChoice !== null &&
        (params.toolChoice as { function?: { name?: string } }).function?.name
      ) {
        config.toolConfig = {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: [
              (params.toolChoice as { function: { name: string } }).function.name,
            ],
          },
        };
      }
    }

    if (params.responseFormat && typeof params.responseFormat === 'object') {
      const rf = params.responseFormat as {
        type?: string;
        json_schema?: { schema?: Record<string, unknown> };
      };
      if (rf.type === 'json_object') {
        config.responseMimeType = 'application/json';
      } else if (rf.type === 'json_schema') {
        config.responseMimeType = 'application/json';
        if (rf.json_schema?.schema) {
          config.responseJsonSchema = rf.json_schema.schema;
        }
      }
    }

    return { contents: conversationText || 'Hello', config };
  }

  async function dispatchToGemini(params: {
    upstreamModel: string;
    messages: GatewayChatMessage[];
    timeoutMs: number;
    maxTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
    signal?: AbortSignal;
  }): Promise<{
    content: string | null;
    toolCalls?: unknown[];
    finishReason: string;
    promptTokens: number;
    completionTokens: number;
    usageReportedByProvider: boolean;
  }> {
    const apiKey = getSecretValue('GEMINI_API_KEY');
    if (!apiKey) {
      throw Object.assign(new Error('GEMINI_API_KEY is not configured in server environment'), {
        statusCode: 401,
      });
    }

    const { signal, cleanup, didTimeout } = combineAbortSignals(params.signal, params.timeoutMs);

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
          timeout: params.timeoutMs,
        },
      });

      const { contents, config } = buildGeminiRequestConfig({
        messages: params.messages,
        maxTokens: params.maxTokens,
        temperature: params.temperature,
        tools: params.tools,
        toolChoice: params.toolChoice,
        responseFormat: params.responseFormat,
        abortSignal: signal,
      });

      const response = await ai.models.generateContent({
        model: params.upstreamModel,
        contents,
        config,
      });

      const content = response.text ?? null;
      const fnCalls = Array.isArray(response.functionCalls) ? response.functionCalls : [];
      const toolCalls =
        fnCalls.length > 0
          ? fnCalls.map((fc, idx) => ({
              id: fc.id || `call_gem_${idx}_${crypto.randomBytes(3).toString('hex')}`,
              type: 'function',
              function: {
                name: fc.name || 'unknown',
                arguments: JSON.stringify(fc.args ?? {}),
              },
            }))
          : undefined;
      const usage = response.usageMetadata;
      const usageReportedByProvider =
        typeof usage?.promptTokenCount === 'number' ||
        typeof usage?.candidatesTokenCount === 'number';
      const promptTokens =
        usage?.promptTokenCount ?? Math.max(12, Math.ceil(contents.length / 4));
      const completionTokens =
        usage?.candidatesTokenCount ??
        Math.max(8, Math.ceil(((content || '') + JSON.stringify(toolCalls || '')).length / 4));

      return {
        content,
        toolCalls,
        finishReason: toolCalls && toolCalls.length > 0 ? 'tool_calls' : 'stop',
        promptTokens,
        completionTokens,
        usageReportedByProvider,
      };
    } catch (err: unknown) {
      if (params.signal?.aborted) {
        throw Object.assign(new Error('Request cancelled by client'), {
          statusCode: 499,
          cancelled: true,
        });
      }
      if (didTimeout() || (err instanceof Error && err.name === 'AbortError')) {
        throw Object.assign(new Error(`Gemini upstream timeout after ${params.timeoutMs}ms`), {
          statusCode: 504,
        });
      }
      throw err;
    } finally {
      cleanup();
    }
  }

  async function streamToGemini(params: {
    res: Response;
    requestId: string;
    gatewayRequestId: string;
    provider: ProviderConfig;
    upstreamModel: string;
    messages: GatewayChatMessage[];
    timeoutMs: number;
    maxTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
    signal: AbortSignal;
    startMs: number;
    protocol?: 'openai' | 'anthropic';
  }): Promise<Omit<OpenAIStreamResult, 'keySource'>> {
    const streamProtocol = params.protocol ?? 'openai';
    const apiKey = getSecretValue('GEMINI_API_KEY');
    if (!apiKey) {
      throw Object.assign(new Error('GEMINI_API_KEY is not configured in server environment'), {
        statusCode: 401,
        firstChunkEmitted: false,
      });
    }

    const { signal, cleanup, didTimeout } = combineAbortSignals(params.signal, params.timeoutMs);
    let firstChunkEmitted = false;
    let ttftMs: number | undefined;
    let assembledContent = '';
    let promptTokens = Math.max(12, Math.ceil(JSON.stringify(params.messages).length / 4));
    let completionTokens = 0;
    let usageReportedByProvider = false;
    let emittedToolCall = false;

    const created = Math.floor(Date.now() / 1000);
    const chunkId = `chatcmpl-${params.gatewayRequestId}`;
    const anthropicMsgId = `msg_${params.gatewayRequestId}`;

    const ensureHeadersFlushed = () => {
      if (firstChunkEmitted) return;
      firstChunkEmitted = true;
      ttftMs = Date.now() - params.startMs;
      params.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      params.res.setHeader('Cache-Control', 'no-cache');
      params.res.setHeader('Connection', 'keep-alive');
      params.res.setHeader('X-Accel-Buffering', 'no');
      params.res.setHeader('X-LiteGate-Cache', 'MISS');
      params.res.setHeader('X-LiteGate-Provider', params.provider.name);
      params.res.setHeader('X-LiteGate-Request-Id', params.gatewayRequestId);
      params.res.setHeader('X-Literoute-Request-Id', params.gatewayRequestId);
      params.res.setHeader('X-Request-Id', params.requestId);
      params.res.flushHeaders();
      if (streamProtocol === 'anthropic') {
        params.res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: anthropicMsgId,
              type: 'message',
              role: 'assistant',
              model: params.upstreamModel,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: promptTokens, output_tokens: 0 },
            },
          })}\n\n`,
        );
        params.res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          })}\n\n`,
        );
      }
    };

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' },
          timeout: params.timeoutMs,
        },
      });
      const { contents, config } = buildGeminiRequestConfig({
        messages: params.messages,
        maxTokens: params.maxTokens,
        temperature: params.temperature,
        tools: params.tools,
        toolChoice: params.toolChoice,
        responseFormat: params.responseFormat,
        abortSignal: signal,
      });

      const streamIter = await ai.models.generateContentStream({
        model: params.upstreamModel,
        contents,
        config,
      });

      for await (const chunk of streamIter) {
        if (params.signal.aborted) {
          throw Object.assign(new Error('Client disconnected mid-stream'), {
            statusCode: 499,
            cancelled: true,
            firstChunkEmitted,
          });
        }
        const deltaText = chunk.text ?? '';
        const fnCalls = Array.isArray(chunk.functionCalls) ? chunk.functionCalls : [];
        if (chunk.usageMetadata) {
          if (typeof chunk.usageMetadata.promptTokenCount === 'number') {
            promptTokens = chunk.usageMetadata.promptTokenCount;
            usageReportedByProvider = true;
          }
          if (typeof chunk.usageMetadata.candidatesTokenCount === 'number') {
            completionTokens = chunk.usageMetadata.candidatesTokenCount;
            usageReportedByProvider = true;
          }
        }

        if (deltaText) {
          assembledContent += deltaText;
          ensureHeadersFlushed();
          const wireFrame =
            streamProtocol === 'anthropic'
              ? `event: content_block_delta\ndata: ${JSON.stringify({
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: deltaText },
                })}\n\n`
              : `data: ${JSON.stringify({
                  id: chunkId,
                  object: 'chat.completion.chunk',
                  created,
                  model: params.upstreamModel,
                  choices: [{ index: 0, delta: { content: deltaText }, finish_reason: null }],
                })}\n\n`;
          const ok = await writeSseFrameWithBackpressure(params.res, wireFrame, params.signal);
          if (!ok) {
            throw Object.assign(new Error('Client stream closed during write'), {
              statusCode: 499,
              cancelled: true,
              firstChunkEmitted,
            });
          }
        }

        if (fnCalls.length > 0 && streamProtocol === 'openai') {
          emittedToolCall = true;
          ensureHeadersFlushed();
          const toolDelta = fnCalls.map((fc, idx) => ({
            index: idx,
            id: fc.id || `call_gem_${idx}_${crypto.randomBytes(3).toString('hex')}`,
            type: 'function',
            function: {
              name: fc.name || 'unknown',
              arguments: JSON.stringify(fc.args ?? {}),
            },
          }));
          const frame = {
            id: chunkId,
            object: 'chat.completion.chunk',
            created,
            model: params.upstreamModel,
            choices: [{ index: 0, delta: { tool_calls: toolDelta }, finish_reason: null }],
          };
          await writeSseFrameWithBackpressure(
            params.res,
            `data: ${JSON.stringify(frame)}\n\n`,
            params.signal,
          );
        }
      }

      if (completionTokens === 0 && assembledContent.length > 0) {
        completionTokens = Math.max(1, Math.ceil(assembledContent.length / 4));
      }

      ensureHeadersFlushed();
      if (streamProtocol === 'anthropic') {
        await writeSseFrameWithBackpressure(
          params.res,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
          params.signal,
        );
        await writeSseFrameWithBackpressure(
          params.res,
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: completionTokens },
          })}\n\n`,
          params.signal,
        );
        await writeSseFrameWithBackpressure(
          params.res,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          params.signal,
        );
      } else {
        const endFrame = {
          id: chunkId,
          object: 'chat.completion.chunk',
          created,
          model: params.upstreamModel,
          choices: [
            { index: 0, delta: {}, finish_reason: emittedToolCall ? 'tool_calls' : 'stop' },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        };
        await writeSseFrameWithBackpressure(
          params.res,
          `data: ${JSON.stringify(endFrame)}\n\n`,
          params.signal,
        );
        await writeSseFrameWithBackpressure(params.res, 'data: [DONE]\n\n', params.signal);
      }
      if (!params.res.writableEnded) params.res.end();

      return {
        content: assembledContent,
        promptTokens,
        completionTokens,
        usageReportedByProvider,
        ttftMs,
        firstChunkEmitted,
      };
    } catch (err: unknown) {
      if (params.signal.aborted) {
        if (!params.res.writableEnded) {
          try {
            params.res.end();
          } catch {
            // ignore
          }
        }
        throw Object.assign(new Error('Request cancelled by client'), {
          statusCode: 499,
          cancelled: true,
          firstChunkEmitted,
        });
      }
      const isTimeout = didTimeout() || (err instanceof Error && err.name === 'AbortError');
      const statusCode = isTimeout ? 504 : ((err as { statusCode?: number }).statusCode ?? 502);
      const code = isTimeout ? 'upstream_timeout' : 'upstream_stream_error';
      const safeMessage = scrubText(
        isTimeout
          ? `Gemini upstream stream timeout after ${params.timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : 'Gemini stream error',
        [apiKey],
      );
      if (firstChunkEmitted && !params.res.writableEnded && !params.res.destroyed) {
        params.res.write(
          `event: error\ndata: ${JSON.stringify({ error: { code, message: safeMessage, request_id: params.requestId, status: statusCode } })}\n\n`,
        );
        params.res.end();
      }
      throw Object.assign(new Error(safeMessage), {
        statusCode,
        code,
        firstChunkEmitted,
      });
    } finally {
      cleanup();
    }
  }

  async function resolveOpenAIEndpointUrl(provider: ProviderConfig): Promise<string> {
    let baseUrl = provider.baseUrl;
    if (baseUrl.includes('{account_id}')) {
      const accountId = getSecretValue('CLOUDFLARE_ACCOUNT_ID');
      if (!accountId) {
        throw Object.assign(
          new Error('CLOUDFLARE_ACCOUNT_ID is not configured in server environment'),
          { statusCode: 401 },
        );
      }
      baseUrl = baseUrl.replace('{account_id}', encodeURIComponent(accountId));
    }

    const isAllowedTestProvider = allowFakeLocalhostProviders && testProviderIds.has(provider.id);

    if (!isAllowedTestProvider) {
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
        const check = await validateProviderUrlWithDns(baseUrl, { lookup: options.dnsLookup });
        if (!check.valid) {
          throw Object.assign(new Error(`Blocked upstream URL: ${check.reason}`), {
            statusCode: 400,
          });
        }
      }
    }

    return `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  }

  function combineAbortSignals(clientSignal: AbortSignal | undefined, timeoutMs: number): {
    signal: AbortSignal;
    cleanup: () => void;
    didTimeout: () => boolean;
  } {
    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, Math.max(250, timeoutMs));

    const signal =
      clientSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([clientSignal, timeoutController.signal])
        : timeoutController.signal;

    const onClientAbort = () => {
      if (!timeoutController.signal.aborted) {
        timeoutController.abort();
      }
    };
    if (clientSignal && typeof AbortSignal.any !== 'function') {
      if (clientSignal.aborted) timeoutController.abort();
      else clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }

    return {
      signal,
      didTimeout: () => timedOut,
      cleanup: () => {
        clearTimeout(timer);
        if (clientSignal) clientSignal.removeEventListener('abort', onClientAbort);
      },
    };
  }

  function extractUpstreamRequestId(headers: Headers, bodyId?: unknown): string | undefined {
    const candidate =
      headers.get('x-request-id') ||
      headers.get('openai-request-id') ||
      headers.get('x-amzn-requestid') ||
      headers.get('cf-ray') ||
      (typeof bodyId === 'string' ? bodyId : '');
    const trimmed = candidate.trim();
    return trimmed ? trimmed.slice(0, 128) : undefined;
  }

  function parseProviderReportedCost(headers: Headers, usageObj?: { cost?: unknown; total_cost?: unknown }): number | undefined {
    const headerCost = headers.get('x-provider-cost-usd') || headers.get('x-usage-cost-usd');
    if (headerCost !== null && headerCost.trim() !== '') {
      const parsed = Number(headerCost.trim());
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    const bodyCost = usageObj?.cost ?? usageObj?.total_cost;
    if (typeof bodyCost === 'number' && Number.isFinite(bodyCost) && bodyCost >= 0) {
      return bodyCost;
    }
    return undefined;
  }

  interface OpenAICallResult {
    content: string | null;
    toolCalls?: unknown[];
    finishReason: string | null;
    promptTokens: number;
    completionTokens: number;
    usageReportedByProvider: boolean;
    providerReportedCostUsd?: number;
    upstreamRequestId?: string;
  }

  async function callSingleOpenAIEndpoint(params: {
    provider: ProviderConfig;
    upstreamModel: string;
    messages: unknown[];
    timeoutMs: number;
    apiKey?: string;
    gatewayRequestId?: string;
    maxTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
    signal?: AbortSignal;
  }): Promise<OpenAICallResult> {
    const {
      provider,
      upstreamModel,
      messages,
      timeoutMs,
      apiKey,
      gatewayRequestId,
      maxTokens,
      temperature,
      tools,
      toolChoice,
      responseFormat,
      signal: clientSignal,
    } = params;

    const endpoint = await resolveOpenAIEndpointUrl(provider);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (gatewayRequestId) {
      headers['X-Request-Id'] = gatewayRequestId;
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    } else if (!provider.requiresApiKey) {
      headers.Authorization = 'Bearer unused';
    }

    const { signal, cleanup, didTimeout } = combineAbortSignals(clientSignal, timeoutMs);

    try {
      const upstreamRes = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: upstreamModel,
          messages,
          ...(typeof maxTokens === 'number' && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
          ...(typeof temperature === 'number' ? { temperature } : {}),
          ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
          ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
          ...(responseFormat !== undefined ? { response_format: responseFormat } : {}),
        }),
        signal,
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        const safeErr = scrubText(errText.slice(0, 180), apiKey ? [apiKey] : []);
        throw Object.assign(
          new Error(`HTTP ${upstreamRes.status} from ${provider.name}${safeErr ? `: ${safeErr}` : ''}`),
          {
            statusCode: upstreamRes.status,
            upstreamRequestId: extractUpstreamRequestId(upstreamRes.headers),
          },
        );
      }

      const data = (await upstreamRes.json()) as {
        id?: string;
        choices?: Array<{
          message?: { content?: string | null; tool_calls?: unknown[] };
          finish_reason?: string | null;
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number; total_cost?: number };
      };
      const firstChoice = data.choices?.[0];
      const content = firstChoice?.message?.content ?? null;
      const toolCalls = Array.isArray(firstChoice?.message?.tool_calls)
        ? firstChoice.message.tool_calls
        : undefined;
      const finishReason =
        firstChoice?.finish_reason ?? (toolCalls && toolCalls.length > 0 ? 'tool_calls' : 'stop');
      const usageReportedByProvider =
        typeof data.usage?.prompt_tokens === 'number' ||
        typeof data.usage?.completion_tokens === 'number';
      const promptTokens =
        data.usage?.prompt_tokens ??
        Math.max(12, Math.ceil(JSON.stringify(messages).length / 4));
      const completionTokens =
        data.usage?.completion_tokens ??
        Math.max(8, Math.ceil(((content || '') + JSON.stringify(toolCalls || '')).length / 4));
      const providerReportedCostUsd = parseProviderReportedCost(upstreamRes.headers, data.usage);
      const upstreamRequestId = extractUpstreamRequestId(upstreamRes.headers, data.id);

      return {
        content,
        toolCalls,
        finishReason,
        promptTokens,
        completionTokens,
        usageReportedByProvider,
        providerReportedCostUsd,
        upstreamRequestId,
      };
    } catch (err: unknown) {
      if (clientSignal?.aborted) {
        throw Object.assign(new Error('Request cancelled by client'), {
          statusCode: 499,
          cancelled: true,
        });
      }
      if (didTimeout() || (err instanceof Error && err.name === 'AbortError')) {
        throw Object.assign(new Error(`Upstream timeout after ${timeoutMs}ms`), {
          statusCode: 504,
        });
      }
      if (err instanceof Error) {
        const scrubbed = Object.assign(
          new Error(scrubText(err.message, apiKey ? [apiKey] : [])),
          {
            statusCode: (err as { statusCode?: number }).statusCode,
            upstreamRequestId: (err as { upstreamRequestId?: string }).upstreamRequestId,
          },
        );
        throw scrubbed;
      }
      throw err;
    } finally {
      cleanup();
    }
  }

  interface OpenAIStreamResult {
    content: string;
    promptTokens: number;
    completionTokens: number;
    usageReportedByProvider: boolean;
    providerReportedCostUsd?: number;
    upstreamRequestId?: string;
    ttftMs?: number;
    firstChunkEmitted: boolean;
    keySource: string;
  }

  async function streamSingleOpenAIEndpoint(params: {
    res: Response;
    requestId: string;
    gatewayRequestId: string;
    provider: ProviderConfig;
    upstreamModel: string;
    messages: unknown[];
    timeoutMs: number;
    apiKey?: string;
    maxTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
    signal: AbortSignal;
    startMs: number;
    protocol?: 'openai' | 'anthropic';
  }): Promise<Omit<OpenAIStreamResult, 'keySource'>> {
    const {
      res,
      requestId,
      gatewayRequestId,
      provider,
      upstreamModel,
      messages,
      timeoutMs,
      apiKey,
      maxTokens,
      temperature,
      tools,
      toolChoice,
      responseFormat,
      signal: clientSignal,
      startMs,
    } = params;
    const streamProtocol = params.protocol ?? 'openai';
    const anthropicMsgId = `msg_${gatewayRequestId}`;

    const endpoint = await resolveOpenAIEndpointUrl(provider);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'X-Request-Id': gatewayRequestId,
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    } else if (!provider.requiresApiKey) {
      headers.Authorization = 'Bearer unused';
    }

    const { signal, cleanup, didTimeout } = combineAbortSignals(clientSignal, timeoutMs);
    let firstChunkEmitted = false;
    let ttftMs: number | undefined;
    let assembledContent = '';
    let promptTokens = Math.max(12, Math.ceil(JSON.stringify(messages).length / 4));
    let completionTokens = 0;
    let usageReportedByProvider = false;
    let providerReportedCostUsd: number | undefined;
    let upstreamRequestId: string | undefined;
    let sawDone = false;
    let sawFinishReason = false;
    let anthropicEnded = false;

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const onAbortCancelReader = () => {
      if (reader) {
        void reader.cancel().catch(() => {});
      }
    };
    signal.addEventListener('abort', onAbortCancelReader, { once: true });

    try {
      const upstreamRes = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: upstreamModel,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          ...(typeof maxTokens === 'number' && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
          ...(typeof temperature === 'number' ? { temperature } : {}),
          ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
          ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
          ...(responseFormat !== undefined ? { response_format: responseFormat } : {}),
        }),
        signal,
      });

      upstreamRequestId = extractUpstreamRequestId(upstreamRes.headers);
      providerReportedCostUsd = parseProviderReportedCost(upstreamRes.headers);

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        const safeErr = scrubText(errText.slice(0, 180), apiKey ? [apiKey] : []);
        throw Object.assign(
          new Error(`HTTP ${upstreamRes.status} from ${provider.name}${safeErr ? `: ${safeErr}` : ''}`),
          { statusCode: upstreamRes.status, firstChunkEmitted: false, upstreamRequestId },
        );
      }

      if (!upstreamRes.body) {
        throw Object.assign(new Error(`Empty streaming body from ${provider.name}`), {
          statusCode: 502,
          firstChunkEmitted: false,
          upstreamRequestId,
        });
      }

      const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('text/event-stream')) {
        const jsonData = (await upstreamRes.json()) as {
          id?: string;
          choices?: Array<{
            message?: { content?: string | null; tool_calls?: unknown[] };
            finish_reason?: string | null;
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number; total_cost?: number };
        };
        if (!upstreamRequestId && jsonData.id) upstreamRequestId = jsonData.id;
        const content = jsonData.choices?.[0]?.message?.content ?? '';
        usageReportedByProvider =
          typeof jsonData.usage?.prompt_tokens === 'number' ||
          typeof jsonData.usage?.completion_tokens === 'number';
        providerReportedCostUsd =
          providerReportedCostUsd ?? parseProviderReportedCost(upstreamRes.headers, jsonData.usage);
        const pTok = jsonData.usage?.prompt_tokens ?? promptTokens;
        const cTok = jsonData.usage?.completion_tokens ?? Math.max(1, Math.ceil(content.length / 4));
        res.setHeader('X-LiteGate-Cache', 'MISS');
        res.setHeader('X-LiteGate-Provider', provider.name);
        res.setHeader('X-LiteGate-Request-Id', gatewayRequestId);
        res.setHeader('X-Literoute-Request-Id', gatewayRequestId);
        if (upstreamRequestId) {
          res.setHeader('X-Literoute-Upstream-Request-Id', upstreamRequestId);
        }
        res.setHeader('X-Request-Id', requestId);
        if (streamProtocol === 'anthropic') {
          sendAnthropicSseCompletion(res, {
            requestId: gatewayRequestId,
            model: upstreamModel,
            content,
            promptTokens: pTok,
            completionTokens: cTok,
          });
        } else {
          sendOpenAISseCompletion(res, {
            requestId,
            model: upstreamModel,
            content,
            promptTokens: pTok,
            completionTokens: cTok,
            xLitegate: {
              request_id: requestId,
              gateway_request_id: gatewayRequestId,
              ...(upstreamRequestId ? { upstream_request_id: upstreamRequestId } : {}),
              routed_provider: provider.name,
            },
          });
        }
        return {
          content,
          promptTokens: pTok,
          completionTokens: cTok,
          usageReportedByProvider,
          providerReportedCostUsd,
          upstreamRequestId,
          ttftMs: Date.now() - startMs,
          firstChunkEmitted: true,
        };
      }

      const ensureHeadersFlushed = () => {
        if (firstChunkEmitted) return;
        firstChunkEmitted = true;
        ttftMs = Date.now() - startMs;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('X-LiteGate-Cache', 'MISS');
        res.setHeader('X-LiteGate-Provider', provider.name);
        res.setHeader('X-LiteGate-Request-Id', gatewayRequestId);
        res.setHeader('X-Literoute-Request-Id', gatewayRequestId);
        if (upstreamRequestId) {
          res.setHeader('X-Literoute-Upstream-Request-Id', upstreamRequestId);
        }
        res.setHeader('X-Request-Id', requestId);
        res.flushHeaders();
        if (streamProtocol === 'anthropic') {
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: 'message_start',
              message: {
                id: anthropicMsgId,
                type: 'message',
                role: 'assistant',
                model: upstreamModel,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: promptTokens, output_tokens: 0 },
              },
            })}\n\n`,
          );
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            })}\n\n`,
          );
        }
      };

      const finishAnthropicStream = async () => {
        if (anthropicEnded || streamProtocol !== 'anthropic') return;
        anthropicEnded = true;
        ensureHeadersFlushed();
        const finalOutTokens =
          completionTokens > 0
            ? completionTokens
            : assembledContent.length > 0
              ? Math.max(1, Math.ceil(assembledContent.length / 4))
              : 0;
        await writeSseFrameWithBackpressure(
          res,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
          clientSignal,
        );
        await writeSseFrameWithBackpressure(
          res,
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: finalOutTokens },
          })}\n\n`,
          clientSignal,
        );
        await writeSseFrameWithBackpressure(
          res,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          clientSignal,
        );
      };

      const parser = new SseFrameParser();
      reader = upstreamRes.body.getReader();

      const processFrames = async (frames: ReturnType<SseFrameParser['push']>) => {
        for (const frame of frames) {
          if (clientSignal.aborted) {
            throw Object.assign(new Error('Client disconnected mid-stream'), {
              statusCode: 499,
              cancelled: true,
              firstChunkEmitted,
              upstreamRequestId,
            });
          }

          if (frame.type === 'done') {
            sawDone = true;
            if (streamProtocol === 'anthropic') {
              await finishAnthropicStream();
            } else {
              ensureHeadersFlushed();
              await writeSseFrameWithBackpressure(res, 'data: [DONE]\n\n', clientSignal);
            }
            return;
          }

          if (frame.type === 'error') {
            const safeMsg = scrubText(frame.data || 'Upstream SSE error', apiKey ? [apiKey] : []);
            throw Object.assign(new Error(safeMsg), {
              statusCode: 502,
              firstChunkEmitted,
              upstreamRequestId,
            });
          }

          if (frame.data) {
            let parsedChunk: {
              id?: string;
              choices?: Array<{
                delta?: { content?: string | null };
                finish_reason?: string | null;
              }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number; total_cost?: number };
            };
            try {
              parsedChunk = JSON.parse(frame.data) as typeof parsedChunk;
            } catch {
              throw Object.assign(new Error('Malformed JSON frame received from upstream SSE stream'), {
                statusCode: 502,
                firstChunkEmitted,
                upstreamRequestId,
              });
            }

            if (!upstreamRequestId && typeof parsedChunk.id === 'string') {
              upstreamRequestId = parsedChunk.id;
            }
            const choice = parsedChunk.choices?.[0];
            const deltaText = typeof choice?.delta?.content === 'string' ? choice.delta.content : '';
            if (deltaText) {
              assembledContent += deltaText;
            }
            if (choice?.finish_reason) {
              sawFinishReason = true;
            }
            if (parsedChunk.usage) {
              if (typeof parsedChunk.usage.prompt_tokens === 'number') {
                promptTokens = parsedChunk.usage.prompt_tokens;
                usageReportedByProvider = true;
              }
              if (typeof parsedChunk.usage.completion_tokens === 'number') {
                completionTokens = parsedChunk.usage.completion_tokens;
                usageReportedByProvider = true;
              }
              const chunkCost = parseProviderReportedCost(upstreamRes.headers, parsedChunk.usage);
              if (chunkCost !== undefined) {
                providerReportedCostUsd = chunkCost;
              }
            }

            if (streamProtocol === 'anthropic') {
              ensureHeadersFlushed();
              if (deltaText) {
                const ok = await writeSseFrameWithBackpressure(
                  res,
                  `event: content_block_delta\ndata: ${JSON.stringify({
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: deltaText },
                  })}\n\n`,
                  clientSignal,
                );
                if (!ok) {
                  throw Object.assign(new Error('Client stream closed during write'), {
                    statusCode: 499,
                    cancelled: true,
                    firstChunkEmitted,
                    upstreamRequestId,
                  });
                }
              }
            } else {
              ensureHeadersFlushed();
              const ok = await writeSseFrameWithBackpressure(
                res,
                `data: ${frame.data}\n\n`,
                clientSignal,
              );
              if (!ok) {
                throw Object.assign(new Error('Client stream closed during write'), {
                  statusCode: 499,
                  cancelled: true,
                  firstChunkEmitted,
                  upstreamRequestId,
                });
              }
            }
          }
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await processFrames(parser.push(value));
          if (sawDone) break;
        }
      }

      if (!sawDone) {
        await processFrames(parser.flush());
      }

      if (!sawDone && !sawFinishReason) {
        throw Object.assign(new Error('Upstream SSE stream truncated unexpectedly before [DONE]'), {
          statusCode: 502,
          code: 'stream_truncated',
          firstChunkEmitted,
          upstreamRequestId,
        });
      }

      if (!sawDone && sawFinishReason) {
        if (streamProtocol === 'anthropic') {
          await finishAnthropicStream();
        } else {
          ensureHeadersFlushed();
          await writeSseFrameWithBackpressure(res, 'data: [DONE]\n\n', clientSignal);
        }
      }

      if (!res.writableEnded) {
        res.end();
      }

      if (completionTokens === 0 && assembledContent.length > 0) {
        completionTokens = Math.max(1, Math.ceil(assembledContent.length / 4));
      }

      return {
        content: assembledContent,
        promptTokens,
        completionTokens,
        usageReportedByProvider,
        providerReportedCostUsd,
        upstreamRequestId,
        ttftMs,
        firstChunkEmitted,
      };
    } catch (err: unknown) {
      if (clientSignal.aborted) {
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
        throw Object.assign(new Error('Request cancelled by client'), {
          statusCode: 499,
          cancelled: true,
          firstChunkEmitted,
          upstreamRequestId,
        });
      }

      const safeMessage =
        didTimeout() || (err instanceof Error && err.name === 'AbortError')
          ? `Upstream stream timeout after ${timeoutMs}ms`
          : scrubText(err instanceof Error ? err.message : 'Upstream stream error', apiKey ? [apiKey] : []);
      const statusCode =
        didTimeout() || (err instanceof Error && err.name === 'AbortError')
          ? 504
          : ((err as { statusCode?: number }).statusCode ?? 502);
      const code =
        statusCode === 504
          ? 'upstream_timeout'
          : (err as { code?: string }).code ?? 'upstream_stream_error';

      // Once firstChunkEmitted is true, emit SSE error frame and close cleanly — NEVER replay or fallback!
      if (firstChunkEmitted && !res.writableEnded && !res.destroyed) {
        res.write(
          `event: error\ndata: ${JSON.stringify({ error: { code: 'upstream_stream_error', message: safeMessage, request_id: requestId, status: 502 } })}\n\n`,
        );
        res.end();
      }

      throw Object.assign(new Error(safeMessage), {
        statusCode: firstChunkEmitted ? 502 : statusCode,
        code: firstChunkEmitted ? 'upstream_stream_error' : code,
        firstChunkEmitted,
        upstreamRequestId,
      });
    } finally {
      signal.removeEventListener('abort', onAbortCancelReader);
      if (reader) {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      cleanup();
    }
  }

  function resolveProviderKeyAttempts(
    provider: ProviderConfig,
  ): Array<{ id?: string; label: string; secret?: string }> {
    const vaultKeys = disableUiSecretVault ? [] : secretVault.getRotatedSecrets(provider.id);
    const envKey = getSecretValue(provider.envVarName);

    const keyAttempts: Array<{ id?: string; label: string; secret?: string }> = vaultKeys.map(
      (vk) => ({ id: vk.id, label: `Vault: ${vk.label}`, secret: vk.secret }),
    );
    if (envKey) {
      keyAttempts.push({ label: `Env: ${provider.envVarName}`, secret: envKey });
    }
    return keyAttempts;
  }

  async function dispatchToOpenAICompatibleWithRotation(params: {
    provider: ProviderConfig;
    upstreamModel: string;
    messages: unknown[];
    timeoutMs: number;
    gatewayRequestId?: string;
    maxTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
    signal?: AbortSignal;
  }): Promise<OpenAICallResult & { keySource: string }> {
    const { provider } = params;
    const keyAttempts = resolveProviderKeyAttempts(provider);

    if (keyAttempts.length === 0) {
      if (!provider.requiresApiKey) {
        const res = await callSingleOpenAIEndpoint({ ...params, apiKey: undefined });
        return { ...res, keySource: 'Anonymous (No Key)' };
      }
      throw Object.assign(
        new Error(
          `No credential configured for ${provider.name} (set via injected secret ${provider.envVarName})`,
        ),
        { statusCode: 401 },
      );
    }

    let lastErr: unknown = null;
    for (const attempt of keyAttempts) {
      try {
        const res = await callSingleOpenAIEndpoint({ ...params, apiKey: attempt.secret });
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
          continue;
        }
        if (statusCode === 401 || statusCode === 403) {
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error(`All credentials failed for ${provider.name}`);
  }

  async function streamOpenAICompatibleWithRotation(params: {
    res: Response;
    requestId: string;
    gatewayRequestId: string;
    provider: ProviderConfig;
    upstreamModel: string;
    messages: unknown[];
    timeoutMs: number;
    maxTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
    signal: AbortSignal;
    startMs: number;
    protocol?: 'openai' | 'anthropic';
  }): Promise<OpenAIStreamResult> {
    const { provider } = params;
    const keyAttempts = resolveProviderKeyAttempts(provider);

    if (keyAttempts.length === 0) {
      if (!provider.requiresApiKey) {
        const res = await streamSingleOpenAIEndpoint({ ...params, apiKey: undefined });
        return { ...res, keySource: 'Anonymous (No Key)' };
      }
      throw Object.assign(
        new Error(
          `No credential configured for ${provider.name} (set via injected secret ${provider.envVarName})`,
        ),
        { statusCode: 401, firstChunkEmitted: false },
      );
    }

    let lastErr: unknown = null;
    for (const attempt of keyAttempts) {
      try {
        const res = await streamSingleOpenAIEndpoint({ ...params, apiKey: attempt.secret });
        if (attempt.id) {
          secretVault.markSecretUsed(provider.id, attempt.id, false);
        }
        return { ...res, keySource: attempt.label };
      } catch (err: unknown) {
        lastErr = err;
        if ((err as { firstChunkEmitted?: boolean }).firstChunkEmitted) {
          throw err; // Never rotate or retry once partial stream has been delivered
        }
        const statusCode =
          typeof (err as { statusCode?: number }).statusCode === 'number'
            ? (err as { statusCode: number }).statusCode
            : 502;
        if (attempt.id && statusCode === 429) {
          secretVault.markSecretUsed(provider.id, attempt.id, true);
          continue;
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
    if (statusCode === 400 || statusCode === 404 || statusCode === 422 || statusCode === 499) {
      return false;
    }
    if (statusCode === 429) return router.fallbackOn429;
    if (statusCode === 504 || statusCode === 408) return router.fallbackOnTimeout;
    if (statusCode === 401 || statusCode === 403) return router.fallbackOnAuthError;
    if (statusCode >= 500) return router.fallbackOn5xx;
    return false;
  }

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

  function sendAnthropicSseCompletion(
    res: Response,
    params: {
      requestId: string;
      model: string;
      content: string;
      promptTokens: number;
      completionTokens: number;
    },
  ): void {
    const id = `msg_${params.requestId}`;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: params.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: params.promptTokens, output_tokens: 0 },
        },
      })}\n\n`,
    );
    res.write(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })}\n\n`,
    );

    const text = params.content || '';
    const chunkSize = 48;
    for (let i = 0; i < text.length; i += chunkSize) {
      const piece = text.slice(i, i + chunkSize);
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: piece },
        })}\n\n`,
      );
    }

    res.write(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    );
    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: params.completionTokens },
      })}\n\n`,
    );
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  }

  async function executeUnifiedCompletion(params: {
    req: Request;
    res: Response;
    protocol: 'openai' | 'anthropic';
    requestedModel: string;
    messages: GatewayChatMessage[];
    rawMessages?: unknown[];
    maxTokens?: number;
    temperature?: number;
    stream?: boolean;
    tools?: unknown[];
    toolChoice?: unknown;
    responseFormat?: unknown;
  }): Promise<void> {
    const {
      req,
      res,
      protocol,
      requestedModel,
      messages,
      rawMessages,
      maxTokens,
      temperature,
      stream,
      tools,
      toolChoice,
      responseFormat,
    } = params;
    const startMs = Date.now();
    const callerReqId =
      typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
        ? req.headers['x-request-id'].trim().slice(0, 64)
        : '';
    const gatewayRequestId = `gw_${crypto.randomBytes(6).toString('hex')}`;
    const appRequestId = callerReqId || gatewayRequestId;
    const requestId = appRequestId;
    const presentedToken = extractBearerOrApiKey(req);
    const reqSecrets = presentedToken ? [presentedToken] : [];
    res.setHeader('X-Request-Id', appRequestId);
    res.setHeader('X-Literoute-Request-Id', gatewayRequestId);

    const forbidden = detectForbiddenRequestOverrides(req.body);
    if (forbidden.length > 0) {
      recordEarlyErrorMetric('forbidden_upstream_override', 400, requestedModel);
      recordSecurityEvent({
        type: 'forbidden_upstream_override',
        requestId: gatewayRequestId,
        detail: `Rejected forbidden request override field(s): ${forbidden.join(', ')}`,
        extraSecrets: reqSecrets,
      });
      res.status(400).json({
        error: {
          message: `Request upstream destination/credential overrides (${forbidden.join(', ')}) are forbidden. Configure upstreams in trusted gateway config only.`,
          type: 'invalid_request_error',
          code: 'forbidden_upstream_override',
          request_id: appRequestId,
        },
        x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
      });
      return;
    }

    const authResult = authenticateInferenceKey(req);
    if (!authResult.ok) {
      recordEarlyErrorMetric(authResult.code, authResult.status, requestedModel);
      recordSecurityEvent({
        type: 'auth_failed',
        requestId: gatewayRequestId,
        detail: `Inference authentication failed (${authResult.code})`,
        extraSecrets: reqSecrets,
      });
      maybeDispatchAlertWebhooks();
      res.status(authResult.status).json({
        error: {
          message: scrubText(authResult.message, reqSecrets),
          type: 'authentication_error',
          code: authResult.code,
          request_id: appRequestId,
        },
        x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
      });
      return;
    }
    const virtualKey = authResult.key;

    if (messages.length === 0) {
      res.status(400).json({
        error: {
          message: 'Field "messages" must be a non-empty array of messages.',
          type: 'invalid_request_error',
          code: 'validation_failed',
          request_id: appRequestId,
        },
        x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
      });
      return;
    }

    // Backend-only user attribution (forged client identity headers are discarded)
    const attribution = resolveBackendUserAttribution(req.headers, virtualKey);
    if (attribution.discardedHeaders.length > 0) {
      recordSecurityEvent({
        type: 'forged_identity_header',
        keyId: virtualKey.id,
        appId: virtualKey.appId,
        requestId: gatewayRequestId,
        detail: `Stripped untrusted client identity header(s): ${attribution.discardedHeaders.join(', ')}`,
        extraSecrets: reqSecrets,
      });
    }
    if (!attribution.valid) {
      recordSecurityEvent({
        type: 'forged_identity_header',
        keyId: virtualKey.id,
        appId: virtualKey.appId,
        requestId: gatewayRequestId,
        detail: attribution.error || 'Invalid attribution header.',
        extraSecrets: reqSecrets,
      });
      res.status(400).json({
        error: {
          message: scrubText(attribution.error || 'Invalid attribution header.', reqSecrets),
          type: 'invalid_request_error',
          code: 'invalid_attribution_header',
          request_id: appRequestId,
        },
        x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
      });
      return;
    }
    const attributedUser = attribution.attributedUser;

    // Enforce alias allowlist and block raw provider/model bypass
    const aliasCheck = isAliasAllowedForKey(virtualKey, requestedModel);
    if (!aliasCheck.allowed) {
      recordSecurityEvent({
        type: 'alias_forbidden',
        keyId: virtualKey.id,
        appId: virtualKey.appId,
        requestId: gatewayRequestId,
        detail: `Key '${virtualKey.name}' denied alias '${requestedModel}'`,
        extraSecrets: reqSecrets,
      });
      res.status(403).json({
        error: {
          message: scrubText(
            aliasCheck.reason || `Alias '${requestedModel}' is not allowed for this key.`,
            reqSecrets,
          ),
          type: 'permission_error',
          code: 'alias_not_allowed',
          request_id: appRequestId,
        },
        x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
      });
      return;
    }

    // Enforce per-key maxOutputTokens cap (and clamp omitted max_tokens to cap)
    let effectiveMaxTokens = maxTokens;
    if (typeof virtualKey.maxOutputTokens === 'number' && virtualKey.maxOutputTokens > 0) {
      if (typeof maxTokens === 'number' && maxTokens > virtualKey.maxOutputTokens) {
        res.status(400).json({
          error: {
            message: `Requested max_tokens (${maxTokens}) exceeds per-key output limit (${virtualKey.maxOutputTokens}) for '${virtualKey.name}'.`,
            type: 'invalid_request_error',
            code: 'output_limit_exceeded',
            request_id: appRequestId,
          },
          x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
        });
        return;
      }
      if (typeof effectiveMaxTokens !== 'number' || effectiveMaxTokens <= 0) {
        effectiveMaxTokens = virtualKey.maxOutputTokens;
      }
    }

    // Explicit Idempotency-Key only (never treat correlation X-Request-Id as an idempotency key)
    const rawIdemKey =
      typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key'].trim()
        : '';
    const scopedIdemKey = rawIdemKey ? `${virtualKey.id}:${protocol}:${rawIdemKey}` : '';
    const idemPayloadHash = scopedIdemKey
      ? crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              model: requestedModel,
              messages,
              maxTokens: effectiveMaxTokens ?? null,
              temperature: temperature ?? null,
              tools: tools ?? null,
              toolChoice: toolChoice ?? null,
              responseFormat: responseFormat ?? null,
            }),
          )
          .digest('hex')
      : '';
    if (gatewayState.router.enableIdempotency && scopedIdemKey) {
      pruneCaches();
      const cachedIdem = idempotencyCache.get(scopedIdemKey);
      if (cachedIdem && cachedIdem.expiresAt > Date.now()) {
        if (cachedIdem.payloadHash !== idemPayloadHash) {
          res.status(400).json({
            error: {
              message:
                'Idempotency-Key was previously used with a different request payload. Use a new Idempotency-Key for distinct requests.',
              type: 'invalid_request_error',
              code: 'idempotency_key_conflict',
              request_id: appRequestId,
            },
            x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
          });
          return;
        }
        res.setHeader('X-LiteGate-Idempotent-Replay', 'true');
        res.status(cachedIdem.status).json(cachedIdem.body);
        return;
      }
    }

    const compressed = compressMessages(messages, gatewayState.router.promptCompression);
    const workingMessages = compressed.messages;
    const tokensSavedByCompression = compressed.tokensSaved;

    const estimatedPromptTokens = Math.max(
      16,
      Math.ceil(workingMessages.reduce((sum, m) => sum + m.content.length, 0) / 4),
    );
    const estimatedTokens = estimatedPromptTokens + Math.min(4096, effectiveMaxTokens ?? 128);

    if (estimatedPromptTokens > gatewayState.router.maxContextTokens) {
      res.status(413).json({
        error: {
          message: `Prompt size (~${estimatedPromptTokens.toLocaleString()} tokens) exceeds configured gateway max context limit (${gatewayState.router.maxContextTokens.toLocaleString()} tokens).`,
          type: 'invalid_request_error',
          code: 'context_length_exceeded',
          request_id: appRequestId,
        },
        x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
      });
      return;
    }

    const shouldLogPrompts = gatewayState.router.logRawPrompts === true;
    const capturedPrompt = shouldLogPrompts ? captureMessagesForLog(workingMessages) : undefined;

    // Synchronous atomic quota & concurrency reservation (no await before commit)
    const quotaAcquire = quotaManager.tryAcquire({
      key: virtualKey,
      estimatedTokens,
      router: gatewayState.router,
      now: Date.now(),
      attributedUser,
    });

    if (!quotaAcquire.allowed || !quotaAcquire.reservationId) {
      recordSecurityEvent({
        type: 'quota_rejected',
        keyId: virtualKey.id,
        appId: virtualKey.appId,
        requestId: gatewayRequestId,
        detail: quotaAcquire.reason || 'Quota limit reached',
        extraSecrets: reqSecrets,
      });
      const quotaErrorCode =
        quotaAcquire.errorCode ??
        (quotaAcquire.httpStatus === 402 ? 'budget_exceeded' : 'rate_limit_error');
      const logEntry: RequestLogEntry = {
        id: gatewayRequestId,
        appRequestId,
        gatewayRequestId,
        timestamp: Date.now(),
        virtualKeyId: virtualKey.id,
        virtualKeyName: virtualKey.name,
        appId: virtualKey.appId,
        attributedUser,
        requestedAlias: requestedModel,
        routedProviderId: null,
        routedProviderName: quotaAcquire.httpStatus === 402 ? 'Budget Guard' : 'Rate Limiter',
        upstreamModel: '—',
        status: quotaAcquire.httpStatus === 402 ? 'budget-exceeded' : 'rate-limited',
        httpStatus: quotaAcquire.httpStatus,
        latencyMs: Date.now() - startMs,
        promptTokens: 0,
        completionTokens: 0,
        tokensSavedByCompression,
        tokensPerSecond: 0,
        costUsd: 0,
        costStatus: 'estimated',
        usageSource: 'estimated',
        pricingVersion: PRICING_VERSION,
        savedUsd: 0,
        fallbackCount: 0,
        mode: 'live',
        protocol,
        temperature,
        maxTokens: effectiveMaxTokens,
        ...(capturedPrompt ? { promptMessages: capturedPrompt } : {}),
        hops: [],
        errorCode: quotaErrorCode,
        errorMessage: scrubText(quotaAcquire.reason || 'Quota exceeded', reqSecrets),
      };
      appendLog(logEntry);
      recordTrafficSample({ fallback: false, error: true, latencyMs: logEntry.latencyMs });
      persistHotPathMetrics();
      broadcastDelta(logEntry);
      maybeDispatchAlertWebhooks();

      if (quotaAcquire.retryAfterSec) {
        res.setHeader('Retry-After', String(quotaAcquire.retryAfterSec));
      }
      res.status(quotaAcquire.httpStatus).json({
        error: {
          message: quotaAcquire.reason,
          type: quotaAcquire.httpStatus === 429 ? 'rate_limit_error' : 'policy_error',
          code: quotaErrorCode,
          request_id: appRequestId,
        },
        x_litegate: { request_id: appRequestId, gateway_request_id: gatewayRequestId },
      });
      return;
    }

    const reservationId = quotaAcquire.reservationId;
    let released = false;
    const releaseReservation = (opts: {
      actualTokens?: number;
      actualCostUsd?: number;
      succeeded: boolean;
      releaseWindowSlot?: boolean;
    }) => {
      if (released) return;
      released = true;
      quotaManager.release(reservationId, virtualKey, opts);
    };

    const aliasGroup = gatewayState.modelGroups.find(
      (g) => g.alias.toLowerCase() === requestedModel.trim().toLowerCase(),
    );
    const isPrivateNoCache = aliasGroup?.privacyClass === 'private-no-cache';
    const requiresTools = Array.isArray(tools) && tools.length > 0;
    const requiresStructuredOutput = Boolean(
      responseFormat &&
        typeof responseFormat === 'object' &&
        (responseFormat as { type?: string }).type &&
        (responseFormat as { type?: string }).type !== 'text',
    );
    const requiresStreaming = stream === true;

    const cacheEligible =
      !isPrivateNoCache &&
      !requiresTools &&
      !requiresStructuredOutput &&
      gatewayState.router.enableSemanticCache &&
      (temperature === undefined || temperature <= 0.2);
    const cacheKey = cacheEligible
      ? buildSemanticCacheKey(requestedModel, workingMessages, temperature, {
          virtualKeyId: virtualKey.id,
          appId: virtualKey.appId,
          attributedUser,
        })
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
          ...(attributedUser ? { attributed_user: attributedUser } : {}),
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
          appId: virtualKey.appId,
          attributedUser,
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
          savedUsd: Number(
            (((cached.promptTokens + cached.completionTokens) / 1_000_000) * 2.5).toFixed(6),
          ),
          fallbackCount: 0,
          mode: 'live',
          protocol,
          temperature,
          maxTokens: effectiveMaxTokens,
          ...(capturedPrompt ? { promptMessages: capturedPrompt } : {}),
          ...(shouldLogPrompts ? { responsePreview: truncatePreview(cached.content) } : {}),
          hops: xLitegate.hops,
        };
        releaseReservation({
          actualTokens: cached.promptTokens + cached.completionTokens,
          actualCostUsd: 0,
          succeeded: true,
        });
        appendLog(logEntry);
        recordTrafficSample({ fallback: false, error: false, latencyMs: totalLatency });
        persistHotPathMetrics();
        broadcastDelta(logEntry);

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
        if (stream && protocol === 'anthropic') {
          sendAnthropicSseCompletion(res, {
            requestId: gatewayRequestId,
            model: cached.model,
            content: cached.content,
            promptTokens: cached.promptTokens,
            completionTokens: cached.completionTokens,
          });
          return;
        }
        res.json(responseBody);
        return;
      }
    }

    const {
      eligible,
      skipped,
      resolvedAlias,
      detectedIntent,
      routingReason,
      unsupportedCapabilityReason,
    } = selectCandidateChain(
      requestedModel,
      gatewayState.modelGroups,
      gatewayState.providers,
      gatewayState.router,
      Date.now(),
      weightedCounter++,
      {
        messages: workingMessages,
        estimatedInputTokens: estimatedPromptTokens,
        maxTokens: effectiveMaxTokens,
        credentialReadyIds: getCredentialReadyProviderIds(),
        requiresTools,
        requiresStructuredOutput,
        requiresStreaming,
      },
    );

    if (unsupportedCapabilityReason) {
      releaseReservation({ succeeded: false, releaseWindowSlot: true });
      res.status(400).json({
        error: {
          message: unsupportedCapabilityReason,
          type: 'invalid_request_error',
          code: 'unsupported_capability',
          request_id: appRequestId,
        },
        x_litegate: {
          request_id: appRequestId,
          gateway_request_id: gatewayRequestId,
          requested_alias: resolvedAlias,
        },
      });
      return;
    }

    const hops: FallbackHopTrace[] = skipped.map((s) => ({
      providerId: s.provider.id,
      providerName: s.provider.name,
      upstreamModel: s.target.upstreamModel,
      outcome: 'skipped',
      latencyMs: 0,
      reason: s.skippedReason,
    }));

    activeConnections.set(gatewayRequestId, {
      id: gatewayRequestId,
      startedAt: startMs,
      virtualKeyName: virtualKey.name,
      requestedAlias: resolvedAlias,
      currentProvider: eligible[0]?.provider.name ?? 'None',
      mode: 'live',
    });
    broadcastDelta();

    // Wire client cancellation -> upstream AbortController
    const requestAbortController = new AbortController();
    let clientCancelled = false;
    let upstreamDispatched = false;
    let finalLogEntry: RequestLogEntry | undefined;
    const onClientAbort = () => {
      if (clientCancelled) return;
      clientCancelled = true;
      requestAbortController.abort();
    };
    const onResClose = () => {
      if (!res.writableEnded) {
        onClientAbort();
      }
    };
    req.once('aborted', onClientAbort);
    res.once('close', onResClose);

    const deadlineMs = startMs + Math.max(2000, gatewayState.router.timeoutMs);
    const maxTransientRetries = Math.max(0, Math.min(2, gatewayState.router.maxRetriesPerProvider));
    const upstreamMessages =
      Array.isArray(rawMessages) && rawMessages.length > 0 && (requiresTools || gatewayState.router.promptCompression === 'off')
        ? rawMessages
        : workingMessages;

    let failedAttempts = 0;
    let lastTerminalStatus = 503;
    let lastTerminalError = '';
    let partialStreamFailed = false;

    try {
      for (const candidate of eligible) {
        if (clientCancelled || partialStreamFailed) break;

        const providerIdx = gatewayState.providers.findIndex((p) => p.id === candidate.provider.id);
        if (providerIdx < 0) continue;

        const conn = activeConnections.get(gatewayRequestId);
        if (conn) {
          conn.currentProvider = candidate.provider.name;
          broadcastDelta();
        }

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

        let stopFallbackChain = false;

        for (let retryAttempt = 0; retryAttempt <= maxTransientRetries; retryAttempt += 1) {
          if (clientCancelled) break;
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 100) {
            lastTerminalStatus = 504;
            lastTerminalError = 'Gateway request deadline exceeded';
            stopFallbackChain = true;
            break;
          }

          const hopStart = Date.now();
          upstreamDispatched = true;

          try {
            // Real SSE streaming passthrough (OpenAI-compatible AND Google Gemini SDK, for OpenAI + Anthropic protocols)
            if (
              stream &&
              (protocol === 'openai' || protocol === 'anthropic') &&
              (candidate.provider.protocol === 'openai-compatible' ||
                candidate.provider.protocol === 'gemini-sdk')
            ) {
              const streamRes =
                candidate.provider.protocol === 'gemini-sdk'
                  ? {
                      ...(await streamToGemini({
                        res,
                        requestId: appRequestId,
                        gatewayRequestId,
                        provider: candidate.provider,
                        upstreamModel: candidate.target.upstreamModel,
                        messages: workingMessages,
                        timeoutMs: remainingMs,
                        maxTokens: effectiveMaxTokens,
                        temperature,
                        tools,
                        toolChoice,
                        responseFormat,
                        signal: requestAbortController.signal,
                        startMs,
                        protocol,
                      })),
                      keySource: 'Env: GEMINI_API_KEY',
                    }
                  : await streamOpenAICompatibleWithRotation({
                      res,
                      requestId: appRequestId,
                      gatewayRequestId,
                      provider: candidate.provider,
                      upstreamModel: candidate.target.upstreamModel,
                      messages: upstreamMessages,
                      timeoutMs: remainingMs,
                      maxTokens: effectiveMaxTokens,
                      temperature,
                      tools,
                      toolChoice,
                      responseFormat,
                      signal: requestAbortController.signal,
                      startMs,
                      protocol,
                    });

              const hopLatency = Date.now() - hopStart;
              const totalLatency = Date.now() - startMs;
              const totalTokens = streamRes.promptTokens + streamRes.completionTokens;
              const classified = classifyRequestCost({
                promptTokens: streamRes.promptTokens,
                completionTokens: streamRes.completionTokens,
                provider: candidate.provider,
                usageReportedByProvider: streamRes.usageReportedByProvider,
                providerReportedCostUsd: streamRes.providerReportedCostUsd,
              });
              const { costUsd, savedUsd, costStatus, usageSource, pricingVersion } = classified;

              hops.push({
                providerId: candidate.provider.id,
                providerName: candidate.provider.name,
                upstreamModel: candidate.target.upstreamModel,
                outcome: 'success',
                statusCode: 200,
                latencyMs: hopLatency,
                reason: streamRes.keySource,
              });

              gatewayState.providers[providerIdx] = recordProviderOutcome(
                gatewayState.providers[providerIdx],
                { success: true, latencyMs: hopLatency, tokensUsed: totalTokens },
                gatewayState.router,
                Date.now(),
              );
              gatewayState.totalTokensCompressed += tokensSavedByCompression;

              const settledAt = Date.now();
              syncVirtualKeyBudgetRollover(virtualKey, settledAt);
              virtualKey.totalRequests += 1;
              virtualKey.totalTokens += totalTokens;
              virtualKey.totalCostUsd = Number((virtualKey.totalCostUsd + costUsd).toFixed(6));
              virtualKey.dailyCostUsd = Number((virtualKey.dailyCostUsd + costUsd).toFixed(6));
              virtualKey.monthlyCostUsd = Number((virtualKey.monthlyCostUsd + costUsd).toFixed(6));
              virtualKey.estimatedSavedUsd = Number(
                (virtualKey.estimatedSavedUsd + savedUsd).toFixed(6),
              );
              virtualKey.lastUsedAt = settledAt;
              releaseReservation({ actualTokens: totalTokens, actualCostUsd: costUsd, succeeded: true });

              const logEntry: RequestLogEntry = {
                id: gatewayRequestId,
                appRequestId,
                gatewayRequestId,
                ...(streamRes.upstreamRequestId ? { upstreamRequestId: streamRes.upstreamRequestId } : {}),
                timestamp: settledAt,
                virtualKeyId: virtualKey.id,
                virtualKeyName: virtualKey.name,
                appId: virtualKey.appId,
                attributedUser,
                requestedAlias: resolvedAlias,
                routedProviderId: candidate.provider.id,
                routedProviderName: candidate.provider.name,
                upstreamModel: candidate.target.upstreamModel,
                status: failedAttempts > 0 ? 'fallback-success' : 'success',
                httpStatus: 200,
                latencyMs: totalLatency,
                ttftMs: streamRes.ttftMs,
                promptTokens: streamRes.promptTokens,
                completionTokens: streamRes.completionTokens,
                tokensSavedByCompression,
                tokensPerSecond: computeTokensPerSecond(streamRes.completionTokens, totalLatency),
                costUsd,
                costStatus,
                usageSource,
                pricingVersion,
                savedUsd,
                fallbackCount: failedAttempts,
                mode: 'live',
                protocol,
                temperature,
                maxTokens: effectiveMaxTokens,
                detectedIntent,
                routingReason,
                ...(capturedPrompt ? { promptMessages: capturedPrompt } : {}),
                ...(shouldLogPrompts ? { responsePreview: truncatePreview(streamRes.content) } : {}),
                hops,
              };
              finalLogEntry = logEntry;
              appendLog(logEntry);
              recordTrafficSample({ fallback: failedAttempts > 0, error: false, latencyMs: totalLatency });
              persistHotPathMetrics();
              maybeDispatchAlertWebhooks();
              return;
            }

            let content: string | null = '';
            let toolCalls: unknown[] | undefined;
            let finishReason: string | null = 'stop';
            let promptTokens = 0;
            let completionTokens = 0;
            let usageReportedByProvider = false;
            let providerReportedCostUsd: number | undefined;
            let upstreamRequestId: string | undefined;
            let keySource = 'Server Env';

            if (candidate.provider.protocol === 'gemini-sdk') {
              const gemRes = await dispatchToGemini({
                upstreamModel: candidate.target.upstreamModel,
                messages: workingMessages,
                timeoutMs: remainingMs,
                maxTokens: effectiveMaxTokens,
                temperature,
                tools,
                toolChoice,
                responseFormat,
                signal: requestAbortController.signal,
              });
              content = gemRes.content;
              toolCalls = gemRes.toolCalls;
              finishReason = gemRes.finishReason;
              promptTokens = gemRes.promptTokens;
              completionTokens = gemRes.completionTokens;
              usageReportedByProvider = gemRes.usageReportedByProvider;
              keySource = 'Env: GEMINI_API_KEY';
            } else {
              const oaiRes = await dispatchToOpenAICompatibleWithRotation({
                provider: candidate.provider,
                upstreamModel: candidate.target.upstreamModel,
                messages: upstreamMessages,
                timeoutMs: remainingMs,
                gatewayRequestId,
                maxTokens: effectiveMaxTokens,
                temperature,
                tools,
                toolChoice,
                responseFormat,
                signal: requestAbortController.signal,
              });
              content = oaiRes.content;
              toolCalls = oaiRes.toolCalls;
              finishReason = oaiRes.finishReason;
              promptTokens = oaiRes.promptTokens;
              completionTokens = oaiRes.completionTokens;
              usageReportedByProvider = oaiRes.usageReportedByProvider;
              providerReportedCostUsd = oaiRes.providerReportedCostUsd;
              upstreamRequestId = oaiRes.upstreamRequestId;
              keySource = oaiRes.keySource;
            }

            const hopLatency = Date.now() - hopStart;
            const totalLatency = Date.now() - startMs;
            const totalTokens = promptTokens + completionTokens;
            const classified = classifyRequestCost({
              promptTokens,
              completionTokens,
              provider: candidate.provider,
              usageReportedByProvider,
              providerReportedCostUsd,
            });
            const { costUsd, savedUsd, costStatus, usageSource, pricingVersion } = classified;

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

            const settledAt = Date.now();
            syncVirtualKeyBudgetRollover(virtualKey, settledAt);
            virtualKey.totalRequests += 1;
            virtualKey.totalTokens += totalTokens;
            virtualKey.totalCostUsd = Number((virtualKey.totalCostUsd + costUsd).toFixed(6));
            virtualKey.dailyCostUsd = Number((virtualKey.dailyCostUsd + costUsd).toFixed(6));
            virtualKey.monthlyCostUsd = Number((virtualKey.monthlyCostUsd + costUsd).toFixed(6));
            virtualKey.estimatedSavedUsd = Number(
              (virtualKey.estimatedSavedUsd + savedUsd).toFixed(6),
            );
            virtualKey.lastUsedAt = settledAt;
            releaseReservation({
              actualTokens: totalTokens,
              actualCostUsd: costUsd,
              succeeded: true,
            });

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
              request_id: appRequestId,
              gateway_request_id: gatewayRequestId,
              ...(upstreamRequestId ? { upstream_request_id: upstreamRequestId } : {}),
              requested_alias: resolvedAlias,
              routed_provider: candidate.provider.name,
              ...(attributedUser ? { attributed_user: attributedUser } : {}),
              key_source: keySource,
              cache_hit: false,
              fallback_count: failedAttempts,
              latency_ms: totalLatency,
              tokens_saved_by_compression: tokensSavedByCompression,
              detected_intent: detectedIntent,
              routing_reason: routingReason,
              cost_usd: costUsd,
              cost_status: costStatus,
              usage_source: usageSource,
              pricing_version: pricingVersion,
              saved_usd: savedUsd,
              hops,
            };

            const logEntry: RequestLogEntry = {
              id: gatewayRequestId,
              appRequestId,
              gatewayRequestId,
              ...(upstreamRequestId ? { upstreamRequestId } : {}),
              timestamp: Date.now(),
              virtualKeyId: virtualKey.id,
              virtualKeyName: virtualKey.name,
              appId: virtualKey.appId,
              attributedUser,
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
              costStatus,
              usageSource,
              pricingVersion,
              savedUsd,
              fallbackCount: failedAttempts,
              mode: 'live',
              protocol,
              temperature,
              maxTokens: effectiveMaxTokens,
              detectedIntent,
              routingReason,
              ...(capturedPrompt ? { promptMessages: capturedPrompt } : {}),
              ...(shouldLogPrompts && content ? { responsePreview: truncatePreview(content) } : {}),
              hops,
            };

            finalLogEntry = logEntry;
            appendLog(logEntry);
            recordTrafficSample({
              fallback: failedAttempts > 0,
              error: false,
              latencyMs: totalLatency,
            });
            persistHotPathMetrics();
            maybeDispatchAlertWebhooks();

            const responseBody =
              protocol === 'anthropic'
                ? formatAnthropicMessageResponse({
                    requestId: appRequestId,
                    model: candidate.target.upstreamModel,
                    content: content ?? '',
                    promptTokens,
                    completionTokens,
                    xLitegate,
                  })
                : {
                    id: `chatcmpl-${gatewayRequestId}`,
                    object: 'chat.completion',
                    created: Math.floor(Date.now() / 1000),
                    model: candidate.target.upstreamModel,
                    choices: [
                      {
                        index: 0,
                        message: {
                          role: 'assistant',
                          content,
                          ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                        },
                        finish_reason: finishReason,
                      },
                    ],
                    usage: {
                      prompt_tokens: promptTokens,
                      completion_tokens: completionTokens,
                      total_tokens: totalTokens,
                    },
                    x_litegate: xLitegate,
                  };

            if (gatewayState.router.enableIdempotency && scopedIdemKey && !stream) {
              setIdempotencyCache(scopedIdemKey, {
                status: 200,
                body: responseBody,
                payloadHash: idemPayloadHash,
                expiresAt: Date.now() + 300_000,
              });
            }

            res.setHeader('X-LiteGate-Cache', cacheEligible ? 'MISS' : 'BYPASS');
            res.setHeader('X-LiteGate-Provider', candidate.provider.name);
            res.setHeader('X-LiteGate-Request-Id', gatewayRequestId);
            res.setHeader('X-Literoute-Request-Id', gatewayRequestId);
            if (upstreamRequestId) {
              res.setHeader('X-Literoute-Upstream-Request-Id', upstreamRequestId);
            }
            if (stream && protocol === 'openai') {
              sendOpenAISseCompletion(res, {
                requestId: appRequestId,
                model: candidate.target.upstreamModel,
                content: content ?? '',
                promptTokens,
                completionTokens,
                xLitegate,
              });
              return;
            }
            if (stream && protocol === 'anthropic') {
              sendAnthropicSseCompletion(res, {
                requestId: gatewayRequestId,
                model: candidate.target.upstreamModel,
                content: content ?? '',
                promptTokens,
                completionTokens,
              });
              return;
            }
            res.json(responseBody);
            return;
          } catch (err: unknown) {
            const hopLatency = Date.now() - hopStart;
            const firstChunkEmitted = Boolean((err as { firstChunkEmitted?: boolean }).firstChunkEmitted);
            const wasCancelled =
              clientCancelled || Boolean((err as { cancelled?: boolean }).cancelled);
            const statusCode = wasCancelled
              ? 499
              : typeof (err as { statusCode?: number }).statusCode === 'number'
                ? (err as { statusCode: number }).statusCode
                : 502;
            const rawErrMessage = err instanceof Error ? err.message : 'Upstream request failed';
            const errMessage = scrubText(rawErrMessage, reqSecrets);

            hops.push({
              providerId: candidate.provider.id,
              providerName: candidate.provider.name,
              upstreamModel: candidate.target.upstreamModel,
              outcome: 'failed',
              statusCode,
              latencyMs: hopLatency,
              reason: errMessage,
            });

            if (wasCancelled) {
              stopFallbackChain = true;
              break;
            }

            // NEVER retry or fallback once partial stream content has been delivered to client!
            if (firstChunkEmitted) {
              partialStreamFailed = true;
              lastTerminalStatus = statusCode;
              lastTerminalError = errMessage;
              stopFallbackChain = true;
              break;
            }

            // Bounded transient retry within single deadline
            const canRetryHere =
              retryAttempt < maxTransientRetries &&
              isRetryableUpstreamStatus(statusCode) &&
              deadlineMs - Date.now() > 150;
            if (canRetryHere) {
              const backoff = computeRetryBackoffMs(
                gatewayState.router.retryBackoffMs,
                retryAttempt,
                deadlineMs - Date.now(),
              );
              if (backoff > 0) {
                await new Promise((r) => setTimeout(r, backoff));
              }
              continue;
            }

            if (statusCode !== 401 || isCredentialReady(candidate.provider)) {
              gatewayState.providers[providerIdx] = recordProviderOutcome(
                gatewayState.providers[providerIdx],
                { success: false, latencyMs: hopLatency, errorMessage: errMessage },
                gatewayState.router,
                Date.now(),
              );
            }

            failedAttempts += 1;
            lastTerminalStatus = statusCode;
            lastTerminalError = errMessage;

            if (!shouldFallbackForStatus(statusCode, gatewayState.router)) {
              stopFallbackChain = true;
            }
            break;
          }
        }

        if (stopFallbackChain) {
          break;
        }
      }

      const totalLatency = Date.now() - startMs;

      if (clientCancelled) {
        const cancelLog: RequestLogEntry = {
          id: gatewayRequestId,
          appRequestId,
          gatewayRequestId,
          timestamp: Date.now(),
          virtualKeyId: virtualKey.id,
          virtualKeyName: virtualKey.name,
          appId: virtualKey.appId,
          attributedUser,
          requestedAlias: resolvedAlias,
          routedProviderId: hops[hops.length - 1]?.providerId ?? null,
          routedProviderName: hops[hops.length - 1]?.providerName ?? 'Cancelled',
          upstreamModel: hops[hops.length - 1]?.upstreamModel ?? '—',
          status: 'cancelled',
          httpStatus: 499,
          latencyMs: totalLatency,
          promptTokens: 0,
          completionTokens: 0,
          tokensSavedByCompression,
          tokensPerSecond: 0,
          costUsd: 0,
          costStatus: 'missing-usage',
          usageSource: 'estimated',
          pricingVersion: PRICING_VERSION,
          savedUsd: 0,
          fallbackCount: failedAttempts,
          mode: 'live',
          protocol,
          temperature,
          maxTokens: effectiveMaxTokens,
          detectedIntent,
          routingReason,
          cancelled: true,
          residualBillingPossible: upstreamDispatched,
          hops,
          errorCode: 'client_cancelled',
          errorMessage: 'Client disconnected; cancellation propagated upstream.',
        };
        finalLogEntry = cancelLog;
        appendLog(cancelLog);
        persistHotPathMetrics();
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
        return;
      }

      const finalStatus = partialStreamFailed
        ? 502
        : lastTerminalStatus === 504
          ? 504
          : lastTerminalStatus === 400 || lastTerminalStatus === 404 || lastTerminalStatus === 422
            ? lastTerminalStatus
            : 503;

      const finalErrorCode = partialStreamFailed
        ? 'upstream_stream_error'
        : finalStatus === 504
          ? 'upstream_timeout'
          : finalStatus === 400 || finalStatus === 422
            ? 'validation_failed'
            : finalStatus === 404
              ? 'not_found'
              : 'upstream_exhausted';

      const failLog: RequestLogEntry = {
        id: gatewayRequestId,
        appRequestId,
        gatewayRequestId,
        timestamp: Date.now(),
        virtualKeyId: virtualKey.id,
        virtualKeyName: virtualKey.name,
        appId: virtualKey.appId,
        attributedUser,
        requestedAlias: resolvedAlias,
        routedProviderId: null,
        routedProviderName: partialStreamFailed ? 'Partial Stream Interrupted' : 'All Providers Exhausted',
        upstreamModel: '—',
        status: 'failed',
        httpStatus: finalStatus,
        latencyMs: totalLatency,
        promptTokens: 0,
        completionTokens: 0,
        tokensSavedByCompression,
        tokensPerSecond: 0,
        costUsd: 0,
        costStatus: 'missing-usage',
        usageSource: 'estimated',
        pricingVersion: PRICING_VERSION,
        savedUsd: 0,
        fallbackCount: failedAttempts,
        mode: 'live',
        protocol,
        temperature,
        maxTokens: effectiveMaxTokens,
        detectedIntent,
        routingReason,
        ...(capturedPrompt ? { promptMessages: capturedPrompt } : {}),
        hops,
        errorCode: finalErrorCode,
        errorMessage: scrubText(
          lastTerminalError ||
            (hops.length === 0
              ? `No enabled providers mapped to alias '${resolvedAlias}'.`
              : 'All candidate providers failed, exceeded context window, or lack configured credentials.'),
          reqSecrets,
        ),
      };
      finalLogEntry = failLog;
      appendLog(failLog);
      recordTrafficSample({ fallback: failedAttempts > 0, error: true, latencyMs: totalLatency });
      persistHotPathMetrics();
      maybeDispatchAlertWebhooks();

      if (!res.headersSent && !res.writableEnded) {
        res.status(finalStatus).json({
          error: {
            message: scrubText(failLog.errorMessage || 'Upstream exhausted', reqSecrets),
            type:
              finalStatus === 400 || finalStatus === 422
                ? 'invalid_request_error'
                : finalStatus === 504
                  ? 'upstream_timeout'
                  : 'upstream_exhausted',
            code: finalErrorCode,
            request_id: appRequestId,
          },
          x_litegate: {
            request_id: appRequestId,
            gateway_request_id: gatewayRequestId,
            requested_alias: resolvedAlias,
            detected_intent: detectedIntent,
            routing_reason: routingReason,
            fallback_count: failedAttempts,
            hops,
          },
        });
      }
    } finally {
      req.off('aborted', onClientAbort);
      res.off('close', onResClose);
      releaseReservation({ actualTokens: 0, actualCostUsd: 0, succeeded: false });
      activeConnections.delete(gatewayRequestId);
      broadcastDelta(finalLogEntry);
    }
  }

  function proxyCorsMiddleware(req: Request, res: Response, next: NextFunction): void {
    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const rawAppUrl = options.appUrl ?? process.env.APP_URL;
    const appUrlOrigin = rawAppUrl ? normalizeCorsOrigin(rawAppUrl) : null;
    const allowlist = [
      ...gatewayState.router.allowedCorsOrigins,
      `http://localhost:${actualMainPort}`,
      `http://127.0.0.1:${actualMainPort}`,
      ...(appUrlOrigin ? [appUrlOrigin] : []),
    ];
    const matchedOrigin = matchAllowedCorsOrigin(reqOrigin, allowlist);
    if (matchedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', matchedOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, x-api-key, Idempotency-Key, X-Request-Id, X-App-User-Id, anthropic-version',
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'X-LiteGate-Cache, X-LiteGate-Idempotent-Replay, X-LiteGate-Provider, X-LiteGate-Request-Id, X-Literoute-Request-Id, X-Literoute-Upstream-Request-Id, X-Request-Id',
      );
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  }

  function mountHealthRoutes(
    targetApp: express.Express,
    listenerRole: 'main' | 'external-proxy',
  ): void {
    targetApp.get('/api/health', (_req: Request, res: Response) => {
      res.status(isDraining ? 503 : 200).json({
        status: isDraining ? 'draining' : 'ok',
        service: 'literouter',
        version: '1.0.0',
        contractVersion: ECOSYSTEM_CONTRACT_VERSION,
        role: listenerRole,
        adminAuthRequired: requireAdminAuth,
        inferenceDisabledOnAdminPort: disableInferenceOnAdminPort,
        uptimeSec: Math.floor((Date.now() - startTime) / 1000),
      });
    });

    targetApp.get('/health/live', (_req: Request, res: Response) => {
      res.status(200).json({
        status: 'live',
        service: 'literoute-gateway',
        contractVersion: ECOSYSTEM_CONTRACT_VERSION,
        role: listenerRole,
        uptimeSec: Math.floor((Date.now() - startTime) / 1000),
      });
    });

    targetApp.get('/health/ready', (_req: Request, res: Response) => {
      let storeWritable = false;
      try {
        ensureDataDir();
        fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
        storeWritable = true;
      } catch {
        storeWritable = false;
      }
      const configLoaded =
        Array.isArray(gatewayState.providers) && Array.isArray(gatewayState.modelGroups);
      const notDraining = !isDraining;
      const ready = notDraining && storeWritable && configLoaded;

      res.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : isDraining ? 'draining' : 'not_ready',
        service: 'literoute-gateway',
        contractVersion: ECOSYSTEM_CONTRACT_VERSION,
        role: listenerRole,
        checks: {
          notDraining,
          storeWritable,
          configLoaded,
          proxyListening: listenerRole === 'external-proxy' ? true : proxyListenerStatus.listening,
        },
      });
    });

    targetApp.get('/health', (_req: Request, res: Response) => {
      res.status(isDraining ? 503 : 200).json({
        status: isDraining ? 'draining' : 'ok',
        service: 'literouter',
        version: '1.0.0',
        contractVersion: ECOSYSTEM_CONTRACT_VERSION,
        role: listenerRole,
        port: listenerRole === 'external-proxy' ? proxyListenerStatus.port : actualMainPort,
        proxyPort: proxyListenerStatus.enabled ? proxyListenerStatus.port : null,
        proxyListening: proxyListenerStatus.listening,
        uptimeSec: Math.floor((Date.now() - startTime) / 1000),
        activeConnections: activeConnections.size,
        enabledProviders: gatewayState.providers.filter((p) => p.enabled).length,
        cacheEntries: semanticCache.size,
      });
    });
  }

  function mountInferenceRoutes(
    targetApp: express.Express,
    listenerRole: 'main' | 'external-proxy',
  ): void {
    targetApp.use(['/v1', '/health', '/api/health'], proxyCorsMiddleware);
    mountHealthRoutes(targetApp, listenerRole);

    targetApp.get('/v1/models', (req: Request, res: Response) => {
      const callerReqId =
        typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
          ? req.headers['x-request-id'].trim().slice(0, 64)
          : `gw_${crypto.randomBytes(6).toString('hex')}`;
      res.setHeader('X-Request-Id', callerReqId);
      const authResult = authenticateInferenceKey(req);
      if (!authResult.ok) {
        res.status(authResult.status).json({
          error: {
            message: authResult.message,
            type: 'authentication_error',
            code: authResult.code,
            request_id: callerReqId,
          },
        });
        return;
      }
      const key = authResult.key;
      const isWildcard = key.allowedAliases.includes('*');
      const allowedSet = new Set(key.allowedAliases.map((a) => a.toLowerCase()));
      const visibleGroups = isWildcard
        ? gatewayState.modelGroups
        : gatewayState.modelGroups.filter((g) => allowedSet.has(g.alias.toLowerCase()));

      const created = Math.floor(startTime / 1000);
      res.json({
        object: 'list',
        data: visibleGroups.map((g) => ({
          id: g.alias,
          object: 'model',
          created,
          owned_by: 'literoute-gateway',
          privacy_class: g.privacyClass ?? 'standard',
          ...(g.maxContextTokens ? { max_context_tokens: g.maxContextTokens } : {}),
          ...(g.maxOutputTokens ? { max_output_tokens: g.maxOutputTokens } : {}),
          capabilities: {
            streaming: g.capabilities?.streaming ?? true,
            tools: g.capabilities?.tools ?? g.targets.some((t) => t.supportsTools === true),
            structured_output:
              g.capabilities?.structuredOutput ??
              g.targets.some((t) => t.supportsStructuredOutput === true),
          },
        })),
      });
    });

    targetApp.post('/v1/chat/completions', async (req: Request, res: Response) => {
      const body = req.body as {
        model?: string;
        messages?: Array<{ role?: string; content?: string | null | unknown[]; [key: string]: unknown }>;
        max_tokens?: number;
        max_completion_tokens?: number;
        temperature?: number;
        stream?: boolean;
        tools?: unknown[];
        tool_choice?: unknown;
        response_format?: unknown;
      };
      const requestedModel =
        typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'auto-smart';
      const rawMessages = Array.isArray(body.messages)
        ? body.messages.filter((m) => Boolean(m && typeof m.role === 'string'))
        : [];

      const messages: GatewayChatMessage[] = [];
      const normalizedRawMessages: Array<Record<string, unknown>> = [];
      for (const m of rawMessages) {
        if (typeof m.content === 'string') {
          messages.push({ role: m.role as string, content: m.content });
          normalizedRawMessages.push(m);
        } else if (m.content === null || m.content === undefined) {
          messages.push({ role: m.role as string, content: '' });
          normalizedRawMessages.push(m);
        } else if (Array.isArray(m.content)) {
          const textParts: string[] = [];
          for (const part of m.content) {
            if (
              part &&
              typeof part === 'object' &&
              (part as { type?: unknown }).type === 'text' &&
              typeof (part as { text?: unknown }).text === 'string'
            ) {
              textParts.push((part as { text: string }).text);
            } else {
              const badType =
                part && typeof part === 'object' && typeof (part as { type?: unknown }).type === 'string'
                  ? (part as { type: string }).type
                  : typeof part;
              const callerReqId =
                typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
                  ? req.headers['x-request-id'].trim().slice(0, 64)
                  : `gw_${crypto.randomBytes(6).toString('hex')}`;
              res.setHeader('X-Request-Id', callerReqId);
              res.status(400).json({
                error: {
                  message: `Multimodal content part type '${badType}' is not supported. Only text content parts are accepted.`,
                  type: 'invalid_request_error',
                  code: 'unsupported_content',
                  request_id: callerReqId,
                },
              });
              return;
            }
          }
          const joined = textParts.join('\n');
          messages.push({ role: m.role as string, content: joined });
          normalizedRawMessages.push({ ...m, content: joined });
        } else {
          const callerReqId =
            typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
              ? req.headers['x-request-id'].trim().slice(0, 64)
              : `gw_${crypto.randomBytes(6).toString('hex')}`;
          res.setHeader('X-Request-Id', callerReqId);
          res.status(400).json({
            error: {
              message: `Unsupported message content format (${typeof m.content}). Only string or text-only content arrays are accepted.`,
              type: 'invalid_request_error',
              code: 'unsupported_content',
              request_id: callerReqId,
            },
          });
          return;
        }
      }

      const effectiveReqMaxTokens =
        typeof body.max_completion_tokens === 'number'
          ? body.max_completion_tokens
          : body.max_tokens;

      await executeUnifiedCompletion({
        req,
        res,
        protocol: 'openai',
        requestedModel,
        messages,
        rawMessages: normalizedRawMessages,
        maxTokens: effectiveReqMaxTokens,
        temperature: body.temperature,
        stream: body.stream === true,
        tools: body.tools,
        toolChoice: body.tool_choice,
        responseFormat: body.response_format,
      });
    });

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
        stream: rawBody.stream === true,
      });
    });
  }

  function configureHttpTimeouts(server: http.Server): void {
    server.keepAliveTimeout = keepAliveTimeoutMs;
    server.headersTimeout = Math.max(headersTimeoutMs, keepAliveTimeoutMs + 1000);
    server.requestTimeout = requestTimeoutMs;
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

  async function reconcileProxyListener(): Promise<ProxyListenerStatus> {
    const { proxyPortEnabled, proxyPort, dockerGuiPort } = gatewayState.router;
    if (!proxyPortEnabled) {
      await stopProxyListener();
      proxyListenerStatus = {
        enabled: false,
        listening: false,
        host: proxyHost,
        port: proxyPort,
        mainPort: actualMainPort,
        error: null,
      };
      return proxyListenerStatus;
    }

    let bindPort = proxyPort;
    if (proxyPort !== 0) {
      const check = validateProxyPort(proxyPort, actualMainPort, dockerGuiPort);
      if (!check.valid || !check.port) {
        await stopProxyListener();
        proxyListenerStatus = {
          enabled: true,
          listening: false,
          host: proxyHost,
          port: proxyPort,
          mainPort: actualMainPort,
          error: check.reason ?? 'Invalid proxy port.',
        };
        return proxyListenerStatus;
      }
      bindPort = check.port;
    }

    if (proxyServer && proxyListenerStatus.listening && bindPort !== 0 && proxyListenerStatus.port === bindPort) {
      return proxyListenerStatus;
    }

    await stopProxyListener();

    const proxyApp = express();
    proxyApp.disable('x-powered-by');
    proxyApp.set('trust proxy', trustProxySetting);
    proxyApp.use(express.json({ limit: maxBodyBytes }));
    proxyApp.use(jsonBodyErrorHandler);
    mountInferenceRoutes(proxyApp, 'external-proxy');
    proxyApp.use((_req: Request, res: Response) => {
      res.status(404).json({
        error: {
          message: `Inference listener serves proxy endpoints only (/v1/chat/completions, /v1/messages, /v1/models, /health/live, /health/ready).`,
          type: 'invalid_request_error',
        },
      });
    });

    const server = http.createServer(proxyApp);
    configureHttpTimeouts(server);

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(bindPort, proxyHost, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const boundAddress = server.address();
      const boundPort =
        boundAddress && typeof boundAddress === 'object' ? boundAddress.port : bindPort;
      proxyServer = server;
      proxyListenerStatus = {
        enabled: true,
        listening: true,
        host: proxyHost,
        port: boundPort,
        mainPort: actualMainPort,
        error: null,
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : `Unable to bind port ${bindPort}`;
      proxyServer = null;
      proxyListenerStatus = {
        enabled: true,
        listening: false,
        host: proxyHost,
        port: bindPort,
        mainPort: actualMainPort,
        error: errMsg,
      };
      console.error(`Failed to open external proxy port ${bindPort}:`, errMsg);
    }

    return proxyListenerStatus;
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxySetting);
  app.use(express.json({ limit: maxBodyBytes }));
  app.use(jsonBodyErrorHandler);

  if (disableInferenceOnAdminPort) {
    mountHealthRoutes(app, 'main');
  } else {
    mountInferenceRoutes(app, 'main');
  }

  // Protect Prometheus metrics endpoint with admin auth when enabled
  app.get('/metrics', adminAuthMiddleware, (_req: Request, res: Response) => {
    const body = renderPrometheusMetrics({
      logs: gatewayState.logs,
      providers: gatewayState.providers,
      activeConnectionsCount: activeConnections.size,
      errorCodeCounts: earlyErrorCodeCounts,
    });
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.end(body);
  });

  // Protect ALL admin routes (/api/gateway/*) when requireAdminAuth or adminToken is configured
  app.use('/api/gateway', adminAuthMiddleware);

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

    const shouldLogDryPrompts = gatewayState.router.logRawPrompts === true;
    const capturedDryPrompt = shouldLogDryPrompts
      ? captureMessagesForLog(compressed.messages)
      : undefined;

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
        costStatus: 'estimated',
        usageSource: 'estimated',
        pricingVersion: PRICING_VERSION,
        savedUsd: 0,
        fallbackCount: 0,
        mode: 'dry-run',
        protocol,
        ...(capturedDryPrompt ? { promptMessages: capturedDryPrompt } : {}),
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

    await new Promise((resolve) => setTimeout(resolve, 60));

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
      const vaultCount = disableUiSecretVault ? 0 : secretVault.listMeta(candidate.provider.id).length;
      const credNote = !candidate.provider.requiresApiKey
        ? 'Keyless / No API key needed'
        : vaultCount > 0
          ? `Encrypted Vault (${vaultCount} key${vaultCount > 1 ? 's' : ''} rotating)`
          : isEnvConfigured(candidate.provider)
            ? `Server Env (${candidate.provider.envVarName})`
            : 'Dry-run verified (configure injected secret for live traffic)';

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
        costStatus: 'missing-usage',
        usageSource: 'estimated',
        pricingVersion: PRICING_VERSION,
        savedUsd: 0,
        fallbackCount: failedAttempts,
        mode: 'dry-run',
        protocol,
        detectedIntent,
        routingReason,
        ...(capturedDryPrompt ? { promptMessages: capturedDryPrompt } : {}),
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
    const dryNow = Date.now();
    syncVirtualKeyBudgetRollover(virtualKey, dryNow);
    virtualKey.totalRequests += 1;
    virtualKey.totalTokens += totalTokens;
    virtualKey.totalCostUsd = Number((virtualKey.totalCostUsd + costUsd).toFixed(6));
    virtualKey.dailyCostUsd = Number((virtualKey.dailyCostUsd + costUsd).toFixed(6));
    virtualKey.monthlyCostUsd = Number((virtualKey.monthlyCostUsd + costUsd).toFixed(6));
    virtualKey.estimatedSavedUsd = Number((virtualKey.estimatedSavedUsd + savedUsd).toFixed(6));
    virtualKey.lastUsedAt = dryNow;
    virtualKey.recentWindow.push({ timestamp: dryNow, tokens: totalTokens });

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
      costStatus: 'estimated',
      usageSource: 'estimated',
      pricingVersion: PRICING_VERSION,
      savedUsd,
      fallbackCount: failedAttempts,
      mode: 'dry-run',
      protocol,
      detectedIntent,
      routingReason,
      ...(capturedDryPrompt ? { promptMessages: capturedDryPrompt } : {}),
      ...(shouldLogDryPrompts
        ? {
            responsePreview: `[Dry-Run Simulation] Routed via ${winner.provider.name} (${winner.upstreamModel}, ${winner.provider.contextWindow} ctx) in ${totalLatency}ms using ${protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions'}.${routingReason ? ` ${routingReason}.` : ''}`,
          }
        : {}),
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

  app.get('/api/gateway/overview', (_req: Request, res: Response) => {
    res.json(buildOverviewResponse());
  });

  app.get('/api/gateway/observability', (_req: Request, res: Response) => {
    const now = Date.now();
    const metrics = computeObservabilityMetrics(gatewayState.logs, gatewayState.providers);
    const alerts = evaluateGatewayAlerts({
      logs: gatewayState.logs,
      keys: gatewayState.virtualKeys,
      providers: gatewayState.providers,
      securityEvents,
      now,
    });
    res.json({
      serverTime: now,
      pricingVersion: PRICING_VERSION,
      privacy: {
        logRawPrompts: gatewayState.router.logRawPrompts === true,
        enableSemanticCache: gatewayState.router.enableSemanticCache === true,
      },
      metrics,
      alerts,
      recentSecurityEvents: securityEvents.slice(0, 50),
      recentAuditEvents: auditEvents.slice(0, 50),
    });
  });

  app.get('/api/gateway/alerts', (_req: Request, res: Response) => {
    const now = Date.now();
    const alerts = evaluateGatewayAlerts({
      logs: gatewayState.logs,
      keys: gatewayState.virtualKeys,
      providers: gatewayState.providers,
      securityEvents,
      now,
    });
    res.json({
      serverTime: now,
      thresholds: DEFAULT_ALERT_THRESHOLDS,
      alerts,
    });
  });

  app.post('/api/gateway/alerts/test-webhook', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { webhookUrl?: string; format?: AlertWebhookFormat };
    const targetUrl =
      typeof body.webhookUrl === 'string' && body.webhookUrl.trim()
        ? body.webhookUrl.trim()
        : gatewayState.router.alertWebhookUrl?.trim() || '';
    const format: AlertWebhookFormat =
      body.format === 'slack' || body.format === 'discord' || body.format === 'generic'
        ? body.format
        : gatewayState.router.alertWebhookFormat || 'generic';
    if (!targetUrl) {
      res.status(400).json({ error: 'Configure alertWebhookUrl before sending a test webhook.' });
      return;
    }
    const result = await alertDispatcher.dispatch({
      webhookUrl: targetUrl,
      format,
      force: true,
      alerts: [
        {
          code: 'upstream_degradation',
          severity: 'warning',
          subject: 'webhook-test',
          message: 'Synthetic Literouter test alert verifying webhook connectivity and formatting.',
          timestamp: Date.now(),
          value: 1,
          threshold: 1,
        },
      ],
    });
    recordAuditEvent({
      action: 'alerts.test_webhook',
      detail: `Dispatched synthetic test alert (format=${format}, dispatched=${result.dispatched})`,
    });
    res.status(result.dispatched ? 200 : 502).json({ ok: result.dispatched, result });
  });

  app.get('/api/gateway/audit', (_req: Request, res: Response) => {
    res.json({
      serverTime: Date.now(),
      events: auditEvents.slice(0, 100),
    });
  });

  app.post('/api/gateway/logs/purge', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { mode?: 'redact-prompts' | 'delete-all' | 'older-than'; olderThanMs?: number };
    const mode = body.mode || 'redact-prompts';
    let affected = 0;

    if (mode === 'delete-all') {
      affected = gatewayState.logs.length;
      gatewayState.logs = [];
    } else if (mode === 'older-than' && typeof body.olderThanMs === 'number' && body.olderThanMs >= 0) {
      const cutoff = Date.now() - body.olderThanMs;
      const before = gatewayState.logs.length;
      gatewayState.logs = gatewayState.logs.filter((l) => l.timestamp >= cutoff);
      affected = before - gatewayState.logs.length;
    } else {
      for (const entry of gatewayState.logs) {
        if (entry.promptMessages !== undefined || entry.responsePreview !== undefined) {
          delete entry.promptMessages;
          delete entry.responsePreview;
          affected += 1;
        }
      }
    }

    sqliteStore.replaceLogs(gatewayState.logs);
    recordAuditEvent({
      action: 'logs.purge',
      detail: `Purged logs (mode=${mode}, affected=${affected})`,
    });
    persistGatewayState(gatewayState);
    broadcastState();
    res.json({ ok: true, mode, affected });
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

  app.post('/api/gateway/providers/:id/secrets', (req: Request, res: Response) => {
    if (disableUiSecretVault) {
      res.status(403).json({
        error:
          'UI Secret Vault is disabled in this environment (DISABLE_UI_SECRET_VAULT=true). Inject provider keys via environment variables or mounted secrets file.',
      });
      return;
    }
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
    if (disableUiSecretVault) {
      res.status(403).json({
        error: 'UI Secret Vault is disabled in this environment (DISABLE_UI_SECRET_VAULT=true).',
      });
      return;
    }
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
    if (body.baseUrl !== undefined) {
      res.status(403).json({ error: 'Upstream baseUrl is immutable at runtime.' });
      return;
    }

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

  app.post('/api/gateway/providers', async (req: Request, res: Response) => {
    if (lockUpstreamCatalog) {
      res.status(403).json({
        error:
          'Upstream provider catalog is locked (LOCK_UPSTREAM_CATALOG=true). Destinations must be defined in trusted gateway config.',
      });
      return;
    }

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
    const urlValidation = await validateProviderUrlWithDns(baseUrl, {
      lookup: options.dnsLookup,
    });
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
      const portCheck = validateProxyPort(body.proxyPort, actualMainPort, candidateGuiPort);
      if (!portCheck.valid || !portCheck.port) {
        res.status(400).json({ error: portCheck.reason ?? 'Invalid proxy port.' });
        return;
      }
      if (next.proxyPort !== portCheck.port) proxyConfigChanged = true;
      next.proxyPort = portCheck.port;
    }
    if (next.proxyPort !== 0 && isCommonPort(next.proxyPort)) {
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
    if (typeof body.logRawPrompts === 'boolean') {
      next.logRawPrompts = body.logRawPrompts;
    }
    if (typeof body.alertWebhookUrl === 'string') {
      const trimmedUrl = body.alertWebhookUrl.trim();
      if (!trimmedUrl) {
        next.alertWebhookUrl = '';
      } else {
        if (!allowFakeLocalhostProviders) {
          const check = await validateProviderUrlWithDns(trimmedUrl, {
            lookup: options.dnsLookup,
          });
          if (!check.valid) {
            res.status(400).json({ error: `Invalid alertWebhookUrl: ${check.reason}` });
            return;
          }
        } else {
          try {
            const parsed = new URL(trimmedUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              res.status(400).json({ error: 'alertWebhookUrl must use http:// or https://' });
              return;
            }
          } catch {
            res.status(400).json({ error: 'Invalid alertWebhookUrl.' });
            return;
          }
        }
        next.alertWebhookUrl = trimmedUrl;
      }
    }
    if (
      body.alertWebhookFormat === 'generic' ||
      body.alertWebhookFormat === 'slack' ||
      body.alertWebhookFormat === 'discord'
    ) {
      next.alertWebhookFormat = body.alertWebhookFormat;
    }

    gatewayState.router = next;
    recordAuditEvent({
      action: 'router.update',
      detail: `Updated router settings (strategy=${next.strategy}, cache=${next.enableSemanticCache}, logRawPrompts=${Boolean(next.logRawPrompts)})`,
    });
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
      appId?: string;
      environment?: 'staging' | 'production' | 'local';
      rpmLimit?: number;
      tpmLimit?: number;
      maxOutputTokens?: number;
      maxConcurrentRequests?: number;
      perUserRpmLimit?: number;
      allowUserAttribution?: boolean;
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

    const validEnvs = new Set(['staging', 'production', 'local']);
    const environment =
      typeof body.environment === 'string' && validEnvs.has(body.environment)
        ? body.environment
        : undefined;
    const appId =
      typeof body.appId === 'string' && body.appId.trim()
        ? body.appId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
        : undefined;
    const maxOutputTokens =
      typeof body.maxOutputTokens === 'number' && Number.isFinite(body.maxOutputTokens) && body.maxOutputTokens >= 16
        ? Math.round(body.maxOutputTokens)
        : undefined;
    const maxConcurrentRequests =
      typeof body.maxConcurrentRequests === 'number' &&
      Number.isFinite(body.maxConcurrentRequests) &&
      body.maxConcurrentRequests >= 1
        ? Math.round(body.maxConcurrentRequests)
        : undefined;
    const perUserRpmLimit =
      typeof body.perUserRpmLimit === 'number' &&
      Number.isFinite(body.perUserRpmLimit) &&
      body.perUserRpmLimit >= 1
        ? Math.round(body.perUserRpmLimit)
        : undefined;

    const rawToken = `lgw_${crypto.randomBytes(18).toString('hex')}`;
    const newKey: VirtualKeyRecord = {
      id: `vk-${crypto.randomBytes(4).toString('hex')}`,
      name,
      team: typeof body.team === 'string' && body.team.trim() ? body.team.trim() : 'General',
      ...(appId ? { appId } : {}),
      ...(environment ? { environment } : {}),
      role: 'inference',
      keyPrefix: maskVirtualKey(rawToken),
      keyHash: hashVirtualKey(rawToken),
      active: true,
      rpmLimit: Math.round(rpmLimit),
      tpmLimit: Math.round(tpmLimit),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(maxConcurrentRequests ? { maxConcurrentRequests } : {}),
      ...(perUserRpmLimit ? { perUserRpmLimit } : {}),
      allowUserAttribution: body.allowUserAttribution === true,
      expiresAt: null,
      rotatedFromKeyId: null,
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
    recordAuditEvent({
      action: 'key.create',
      targetId: newKey.id,
      detail: `Created virtual key '${newKey.name}' (app=${newKey.appId || 'unscoped'}, env=${newKey.environment || 'local'}, aliases=${newKey.allowedAliases.join(',')})`,
      extraSecrets: [rawToken],
    });
    persistGatewayState(gatewayState);
    broadcastState();

    res.status(201).json({
      createdToken: rawToken,
      keyId: newKey.id,
      overview: buildOverviewResponse(),
    });
  });

  app.post('/api/gateway/keys/:id/rotate', (req: Request, res: Response) => {
    const idx = gatewayState.virtualKeys.findIndex((k) => k.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Virtual key not found.' });
      return;
    }
    const oldKey = gatewayState.virtualKeys[idx];
    const body = req.body as { overlapSec?: number };
    const overlapSec =
      typeof body?.overlapSec === 'number' && Number.isFinite(body.overlapSec)
        ? Math.max(0, Math.min(86400, body.overlapSec))
        : 300;

    const now = Date.now();
    const rawToken = `lgw_${crypto.randomBytes(18).toString('hex')}`;
    const newKey: VirtualKeyRecord = {
      ...oldKey,
      id: `vk-${crypto.randomBytes(4).toString('hex')}`,
      keyPrefix: maskVirtualKey(rawToken),
      keyHash: hashVirtualKey(rawToken),
      demoToken: undefined,
      active: true,
      expiresAt: null,
      rotatedFromKeyId: oldKey.id,
      createdAt: now,
      lastUsedAt: null,
      recentWindow: [],
    };

    if (overlapSec <= 0) {
      oldKey.active = false;
      oldKey.expiresAt = now;
    } else {
      oldKey.expiresAt = now + Math.round(overlapSec * 1000);
    }

    gatewayState.virtualKeys.unshift(newKey);
    recordAuditEvent({
      action: 'key.rotate',
      targetId: newKey.id,
      detail: `Rotated key '${oldKey.id}' -> '${newKey.id}' (overlapSec=${overlapSec})`,
      extraSecrets: [rawToken],
    });
    persistGatewayState(gatewayState);
    broadcastState();

    res.status(201).json({
      createdToken: rawToken,
      keyId: newKey.id,
      oldKeyId: oldKey.id,
      overlapSec,
      oldKeyExpiresAt: oldKey.expiresAt,
      overview: buildOverviewResponse(),
    });
  });

  app.post('/api/gateway/keys/:id/revoke', (req: Request, res: Response) => {
    const idx = gatewayState.virtualKeys.findIndex((k) => k.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Virtual key not found.' });
      return;
    }
    const target = gatewayState.virtualKeys[idx];
    target.active = false;
    target.expiresAt = Date.now();
    recordAuditEvent({
      action: 'key.revoke',
      targetId: target.id,
      detail: `Revoked virtual key '${target.name}' (${target.id})`,
    });
    persistGatewayState(gatewayState);
    broadcastState();
    res.json({
      revokedKeyId: target.id,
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
    if (typeof body.maxOutputTokens === 'number' && body.maxOutputTokens >= 16) {
      current.maxOutputTokens = Math.round(body.maxOutputTokens);
    }
    if (typeof body.maxConcurrentRequests === 'number' && body.maxConcurrentRequests >= 1) {
      current.maxConcurrentRequests = Math.round(body.maxConcurrentRequests);
    }
    if (typeof body.perUserRpmLimit === 'number' && body.perUserRpmLimit >= 1) {
      current.perUserRpmLimit = Math.round(body.perUserRpmLimit);
    }
    if (typeof body.allowUserAttribution === 'boolean') {
      current.allowUserAttribution = body.allowUserAttribution;
    }
    if (Array.isArray(body.allowedAliases) && body.allowedAliases.length > 0) {
      current.allowedAliases = body.allowedAliases;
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

  app.get('/api/gateway/export/litellm.yaml', (_req: Request, res: Response) => {
    const yaml = generateLitellmYaml(
      gatewayState.providers,
      gatewayState.modelGroups,
      gatewayState.router,
    );
    res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
    res.send(yaml);
  });

  let viteServer: { close: () => Promise<void> } | null = null;
  if (mountFrontend) {
    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      viteServer = vite;
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(process.cwd(), 'dist');
      if (fs.existsSync(distDir)) {
        app.use(express.static(distDir));
        app.get('*', (_req: Request, res: Response) => {
          res.sendFile(path.resolve(distDir, 'index.html'));
        });
      }
    }
  } else {
    app.use((_req: Request, res: Response) => {
      res.status(404).json({
        error: {
          message: 'Route not found on gateway control plane.',
          type: 'invalid_request_error',
        },
      });
    });
  }

  mainServer = http.createServer(app);
  configureHttpTimeouts(mainServer);

  await new Promise<void>((resolve, reject) => {
    mainServer!.once('error', reject);
    mainServer!.listen(configuredPort, host, () => {
      mainServer!.off('error', reject);
      resolve();
    });
  });

  const mainAddr = mainServer.address();
  actualMainPort =
    mainAddr && typeof mainAddr === 'object' ? mainAddr.port : configuredPort;

  await reconcileProxyListener();

  function beginDrain(): void {
    isDraining = true;
  }

  async function close(): Promise<void> {
    beginDrain();
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore closed client
      }
    }
    sseClients.clear();

    // Wait briefly for in-flight requests to drain up to shutdownDrainMs
    const deadline = Date.now() + shutdownDrainMs;
    while (activeConnections.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    await stopProxyListener();

    if (mainServer) {
      const srv = mainServer;
      mainServer = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
      });
    }

    if (viteServer) {
      await viteServer.close();
      viteServer = null;
    }

    secretVault.flush();
    persistGatewayState(gatewayState);
    persistHotPathMetrics();
    sqliteStore.close();
  }

  function registerTestProvider(reg: TestProviderRegistration): void {
    if (!allowFakeLocalhostProviders) {
      throw new Error('registerTestProvider is only permitted when allowFakeLocalhostProviders=true');
    }
    testProviderIds.add(reg.id);
    const existingIdx = gatewayState.providers.findIndex((p) => p.id === reg.id);
    const provider: ProviderConfig = {
      id: reg.id,
      name: reg.name,
      protocol: 'openai-compatible',
      category: 'open-source-host',
      baseUrl: reg.baseUrl,
      envVarName: reg.envVarName,
      requiresApiKey: reg.requiresApiKey !== false,
      localNetworkOnly: true,
      docsUrl: reg.baseUrl,
      freeTierSummary: 'In-process fake provider for CI/unit tests',
      recommendedModels: [reg.defaultModel],
      defaultModel: reg.defaultModel,
      enabled: true,
      priority: reg.priority ?? 1,
      weight: 100,
      rpmLimit: 10000,
      rpdLimit: 100000,
      contextWindow: reg.contextWindow ?? '128k',
      inputCostPer1M: reg.inputCostPer1M ?? 0,
      outputCostPer1M: reg.outputCostPer1M ?? 0,
      commercialBaselinePer1M: 2.0,
      simulatedOutage: false,
      avgLatencyMs: 25,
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

    if (existingIdx >= 0) {
      gatewayState.providers[existingIdx] = provider;
    } else {
      gatewayState.providers.unshift(provider);
    }

    if (reg.alias) {
      const target = {
        providerId: reg.id,
        upstreamModel: reg.defaultModel,
        ...(typeof reg.supportsTools === 'boolean' ? { supportsTools: reg.supportsTools } : {}),
        ...(typeof reg.supportsStructuredOutput === 'boolean'
          ? { supportsStructuredOutput: reg.supportsStructuredOutput }
          : {}),
        ...(typeof reg.supportsStreaming === 'boolean'
          ? { supportsStreaming: reg.supportsStreaming }
          : {}),
      };
      const group = gatewayState.modelGroups.find((g) => g.alias === reg.alias);
      if (group) {
        group.targets = [target, ...group.targets.filter((t) => t.providerId !== reg.id)];
      } else {
        gatewayState.modelGroups.unshift({
          id: `grp-test-${reg.alias}`,
          alias: reg.alias,
          description: `Test alias ${reg.alias}`,
          targets: [target],
        });
      }
    }
  }

  return {
    mainPort: actualMainPort,
    proxyPort: proxyListenerStatus.listening ? proxyListenerStatus.port : null,
    beginDrain,
    close,
    getState: () => gatewayState,
    registerTestProvider,
  };
}
