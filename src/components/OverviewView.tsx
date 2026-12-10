import { Fragment, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, RefreshCw, Search } from 'lucide-react';
import type { GatewayOverviewResponse, ProviderConfig, RequestLogEntry } from '../gateway/types';
import { TrafficChart } from './TrafficChart';

interface OverviewViewProps {
  overview: GatewayOverviewResponse;
  busyProviderId: string | null;
  onToggleOutage: (provider: ProviderConfig) => Promise<void>;
  onResetCircuit: (provider: ProviderConfig) => Promise<void>;
  onQuickDryRun: () => Promise<void>;
  isDryRunning: boolean;
}

function formatCompactTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 10_000) return `${(count / 1_000).toFixed(1)}k`;
  return count.toLocaleString();
}

function getPromptSummarySnippet(log: RequestLogEntry): string | null {
  if (!log.promptMessages || log.promptMessages.length === 0) return null;
  const userMsg =
    [...log.promptMessages].reverse().find((m) => m.role === 'user') ?? log.promptMessages[0];
  const singleLine = userMsg.content.replace(/\s+/g, ' ').trim();
  if (!singleLine) return null;
  return singleLine.length > 90 ? `${singleLine.slice(0, 90)}…` : singleLine;
}

function formatRelativeTime(ts: number, now: number): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function getProviderHealthLabel(p: ProviderConfig): {
  label: string;
  tone: string;
} {
  if (!p.enabled) {
    return { label: 'Disabled', tone: 'text-slate-500 dark:text-slate-400' };
  }
  if (p.simulatedOutage) {
    return { label: 'Outage (Simulated)', tone: 'text-red-600 dark:text-red-400' };
  }
  if (p.circuitState === 'open') {
    return { label: 'Circuit Open', tone: 'text-red-600 dark:text-red-400' };
  }
  if (p.circuitState === 'half-open') {
    return { label: 'Probing Recovery', tone: 'text-amber-600 dark:text-amber-400' };
  }
  if (!p.requiresApiKey) {
    return { label: 'Healthy · No Key Needed', tone: 'text-emerald-600 dark:text-emerald-400' };
  }
  if (!p.credentialReady) {
    return { label: 'Healthy · Needs Secret', tone: 'text-amber-600 dark:text-amber-400' };
  }
  const vaultCount = p.vaultSecrets?.length ?? 0;
  if (vaultCount > 0) {
    return {
      label: `Healthy · Vault (${vaultCount})`,
      tone: 'text-emerald-600 dark:text-emerald-400',
    };
  }
  return { label: 'Healthy', tone: 'text-emerald-600 dark:text-emerald-400' };
}

function getLogStatusDisplay(status: RequestLogEntry['status']): {
  label: string;
  tone: string;
} {
  switch (status) {
    case 'success':
      return { label: '200 OK', tone: 'text-emerald-700 dark:text-emerald-400' };
    case 'cache-hit':
      return { label: '200 Cache Hit', tone: 'text-blue-700 dark:text-blue-400' };
    case 'fallback-success':
      return { label: '200 Failover', tone: 'text-amber-700 dark:text-amber-400' };
    case 'rate-limited':
      return { label: '429 Rate Limited', tone: 'text-red-600 dark:text-red-400' };
    case 'budget-exceeded':
      return { label: '402 Budget Cap', tone: 'text-red-600 dark:text-red-400' };
    default:
      return { label: '503 Exhausted', tone: 'text-red-600 dark:text-red-400' };
  }
}

