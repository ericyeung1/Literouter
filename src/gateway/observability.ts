import { validateProviderUrlWithDns, type DnsLookupFn } from './engine.ts';
import type {
  CostStatus,
  GatewayAlert,
  ProviderConfig,
  RequestLogEntry,
  UsageSource,
  VirtualKeyRecord,
} from './types.ts';

export const PRICING_VERSION = '2026-12-v1';

export type SecurityEventType =
  | 'auth_failed'
  | 'alias_forbidden'
  | 'forged_identity_header'
  | 'forbidden_upstream_override'
  | 'quota_rejected'
  | 'storage_failure';

export interface SecurityEvent {
  id: string;
  timestamp: number;
  type: SecurityEventType;
  keyId?: string;
  appId?: string;
  requestId?: string;
  detail: string;
}

export interface AlertThresholds {
  minRequestsForErrorRate: number;
  errorRateWarningPct: number;
  errorRateCriticalPct: number;
  budgetWarningPct: number;
  keyMisuseThresholdCount: number;
  quotaFailureThresholdCount: number;
  windowMs: number;
}

export const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = {
  minRequestsForErrorRate: 3,
  errorRateWarningPct: 5,
  errorRateCriticalPct: 15,
  budgetWarningPct: 80,
  keyMisuseThresholdCount: 3,
  quotaFailureThresholdCount: 5,
  windowMs: 15 * 60_000,
};

export interface ClassifiedRequestCost {
  costUsd: number;
  savedUsd: number;
  costStatus: CostStatus;
  usageSource: UsageSource;
  pricingVersion: string;
}

/**
 * Computes request spend and explicitly classifies whether cost is provider-confirmed,
 * estimated from provider-reported token usage using the pinned pricing version,
 * or derived when provider usage was missing.
 */
export function classifyRequestCost(params: {
  promptTokens: number;
  completionTokens: number;
  provider: ProviderConfig;
  usageReportedByProvider: boolean;
  providerReportedCostUsd?: number;
}): ClassifiedRequestCost {
  const {
    promptTokens,
    completionTokens,
    provider,
    usageReportedByProvider,
    providerReportedCostUsd,
  } = params;

  const usageSource: UsageSource = usageReportedByProvider ? 'provider-reported' : 'estimated';
  const hasConfirmedCost =
    typeof providerReportedCostUsd === 'number' &&
    Number.isFinite(providerReportedCostUsd) &&
    providerReportedCostUsd >= 0;

  let costUsd: number;
  let costStatus: CostStatus;

  if (hasConfirmedCost) {
    costUsd = Number(providerReportedCostUsd.toFixed(6));
    costStatus = 'provider-confirmed';
  } else {
    const inputCost = (promptTokens / 1_000_000) * provider.inputCostPer1M;
    const outputCost = (completionTokens / 1_000_000) * provider.outputCostPer1M;
    costUsd = Number((inputCost + outputCost).toFixed(6));
    costStatus = usageReportedByProvider ? 'estimated' : 'missing-usage';
  }

  const commercialEquivalent =
    ((promptTokens + completionTokens) / 1_000_000) * provider.commercialBaselinePer1M;
  const savedUsd = Number(Math.max(0, commercialEquivalent - costUsd).toFixed(6));

  return {
    costUsd,
    savedUsd,
    costStatus,
    usageSource,
    pricingVersion: PRICING_VERSION,
  };
}

export interface AppObservabilitySummary {
  requests: number;
  errors: number;
  cancelled: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  confirmedSpendUsd: number;
  estimatedSpendUsd: number;
}

export interface ObservabilityMetricsSummary {
  totalRequests: number;
  errorRequests: number;
  errorRatePct: number;
  cancelledRequests: number;
  cancellationRatePct: number;
  residualBillingPossibleCount: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  avgTtftMs: number;
  p50TtftMs: number;
  p95TtftMs: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  confirmedSpendUsd: number;
  estimatedSpendUsd: number;
  missingUsageCount: number;
  byApp: Record<string, AppObservabilitySummary>;
  byAlias: Record<string, AppObservabilitySummary>;
  byUser: Record<string, AppObservabilitySummary>;
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return Math.round(sortedAsc[idx]);
}

