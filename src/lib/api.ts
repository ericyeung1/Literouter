import type {
  ActiveConnection,
  AuditEvent,
  GatewayAlert,
  GatewayOverviewResponse,
  ModelAliasGroup,
  ProviderConfig,
  RequestLogEntry,
  RouterSettings,
  TrafficBucket,
  VirtualKeyRecord,
} from '../gateway/types';
import type {
  AlertThresholds,
  AlertWebhookFormat,
  ObservabilityMetricsSummary,
  SecurityEvent,
  WebhookDispatchResult,
} from '../gateway/observability';

/**
 * In-memory-only admin bearer token storage.
 * Intentionally NEVER persisted to localStorage or sessionStorage.
 */
let inMemoryAdminToken: string | null = null;

export function setAdminToken(token: string | null): void {
  const trimmed = token?.trim() ?? '';
  inMemoryAdminToken = trimmed.length > 0 ? trimmed : null;
}

export function getAdminToken(): string | null {
  return inMemoryAdminToken;
}

export function clearAdminToken(): void {
  inMemoryAdminToken = null;
}

export class AdminAuthRequiredError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 401, code = 'admin_auth_required') {
    super(message);
    this.name = 'AdminAuthRequiredError';
    this.status = status;
    this.code = code;
  }
}

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (inMemoryAdminToken) {
    headers.Authorization = `Bearer ${inMemoryAdminToken}`;
  }
  return headers;
}

export interface GatewayHealthResponse {
  status: 'ok' | 'draining';
  service: string;
  version: string;
  contractVersion: string;
  role: 'main' | 'external-proxy';
  adminAuthRequired: boolean;
  inferenceDisabledOnAdminPort: boolean;
  uptimeSec: number;
}

export interface GatewayDeltaPayload {
  type: 'delta';
  serverTime: number;
  metrics: GatewayOverviewResponse['metrics'];
  activeConnections: ActiveConnection[];
  cacheEntryCount: number;
  trafficHistory: TrafficBucket[];
  latestLog?: RequestLogEntry;
}

export interface ExportArtifacts {
  litellmYaml: string;
  dockerfile: string;
  dockerCompose: string;
  envExample: string;
}

export interface CreateKeyPayload {
  name: string;
  team: string;
  appId?: string;
  environment?: 'staging' | 'production' | 'local';
  rpmLimit: number;
  tpmLimit: number;
  maxOutputTokens?: number;
  maxConcurrentRequests?: number;
  perUserRpmLimit?: number;
  allowUserAttribution?: boolean;
  dailyBudgetUsd: number;
  monthlyBudgetUsd: number;
  hardBudgetCap: boolean;
  allowedAliases: string[];
}

export interface CreateProviderPayload {
  name: string;
  baseUrl: string;
  envVarName: string;
  defaultModel: string;
  rpmLimit: number;
  freeTierSummary: string;
  requiresApiKey: boolean;
}

export interface ObservabilityResponse {
  serverTime: number;
  pricingVersion: string;
  privacy: {
    logRawPrompts: boolean;
    enableSemanticCache: boolean;
  };
  metrics: ObservabilityMetricsSummary;
  alerts: GatewayAlert[];
  recentSecurityEvents: SecurityEvent[];
  recentAuditEvents: AuditEvent[];
}

export interface AlertsResponse {
  serverTime: number;
  thresholds: AlertThresholds;
  alerts: GatewayAlert[];
}

export interface AuditResponse {
  serverTime: number;
  events: AuditEvent[];
}

export interface RotateKeyResponse {
  createdToken: string;
  keyId: string;
  oldKeyId: string;
  overlapSec: number;
  oldKeyExpiresAt: number | null;
  overview: GatewayOverviewResponse;
}

export interface RevokeKeyResponse {
  revokedKeyId: string;
  overview: GatewayOverviewResponse;
}

export interface PurgeLogsResponse {
  ok: boolean;
  mode: 'redact-prompts' | 'delete-all' | 'older-than';
  affected: number;
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string | { message?: string; code?: string };
  };
  if (!res.ok) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || `Request failed with HTTP ${res.status}`;
    const code =
      typeof data.error === 'object' && data.error?.code
        ? data.error.code
        : res.status === 401
          ? 'admin_auth_required'
          : 'request_failed';
    if (res.status === 401 || res.status === 403) {
      if (
        res.status === 401 ||
        code === 'admin_auth_required' ||
        code === 'invalid_admin_token' ||
        /admin/i.test(msg)
      ) {
        throw new AdminAuthRequiredError(msg, res.status, code);
      }
    }
    throw new Error(msg);
  }
  return data;
}

export async function fetchHealth(): Promise<GatewayHealthResponse> {
  const res = await fetch('/api/health');
  return parseJsonOrThrow<GatewayHealthResponse>(res);
}

