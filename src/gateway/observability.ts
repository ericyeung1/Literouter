import type {
  CostStatus,
  GatewayAlert,
  ProviderConfig,
  RequestLogEntry,
  UsageSource,
  VirtualKeyRecord,
} from './types';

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
    if (!byApp[appKey]) {
      byApp[appKey] = {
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
    const bucket = byApp[appKey];
    bucket.requests += 1;
    if (isError) bucket.errors += 1;
    if (isCancelled) bucket.cancelled += 1;
    bucket.promptTokens += pTok;
    bucket.completionTokens += cTok;
    bucket.totalTokens += pTok + cTok;
    if (log.costStatus === 'provider-confirmed') {
      bucket.confirmedSpendUsd = Number((bucket.confirmedSpendUsd + cost).toFixed(6));
    } else {
      bucket.estimatedSpendUsd = Number((bucket.estimatedSpendUsd + cost).toFixed(6));
    }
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