export function computeObservabilityMetrics(
  logs: RequestLogEntry[],
  _providers: ProviderConfig[] = [],
): ObservabilityMetricsSummary {
  const totalRequests = logs.length;
  let errorRequests = 0;
  let cancelledRequests = 0;
  let residualBillingPossibleCount = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let confirmedSpendUsd = 0;
  let estimatedSpendUsd = 0;
  let missingUsageCount = 0;

  const latencies: number[] = [];
  const ttfts: number[] = [];
  const byApp: Record<string, AppObservabilitySummary> = {};
  const byAlias: Record<string, AppObservabilitySummary> = {};
  const byUser: Record<string, AppObservabilitySummary> = {};

  const addToRollup = (
    map: Record<string, AppObservabilitySummary>,
    key: string,
    isError: boolean,
    isCancelled: boolean,
    pTok: number,
    cTok: number,
    cost: number,
    costStatus: CostStatus | undefined,
  ) => {
    if (!map[key]) {
      map[key] = {
        requests: 0,
        errors: 0,
        cancelled: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        confirmedSpendUsd: 0,
        estimatedSpendUsd: 0,
      };
    }
    const bucket = map[key];
    bucket.requests += 1;
    if (isError) bucket.errors += 1;
    if (isCancelled) bucket.cancelled += 1;
    bucket.promptTokens += pTok;
    bucket.completionTokens += cTok;
    bucket.totalTokens += pTok + cTok;
    if (costStatus === 'provider-confirmed') {
      bucket.confirmedSpendUsd = Number((bucket.confirmedSpendUsd + cost).toFixed(6));
    } else {
      bucket.estimatedSpendUsd = Number((bucket.estimatedSpendUsd + cost).toFixed(6));
    }
  };

  for (const log of logs) {
    const isError = log.status === 'failed' || log.httpStatus >= 500;
    const isCancelled = log.status === 'cancelled' || log.cancelled === true;

    if (isError) errorRequests += 1;
    if (isCancelled) cancelledRequests += 1;
    if (log.residualBillingPossible) residualBillingPossibleCount += 1;

    if (Number.isFinite(log.latencyMs) && log.latencyMs > 0) {
      latencies.push(log.latencyMs);
    }
    if (typeof log.ttftMs === 'number' && Number.isFinite(log.ttftMs) && log.ttftMs > 0) {
      ttfts.push(log.ttftMs);
    }

    const pTok = log.promptTokens || 0;
    const cTok = log.completionTokens || 0;
    totalPromptTokens += pTok;
    totalCompletionTokens += cTok;

    const cost = log.costUsd || 0;
    if (log.costStatus === 'provider-confirmed') {
      confirmedSpendUsd += cost;
    } else if (log.costStatus === 'missing-usage') {
      missingUsageCount += 1;
      estimatedSpendUsd += cost;
    } else {
      estimatedSpendUsd += cost;
    }

    const appKey = log.appId || 'unscoped';
    const aliasKey = log.requestedAlias || 'unknown';
    const userKey = log.attributedUser || 'anonymous';
    addToRollup(byApp, appKey, isError, isCancelled, pTok, cTok, cost, log.costStatus);
    addToRollup(byAlias, aliasKey, isError, isCancelled, pTok, cTok, cost, log.costStatus);
    addToRollup(byUser, userKey, isError, isCancelled, pTok, cTok, cost, log.costStatus);
  }

  latencies.sort((a, b) => a - b);
  ttfts.sort((a, b) => a - b);

  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length)
      : 0;
  const avgTtftMs =
    ttfts.length > 0 ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : 0;

  return {
    totalRequests,
    errorRequests,
    errorRatePct:
      totalRequests > 0 ? Number(((errorRequests / totalRequests) * 100).toFixed(1)) : 0,
    cancelledRequests,
    cancellationRatePct:
      totalRequests > 0 ? Number(((cancelledRequests / totalRequests) * 100).toFixed(1)) : 0,
    residualBillingPossibleCount,
    avgLatencyMs,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    p99LatencyMs: percentile(latencies, 99),
    avgTtftMs,
    p50TtftMs: percentile(ttfts, 50),
    p95TtftMs: percentile(ttfts, 95),
    totalPromptTokens,
    totalCompletionTokens,
    totalTokens: totalPromptTokens + totalCompletionTokens,
    confirmedSpendUsd: Number(confirmedSpendUsd.toFixed(6)),
    estimatedSpendUsd: Number(estimatedSpendUsd.toFixed(6)),
    missingUsageCount,
    byApp,
    byAlias,
    byUser,
  };
}

/**
 * Evaluates active operational and security alerts for error rate, budget utilization,
 * key misuse, quota exhaustion, upstream degradation, and storage failures.
 */