export async function fetchOverview(): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/overview', {
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function fetchObservability(): Promise<ObservabilityResponse> {
  const res = await fetch('/api/gateway/observability', {
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<ObservabilityResponse>(res);
}

export async function fetchAlerts(): Promise<AlertsResponse> {
  const res = await fetch('/api/gateway/alerts', {
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<AlertsResponse>(res);
}

export async function fetchAuditEvents(): Promise<AuditResponse> {
  const res = await fetch('/api/gateway/audit', {
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<AuditResponse>(res);
}

export async function testAlertWebhook(payload?: {
  webhookUrl?: string;
  format?: AlertWebhookFormat;
}): Promise<{ ok: boolean; result: WebhookDispatchResult }> {
  const res = await fetch('/api/gateway/alerts/test-webhook', {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: WebhookDispatchResult;
    error?: string | { message?: string; code?: string };
  };
  if (res.status === 401) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || 'Admin authentication required.';
    throw new AdminAuthRequiredError(msg, 401);
  }
  if (!res.ok && !data.result) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || `Webhook test failed with HTTP ${res.status}`;
    throw new Error(msg);
  }
  return {
    ok: Boolean(data.ok),
    result: data.result ?? { dispatched: false, sentCount: 0, error: `HTTP ${res.status}` },
  };
}

export async function purgeGatewayLogs(
  mode: 'redact-prompts' | 'delete-all' | 'older-than',
  olderThanMs?: number,
): Promise<PurgeLogsResponse> {
  const res = await fetch('/api/gateway/logs/purge', {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(olderThanMs !== undefined ? { mode, olderThanMs } : { mode }),
  });
  return parseJsonOrThrow<PurgeLogsResponse>(res);
}

/**
 * Fetch-based SSE client for /api/gateway/stream that supports Authorization: Bearer headers
 * and handles both full GatewayOverviewResponse snapshots and compact `event: delta` updates.
 */
export function subscribeGatewayStream(handlers: {
  onSnapshot: (snapshot: GatewayOverviewResponse) => void;
  onDelta: (delta: GatewayDeltaPayload) => void;
  onAuthError?: (err: AdminAuthRequiredError) => void;
  onConnectionChange?: (connected: boolean) => void;
}): () => void {
  let closed = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const scheduleReconnect = () => {
    if (closed) return;
    const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt, 4)));
    attempt += 1;
    retryTimer = setTimeout(() => {
      void connect();
    }, delayMs);
  };

  const dispatchFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const payloadText = dataLines.join('\n');
    try {
      const parsed = JSON.parse(payloadText) as GatewayOverviewResponse | GatewayDeltaPayload;
      if (eventName === 'delta' || ('type' in parsed && parsed.type === 'delta')) {
        handlers.onDelta(parsed as GatewayDeltaPayload);
      } else {
        handlers.onSnapshot(parsed as GatewayOverviewResponse);
      }
    } catch {
      // Ignore malformed SSE frames
    }
  };

  const connect = async () => {
    if (closed) return;
    controller = new AbortController();
    try {
      const res = await fetch('/api/gateway/stream', {
        method: 'GET',
        headers: adminHeaders({ Accept: 'text/event-stream' }),
        cache: 'no-store',
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        handlers.onConnectionChange?.(false);
        handlers.onAuthError?.(
          new AdminAuthRequiredError('Admin token required to open live telemetry stream.', res.status),
        );
        return;
      }

      if (!res.ok || !res.body) {
        handlers.onConnectionChange?.(false);
        scheduleReconnect();
        return;
      }

      attempt = 0;
      handlers.onConnectionChange?.(true);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 2 * 1024 * 1024) {
          buffer = buffer.slice(-512 * 1024);
        }
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (frame.trim()) {
            dispatchFrame(frame);
          }
        }
      }

      if (!closed) {
        handlers.onConnectionChange?.(false);
        scheduleReconnect();
      }
    } catch (err: unknown) {
      if (closed || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      handlers.onConnectionChange?.(false);
      scheduleReconnect();
    }
  };

  void connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    controller?.abort();
  };
}

export async function updateProvider(
  providerId: string,
  patch: Partial<ProviderConfig> & { resetCircuit?: boolean },
): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/providers/${encodeURIComponent(providerId)}`, {
    method: 'PATCH',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(patch),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function addProviderSecret(
  providerId: string,
  payload: { label: string; secret: string },
): Promise<{ overview: GatewayOverviewResponse }> {
  const res = await fetch(`/api/gateway/providers/${encodeURIComponent(providerId)}/secrets`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ overview: GatewayOverviewResponse }>(res);
}

export async function removeProviderSecret(
  providerId: string,
  secretId: string,
): Promise<GatewayOverviewResponse> {
  const res = await fetch(
    `/api/gateway/providers/${encodeURIComponent(providerId)}/secrets/${encodeURIComponent(secretId)}`,
    { method: 'DELETE', headers: adminHeaders() },
  );
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function clearGatewayCache(): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/cache/clear', {
    method: 'POST',
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function createCustomProvider(
  payload: CreateProviderPayload,
): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/providers', {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function updateRouterSettings(
  settings: Partial<RouterSettings>,
): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/router', {
    method: 'PUT',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(settings),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function createModelGroup(
  payload: Omit<ModelAliasGroup, 'id'>,
): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/model-groups', {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function updateModelGroup(
  groupId: string,
  payload: Partial<ModelAliasGroup>,
): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/model-groups/${encodeURIComponent(groupId)}`, {
    method: 'PUT',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function deleteModelGroup(groupId: string): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/model-groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE',
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function createVirtualKey(payload: CreateKeyPayload): Promise<{
  createdToken: string;
  keyId: string;
  overview: GatewayOverviewResponse;
}> {
  const res = await fetch('/api/gateway/keys', {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow(res);
}

export async function rotateVirtualKey(
  keyId: string,
  overlapSec = 300,
): Promise<RotateKeyResponse> {
  const res = await fetch(`/api/gateway/keys/${encodeURIComponent(keyId)}/rotate`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ overlapSec }),
  });
  return parseJsonOrThrow<RotateKeyResponse>(res);
}

