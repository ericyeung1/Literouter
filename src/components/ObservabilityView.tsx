import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type { RouterSettings } from '../gateway/types';
import type { AlertWebhookFormat, AppObservabilitySummary } from '../gateway/observability';
import {
  AdminAuthRequiredError,
  fetchObservability,
  purgeGatewayLogs,
  testAlertWebhook,
  type ObservabilityResponse,
} from '../lib/api';

interface ObservabilityViewProps {
  router: RouterSettings;
  onSaveRouter: (patch: Partial<RouterSettings>) => Promise<void>;
  onAuthError: () => void;
  onNotify: (message: string, tone?: 'ok' | 'error') => void;
  onRefreshOverview: () => Promise<void>;
}

type RollupTab = 'app' | 'alias' | 'user';

function formatRelative(ts: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

export function ObservabilityView({
  router,
  onSaveRouter,
  onAuthError,
  onNotify,
  onRefreshOverview,
}: ObservabilityViewProps) {
  const [data, setData] = useState<ObservabilityResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rollupTab, setRollupTab] = useState<RollupTab>('app');

  const [webhookUrl, setWebhookUrl] = useState(router.alertWebhookUrl ?? '');
  const [webhookFormat, setWebhookFormat] = useState<AlertWebhookFormat>(
    router.alertWebhookFormat ?? 'generic',
  );
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [purgingMode, setPurgingMode] = useState<string | null>(null);

  useEffect(() => {
    setWebhookUrl(router.alertWebhookUrl ?? '');
    setWebhookFormat(router.alertWebhookFormat ?? 'generic');
  }, [router.alertWebhookUrl, router.alertWebhookFormat]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetchObservability();
      setData(resp);
      setError(null);
    } catch (err: unknown) {
      if (err instanceof AdminAuthRequiredError) {
        onAuthError();
        return;
      }
      setError(err instanceof Error ? err.message : 'Unable to load observability metrics.');
    } finally {
      setLoading(false);
    }
  }, [onAuthError]);

  useEffect(() => {
    void load();
  }, [load]);

  const rollupRows = useMemo<Array<[string, AppObservabilitySummary]>>(() => {
    if (!data) return [];
    const source =
      rollupTab === 'app'
        ? data.metrics.byApp
        : rollupTab === 'alias'
          ? data.metrics.byAlias
          : data.metrics.byUser;
    return Object.entries(source).sort((a, b) => b[1].requests - a[1].requests);
  }, [data, rollupTab]);

  async function handleSaveWebhook(e: React.FormEvent) {
    e.preventDefault();
    setSavingWebhook(true);
    try {
      await onSaveRouter({
        alertWebhookUrl: webhookUrl.trim(),
        alertWebhookFormat: webhookFormat,
      });
      await load();
    } finally {
      setSavingWebhook(false);
    }
  }

  async function handleTestWebhook() {
    if (!webhookUrl.trim()) {
      onNotify('Enter a webhook URL before sending a test alert.', 'error');
      return;
    }
    setTestingWebhook(true);
    try {
      const resp = await testAlertWebhook({
        webhookUrl: webhookUrl.trim(),
        format: webhookFormat,
      });
      if (resp.ok) {
        onNotify(
          `Test webhook delivered (HTTP ${resp.result.statusCode ?? 200}, format=${webhookFormat}).`,
        );
      } else {
        onNotify(resp.result.error || 'Webhook delivery failed.', 'error');
      }
      await load();
    } catch (err: unknown) {
      if (err instanceof AdminAuthRequiredError) {
        onAuthError();
        return;
      }
      onNotify(err instanceof Error ? err.message : 'Webhook test failed.', 'error');
    } finally {
      setTestingWebhook(false);
    }
  }

  async function handlePurge(mode: 'redact-prompts' | 'delete-all' | 'older-than') {
    setPurgingMode(mode);
    try {
      const result = await purgeGatewayLogs(
        mode,
        mode === 'older-than' ? 24 * 60 * 60 * 1000 : undefined,
      );
      onNotify(
        mode === 'redact-prompts'
          ? `Redacted raw prompt payloads from ${result.affected} log entries.`
          : mode === 'older-than'
            ? `Purged ${result.affected} log entries older than 24h.`
            : `Deleted ${result.affected} log entries and vacuumed SQLite store.`,
      );
      await Promise.all([load(), onRefreshOverview()]);
    } catch (err: unknown) {
      if (err instanceof AdminAuthRequiredError) {
        onAuthError();
        return;
      }
      onNotify(err instanceof Error ? err.message : 'Log purge failed.', 'error');
    } finally {
      setPurgingMode(null);
    }
  }

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="eco-card h-24 animate-pulse" />
          ))}
        </div>
        <div className="eco-card h-64 animate-pulse" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div role="alert" className="eco-card border-[#ef5350]/50 p-6">
        <h2 className="text-base font-semibold text-[#ef5350]">Unable to load observability data</h2>
        <p className="mt-1 text-sm text-[var(--eco-muted)]">{error}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="mt-4 inline-flex h-10 items-center gap-2 rounded-[var(--eco-radius)] bg-[var(--eco-accent)] px-4 text-xs font-medium text-white hover:opacity-90"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Retry
        </button>
      </div>
    );
  }

  if (!data) return null;

  const { metrics, alerts, recentSecurityEvents, recentAuditEvents, serverTime } = data;
  const totalSpend = metrics.confirmedSpendUsd + metrics.estimatedSpendUsd;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-[var(--eco-text)]">
            Observability, Spend Attribution &amp; Alerts
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[var(--eco-muted)]">
            Latency &amp; TTFT percentiles, provider-confirmed vs estimated spend split, active
            operational alerts, webhook notifications, and privacy retention controls.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex h-10 items-center gap-2 rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-surface)] px-3.5 text-xs font-medium text-[var(--eco-text)] transition-colors hover:border-[var(--eco-accent)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Metrics
        </button>
      </div>

      {/* Top 4-Card Telemetry Strip */}
      <section aria-label="Observability latency and cost summary">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div className="eco-card p-4">
            <div className="flex items-center justify-between text-xs text-[var(--eco-muted)]">
              <span>End-to-End Latency</span>
              <span className="font-mono tabular-nums">avg {metrics.avgLatencyMs}ms</span>
            </div>
            <div className="mt-2 font-mono text-xl font-semibold tabular-nums text-[var(--eco-text)]">
              P50 {metrics.p50LatencyMs}ms
            </div>
            <div className="mt-1 font-mono text-xs tabular-nums text-[var(--eco-muted)]">
              P95 {metrics.p95LatencyMs}ms · P99 {metrics.p99LatencyMs}ms
            </div>
          </div>

          <div className="eco-card p-4">
            <div className="flex items-center justify-between text-xs text-[var(--eco-muted)]">
              <span>Streaming TTFT</span>
              <span className="font-mono tabular-nums">avg {metrics.avgTtftMs}ms</span>
            </div>
            <div className="mt-2 font-mono text-xl font-semibold tabular-nums text-[var(--eco-text)]">
              {metrics.p50TtftMs > 0 ? `P50 ${metrics.p50TtftMs}ms` : '—'}
            </div>
            <div className="mt-1 font-mono text-xs tabular-nums text-[var(--eco-muted)]">
              {metrics.p95TtftMs > 0
                ? `P95 ${metrics.p95TtftMs}ms`
                : 'No streaming TTFT samples yet'}
            </div>
          </div>

          <div className="eco-card p-4">
            <div className="flex items-center justify-between text-xs text-[var(--eco-muted)]">
              <span>Error &amp; Cancel Rates</span>
              <span className="font-mono tabular-nums">{metrics.totalRequests} req</span>
            </div>
            <div className="mt-2 flex items-baseline gap-3 font-mono text-xl font-semibold tabular-nums">
              <span
                className={
                  metrics.errorRatePct >= 5 ? 'text-[var(--eco-down)]' : 'text-[var(--eco-up)]'
                }
              >
                {metrics.errorRatePct}% err
              </span>
              <span className="text-sm font-medium text-[var(--eco-muted)]">
                {metrics.cancellationRatePct}% cancel
              </span>
            </div>
            <div className="mt-1 font-mono text-xs tabular-nums text-[var(--eco-muted)]">
              {metrics.cancelledRequests} cancelled · {metrics.residualBillingPossibleCount} residual-bill risk
            </div>
          </div>

          <div className="eco-card p-4">
            <div className="flex items-center justify-between text-xs text-[var(--eco-muted)]">
              <span>Spend Breakdown</span>
              <span className="font-mono tabular-nums">{data.pricingVersion}</span>
            </div>
            <div className="mt-2 font-mono text-xl font-semibold tabular-nums text-[var(--eco-text)]">
              ${totalSpend.toFixed(4)}
            </div>
            <div className="mt-1 font-mono text-xs tabular-nums text-[var(--eco-muted)]">
              <span className="text-[var(--eco-up)]">
                ${metrics.confirmedSpendUsd.toFixed(4)} confirmed
              </span>{' '}
              · ${metrics.estimatedSpendUsd.toFixed(4)} est
              {metrics.missingUsageCount > 0 ? ` · ${metrics.missingUsageCount} missing` : ''}
            </div>
          </div>
        </div>
      </section>

      {/* Active Alerts & Push Webhook Configuration */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Active Alerts */}
        <div className="eco-card p-5">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--eco-border)] pb-3">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-[var(--eco-accent)]" />
              <h3 className="text-sm font-semibold text-[var(--eco-text)]">
                Active Operational &amp; Security Alerts ({alerts.length})
              </h3>
            </div>
            <span className="shrink-0 whitespace-nowrap font-mono text-xs text-[var(--eco-muted)]">
              Prometheus: <code className="text-[var(--eco-text)]">GET /metrics</code>
            </span>
          </div>

          {alerts.length === 0 ? (
            <div className="mt-4 flex items-center gap-3 rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)]/60 p-4 text-xs text-[var(--eco-muted)]">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--eco-up)]" />
              <span>
                All error rates, key budgets, provider circuits, and persistence checks are within
                configured thresholds.
              </span>
            </div>
          ) : (
            <ul className="mt-3 space-y-2.5">
              {alerts.map((alert, idx) => (
                <li
                  key={`${alert.code}-${alert.subject ?? 'global'}-${idx}`}
                  className={`rounded-[var(--eco-radius)] border p-3 text-xs ${
                    alert.severity === 'critical'
                      ? 'border-[#ef5350]/50 bg-[#ef5350]/10'
                      : 'border-amber-500/40 bg-amber-500/10'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono font-semibold uppercase">
                      <AlertTriangle
                        className={`h-3.5 w-3.5 ${
                          alert.severity === 'critical' ? 'text-[#ef5350]' : 'text-amber-400'
                        }`}
                      />
                      <span
                        className={
                          alert.severity === 'critical' ? 'text-[#ef5350]' : 'text-amber-400'
                        }
                      >
                        {alert.severity}
                      </span>
                      <span className="text-[var(--eco-text)]">{alert.code}</span>
                    </span>
                    {alert.subject && (
                      <span className="font-mono text-[11px] text-[var(--eco-muted)]">
                        {alert.subject}
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 text-[var(--eco-text)]">{alert.message}</p>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Webhook Delivery Settings */}
        <form onSubmit={handleSaveWebhook} className="eco-card p-5">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--eco-border)] pb-3">
            <h3 className="text-sm font-semibold text-[var(--eco-text)]">
              Push Alert Webhook Delivery
            </h3>
            <span className="font-mono text-[11px] text-[var(--eco-muted)]">
              Slack · Discord · Generic JSON
            </span>
          </div>

          <p className="mt-3 text-xs text-[var(--eco-muted)]">
            Automatically dispatches deduplicated alerts on sustained error spikes, budget caps,
            circuit-breaker trips, and key misuse events.
          </p>

          <div className="mt-4 space-y-3">
            <div>
              <label
                htmlFor="alert-webhook-url"
                className="block text-xs font-medium text-[var(--eco-text)]"
              >
                Webhook Endpoint URL
              </label>
              <input
                id="alert-webhook-url"
                type="url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://hooks.slack.com/services/..."
                className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 font-mono text-xs text-[var(--eco-text)] placeholder:text-[var(--eco-muted)] focus:border-[var(--eco-accent)] focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="alert-webhook-format"
                className="block text-xs font-medium text-[var(--eco-text)]"
              >
                Payload Format
              </label>
              <select
                id="alert-webhook-format"
                value={webhookFormat}
                onChange={(e) => setWebhookFormat(e.target.value as AlertWebhookFormat)}
                className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 text-xs text-[var(--eco-text)] focus:border-[var(--eco-accent)] focus:outline-none"
              >
                <option value="generic">Generic JSON (Literouter schema)</option>
                <option value="slack">Slack Incoming Webhook (Blocks)</option>
                <option value="discord">Discord Webhook (Embeds)</option>
              </select>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleTestWebhook()}
              disabled={testingWebhook || !webhookUrl.trim()}
              className="inline-flex h-10 items-center gap-1.5 rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3.5 text-xs font-medium text-[var(--eco-text)] hover:border-[var(--eco-accent)] disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {testingWebhook ? 'Sending…' : 'Send Test Webhook'}
            </button>
            <button
              type="submit"
              disabled={savingWebhook}
              className="inline-flex h-10 items-center rounded-[var(--eco-radius)] bg-[var(--eco-accent)] px-4 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {savingWebhook ? 'Saving…' : 'Save Webhook'}
            </button>
          </div>
        </form>
      </section>

      {/* Spend & Token Rollups by App / Alias / User */}
      <section className="eco-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--eco-border)] px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold text-[var(--eco-text)]">
              Usage &amp; Spend Attribution Rollups
            </h3>
            <p className="mt-0.5 text-xs text-[var(--eco-muted)]">
              Aggregated across persisted gateway telemetry with confirmed vs estimated cost split.
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Rollup dimension"
            className="flex items-center gap-1 rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] p-1"
          >
            {(
              [
                { id: 'app', label: 'By App' },
                { id: 'alias', label: 'By Alias' },
                { id: 'user', label: 'By User' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={rollupTab === tab.id}
                onClick={() => setRollupTab(tab.id)}
                className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  rollupTab === tab.id
                    ? 'bg-[var(--eco-accent)] text-white'
                    : 'text-[var(--eco-muted)] hover:text-[var(--eco-text)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {rollupRows.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-[var(--eco-muted)]">
            No attribution telemetry recorded yet.
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--eco-border)] text-[var(--eco-muted)]">
                    <th className="px-5 py-3 font-medium">
                      {rollupTab === 'app'
                        ? 'App ID'
                        : rollupTab === 'alias'
                          ? 'Model Alias'
                          : 'Attributed User'}
                    </th>
                    <th className="px-4 py-3 text-right font-medium">Requests</th>
                    <th className="px-4 py-3 text-right font-medium">Errors / Cancelled</th>
                    <th className="px-4 py-3 text-right font-medium">Tokens (In / Out)</th>
                    <th className="px-4 py-3 text-right font-medium">Confirmed USD</th>
                    <th className="px-5 py-3 text-right font-medium">Estimated USD</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--eco-border)]/70">
                  {rollupRows.map(([key, row]) => (
                    <tr key={key} className="hover:bg-[var(--eco-bg)]/40">
                      <td className="px-5 py-3 font-mono font-medium text-[var(--eco-text)]">
                        {key}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[var(--eco-text)]">
                        {row.requests.toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[var(--eco-muted)]">
                        <span className={row.errors > 0 ? 'text-[var(--eco-down)]' : ''}>
                          {row.errors} err
                        </span>{' '}
                        · {row.cancelled} cxl
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[var(--eco-text)]">
                        {row.totalTokens.toLocaleString()}{' '}
                        <span className="text-[11px] text-[var(--eco-muted)]">
                          ({row.promptTokens.toLocaleString()} / {row.completionTokens.toLocaleString()})
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[var(--eco-up)]">
                        ${row.confirmedSpendUsd.toFixed(4)}
                      </td>
                      <td className="px-5 py-3 text-right font-mono tabular-nums text-[var(--eco-text)]">
                        ${row.estimatedSpendUsd.toFixed(4)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List */}
            <div className="divide-y divide-[var(--eco-border)] md:hidden">
              {rollupRows.map(([key, row]) => (
                <div key={key} className="space-y-2 p-4 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono font-semibold text-[var(--eco-text)]">
                      {key}
                    </span>
                    <span className="font-mono tabular-nums text-[var(--eco-muted)]">
                      {row.requests.toLocaleString()} req
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                    <div className="text-[var(--eco-muted)]">
                      Tokens:{' '}
                      <span className="text-[var(--eco-text)]">
                        {row.totalTokens.toLocaleString()}
                      </span>
                    </div>
                    <div className="text-right text-[var(--eco-muted)]">
                      <span className={row.errors > 0 ? 'text-[var(--eco-down)]' : ''}>
                        {row.errors} err
                      </span>{' '}
                      · {row.cancelled} cxl
                    </div>
                    <div className="text-[var(--eco-up)]">
                      Confirmed: ${row.confirmedSpendUsd.toFixed(4)}
                    </div>
                    <div className="text-right text-[var(--eco-text)]">
                      Est: ${row.estimatedSpendUsd.toFixed(4)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      {/* Privacy Retention Controls + Security / Audit Trails */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Privacy & Retention */}
        <div className="eco-card p-5">
          <div className="flex items-center gap-2 border-b border-[var(--eco-border)] pb-3">
            <Trash2 className="h-4 w-4 text-[var(--eco-accent)]" />
            <h3 className="text-sm font-semibold text-[var(--eco-text)]">
              Privacy &amp; Log Retention
            </h3>
          </div>

          <div className="mt-3 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-[var(--eco-muted)]">Raw Prompt Logging</span>
              <span
                className={`font-mono font-medium ${
                  data.privacy.logRawPrompts ? 'text-amber-400' : 'text-[var(--eco-up)]'
                }`}
              >
                {data.privacy.logRawPrompts ? 'Enabled' : 'Disabled (Default)'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--eco-muted)]">Semantic Cache</span>
              <span
                className={`font-mono font-medium ${
                  data.privacy.enableSemanticCache ? 'text-amber-400' : 'text-[var(--eco-up)]'
                }`}
              >
                {data.privacy.enableSemanticCache ? 'Enabled (Tenant-Scoped)' : 'Off (Default)'}
              </span>
            </div>
          </div>

          <div className="mt-4 flex flex-col gap-2 border-t border-[var(--eco-border)] pt-4">
            <button
              type="button"
              disabled={purgingMode !== null}
              onClick={() => void handlePurge('redact-prompts')}
              className="h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 text-xs font-medium text-[var(--eco-text)] hover:border-[var(--eco-accent)] disabled:opacity-50"
            >
              {purgingMode === 'redact-prompts' ? 'Redacting…' : 'Redact Stored Prompts'}
            </button>
            <button
              type="button"
              disabled={purgingMode !== null}
              onClick={() => void handlePurge('older-than')}
              className="h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 text-xs font-medium text-[var(--eco-text)] hover:border-[var(--eco-accent)] disabled:opacity-50"
            >
              {purgingMode === 'older-than' ? 'Purging…' : 'Delete Logs Older Than 24h'}
            </button>
            <button
              type="button"
              disabled={purgingMode !== null}
              onClick={() => void handlePurge('delete-all')}
              className="h-10 w-full rounded-[var(--eco-radius)] border border-[#ef5350]/50 bg-[#ef5350]/10 px-3 text-xs font-medium text-[#ef5350] hover:bg-[#ef5350]/20 disabled:opacity-50"
            >
              {purgingMode === 'delete-all' ? 'Purging…' : 'Delete All Logs & Vacuum SQLite'}
            </button>
          </div>
        </div>

        {/* Security Events */}
        <div className="eco-card p-5">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--eco-border)] pb-3">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-[#ef5350]" />
              <h3 className="text-sm font-semibold text-[var(--eco-text)]">
                Security Events ({recentSecurityEvents.length})
              </h3>
            </div>
          </div>

          {recentSecurityEvents.length === 0 ? (
            <p className="mt-4 text-xs text-[var(--eco-muted)]">
              No auth failures, forged headers, or policy violations recorded.
            </p>
          ) : (
            <ul className="mt-3 max-h-64 space-y-2 overflow-y-auto pr-1 text-xs">
              {recentSecurityEvents.slice(0, 20).map((ev) => (
                <li
                  key={ev.id}
                  className="rounded border border-[var(--eco-border)] bg-[var(--eco-bg)]/60 p-2.5"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                    <span className="font-semibold text-[#ef5350]">{ev.type}</span>
                    <span className="text-[var(--eco-muted)]">
                      {formatRelative(ev.timestamp, serverTime)}
                    </span>
                  </div>
                  <p className="mt-1 break-words text-[var(--eco-text)]">{ev.detail}</p>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Admin Audit Trail */}
        <div className="eco-card p-5">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--eco-border)] pb-3">
            <h3 className="text-sm font-semibold text-[var(--eco-text)]">
              Admin Audit Trail ({recentAuditEvents.length})
            </h3>
          </div>

          {recentAuditEvents.length === 0 ? (
            <p className="mt-4 text-xs text-[var(--eco-muted)]">
              Administrative mutations (key rotations, router updates, purges) appear here.
            </p>
          ) : (
            <ul className="mt-3 max-h-64 space-y-2 overflow-y-auto pr-1 text-xs">
              {recentAuditEvents.slice(0, 20).map((ev) => (
                <li
                  key={ev.id}
                  className="rounded border border-[var(--eco-border)] bg-[var(--eco-bg)]/60 p-2.5"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                    <span className="font-semibold text-[var(--eco-accent)]">{ev.action}</span>
                    <span className="text-[var(--eco-muted)]">
                      {formatRelative(ev.timestamp, serverTime)}
                    </span>
                  </div>
                  <p className="mt-1 break-words text-[var(--eco-text)]">{ev.detail}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