export function evaluateGatewayAlerts(params: {
  logs: RequestLogEntry[];
  keys: VirtualKeyRecord[];
  providers: ProviderConfig[];
  securityEvents: SecurityEvent[];
  now?: number;
  thresholds?: Partial<AlertThresholds>;
}): GatewayAlert[] {
  const now = params.now ?? Date.now();
  const t: AlertThresholds = { ...DEFAULT_ALERT_THRESHOLDS, ...(params.thresholds ?? {}) };
  const cutoff = now - t.windowMs;
  const alerts: GatewayAlert[] = [];

  // 1. Sustained error/timeout rate alert
  const recentLogs = params.logs.filter((l) => l.timestamp >= cutoff && l.mode === 'live');
  if (recentLogs.length >= t.minRequestsForErrorRate) {
    const failedCount = recentLogs.filter(
      (l) => l.status === 'failed' || l.httpStatus >= 500 || l.httpStatus === 504,
    ).length;
    const errorRatePct = Number(((failedCount / recentLogs.length) * 100).toFixed(1));
    if (errorRatePct >= t.errorRateCriticalPct) {
      alerts.push({
        code: 'error_rate_high',
        severity: 'critical',
        message: `Sustained gateway error/timeout rate at ${errorRatePct}% (${failedCount}/${recentLogs.length} live requests in window).`,
        timestamp: now,
        value: errorRatePct,
        threshold: t.errorRateCriticalPct,
      });
    } else if (errorRatePct >= t.errorRateWarningPct) {
      alerts.push({
        code: 'error_rate_high',
        severity: 'warning',
        message: `Elevated gateway error/timeout rate at ${errorRatePct}% (${failedCount}/${recentLogs.length} live requests in window).`,
        timestamp: now,
        value: errorRatePct,
        threshold: t.errorRateWarningPct,
      });
    }
  }

  // 2. Budget near limit & budget exceeded alerts per key
  for (const key of params.keys) {
    if (!key.active) continue;
    if (key.dailyBudgetUsd > 0) {
      const pct = Number(((key.dailyCostUsd / key.dailyBudgetUsd) * 100).toFixed(1));
      if (pct >= 100) {
        alerts.push({
          code: 'budget_exceeded',
          severity: 'critical',
          subject: key.id,
          message: `Key '${key.name}' reached ${pct}% of daily budget ($${key.dailyCostUsd.toFixed(4)} / $${key.dailyBudgetUsd.toFixed(2)}).`,
          timestamp: now,
          value: pct,
          threshold: 100,
        });
      } else if (pct >= t.budgetWarningPct) {
        alerts.push({
          code: 'budget_near_limit',
          severity: 'warning',
          subject: key.id,
          message: `Key '${key.name}' at ${pct}% of daily budget ($${key.dailyCostUsd.toFixed(4)} / $${key.dailyBudgetUsd.toFixed(2)}).`,
          timestamp: now,
          value: pct,
          threshold: t.budgetWarningPct,
        });
      }
    }
    if (key.monthlyBudgetUsd > 0) {
      const mPct = Number(((key.monthlyCostUsd / key.monthlyBudgetUsd) * 100).toFixed(1));
      if (mPct >= 100) {
        alerts.push({
          code: 'budget_exceeded',
          severity: 'critical',
          subject: key.id,
          message: `Key '${key.name}' reached ${mPct}% of monthly budget ($${key.monthlyCostUsd.toFixed(4)} / $${key.monthlyBudgetUsd.toFixed(2)}).`,
          timestamp: now,
          value: mPct,
          threshold: 100,
        });
      } else if (mPct >= t.budgetWarningPct) {
        alerts.push({
          code: 'budget_near_limit',
          severity: 'warning',
          subject: key.id,
          message: `Key '${key.name}' at ${mPct}% of monthly budget ($${key.monthlyCostUsd.toFixed(4)} / $${key.monthlyBudgetUsd.toFixed(2)}).`,
          timestamp: now,
          value: mPct,
          threshold: t.budgetWarningPct,
        });
      }
    }
  }

  // 3. Key misuse alerts (auth failures, forbidden aliases, forged identity headers, upstream overrides)
  const recentSec = params.securityEvents.filter((e) => e.timestamp >= cutoff);
  const misuseEvents = recentSec.filter(
    (e) =>
      e.type === 'auth_failed' ||
      e.type === 'alias_forbidden' ||
      e.type === 'forged_identity_header' ||
      e.type === 'forbidden_upstream_override',
  );
  if (misuseEvents.length >= t.keyMisuseThresholdCount) {
    alerts.push({
      code: 'key_misuse',
      severity: misuseEvents.length >= t.keyMisuseThresholdCount * 2 ? 'critical' : 'warning',
      message: `Detected ${misuseEvents.length} key misuse / auth / policy violation events in rolling window.`,
      timestamp: now,
      value: misuseEvents.length,
      threshold: t.keyMisuseThresholdCount,
    });
  }

  // 4. Quota exhaustion alerts
  const quotaEvents = recentSec.filter((e) => e.type === 'quota_rejected');
  if (quotaEvents.length >= t.quotaFailureThresholdCount) {
    alerts.push({
      code: 'quota_exhaustion',
      severity: 'warning',
      message: `Detected ${quotaEvents.length} quota/concurrency rejections in rolling window.`,
      timestamp: now,
      value: quotaEvents.length,
      threshold: t.quotaFailureThresholdCount,
    });
  }

  // 5. Upstream degradation alerts (open circuit breaker)
  for (const p of params.providers) {
    if (p.enabled && p.circuitState === 'open') {
      alerts.push({
        code: 'upstream_degradation',
        severity: 'warning',
        subject: p.id,
        message: `Provider '${p.name}' circuit breaker is OPEN after ${p.consecutiveFailures} consecutive failures.`,
        timestamp: now,
        value: p.consecutiveFailures,
      });
    }
  }

  // 6. Storage / persistence failure alerts
  const storageFailures = recentSec.filter((e) => e.type === 'storage_failure');
  if (storageFailures.length > 0) {
    alerts.push({
      code: 'storage_failure',
      severity: 'critical',
      message: `Detected ${storageFailures.length} state persistence failure(s) in rolling window.`,
      timestamp: now,
      value: storageFailures.length,
      threshold: 1,
    });
  }

  return alerts;
}

function escapePromLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

const DURATION_BUCKETS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];
const TTFT_BUCKETS_MS = [50, 100, 250, 500, 1000, 2500, 5000];

/**
 * Renders Literouter operational telemetry in Prometheus text exposition format (v0.0.4).
 */
export function renderPrometheusMetrics(params: {
  logs: RequestLogEntry[];
  providers: ProviderConfig[];
  activeConnectionsCount: number;
  errorCodeCounts?: Map<string, number>;
}): string {
  const lines: string[] = [];

  // 1. Request counts
  lines.push('# HELP literouter_requests_total Total requests handled by Literouter.');
  lines.push('# TYPE literouter_requests_total counter');
  const reqCounts = new Map<string, number>();
  const errCounts = new Map<string, number>();
  const tokenCounts = new Map<string, number>();
  const spendCounts = new Map<string, number>();

  let durationSum = 0;
  let durationCount = 0;
  const durationBuckets = DURATION_BUCKETS_MS.map(() => 0);

  let ttftSum = 0;
  let ttftCount = 0;
  const ttftBuckets = TTFT_BUCKETS_MS.map(() => 0);

  for (const log of params.logs) {
    const alias = escapePromLabel(log.requestedAlias || 'unknown');
    const status = escapePromLabel(log.status);
    const httpStatus = String(log.httpStatus || 0);
    const app = escapePromLabel(log.appId || 'unscoped');

    const reqKey = `alias="${alias}",status="${status}",http_status="${httpStatus}",app="${app}"`;
    reqCounts.set(reqKey, (reqCounts.get(reqKey) ?? 0) + 1);

    if (log.httpStatus >= 400 || log.status === 'failed' || log.status === 'rate-limited' || log.status === 'budget-exceeded') {
      const code = escapePromLabel(
        log.errorCode ||
          (log.httpStatus === 402
            ? 'budget_exceeded'
            : log.httpStatus === 429
              ? 'rate_limit_error'
              : log.httpStatus === 504
                ? 'upstream_timeout'
                : log.httpStatus === 502
                  ? 'upstream_stream_error'
                  : log.httpStatus === 499
                    ? 'client_cancelled'
                    : 'upstream_exhausted'),
      );
      const errKey = `error_code="${code}",http_status="${httpStatus}",alias="${alias}",app="${app}"`;
      errCounts.set(errKey, (errCounts.get(errKey) ?? 0) + 1);
    }

    if (Number.isFinite(log.latencyMs) && log.latencyMs >= 0) {
      durationSum += log.latencyMs;
      durationCount += 1;
      for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
        if (log.latencyMs <= DURATION_BUCKETS_MS[i]) {
          durationBuckets[i] += 1;
        }
      }
    }

    if (typeof log.ttftMs === 'number' && Number.isFinite(log.ttftMs) && log.ttftMs >= 0) {
      ttftSum += log.ttftMs;
      ttftCount += 1;
      for (let i = 0; i < TTFT_BUCKETS_MS.length; i += 1) {
        if (log.ttftMs <= TTFT_BUCKETS_MS[i]) {
          ttftBuckets[i] += 1;
        }
      }
    }

    if (log.promptTokens > 0) {
      const pKey = `type="prompt",alias="${alias}",app="${app}"`;
      tokenCounts.set(pKey, (tokenCounts.get(pKey) ?? 0) + log.promptTokens);
    }
    if (log.completionTokens > 0) {
      const cKey = `type="completion",alias="${alias}",app="${app}"`;
      tokenCounts.set(cKey, (tokenCounts.get(cKey) ?? 0) + log.completionTokens);
    }

    const costStatus = escapePromLabel(log.costStatus || 'estimated');
    const sKey = `cost_status="${costStatus}",alias="${alias}",app="${app}"`;
    spendCounts.set(sKey, (spendCounts.get(sKey) ?? 0) + (log.costUsd || 0));
  }

  for (const [labels, count] of reqCounts.entries()) {
    lines.push(`literouter_requests_total{${labels}} ${count}`);
  }

  // 2. Errors by code (include early validation/auth rejections tracked in errorCodeCounts)
  lines.push('# HELP literouter_errors_total Total error responses by contract error code.');
  lines.push('# TYPE literouter_errors_total counter');
  if (params.errorCodeCounts) {
    for (const [k, count] of params.errorCodeCounts.entries()) {
      errCounts.set(k, (errCounts.get(k) ?? 0) + count);
    }
  }
  for (const [labels, count] of errCounts.entries()) {
    lines.push(`literouter_errors_total{${labels}} ${count}`);
  }

  // 3. Request latency histogram (ms)
  lines.push('# HELP literouter_request_duration_ms End-to-end request duration in milliseconds.');
  lines.push('# TYPE literouter_request_duration_ms histogram');
  for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
    lines.push(
      `literouter_request_duration_ms_bucket{le="${DURATION_BUCKETS_MS[i]}"} ${durationBuckets[i]}`,
    );
  }
  lines.push(`literouter_request_duration_ms_bucket{le="+Inf"} ${durationCount}`);
  lines.push(`literouter_request_duration_ms_sum ${durationSum}`);
  lines.push(`literouter_request_duration_ms_count ${durationCount}`);

  // 4. TTFT histogram (ms)
  lines.push('# HELP literouter_ttft_ms Time-to-first-token for streaming requests in milliseconds.');
  lines.push('# TYPE literouter_ttft_ms histogram');
  for (let i = 0; i < TTFT_BUCKETS_MS.length; i += 1) {
    lines.push(`literouter_ttft_ms_bucket{le="${TTFT_BUCKETS_MS[i]}"} ${ttftBuckets[i]}`);
  }
  lines.push(`literouter_ttft_ms_bucket{le="+Inf"} ${ttftCount}`);
  lines.push(`literouter_ttft_ms_sum ${ttftSum}`);
  lines.push(`literouter_ttft_ms_count ${ttftCount}`);

  // 5. Tokens
  lines.push('# HELP literouter_tokens_total Total tokens processed by alias and app.');
  lines.push('# TYPE literouter_tokens_total counter');
  for (const [labels, count] of tokenCounts.entries()) {
    lines.push(`literouter_tokens_total{${labels}} ${count}`);
  }

  // 6. Spend USD
  lines.push('# HELP literouter_spend_usd_total Total spend in USD classified by cost_status.');
  lines.push('# TYPE literouter_spend_usd_total counter');
  for (const [labels, usd] of spendCounts.entries()) {
    lines.push(`literouter_spend_usd_total{${labels}} ${Number(usd.toFixed(6))}`);
  }

  // 7. Gauges
  lines.push('# HELP literouter_active_connections Currently active in-flight inference requests.');
  lines.push('# TYPE literouter_active_connections gauge');
  lines.push(`literouter_active_connections ${params.activeConnectionsCount}`);

  lines.push('# HELP literouter_provider_circuit_open Provider circuit breaker status (1=open, 0=closed/half-open).');
  lines.push('# TYPE literouter_provider_circuit_open gauge');
  for (const p of params.providers) {
    const provLabel = escapePromLabel(p.id);
    lines.push(`literouter_provider_circuit_open{provider="${provLabel}"} ${p.circuitState === 'open' ? 1 : 0}`);
  }

  return `${lines.join('\n')}\n`;
}