export async function revokeVirtualKey(keyId: string): Promise<RevokeKeyResponse> {
  const res = await fetch(`/api/gateway/keys/${encodeURIComponent(keyId)}/revoke`, {
    method: 'POST',
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<RevokeKeyResponse>(res);
}

export async function updateVirtualKey(
  keyId: string,
  patch: Partial<VirtualKeyRecord> & { resetUsage?: boolean },
): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/keys/${encodeURIComponent(keyId)}`, {
    method: 'PATCH',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(patch),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function deleteVirtualKey(keyId: string): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/keys/${encodeURIComponent(keyId)}`, {
    method: 'DELETE',
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function fetchExportArtifacts(): Promise<ExportArtifacts> {
  const res = await fetch('/api/gateway/export', {
    headers: adminHeaders(),
  });
  return parseJsonOrThrow<ExportArtifacts>(res);
}

export async function runDryRunTrace(payload: {
  virtualKeyId: string;
  modelAlias: string;
  prompt: string;
  protocol?: 'openai' | 'anthropic';
}): Promise<{ log: RequestLogEntry; overview?: GatewayOverviewResponse; error?: string }> {
  const res = await fetch('/api/gateway/dry-run', {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  if (res.status === 401 || res.status === 403) {
    throw new AdminAuthRequiredError('Admin authentication required.', res.status);
  }
  const data = (await res.json().catch(() => ({}))) as {
    log?: RequestLogEntry;
    overview?: GatewayOverviewResponse;
    error?: string;
  };
  if (!data.log) {
    throw new Error(data.error || `Dry-run failed with HTTP ${res.status}`);
  }
  return { log: data.log, overview: data.overview, error: data.error };
}

export interface LiveCompletionResult {
  ok: boolean;
  httpStatus: number;
  protocol: 'openai' | 'anthropic';
  promptSent: string;
  content?: string;
  errorMessage?: string;
  cacheHeader?: string | null;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  xLitegate?: {
    request_id?: string;
    requested_alias?: string;
    routed_provider?: string;
    key_source?: string;
    cache_hit?: boolean;
    fallback_count?: number;
    latency_ms?: number;
    tokens_saved_by_compression?: number;
    detected_intent?: string;
    routing_reason?: string;
    cost_usd?: number;
    saved_usd?: number;
    hops?: RequestLogEntry['hops'];
  };
}

export async function runLiveChatCompletion(payload: {
  bearerToken: string;
  model: string;
  prompt: string;
  protocol?: 'openai' | 'anthropic';
}): Promise<LiveCompletionResult> {
  const protocol = payload.protocol ?? 'openai';
  const endpoint = protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(protocol === 'anthropic'
        ? { 'x-api-key': payload.bearerToken }
        : { Authorization: `Bearer ${payload.bearerToken}` }),
    },
    body: JSON.stringify(
      protocol === 'anthropic'
        ? {
            model: payload.model,
            max_tokens: 512,
            messages: [{ role: 'user', content: payload.prompt }],
          }
        : {
            model: payload.model,
            messages: [{ role: 'user', content: payload.prompt }],
          },
    ),
  });

  const data = (await res.json().catch(() => ({}))) as {
    choices?: Array<{ message?: { content?: string } }>;
    content?: Array<{ type?: string; text?: string }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      input_tokens?: number;
      output_tokens?: number;
    };
    error?: { message?: string };
    x_litegate?: LiveCompletionResult['xLitegate'];
  };

  const textContent =
    protocol === 'anthropic'
      ? data.content?.map((c) => c.text ?? '').join('\n')
      : data.choices?.[0]?.message?.content;

  const promptTokens =
    protocol === 'anthropic'
      ? (data.usage?.input_tokens ?? 0)
      : (data.usage?.prompt_tokens ?? 0);
  const completionTokens =
    protocol === 'anthropic'
      ? (data.usage?.output_tokens ?? 0)
      : (data.usage?.completion_tokens ?? 0);
  const totalTokens = data.usage?.total_tokens ?? promptTokens + completionTokens;

  return {
    ok: res.ok,
    httpStatus: res.status,
    protocol,
    promptSent: payload.prompt,
    content: textContent,
    errorMessage: data.error?.message,
    cacheHeader: res.headers.get('X-LiteGate-Cache'),
    usage:
      totalTokens > 0 || promptTokens > 0 || completionTokens > 0
        ? { promptTokens, completionTokens, totalTokens }
        : undefined,
    xLitegate: data.x_litegate,
  };
}
