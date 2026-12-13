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
    case 'cancelled':
      return { label: '499 Cancelled', tone: 'text-amber-600 dark:text-amber-400' };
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
        log.status !== 'budget-exceeded' &&
        log.status !== 'cancelled'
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
          <div className="eco-card p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Active Connections</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                {metrics.healthyProviders}/{metrics.enabledProviders} up
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-[var(--eco-text)]">
                {metrics.activeConnectionCount}
              </span>
              <span className="text-xs text-[var(--eco-muted)]">
                {metrics.keylessProviders} keyless · {metrics.configuredProviders} keyed
              </span>
            </div>
          </div>

          <div className="eco-card p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Requests (24h)</span>
              <span className="font-mono tabular-nums whitespace-nowrap text-[#26a69a]">
                {metrics.successRate}% ok
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-[var(--eco-text)]">
                {metrics.totalRequests24h.toLocaleString()}
              </span>
              <span className="text-xs text-[var(--eco-muted)]">
                {state.modelGroups.length} model groups
              </span>
            </div>
          </div>

          <div className="eco-card p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Auto-Fallbacks</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                {metrics.avgLatencyMs}ms avg
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-[var(--eco-text)]">
                {metrics.fallbacksTriggered.toLocaleString()}
              </span>
              <span className="text-xs text-[var(--eco-muted)]">on 429/5xx/timeout</span>
            </div>
          </div>

          <div className="eco-card p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Estimated Saved</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                ${metrics.totalSpendUsd.toFixed(2)} billed
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-semibold tabular-nums text-[#26a69a]">
                ${metrics.totalSavedUsd.toFixed(2)}
              </span>
              <span className="text-xs text-[var(--eco-muted)]">vs paid APIs</span>
            </div>
          </div>
        </div>

        {/* Secondary Token Usage & Performance Metrics Bar */}
        <div
          aria-label="Token usage and latency telemetry"
          className="eco-card mt-4 grid grid-cols-1 divide-y divide-[var(--eco-border)] sm:grid-cols-2 sm:divide-y-0 sm:divide-x xl:grid-cols-4"
        >
          <div className="px-4 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Total Tokens</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                ~{metrics.avgTokensPerRequest.toLocaleString()}/req
              </span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums whitespace-nowrap text-[var(--eco-text)]">
                {formatCompactTokens(metrics.totalTokensUsed)}
              </span>
              <span className="font-mono text-[11px] tabular-nums whitespace-nowrap text-[var(--eco-muted)]">
                {promptPct}% in · {completionPct}% out
              </span>
            </div>
          </div>

          <div className="px-4 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Throughput</span>
              <span className="font-mono tabular-nums whitespace-nowrap">avg speed</span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums whitespace-nowrap text-[var(--eco-text)]">
                {metrics.avgTokensPerSecond > 0 ? `${metrics.avgTokensPerSecond} tok/s` : '—'}
              </span>
              <span className="font-mono text-[11px] tabular-nums whitespace-nowrap text-[var(--eco-muted)]">
                {formatCompactTokens(metrics.totalCompletionTokens)} out
              </span>
            </div>
          </div>

          <div className="px-4 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Latency</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                avg {metrics.avgLatencyMs}ms
              </span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums whitespace-nowrap text-[var(--eco-text)]">
                P50 {metrics.p50LatencyMs}ms
              </span>
              <span className="font-mono text-[11px] tabular-nums whitespace-nowrap text-[var(--eco-muted)]">
                P95 {metrics.p95LatencyMs}ms
              </span>
            </div>
          </div>

          <div className="px-4 py-3.5">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
              <span className="whitespace-nowrap">Cache &amp; Errors</span>
              <span className="font-mono tabular-nums whitespace-nowrap">
                {metrics.errorRatePct}% err
              </span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums whitespace-nowrap text-[var(--eco-accent)]">
                {metrics.cacheHitRatePct}% cache
              </span>
              <span className="font-mono text-[11px] tabular-nums whitespace-nowrap text-[var(--eco-muted)]">
                {formatCompactTokens(metrics.tokensCompressed)} trim
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Main Chart + Active Connections Split */}
      <section className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="eco-card p-5 xl:col-span-2">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[var(--eco-text)]">
                Request Volume, Failovers &amp; Latency
              </h2>
              <p className="mt-0.5 text-xs text-[var(--eco-muted)]">
                Rolling 24-hour gateway telemetry · Strategy: {state.router.strategy}
              </p>
            </div>
            <button
              type="button"
              onClick={onQuickDryRun}
              disabled={isDryRunning}
              className="inline-flex h-9 items-center gap-2 rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3.5 text-xs font-medium text-[var(--eco-text)] transition-colors hover:border-[var(--eco-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--eco-accent)] disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isDryRunning ? 'animate-spin' : ''}`} />
              {isDryRunning ? 'Running Probe…' : 'Run Failover Probe'}
            </button>
          </div>

          <TrafficChart buckets={state.trafficHistory} />
        </div>

        <div className="eco-card flex flex-col p-5">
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

              <div className="space-y-2 border-t border-[var(--eco-border)] pt-4 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-[var(--eco-muted)]">Semantic Cache</span>
                  <span className="text-right font-mono tabular-nums text-[var(--eco-text)]">
                    {state.router.enableSemanticCache
                      ? `${metrics.cacheHits} hits · ${overview.cacheEntryCount} stored`
                      : 'Disabled'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-[var(--eco-muted)]">Compression</span>
                  <span className="text-right font-mono tabular-nums text-[var(--eco-text)]">
                    {state.router.promptCompression} · {(metrics.tokensCompressed / 1000).toFixed(1)}k tok
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-[var(--eco-muted)]">Circuit Breaker</span>
                  <span className="text-right font-mono tabular-nums text-[var(--eco-text)]">
                    {state.router.circuitFailureThreshold} fails · {state.router.circuitCooldownSec}s
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-[var(--eco-muted)]">Inference Port</span>
                  <span className="text-right font-mono text-[var(--eco-text)]">
                    {overview.proxyListener?.listening ? (
                      <span className="text-[#26a69a]">
                        :{overview.proxyListener.port} (Open)
                      </span>
                    ) : overview.proxyListener?.enabled ? (
                      <span className="text-amber-400">
                        :{overview.proxyListener.port} (Unavailable)
                      </span>
                    ) : (
                      `Disabled · :${overview.proxyListener?.mainPort ?? 3000}`
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-[var(--eco-muted)]">Protocols</span>
                  <span className="text-right font-mono text-[var(--eco-text)]">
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
      <section className="eco-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--eco-border)] px-5 py-4">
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

        <div className="hidden overflow-x-auto md:block">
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

        {/* Mobile Provider Health Cards */}
        <div className="divide-y divide-[var(--eco-border)] md:hidden">
          {enabledProviders.map((provider) => {
            const health = getProviderHealthLabel(provider);
            const isBusy = busyProviderId === provider.id;
            return (
              <div key={`mob-${provider.id}`} className="space-y-2.5 p-4 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-[var(--eco-text)]">
                      {provider.name}
                    </div>
                    <div className="truncate font-mono text-[11px] text-[var(--eco-muted)]">
                      {provider.defaultModel}
                    </div>
                  </div>
                  <span className={`shrink-0 font-medium ${health.tone}`}>{health.label}</span>
                </div>
                <div className="grid grid-cols-3 gap-2 font-mono text-[11px] tabular-nums text-[var(--eco-muted)]">
                  <div>P{provider.priority}</div>
                  <div>{provider.avgLatencyMs}ms avg</div>
                  <div className="text-right">
                    {provider.requestsLastMinute}/{provider.rpmLimit} RPM
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {provider.circuitState === 'open' && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onResetCircuit(provider)}
                      aria-label={`Reset circuit for ${provider.name}`}
                      className="min-h-[44px] flex-1 rounded-md border border-[var(--eco-border)] px-3 text-xs font-medium text-[var(--eco-text)]"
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
                    className={`min-h-[44px] flex-1 rounded-md px-3 text-xs font-medium ${
                      provider.simulatedOutage
                        ? 'bg-[#26a69a] text-white'
                        : 'border border-[var(--eco-border)] bg-[var(--eco-bg)] text-[var(--eco-text)]'
                    }`}
                  >
                    {provider.simulatedOutage ? 'Restore Pool' : 'Simulate Outage'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Recent Requests & Multi-Hop Failover Log */}
      <section className="eco-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--eco-border)] px-5 py-4">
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

        <div className="hidden overflow-x-auto md:block">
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
                                    Latency / TTFT
                                  </div>
                                  <div className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                                    {log.latencyMs}ms
                                    {typeof log.ttftMs === 'number' && log.ttftMs > 0
                                      ? ` · TTFT ${log.ttftMs}ms`
                                      : computedTps > 0
                                        ? ` · ${computedTps} tok/s`
                                        : ''}
                                  </div>
                                </div>
                                <div>
                                  <div className="text-slate-500 dark:text-slate-400">
                                    Protocol &amp; Cost Class
                                  </div>
                                  <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                                    {log.protocol === 'anthropic'
                                      ? 'Anthropic /v1/messages'
                                      : 'OpenAI /v1/chat'}
                                    {log.costStatus ? ` · ${log.costStatus}` : ''}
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

        {/* Mobile Recent Requests Card List */}
        <div className="divide-y divide-[var(--eco-border)] md:hidden">
          {filteredLogs.length === 0 ? (
            <div className="px-5 py-8 text-center text-xs text-[var(--eco-muted)]">
              No matching gateway logs found.
            </div>
          ) : (
            filteredLogs.slice(0, 20).map((log) => {
              const statusMeta = getLogStatusDisplay(log.status);
              const isExpanded = expandedLogId === log.id;
              const totalTokens = log.promptTokens + log.completionTokens;
              return (
                <div key={`mob-log-${log.id}`} className="p-4 text-xs">
                  <button
                    type="button"
                    onClick={() => setExpandedLogId(isExpanded ? null : log.id)}
                    aria-expanded={isExpanded}
                    className="flex min-h-[44px] w-full items-start justify-between gap-2 text-left"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono font-semibold text-[var(--eco-text)]">
                        {log.requestedAlias} → {log.routedProviderName}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-[var(--eco-muted)]">
                        {formatRelativeTime(log.timestamp, serverTime)} · {log.virtualKeyName}
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono tabular-nums">
                      <div className={`font-semibold ${statusMeta.tone}`}>{statusMeta.label}</div>
                      <div className="text-[11px] text-[var(--eco-muted)]">
                        {log.latencyMs}ms · {totalTokens.toLocaleString()} tok
                      </div>
                    </div>
                  </button>
                  {isExpanded && (
                    <div className="mt-2 space-y-2 rounded border border-[var(--eco-border)] bg-[var(--eco-bg)] p-3 font-mono text-[11px]">
                      <div className="text-[var(--eco-muted)]">
                        ID: <span className="text-[var(--eco-text)]">{log.id}</span>
                      </div>
                      <div className="text-[var(--eco-muted)]">
                        Model: <span className="text-[var(--eco-text)]">{log.upstreamModel}</span>
                      </div>
                      <div className="text-[var(--eco-muted)]">
                        Cost:{' '}
                        <span className="text-[var(--eco-text)]">
                          ${log.costUsd.toFixed(4)} ({log.costStatus ?? 'estimated'})
                        </span>
                      </div>
                      {log.errorMessage && (
                        <div className="text-[#ef5350]">{log.errorMessage}</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