export type AlertWebhookFormat = 'slack' | 'discord' | 'generic';

export function formatAlertWebhookPayload(
  alerts: GatewayAlert[],
  format: AlertWebhookFormat = 'generic',
): Record<string, unknown> {
  const triggeredAt = new Date().toISOString();
  const headline = `[Literouter Alert] ${alerts.length} active alert${alerts.length === 1 ? '' : 's'} detected`;

  if (format === 'slack') {
    return {
      text: `${headline}: ${alerts.map((a) => `[${a.severity.toUpperCase()}] ${a.code} — ${a.message}`).join(' | ')}`,
      blocks: [
        {
          type: 'header',
          text: { type: 'plain_text', text: headline },
        },
        ...alerts.map((a) => ({
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*[${a.severity.toUpperCase()}]* \`${a.code}\`${a.subject ? ` (${a.subject})` : ''}\n${a.message}`,
          },
        })),
      ],
    };
  }

  if (format === 'discord') {
    return {
      content: headline,
      embeds: alerts.slice(0, 10).map((a) => ({
        title: `[${a.severity.toUpperCase()}] ${a.code}`,
        description: a.message,
        color: a.severity === 'critical' ? 0xef5350 : 0xf59e0b,
        timestamp: new Date(a.timestamp).toISOString(),
        ...(a.subject ? { footer: { text: `subject: ${a.subject}` } } : {}),
      })),
    };
  }

  return {
    service: 'literouter',
    contractVersion: '1.0.0',
    triggeredAt,
    alerts,
  };
}

