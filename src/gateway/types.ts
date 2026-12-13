export type ProviderProtocol = 'gemini-sdk' | 'openai-compatible';

export type ProviderCategory =
  | 'no-api-key'
  | 'lpu-wafer'
  | 'open-source-host'
  | 'aggregator'
  | 'cloud-free-tier';

export type RoutingStrategy =
  | 'smart-auto'
  | 'priority'
  | 'lowest-latency'
  | 'weighted'
  | 'least-used';

export type PromptIntent = 'fast-chat' | 'coding' | 'reasoning' | 'long-context';

export type PromptCompressionMode = 'off' | 'balanced' | 'aggressive';

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface VaultSecretMeta {
  id: string;
  label: string;
  hint: string; // Masked suffix e.g. "••••a9f2"
  createdAt: number;
  requestsServed: number;
  lastRateLimitedAt: number | null;
}

export interface ProviderConfig {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  category: ProviderCategory;
  baseUrl: string;
  envVarName: string;
  secondaryEnvVar?: string;
  /** True when the provider works anonymously or locally without needing an API key */
  requiresApiKey: boolean;
  /** True for local Docker sidecars (Ollama / LM Studio) that require ALLOW_LOCAL_PROVIDERS=true */
  localNetworkOnly?: boolean;
  docsUrl: string;
  freeTierSummary: string;
  recommendedModels: string[];
  defaultModel: string;
  enabled: boolean;
  priority: number; // 1 = highest priority
  weight: number; // 1..100 for weighted round-robin
  rpmLimit: number;
  rpdLimit: number;
  contextWindow: string;
  /** Actual cost per 1M tokens on free tier (usually 0) */
  inputCostPer1M: number;
  outputCostPer1M: number;
  /** Commercial equivalent rate per 1M tokens for savings tracking */
  commercialBaselinePer1M: number;
  /** Runtime / persisted operational fields */
  simulatedOutage: boolean;
  avgLatencyMs: number;
  consecutiveFailures: number;
  circuitState: CircuitState;
  circuitOpenedAt: number | null;
  requestsLastMinute: number;
  /** Rolling 60-second request timestamps for accurate 60s decay of requestsLastMinute */
  recentRequestTimestamps?: number[];
  totalRequests: number;
  totalErrors: number;
  totalTokens: number;
  lastError?: string | null;
  lastUsedAt?: number | null;
  /** Computed dynamically by server based on process.env and encrypted vault (never sends plaintext) */
  envConfigured?: boolean;
  vaultSecrets?: VaultSecretMeta[];
  credentialReady?: boolean;
}

export interface ModelGroupTarget {
  providerId: string;
  upstreamModel: string;
  supportsTools?: boolean;
  supportsStructuredOutput?: boolean;
  supportsStreaming?: boolean;
}

export interface AliasCapabilities {
  streaming: boolean;
  tools: boolean;
  structuredOutput: boolean;
}

export interface ModelAliasGroup {
  id: string;
  alias: string;
  description: string;
  privacyClass?: 'private-no-cache' | 'standard';
  strictTargets?: boolean;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  capabilities?: AliasCapabilities;
  targets: ModelGroupTarget[];
}

export interface RouterSettings {
  strategy: RoutingStrategy;
  timeoutMs: number;
  maxRetriesPerProvider: number;
  retryBackoffMs: number;
  circuitFailureThreshold: number;
  circuitCooldownSec: number;
  fallbackOn429: boolean;
  fallbackOn5xx: boolean;
  fallbackOnTimeout: boolean;
  fallbackOnAuthError: boolean;
  enableCostTracking: boolean;
  enableRateLimiting: boolean;
  /** OmniRoute-inspired performance & flexibility controls */
  enableSemanticCache: boolean;
  cacheTtlSec: number;
  maxCacheEntries: number;
  enableIdempotency: boolean;
  promptCompression: PromptCompressionMode;
  /** Smart context-aware routing controls */
  autoEscalateLargeContext: boolean;
  maxContextTokens: number;
  /** External platform API listener, Docker GUI port & strict CORS allowlist */
  proxyPortEnabled: boolean;
  proxyPort: number;
  dockerGuiPort: number;
  allowedCorsOrigins: string[];
  /** Privacy control: raw prompt/response bodies are NOT logged at rest by default */
  logRawPrompts?: boolean;
  /** Optional webhook URL for push operational/security alert delivery */
  alertWebhookUrl?: string;
  alertWebhookFormat?: 'generic' | 'slack' | 'discord';
}

export interface RateWindowSample {
  timestamp: number;
  tokens: number;
}