export function OverviewView({
  overview,
  busyProviderId,
  onToggleOutage,
  onResetCircuit,
  onQuickDryRun,
  isDryRunning,
}: OverviewViewProps) {
  const [logSearch, setLogSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);
  const [copiedPromptLogId, setCopiedPromptLogId] = useState<string | null>(null);

  const { state, metrics, activeConnections, serverTime } = overview;

  const enabledProviders = useMemo(
    () => state.providers.filter((p) => p.enabled),
    [state.providers],
  );

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return state.logs.filter((log) => {
      if (statusFilter === 'fallbacks' && log.fallbackCount === 0) return false;
      if (
        statusFilter === 'errors' &&
        log.status !== 'failed' &&
        log.status !== 'rate-limited' &&
        log.status !== 'budget-exceeded'
      ) {
        return false;
      }
      if (!q) return true;
      const promptMatch = log.promptMessages?.some((m) =>
        m.content.toLowerCase().includes(q),
      );
      return (
        log.id.toLowerCase().includes(q) ||
        log.requestedAlias.toLowerCase().includes(q) ||
        log.routedProviderName.toLowerCase().includes(q) ||
        log.virtualKeyName.toLowerCase().includes(q) ||
        log.upstreamModel.toLowerCase().includes(q) ||
        Boolean(promptMatch)
      );
    });
  }, [state.logs, logSearch, statusFilter]);

  function handleCopyPrompt(log: RequestLogEntry) {
    if (!log.promptMessages || log.promptMessages.length === 0) return;
    const text = log.promptMessages.map((m) => `[${m.role}]\n${m.content}`).join('\n\n');
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedPromptLogId(log.id);
    window.setTimeout(() => {
      setCopiedPromptLogId((prev) => (prev === log.id ? null : prev));
    }, 1800);
  }

  const promptPct =
    metrics.totalTokensUsed > 0
      ? Math.round((metrics.totalPromptTokens / metrics.totalTokensUsed) * 100)
      : 62;
  const completionPct = Math.max(0, 100 - promptPct);

  return (
    <div className="space-y-8">
      {/* Top 4-column KPI strip */}
      <section aria-label="Gateway key performance indicators">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Active Connections</span>
              <span className="font-mono tabular-nums">
                {metrics.healthyProviders}/{metrics.enabledProviders} pools up
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {metrics.activeConnectionCount}
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {metrics.keylessProviders} keyless · {metrics.configuredProviders} keyed ready
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Requests (24h)</span>
              <span className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                {metrics.successRate}% success
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {metrics.totalRequests24h.toLocaleString()}
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                across {state.modelGroups.length} model groups
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Auto-Fallbacks (24h)</span>
              <span className="font-mono tabular-nums">{metrics.avgLatencyMs}ms avg</span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {metrics.fallbacksTriggered.toLocaleString()}
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                rerouted on 429/5xx/timeout
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span className="whitespace-nowrap">Estimated Saved</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                ${metrics.totalSpendUsd.toFixed(2)} billed
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                ${metrics.totalSavedUsd.toFixed(2)}
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                vs commercial API rates
              </span>
            </div>
          </div>
        </div>

        {/* Secondary Token Usage & Performance Metrics Bar */}
        <div
          aria-label="Token usage and latency telemetry"
          className="mt-4 grid grid-cols-1 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 sm:divide-x xl:grid-cols-4 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="px-5 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span>Total Tokens Used</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                ~{metrics.avgTokensPerRequest.toLocaleString()} tok/req
              </span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {formatCompactTokens(metrics.totalTokensUsed)}
              </span>
              <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {promptPct}% in · {completionPct}% out
              </span>
            </div>
          </div>

          <div className="px-5 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span>Output Throughput</span>
              <span className="font-mono tabular-nums whitespace-nowrap">avg speed</span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {metrics.avgTokensPerSecond > 0 ? `${metrics.avgTokensPerSecond} tok/s` : '—'}
              </span>
              <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {formatCompactTokens(metrics.totalCompletionTokens)} out
              </span>
            </div>
          </div>

          <div className="px-5 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span>Latency Percentiles</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                avg {metrics.avgLatencyMs}ms
              </span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                P50 {metrics.p50LatencyMs}ms
              </span>
              <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                P95 {metrics.p95LatencyMs}ms
              </span>
            </div>
          </div>

          <div className="px-5 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span>Cache &amp; Error Rate</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                {metrics.errorRatePct}% errors
              </span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums text-blue-700 dark:text-blue-400">
                {metrics.cacheHitRatePct}% cache
              </span>
              <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {formatCompactTokens(metrics.tokensCompressed)} trimmed
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Main Chart + Active Connections Split */}
      <section className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="rounded-lg border border-slate-200 bg-white p-5 xl:col-span-2 dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Request Volume, Failovers &amp; Latency
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Rolling 24-hour gateway telemetry · Strategy: {state.router.strategy}
              </p>
            </div>
            <button
              type="button"
              onClick={onQuickDryRun}
              disabled={isDryRunning}
              className="inline-flex h-9 items-center gap-2 rounded-md border border-slate-300 bg-white px-3.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isDryRunning ? 'animate-spin' : ''}`} />
              {isDryRunning ? 'Running Probe…' : 'Run Failover Probe'}
            </button>
          </div>

          <TrafficChart buckets={state.trafficHistory} />
        </div>

        <div className="flex flex-col rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-4 flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Active Connections
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Live in-flight proxy streams on{' '}
                <code className="font-mono text-slate-700 dark:text-slate-300">
                  /v1/chat/completions
                </code>
              </p>
            </div>
            <span className="font-mono text-xs font-medium tabular-nums text-slate-600 whitespace-nowrap shrink-0 dark:text-slate-300">
              {activeConnections.length} open
            </span>
          </div>

          {activeConnections.length === 0 ? (
            <div className="flex flex-1 flex-col justify-between gap-4 border-t border-slate-100 pt-4 dark:border-slate-800">
              <p className="text-sm text-slate-600 dark:text-slate-400">
                No active in-flight proxy connections at this moment. Requests sent to{' '}
                <code className="font-mono text-xs text-slate-800 dark:text-slate-200">
                  POST /v1/chat/completions
                </code>{' '}
                appear here in real time via SSE.
              </p>

              <div className="space-y-2 border-t border-slate-100 pt-4 text-xs dark:border-slate-800">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Semantic Cache</span>
                  <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                    {state.router.enableSemanticCache
                      ? `${metrics.cacheHits} hits · ${overview.cacheEntryCount} stored`
                      : 'Disabled'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Prompt Compression</span>
                  <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                    {state.router.promptCompression} · {(metrics.tokensCompressed / 1000).toFixed(1)}k tok saved
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Circuit Breaker</span>
                  <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                    {state.router.circuitFailureThreshold} fails · {state.router.circuitCooldownSec}s cooldown
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">External API Port</span>
                  <span className="font-mono text-slate-800 dark:text-slate-200">
                    {overview.proxyListener?.listening ? (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        0.0.0.0:{overview.proxyListener.port} (Open)
                      </span>
                    ) : overview.proxyListener?.enabled ? (
                      <span className="text-amber-600 dark:text-amber-400">
                        :{overview.proxyListener.port} (Unavailable)
                      </span>
                    ) : (
                      `Disabled · :${overview.proxyListener?.mainPort ?? 3000} only`
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Protocols</span>
                  <span className="font-mono text-slate-800 dark:text-slate-200">
                    OpenAI SSE + Anthropic
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100 border-t border-slate-100 dark:divide-slate-800 dark:border-slate-800">
              {activeConnections.map((conn) => (
                <li key={conn.id} className="py-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                      {conn.requestedAlias}
                    </span>
                    <span className="font-mono tabular-nums text-blue-600 dark:text-blue-400">
                      {Math.max(10, serverTime - conn.startedAt)}ms
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {conn.currentProvider} · {conn.virtualKeyName} · {conn.mode}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Provider Health & Failover Test Matrix */}
      <section className="rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Enabled Provider Health &amp; Failover Controls
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Trip an outage on any provider to verify automatic routing to the next healthy free-tier pool.
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
            {enabledProviders.length} active pools
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <th className="px-5 py-3">Provider</th>
                <th className="px-4 py-3">Health Status</th>
                <th className="px-4 py-3 text-right">Priority</th>
                <th className="px-4 py-3 text-right">Avg Latency</th>
                <th className="px-4 py-3 text-right">Tokens Used</th>
                <th className="px-4 py-3 text-right">RPM Load</th>
                <th className="px-5 py-3 text-right">Failover Test</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {enabledProviders.map((provider) => {
                const health = getProviderHealthLabel(provider);
                const rpmPct = Math.min(
                  100,
                  Math.round((provider.requestsLastMinute / Math.max(1, provider.rpmLimit)) * 100),
                );
                const isBusy = busyProviderId === provider.id;

                return (
                  <tr
                    key={provider.id}
                    className="transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                  >
                    <td className="px-5 py-3">
                      <div className="font-medium text-slate-900 dark:text-slate-100">
                        {provider.name}
                      </div>
                      <div className="font-mono text-xs text-slate-500 dark:text-slate-400">
                        {provider.defaultModel} · {provider.envVarName}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`text-xs font-medium ${health.tone}`}>{health.label}</span>
                      {provider.consecutiveFailures > 0 && (
                        <div className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                          {provider.consecutiveFailures} recent{' '}
                          {provider.consecutiveFailures === 1 ? 'failure' : 'failures'}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                      P{provider.priority}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                      {provider.avgLatencyMs}ms
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums">
                      <div className="text-slate-900 dark:text-slate-100">
                        {formatCompactTokens(provider.totalTokens)}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {provider.totalRequests.toLocaleString()} req
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex flex-col items-end gap-1">
                        <span className="font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                          {provider.requestsLastMinute}/{provider.rpmLimit} RPM
                        </span>
                        <div className="h-1.5 w-20 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                          <div
                            className={`h-full ${
                              rpmPct > 80
                                ? 'bg-red-500'
                                : rpmPct > 55
                                  ? 'bg-amber-500'
                                  : 'bg-blue-600'
                            }`}
                            style={{ width: `${rpmPct}%` }}
                          />
                        </div>
                      </div>
                    </td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center gap-2">
                        {provider.circuitState === 'open' && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onResetCircuit(provider)}
                            aria-label={`Reset circuit for ${provider.name}`}
                            className="h-8 rounded-md border border-slate-300 px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            Reset Circuit
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onToggleOutage(provider)}
                          aria-label={
                            provider.simulatedOutage
                              ? `Restore ${provider.name}`
                              : `Simulate outage on ${provider.name}`
                          }
                          className={`h-8 rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap ${
                            provider.simulatedOutage
                              ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                              : 'border border-slate-300 bg-white text-slate-700 hover:border-red-300 hover:text-red-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-red-500/60 dark:hover:text-red-400'
                          }`}
                        >
                          {provider.simulatedOutage ? 'Restore Pool' : 'Simulate Outage'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Recent Requests & Multi-Hop Failover Log */}
      <section className="rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Recent Routed Requests
            </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Expand any row to inspect the prompt sent, response preview, token breakdown, throughput, and hop-by-hop failover trace.
              </p>
            </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1 rounded-md bg-slate-100 p-1 dark:bg-slate-800">
              {[
                { id: 'all', label: 'All' },
                { id: 'fallbacks', label: 'Failovers' },
                { id: 'errors', label: 'Blocked / Errors' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                    statusFilter === tab.id
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <label htmlFor="overview-log-search" className="sr-only">
                Search request logs
              </label>
              <input
                id="overview-log-search"
                type="search"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder="Search prompt, alias, provider…"
                className="h-9 w-56 rounded-md border border-slate-300 bg-white pr-3 pl-8 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <th className="w-8 px-3 py-3" aria-label="Expand details" />
                <th className="px-3 py-3">Time &amp; ID</th>
                <th className="px-3 py-3">Virtual Key</th>
                <th className="px-3 py-3">Alias → Provider &amp; Prompt</th>
                <th className="px-3 py-3">Status</th>
                <th className="px-3 py-3 text-right">Tokens (In / Out)</th>
                <th className="px-3 py-3 text-right">Latency / Speed</th>
                <th className="px-5 py-3 text-right">Cost / Saved</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {filteredLogs.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="px-5 py-10 text-center text-sm text-slate-500 dark:text-slate-400"
                  >
                    No matching gateway logs found. Try clearing your filter or run a failover probe.
                  </td>
                </tr>
              ) : (
                filteredLogs.slice(0, 20).map((log) => {
                  const statusMeta = getLogStatusDisplay(log.status);
                  const isExpanded = expandedLogId === log.id;
                  const totalTokens = log.promptTokens + log.completionTokens;
                  const promptSnippet = getPromptSummarySnippet(log);
                  const computedTps =
                    typeof log.tokensPerSecond === 'number' && log.tokensPerSecond > 0
                      ? log.tokensPerSecond
                      : log.status !== 'cache-hit' && log.completionTokens > 0 && log.latencyMs > 0
                        ? Number((log.completionTokens / (log.latencyMs / 1000)).toFixed(1))
                        : 0;

                  return (
                    <Fragment key={log.id}>
                      <tr className="transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                        <td className="px-3 py-2.5">
                          <button
                            type="button"
                            onClick={() => setExpandedLogId(isExpanded ? null : log.id)}
                            aria-expanded={isExpanded}
                            aria-label={`Inspect routing trace for ${log.id}`}
                            className="flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                          >
                            {isExpanded ? (
                              <ChevronDown className="h-4 w-4" />
                            ) : (
                              <ChevronRight className="h-4 w-4" />
                            )}
                          </button>
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-mono text-xs text-slate-900 dark:text-slate-100">
                            {log.id}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {formatRelativeTime(log.timestamp, serverTime)} · {log.mode}
                            {log.protocol ? ` · ${log.protocol}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-xs text-slate-700 dark:text-slate-300">
                          {log.virtualKeyName}
                        </td>
                        <td className="max-w-md px-3 py-2.5">
                          <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                            <span className="font-mono">{log.requestedAlias}</span>
                            <span className="mx-1.5 text-slate-400">→</span>
                            <span>{log.routedProviderName}</span>
                          </div>
                          <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {log.upstreamModel}
                            {log.fallbackCount > 0
                              ? ` · ${log.fallbackCount} fallback hop${log.fallbackCount > 1 ? 's' : ''}`
                              : ''}
                          </div>
                          {promptSnippet && (
                            <div
                              className="mt-0.5 truncate text-xs text-slate-600 dark:text-slate-400"
                              title={promptSnippet}
                            >
                              “{promptSnippet}”
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5">
                          <span className={`font-mono text-xs font-medium ${statusMeta.tone}`}>
                            {statusMeta.label}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
                          {totalTokens > 0 ? (
                            <>
                              <div className="text-slate-900 dark:text-slate-100">
                                {totalTokens.toLocaleString()}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {log.promptTokens.toLocaleString()} in ·{' '}
                                {log.completionTokens.toLocaleString()} out
                              </div>
                            </>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
                          <div className="text-slate-900 dark:text-slate-100">
                            {log.latencyMs}ms
                          </div>
                          {computedTps > 0 && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {computedTps} tok/s
                            </div>
                          )}
                        </td>
                        <td className="px-5 py-2.5 text-right font-mono text-xs tabular-nums">
                          <div className="text-slate-900 dark:text-slate-100">
                            ${log.costUsd.toFixed(4)}
                          </div>
                          {log.savedUsd > 0 && (
                            <div className="text-[11px] text-emerald-600 dark:text-emerald-400">
                              saved ${log.savedUsd.toFixed(4)}
                            </div>
                          )}
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-slate-50/70 dark:bg-slate-800/30">
                          <td colSpan={8} className="px-6 py-4">
                            <div className="space-y-4">
                              {/* Per-Request Token & Performance Metrics */}
                              <div className="grid grid-cols-2 gap-3 rounded-md border border-slate-200 bg-white p-3 text-xs sm:grid-cols-5 dark:border-slate-700/80 dark:bg-slate-900">
                                <div>
                                  <div className="text-slate-500 dark:text-slate-400">
                                    Prompt Tokens
                                  </div>
                                  <div className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                                    {log.promptTokens.toLocaleString()}
                                  </div>
                                </div>
                                <div>
                                  <div className="text-slate-500 dark:text-slate-400">
                                    Completion Tokens
                                  </div>
                                  <div className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                                    {log.completionTokens.toLocaleString()}
                                  </div>
                                </div>
                                <div>
                                  <div className="text-slate-500 dark:text-slate-400">
                                    Total / Trimmed
                                  </div>
                                  <div className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                                    {totalTokens.toLocaleString()}
                                    {log.tokensSavedByCompression ? (
                                      <span className="ml-1.5 font-normal text-emerald-600 dark:text-emerald-400">
                                        (-{log.tokensSavedByCompression} saved)
                                      </span>
                                    ) : null}
                                  </div>
                                </div>
                                <div>
                                  <div className="text-slate-500 dark:text-slate-400">
                                    Latency / Throughput
                                  </div>
                                  <div className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                                    {log.latencyMs}ms
                                    {computedTps > 0 ? ` · ${computedTps} tok/s` : ''}
                                  </div>
                                </div>
                                <div>
                                  <div className="text-slate-500 dark:text-slate-400">
                                    Protocol &amp; Params
                                  </div>
                                  <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                                    {log.protocol === 'anthropic'
                                      ? 'Anthropic /v1/messages'
                                      : 'OpenAI /v1/chat'}
                                    {typeof log.temperature === 'number'
                                      ? ` · T=${log.temperature}`
                                      : ''}
                                  </div>
                                </div>
                              </div>

                              {(log.routingReason || log.detectedIntent) && (
                                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-blue-200/80 bg-blue-50/50 px-3.5 py-2 font-mono text-xs text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-300">
                                  <span>
                                    Smart Route:{' '}
                                    <strong>{log.routingReason ?? `intent=${log.detectedIntent}`}</strong>
                                  </span>
                                  {log.detectedIntent && (
                                    <span className="text-[11px] uppercase tracking-wide opacity-80">
                                      Intent: {log.detectedIntent}
                                    </span>
                                  )}
                                </div>
                              )}

                              {/* Prompt Sent & Response Preview */}
                              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                                <div className="rounded-md border border-slate-200 bg-white p-3.5 dark:border-slate-700/80 dark:bg-slate-900">
                                  <div className="mb-2 flex items-center justify-between gap-2">
                                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                                      Prompt Sent
                                    </span>
                                    {log.promptMessages && log.promptMessages.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => handleCopyPrompt(log)}
                                        className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                                      >
                                        {copiedPromptLogId === log.id ? (
                                          <>
                                            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                                            Copied
                                          </>
                                        ) : (
                                          <>
                                            <Copy className="h-3 w-3" />
                                            Copy Prompt
                                          </>
                                        )}
                                      </button>
                                    )}
                                  </div>
                                  {!log.promptMessages || log.promptMessages.length === 0 ? (
                                    <p className="text-xs text-slate-500 dark:text-slate-400">
                                      No prompt payload recorded for this older log entry.
                                    </p>
                                  ) : (
                                    <div className="max-h-56 space-y-2.5 overflow-y-auto pr-1">
                                      {log.promptMessages.map((msg, msgIdx) => (
                                        <div
                                          key={`${log.id}-msg-${msgIdx}`}
                                          className="border-l-2 border-slate-200 pl-2.5 dark:border-slate-700"
                                        >
                                          <div className="font-mono text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                                            {msg.role}
                                          </div>
                                          <p className="mt-0.5 whitespace-pre-wrap break-words font-mono text-xs text-slate-800 dark:text-slate-200">
                                            {msg.content}
                                          </p>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>

                                <div className="rounded-md border border-slate-200 bg-white p-3.5 dark:border-slate-700/80 dark:bg-slate-900">
                                  <div className="mb-2 flex items-center justify-between gap-2">
                                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                                      Response Preview
                                    </span>
                                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                      HTTP {log.httpStatus}
                                    </span>
                                  </div>
                                  {log.errorMessage ? (
                                    <p className="text-xs text-red-600 dark:text-red-400">
                                      {log.errorMessage}
                                    </p>
                                  ) : log.responsePreview ? (
                                    <p className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs text-slate-800 dark:text-slate-200">
                                      {log.responsePreview}
                                    </p>
                                  ) : (
                                    <p className="text-xs text-slate-500 dark:text-slate-400">
                                      No completion text recorded for this request.
                                    </p>
                                  )}
                                </div>
                              </div>

                              {/* Routing Hop Trace */}
                              <div className="space-y-2">
                                <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                                  Routing Hop Trace
                                </div>
                                {log.hops.length === 0 ? (
                                  <p className="text-xs text-slate-500 dark:text-slate-400">
                                    Request was intercepted before upstream dispatch.
                                  </p>
                                ) : (
                                  <ol className="space-y-1.5">
                                    {log.hops.map((hop, idx) => (
                                      <li
                                        key={`${log.id}-hop-${idx}`}
                                        className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/70 pb-1.5 text-xs last:border-b-0 last:pb-0 dark:border-slate-700/60"
                                      >
                                        <div className="flex items-center gap-2">
                                          <span className="font-mono text-slate-400">
                                            0{idx + 1}.
                                          </span>
                                          <span className="font-medium text-slate-900 dark:text-slate-100">
                                            {hop.providerName}
                                          </span>
                                          <span className="font-mono text-slate-500 dark:text-slate-400">
                                            {hop.upstreamModel}
                                          </span>
                                        </div>
                                        <div className="flex items-center gap-3 font-mono tabular-nums">
                                          {hop.reason && (
                                            <span className="font-sans text-slate-500 dark:text-slate-400">
                                              {hop.reason}
                                            </span>
                                          )}
                                          <span
                                            className={
                                              hop.outcome === 'success' ||
                                              hop.outcome === 'cache-hit'
                                                ? 'text-emerald-600 dark:text-emerald-400'
                                                : hop.outcome === 'skipped'
                                                  ? 'text-amber-600 dark:text-amber-400'
                                                  : 'text-red-600 dark:text-red-400'
                                            }
                                          >
                                            {hop.outcome}
                                            {hop.statusCode ? ` (${hop.statusCode})` : ''}
                                          </span>
                                          <span className="text-slate-500 dark:text-slate-400">
                                            {hop.latencyMs}ms
                                          </span>
                                        </div>
                                      </li>
                                    ))}
                                  </ol>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
