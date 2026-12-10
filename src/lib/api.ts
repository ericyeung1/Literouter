import type {
  GatewayOverviewResponse,
  ModelAliasGroup,
  ProviderConfig,
  RequestLogEntry,
  RouterSettings,
  VirtualKeyRecord,
} from '../gateway/types';

export interface ExportArtifacts {
  litellmYaml: string;
  dockerfile: string;
  dockerCompose: string;
  envExample: string;
}

export interface CreateKeyPayload {
  name: string;
  team: string;
  rpmLimit: number;
  tpmLimit: number;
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

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string | { message?: string };
  };
  if (!res.ok) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || `Request failed with HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

export async function fetchOverview(): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/overview');
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function updateProvider(
  providerId: string,
  patch: Partial<ProviderConfig> & { resetCircuit?: boolean },
): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/providers/${encodeURIComponent(providerId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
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
    headers: { 'Content-Type': 'application/json' },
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
    { method: 'DELETE' },
  );
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function clearGatewayCache(): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/cache/clear', { method: 'POST' });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function createCustomProvider(
  payload: CreateProviderPayload,
): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function updateRouterSettings(
  settings: Partial<RouterSettings>,
): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/router', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function createModelGroup(
  payload: Omit<ModelAliasGroup, 'id'>,
): Promise<GatewayOverviewResponse> {
  const res = await fetch('/api/gateway/model-groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function deleteModelGroup(groupId: string): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/model-groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE',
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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow(res);
}

export async function updateVirtualKey(
  keyId: string,
  patch: Partial<VirtualKeyRecord> & { resetUsage?: boolean },
): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/keys/${encodeURIComponent(keyId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function deleteVirtualKey(keyId: string): Promise<GatewayOverviewResponse> {
  const res = await fetch(`/api/gateway/keys/${encodeURIComponent(keyId)}`, {
    method: 'DELETE',
  });
  return parseJsonOrThrow<GatewayOverviewResponse>(res);
}

export async function fetchExportArtifacts(): Promise<ExportArtifacts> {
  const res = await fetch('/api/gateway/export');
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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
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