export interface WebhookDispatchResult {
  dispatched: boolean;
  sentCount: number;
  statusCode?: number;
  error?: string;
}

/**
 * Push webhook dispatcher with cooldown deduplication and SSRF validation.
 */
export class AlertWebhookDispatcher {
  private readonly lastSentByKey = new Map<string, number>();
  private readonly cooldownMs: number;
  private readonly allowLocalhost: boolean;
  private readonly dnsLookup?: DnsLookupFn;

  constructor(opts?: { cooldownMs?: number; allowLocalhost?: boolean; dnsLookup?: DnsLookupFn }) {
    this.cooldownMs = opts?.cooldownMs ?? 5 * 60_000;
    this.allowLocalhost = Boolean(opts?.allowLocalhost);
    this.dnsLookup = opts?.dnsLookup;
  }

  async dispatch(params: {
    webhookUrl?: string;
    format?: AlertWebhookFormat;
    alerts: GatewayAlert[];
    force?: boolean;
    now?: number;
  }): Promise<WebhookDispatchResult> {
    const url = params.webhookUrl?.trim();
    if (!url || params.alerts.length === 0) {
      return { dispatched: false, sentCount: 0 };
    }

    const now = params.now ?? Date.now();
    const toSend = params.force
      ? params.alerts
      : params.alerts.filter((a) => {
          const dedupKey = `${a.code}:${a.subject || 'global'}:${a.severity}`;
          const prev = this.lastSentByKey.get(dedupKey) ?? 0;
          return now - prev >= this.cooldownMs;
        });

    if (toSend.length === 0) {
      return { dispatched: false, sentCount: 0 };
    }

    if (!this.allowLocalhost) {
      const check = await validateProviderUrlWithDns(url, { lookup: this.dnsLookup });
      if (!check.valid) {
        return {
          dispatched: false,
          sentCount: 0,
          error: check.reason || 'Webhook URL failed SSRF validation.',
        };
      }
    } else {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { dispatched: false, sentCount: 0, error: 'Webhook URL must use http:// or https://' };
        }
      } catch {
        return { dispatched: false, sentCount: 0, error: 'Invalid webhook URL.' };
      }
    }

    const payload = formatAlertWebhookPayload(toSend, params.format || 'generic');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'literouter-alert-webhook/1.0.0',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (res.ok) {
        for (const a of toSend) {
          const dedupKey = `${a.code}:${a.subject || 'global'}:${a.severity}`;
          this.lastSentByKey.set(dedupKey, now);
        }
        return { dispatched: true, sentCount: toSend.length, statusCode: res.status };
      }
      return {
        dispatched: false,
        sentCount: 0,
        statusCode: res.status,
        error: `Webhook endpoint returned HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        dispatched: false,
        sentCount: 0,
        error: err instanceof Error ? err.message : 'Webhook request failed',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