export interface VirtualKeyRecord {
  id: string;
  name: string;
  team: string;
  appId?: string;
  environment?: 'staging' | 'production' | 'local';
  role?: 'inference';
  keyPrefix: string;
  /** SHA-256 hash stored on server; omitted from client responses */
  keyHash?: string;
  /** Only populated for the built-in local dev sandbox key so playground works out of the box */
  demoToken?: string;
  active: boolean;
  rpmLimit: number;
  tpmLimit: number;
  maxOutputTokens?: number;
  maxConcurrentRequests?: number;
  perUserRpmLimit?: number;
  expiresAt?: number | null;
  rotatedFromKeyId?: string | null;
  allowUserAttribution?: boolean;
  dailyBudgetUsd: number;
  monthlyBudgetUsd: number;
  hardBudgetCap: boolean;
  allowedAliases: string[]; // ['*'] means all
  createdAt: number;
  lastUsedAt: number | null;
  totalRequests: number;
  totalTokens: number;
  totalCostUsd: number;
  dailyCostUsd: number;
  monthlyCostUsd: number;
  /** UTC day key (YYYY-MM-DD) for automatic daily spend rollover */
  dailyCostDayKey?: string;
  /** UTC month key (YYYY-MM) for automatic monthly spend rollover */
  monthlyCostMonthKey?: string;
  estimatedSavedUsd: number;
  recentWindow: RateWindowSample[];
}

export interface FallbackHopTrace {
  providerId: string;
  providerName: string;
  upstreamModel: string;
  outcome: 'success' | 'failed' | 'skipped' | 'cache-hit';
  statusCode?: number;
  latencyMs: number;
  reason?: string;
}

export interface CapturedMessage {
  role: string;
  content: string;
}

export type CostStatus = 'provider-confirmed' | 'estimated' | 'missing-usage';

export type UsageSource = 'provider-reported' | 'estimated';

export interface RequestLogEntry {
  id: string;
  /** Caller-supplied correlation ID (X-Request-Id), if provided */
  appRequestId?: string;
  /** Gateway-generated unique request correlation ID */
  gatewayRequestId?: string;
  /** Upstream provider request ID returned in provider headers/body */
  upstreamRequestId?: string;
  timestamp: number;
  virtualKeyId: string;
  virtualKeyName: string;
  appId?: string;
  attributedUser?: string;
  requestedAlias: string;
  routedProviderId: string | null;
  routedProviderName: string;
  upstreamModel: string;
  status:
    | 'success'
    | 'fallback-success'
    | 'cache-hit'
    | 'rate-limited'
    | 'budget-exceeded'
    | 'cancelled'
    | 'failed';
  httpStatus: number;
  latencyMs: number;
  ttftMs?: number;
  promptTokens: number;
  completionTokens: number;
  tokensSavedByCompression?: number;
  tokensPerSecond?: number;
  costUsd: number;
  costStatus?: CostStatus;
  usageSource?: UsageSource;
  pricingVersion?: string;
  savedUsd: number;
  fallbackCount: number;
  mode: 'live' | 'dry-run';
  protocol?: 'openai' | 'anthropic';
  temperature?: number;
  maxTokens?: number;
  promptMessages?: CapturedMessage[];
  responsePreview?: string;
  detectedIntent?: PromptIntent;
  routingReason?: string;
  cancelled?: boolean;
  residualBillingPossible?: boolean;
  hops: FallbackHopTrace[];
  errorCode?: string;
  errorMessage?: string;
}

export type GatewayAlertCode =
  | 'error_rate_high'
  | 'budget_near_limit'
  | 'budget_exceeded'
  | 'key_misuse'
  | 'quota_exhaustion'
  | 'upstream_degradation'
  | 'storage_failure';

export interface GatewayAlert {
  code: GatewayAlertCode;
  severity: 'warning' | 'critical';
  message: string;
  timestamp: number;
  subject?: string;
  value?: number;
  threshold?: number;
}

export interface AuditEvent {
  id: string;
  timestamp: number;
  actor: string;
  action: string;
  targetId?: string;
  detail: string;
}

export interface ActiveConnection {
  id: string;
  startedAt: number;
  virtualKeyName: string;
  requestedAlias: string;
  currentProvider: string;
  mode: 'live' | 'dry-run';
}

export interface TrafficBucket {
  label: string;
  requests: number;
  fallbacks: number;
  errors: number;
  avgLatencyMs: number;
}

export interface GatewayState {
  providers: ProviderConfig[];
  modelGroups: ModelAliasGroup[];
  router: RouterSettings;
  virtualKeys: VirtualKeyRecord[];
  logs: RequestLogEntry[];
  trafficHistory: TrafficBucket[];
  totalCacheHits: number;
  totalTokensCompressed: number;
}

export interface ProxyListenerStatus {
  enabled: boolean;
  listening: boolean;
  host: string;
  port: number;
  mainPort: number;
  error: string | null;
}

export interface GatewayOverviewResponse {
  state: GatewayState;
  activeConnections: ActiveConnection[];
  serverTime: number;
  cacheEntryCount: number;
  proxyListener: ProxyListenerStatus;
  metrics: {
    activeConnectionCount: number;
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
    totalSpendUsd: number;
    totalSavedUsd: number;
    healthyProviders: number;
    enabledProviders: number;
    configuredProviders: number;
    cacheHits: number;
    cacheHitRatePct: number;
    tokensCompressed: number;
    keylessProviders: number;
  };
}
