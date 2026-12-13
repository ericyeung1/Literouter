import { useMemo, useState } from 'react';
import { Check, Copy, Plus, RefreshCw, RotateCcw, ShieldOff, Trash2, X } from 'lucide-react';
import type {
  ModelAliasGroup,
  ProviderConfig,
  RequestLogEntry,
  VirtualKeyRecord,
} from '../gateway/types';
import type { CreateKeyPayload } from '../lib/api';

interface VirtualKeysViewProps {
  virtualKeys: VirtualKeyRecord[];
  providers: ProviderConfig[];
  modelGroups: ModelAliasGroup[];
  logs: RequestLogEntry[];
  onCreateKey: (payload: CreateKeyPayload) => Promise<string>;
  onRotateKey: (keyId: string, overlapSec: number) => Promise<string>;
  onRevokeKey: (keyId: string) => Promise<void>;
  onPatchKey: (
    keyId: string,
    patch: Partial<VirtualKeyRecord> & { resetUsage?: boolean },
  ) => Promise<void>;
  onDeleteKey: (keyId: string) => Promise<void>;
}

export function VirtualKeysView({
  virtualKeys,
  providers,
  modelGroups,
  logs,
  onCreateKey,
  onRotateKey,
  onRevokeKey,
  onPatchKey,
  onDeleteKey,
}: VirtualKeysViewProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [name, setName] = useState('');
  const [team, setTeam] = useState('Engineering');
  const [appId, setAppId] = useState('');
  const [environment, setEnvironment] = useState<'local' | 'staging' | 'production'>('staging');
  const [rpmLimit, setRpmLimit] = useState('30');
  const [tpmLimit, setTpmLimit] = useState('60000');
  const [maxOutputTokens, setMaxOutputTokens] = useState('4096');
  const [maxConcurrentRequests, setMaxConcurrentRequests] = useState('10');
  const [perUserRpmLimit, setPerUserRpmLimit] = useState('20');
  const [allowUserAttribution, setAllowUserAttribution] = useState(true);
  const [dailyBudget, setDailyBudget] = useState('5.00');
  const [monthlyBudget, setMonthlyBudget] = useState('50.00');
  const [hardBudgetCap, setHardBudgetCap] = useState(true);
  const [allAliasesAllowed, setAllAliasesAllowed] = useState(true);
  const [selectedAliases, setSelectedAliases] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [freshToken, setFreshToken] = useState<{ token: string; label: string } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);

  const spendByProviderId = useMemo(() => {
    const map = new Map<string, number>();
    for (const log of logs) {
      if (!log.routedProviderId) continue;
      map.set(log.routedProviderId, (map.get(log.routedProviderId) ?? 0) + (log.costUsd || 0));
    }
    return map;
  }, [logs]);

  function toggleAliasSelection(alias: string) {
    setSelectedAliases((prev) =>
      prev.includes(alias) ? prev.filter((a) => a !== alias) : [...prev, alias],
    );
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);

    if (name.trim().length < 2) {
      setFormError('Key label must be at least 2 characters.');
      return;
    }
    const rpm = Number(rpmLimit);
    const tpm = Number(tpmLimit);
    if (!Number.isFinite(rpm) || rpm < 1) {
      setFormError('RPM limit must be a positive number (minimum 1).');
      return;
    }
    if (!Number.isFinite(tpm) || tpm < 100) {
      setFormError('TPM limit must be at least 100 tokens/minute.');
      return;
    }
    if (!allAliasesAllowed && selectedAliases.length === 0) {
      setFormError('Select at least one allowed model alias, or allow all aliases (*).');
      return;
    }

    const parsedMaxOut = Number(maxOutputTokens);
    const parsedMaxConc = Number(maxConcurrentRequests);
    const parsedPerUserRpm = Number(perUserRpmLimit);

    setCreating(true);
    try {
      const token = await onCreateKey({
        name: name.trim(),
        team: team.trim() || 'General',
        appId: appId.trim() || undefined,
        environment,
        rpmLimit: Math.round(rpm),
        tpmLimit: Math.round(tpm),
        maxOutputTokens:
          Number.isFinite(parsedMaxOut) && parsedMaxOut > 0 ? Math.round(parsedMaxOut) : undefined,
        maxConcurrentRequests:
          Number.isFinite(parsedMaxConc) && parsedMaxConc > 0
            ? Math.round(parsedMaxConc)
            : undefined,
        perUserRpmLimit:
          Number.isFinite(parsedPerUserRpm) && parsedPerUserRpm > 0
            ? Math.round(parsedPerUserRpm)
            : undefined,
        allowUserAttribution,
        dailyBudgetUsd: Math.max(0, Number(dailyBudget) || 0),
        monthlyBudgetUsd: Math.max(0, Number(monthlyBudget) || 0),
        hardBudgetCap,
        allowedAliases: allAliasesAllowed ? ['*'] : selectedAliases,
      });
      setFreshToken({
        token,
        label: `Virtual Key "${name.trim()}" Created — Copy Now (Stored Hashed on Server)`,
      });
      setCopiedToken(false);
      setName('');
      setAppId('');
      setShowCreateForm(false);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Unable to create virtual key.');
    } finally {
      setCreating(false);
    }
  }

  async function handleRotate(key: VirtualKeyRecord) {
    setBusyKeyId(key.id);
    try {
      const rotatedToken = await onRotateKey(key.id, 300);
      setFreshToken({
        token: rotatedToken,
        label: `Rotated Key for "${key.name}" (Old key expires in 300s overlap window)`,
      });
      setCopiedToken(false);
    } finally {
      setBusyKeyId(null);
    }
  }

  async function handleRevoke(key: VirtualKeyRecord) {
    setBusyKeyId(key.id);
    try {
      await onRevokeKey(key.id);
    } finally {
      setBusyKeyId(null);
    }
  }

  async function copyFreshToken() {
    if (!freshToken) return;
    try {
      await navigator.clipboard.writeText(freshToken.token);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  }

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-[var(--eco-text)]">
            Virtual Keys, Quotas &amp; Cost Tracking
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[var(--eco-muted)]">
            Issue scoped non-admin inference keys per application and environment. Enforce
            per-key RPM/TPM ceilings, output token caps, concurrency limits, per-user attribution,
            overlap rotation, and USD budget caps.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setFormError(null);
            setShowCreateForm((v) => !v);
          }}
          className="inline-flex h-10 items-center gap-2 rounded-[var(--eco-radius)] bg-[var(--eco-accent)] px-4 text-sm font-medium text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--eco-accent)] whitespace-nowrap shrink-0"
        >
          {showCreateForm ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          {showCreateForm ? 'Close Form' : 'Create Virtual Key'}
        </button>
      </div>

      {/* One-time generated or rotated token banner */}
      {freshToken && (
        <div
          role="status"
          data-testid="fresh-key-banner"
          className="rounded-[var(--eco-radius)] border border-[#26a69a]/50 bg-[#26a69a]/10 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#26a69a]">{freshToken.label}</div>
              <div className="mt-1 break-all font-mono text-sm text-[var(--eco-text)]">
                {freshToken.token}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void copyFreshToken()}
                className="inline-flex h-10 items-center gap-1.5 rounded-[var(--eco-radius)] bg-[#26a69a] px-3.5 text-xs font-medium text-white hover:opacity-90"
              >
                {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedToken ? 'Copied' : 'Copy Token'}
              </button>
              <button
                type="button"
                onClick={() => setFreshToken(null)}
                aria-label="Dismiss newly created key notice"
                className="h-10 rounded-[var(--eco-radius)] border border-[var(--eco-border)] px-3 text-xs font-medium text-[var(--eco-text)] hover:border-[var(--eco-accent)]"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Key Form */}
      {showCreateForm && (
        <form onSubmit={handleCreateSubmit} noValidate className="eco-card p-5">
          <h3 className="text-base font-semibold text-[var(--eco-text)]">
            Mint Scoped Virtual Inference Key
          </h3>

          {formError && (
            <div
              role="alert"
              className="mt-3 rounded-[var(--eco-radius)] border border-[#ef5350]/50 bg-[#ef5350]/10 px-3.5 py-2.5 text-xs font-medium text-[#ef5350]"
            >
              {formError}
            </div>
          )}

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            <div>
              <label htmlFor="vk-name" className="block text-xs font-medium text-[var(--eco-text)]">
                Key Label
              </label>
              <input
                id="vk-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g., terminal-staging"
                className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 text-sm text-[var(--eco-text)] focus:border-[var(--eco-accent)] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="vk-appid" className="block text-xs font-medium text-[var(--eco-text)]">
                App ID (L02 Attribution)
              </label>
              <input
                id="vk-appid"
                type="text"
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                placeholder="e.g., terminal or stratlab"
                className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 font-mono text-xs text-[var(--eco-text)] focus:border-[var(--eco-accent)] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="vk-env" className="block text-xs font-medium text-[var(--eco-text)]">
                Environment
              </label>
              <select
                id="vk-env"
                value={environment}
                onChange={(e) =>
                  setEnvironment(e.target.value as 'local' | 'staging' | 'production')
                }
                className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 text-xs text-[var(--eco-text)] focus:border-[var(--eco-accent)] focus:outline-none"
              >
                <option value="local">local</option>
                <option value="staging">staging</option>
                <option value="production">production</option>
              </select>
            </div>

            <div>
              <label htmlFor="vk-team" className="block text-xs font-medium text-[var(--eco-text)]">
                Team / Owner
              </label>
              <input
                id="vk-team"
                type="text"
                value={team}
                onChange={(e) => setTeam(e.target.value)}
                placeholder="e.g., Trading Platform"
                className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 text-sm text-[var(--eco-text)] focus:border-[var(--eco-accent)] focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="vk-rpm" className="block text-xs font-medium text-[var(--eco-text)]">
                  Rate Limit (RPM)
                </label>
                <input
                  id="vk-rpm"
                  type="number"
                  min={1}
                  value={rpmLimit}
                  onChange={(e) => setRpmLimit(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 font-mono text-sm tabular-nums text-[var(--eco-text)]"
                />
              </div>
              <div>
                <label htmlFor="vk-tpm" className="block text-xs font-medium text-[var(--eco-text)]">
                  Token Limit (TPM)
                </label>
                <input
                  id="vk-tpm"
                  type="number"
                  min={100}
                  step={1000}
                  value={tpmLimit}
                  onChange={(e) => setTpmLimit(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 font-mono text-sm tabular-nums text-[var(--eco-text)]"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label
                  htmlFor="vk-max-output"
                  className="block text-xs font-medium text-[var(--eco-text)]"
                >
                  Max Out Tok
                </label>
                <input
                  id="vk-max-output"
                  type="number"
                  min={64}
                  step={256}
                  value={maxOutputTokens}
                  onChange={(e) => setMaxOutputTokens(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-2.5 font-mono text-xs tabular-nums text-[var(--eco-text)]"
                />
              </div>
              <div>
                <label
                  htmlFor="vk-concurrency"
                  className="block text-xs font-medium text-[var(--eco-text)]"
                >
                  Max Conc.
                </label>
                <input
                  id="vk-concurrency"
                  type="number"
                  min={1}
                  max={500}
                  value={maxConcurrentRequests}
                  onChange={(e) => setMaxConcurrentRequests(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-2.5 font-mono text-xs tabular-nums text-[var(--eco-text)]"
                />
              </div>
              <div>
                <label
                  htmlFor="vk-user-rpm"
                  className="block text-xs font-medium text-[var(--eco-text)]"
                >
                  User RPM
                </label>
                <input
                  id="vk-user-rpm"
                  type="number"
                  min={1}
                  value={perUserRpmLimit}
                  onChange={(e) => setPerUserRpmLimit(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-2.5 font-mono text-xs tabular-nums text-[var(--eco-text)]"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="vk-daily-budget"
                  className="block text-xs font-medium text-[var(--eco-text)]"
                >
                  Daily Cap ($)
                </label>
                <input
                  id="vk-daily-budget"
                  type="number"
                  min={0}
                  step="0.50"
                  value={dailyBudget}
                  onChange={(e) => setDailyBudget(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 font-mono text-sm tabular-nums text-[var(--eco-text)]"
                />
              </div>
              <div>
                <label
                  htmlFor="vk-monthly-budget"
                  className="block text-xs font-medium text-[var(--eco-text)]"
                >
                  Monthly Cap ($)
                </label>
                <input
                  id="vk-monthly-budget"
                  type="number"
                  min={0}
                  step="1.00"
                  value={monthlyBudget}
                  onChange={(e) => setMonthlyBudget(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 font-mono text-sm tabular-nums text-[var(--eco-text)]"
                />
              </div>
            </div>

            <div className="md:col-span-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--eco-text)]">
                  Allowed Model Aliases
                </span>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--eco-muted)]">
                  <input
                    type="checkbox"
                    checked={allAliasesAllowed}
                    onChange={(e) => setAllAliasesAllowed(e.target.checked)}
                    className="h-4 w-4 accent-[#2962ff]"
                  />
                  Allow all aliases (*)
                </label>
              </div>
              {!allAliasesAllowed && (
                <div className="mt-2 flex flex-wrap gap-1.5 rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] p-2.5">
                  {modelGroups.map((g) => {
                    const checked = selectedAliases.includes(g.alias);
                    return (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => toggleAliasSelection(g.alias)}
                        aria-pressed={checked}
                        className={`rounded border px-2.5 py-1 font-mono text-xs transition-colors ${
                          checked
                            ? 'border-[var(--eco-accent)] bg-[var(--eco-accent)]/20 text-[var(--eco-text)]'
                            : 'border-[var(--eco-border)] text-[var(--eco-muted)] hover:text-[var(--eco-text)]'
                        }`}
                      >
                        {g.alias}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--eco-border)] pt-4">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--eco-text)]">
                <input
                  type="checkbox"
                  checked={hardBudgetCap}
                  onChange={(e) => setHardBudgetCap(e.target.checked)}
                  className="h-4 w-4 accent-[#2962ff]"
                />
                Enforce HTTP 402 hard budget cap
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--eco-text)]">
                <input
                  type="checkbox"
                  checked={allowUserAttribution}
                  onChange={(e) => setAllowUserAttribution(e.target.checked)}
                  className="h-4 w-4 accent-[#2962ff]"
                />
                Allow backend <code className="font-mono">X-App-User-Id</code> attribution
              </label>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowCreateForm(false)}
                className="h-10 rounded-[var(--eco-radius)] border border-[var(--eco-border)] px-4 text-xs font-medium text-[var(--eco-text)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creating}
                className="h-10 rounded-[var(--eco-radius)] bg-[var(--eco-accent)] px-4 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {creating ? 'Creating…' : 'Generate Virtual Key'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Virtual Keys Table (Desktop) + Card List (Mobile) */}
      <section className="eco-card">
        <div className="border-b border-[var(--eco-border)] px-5 py-4">
          <h3 className="text-base font-semibold text-[var(--eco-text)]">
            Active Virtual Keys ({virtualKeys.length})
          </h3>
        </div>

        {/* Desktop Table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-[var(--eco-border)] text-xs font-medium text-[var(--eco-muted)]">
                <th className="px-5 py-3">Key, App &amp; Env</th>
                <th className="px-4 py-3">Allowed Scope &amp; Limits</th>
                <th className="px-4 py-3 text-right">Live Window (60s)</th>
                <th className="px-4 py-3 text-right">Total Usage</th>
                <th className="px-4 py-3 text-right">Spend / Cap</th>
                <th className="px-5 py-3 text-right">Lifecycle Controls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--eco-border)]/70">
              {virtualKeys.map((key) => {
                const liveRpm = key.recentWindow.length;
                const liveTpm = key.recentWindow.reduce((sum, s) => sum + s.tokens, 0);
                const rpmPct = Math.min(100, Math.round((liveRpm / Math.max(1, key.rpmLimit)) * 100));
                const isBusy = busyKeyId === key.id;

                return (
                  <tr key={key.id} className="transition-colors hover:bg-[var(--eco-bg)]/40">
                    <td className="px-5 py-3.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-[var(--eco-text)]">{key.name}</span>
                        <span
                          className={`text-xs font-medium ${
                            key.active ? 'text-[#26a69a]' : 'text-[#ef5350]'
                          }`}
                        >
                          {key.active ? 'Active' : 'Revoked'}
                        </span>
                        {key.environment && (
                          <span className="font-mono text-[11px] text-[var(--eco-muted)]">
                            [{key.environment}]
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 font-mono text-xs text-[var(--eco-muted)]">
                        {key.keyPrefix} · {key.appId ? `app=${key.appId}` : key.team}
                        {key.expiresAt ? ' · expiring' : ''}
                      </div>
                    </td>

                    <td className="px-4 py-3.5 font-mono text-xs text-[var(--eco-text)]">
                      <div>{key.allowedAliases.join(', ')}</div>
                      <div className="mt-0.5 text-[11px] text-[var(--eco-muted)]">
                        {key.maxOutputTokens ? `maxOut ${key.maxOutputTokens}` : 'no out cap'}
                        {key.maxConcurrentRequests ? ` · conc ${key.maxConcurrentRequests}` : ''}
                        {key.perUserRpmLimit ? ` · user ${key.perUserRpmLimit} RPM` : ''}
                      </div>
                    </td>

                    <td className="px-4 py-3.5 text-right">
                      <div className="inline-flex flex-col items-end gap-1 font-mono text-xs tabular-nums">
                        <span className="text-[var(--eco-text)]">
                          {liveRpm}/{key.rpmLimit} RPM
                        </span>
                        <span className="text-[11px] text-[var(--eco-muted)]">
                          {liveTpm.toLocaleString()}/{key.tpmLimit.toLocaleString()} TPM
                        </span>
                        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--eco-border)]">
                          <div
                            className={`h-full ${rpmPct >= 90 ? 'bg-[#ef5350]' : 'bg-[#2962ff]'}`}
                            style={{ width: `${rpmPct}%` }}
                          />
                        </div>
                      </div>
                    </td>

                    <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums">
                      <div className="text-[var(--eco-text)]">
                        {key.totalRequests.toLocaleString()} req
                      </div>
                      <div className="text-[11px] text-[var(--eco-muted)]">
                        {(key.totalTokens / 1000).toFixed(1)}k tok
                      </div>
                    </td>

                    <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums">
                      <div className="text-[var(--eco-text)]">
                        ${key.totalCostUsd.toFixed(4)} / ${key.monthlyBudgetUsd.toFixed(0)} cap
                      </div>
                      <div className="text-[11px] text-[#26a69a]">
                        saved ${key.estimatedSavedUsd.toFixed(2)}
                      </div>
                    </td>

                    <td className="px-5 py-3.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void onPatchKey(key.id, { resetUsage: true })}
                          aria-label={`Reset rate window for ${key.name}`}
                          title="Reset 60s window & daily spend"
                          className="flex h-8 w-8 items-center justify-center rounded border border-[var(--eco-border)] text-[var(--eco-muted)] hover:border-[var(--eco-accent)] hover:text-[var(--eco-text)] disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </button>
                        {key.active && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRotate(key)}
                            aria-label={`Rotate ${key.name} with 300s overlap`}
                            title="Rotate key with 300s overlap window"
                            className="inline-flex h-8 items-center gap-1 rounded border border-[var(--eco-border)] px-2.5 text-xs font-medium text-[var(--eco-text)] hover:border-[var(--eco-accent)] whitespace-nowrap disabled:opacity-50"
                          >
                            <RefreshCw className="h-3 w-3" />
                            Rotate
                          </button>
                        )}
                        {key.active ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRevoke(key)}
                            aria-label={`Revoke ${key.name}`}
                            className="inline-flex h-8 items-center gap-1 rounded border border-[#ef5350]/50 px-2.5 text-xs font-medium text-[#ef5350] hover:bg-[#ef5350]/10 whitespace-nowrap disabled:opacity-50"
                          >
                            <ShieldOff className="h-3 w-3" />
                            Revoke
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void onPatchKey(key.id, { active: true })}
                            aria-label={`Reactivate ${key.name}`}
                            className="h-8 rounded border border-[#26a69a]/50 px-2.5 text-xs font-medium text-[#26a69a] hover:bg-[#26a69a]/10 whitespace-nowrap disabled:opacity-50"
                          >
                            Enable
                          </button>
                        )}
                        {key.id !== 'vk-local-dev' && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void onDeleteKey(key.id)}
                            aria-label={`Delete ${key.name}`}
                            className="flex h-8 w-8 items-center justify-center rounded border border-[var(--eco-border)] text-[var(--eco-muted)] hover:border-[#ef5350] hover:text-[#ef5350] disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Mobile Cards */}
        <div className="divide-y divide-[var(--eco-border)] md:hidden">
          {virtualKeys.map((key) => {
            const liveRpm = key.recentWindow.length;
            const isBusy = busyKeyId === key.id;
            return (
              <div key={key.id} className="space-y-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-semibold text-sm text-[var(--eco-text)]">
                        {key.name}
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          key.active ? 'text-[#26a69a]' : 'text-[#ef5350]'
                        }`}
                      >
                        {key.active ? 'Active' : 'Revoked'}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-[var(--eco-muted)]">
                      {key.keyPrefix} · {key.appId || key.team}
                      {key.environment ? ` · ${key.environment}` : ''}
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs tabular-nums text-[var(--eco-text)]">
                    <div>
                      {liveRpm}/{key.rpmLimit} RPM
                    </div>
                    <div className="text-[11px] text-[var(--eco-muted)]">
                      ${key.totalCostUsd.toFixed(4)} / ${key.monthlyBudgetUsd.toFixed(0)}
                    </div>
                  </div>
                </div>

                <div className="font-mono text-[11px] text-[var(--eco-muted)]">
                  Aliases: <span className="text-[var(--eco-text)]">{key.allowedAliases.join(', ')}</span>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void onPatchKey(key.id, { resetUsage: true })}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--eco-radius)] border border-[var(--eco-border)] px-3 text-xs font-medium text-[var(--eco-text)]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset
                  </button>
                  {key.active && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleRotate(key)}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--eco-radius)] border border-[var(--eco-border)] px-3 text-xs font-medium text-[var(--eco-text)]"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Rotate
                    </button>
                  )}
                  {key.active ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleRevoke(key)}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--eco-radius)] border border-[#ef5350]/50 px-3 text-xs font-medium text-[#ef5350]"
                    >
                      <ShieldOff className="h-3.5 w-3.5" />
                      Revoke
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onPatchKey(key.id, { active: true })}
                      className="inline-flex min-h-[44px] items-center rounded-[var(--eco-radius)] border border-[#26a69a]/50 px-3 text-xs font-medium text-[#26a69a]"
                    >
                      Enable
                    </button>
                  )}
                  {key.id !== 'vk-local-dev' && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onDeleteKey(key.id)}
                      aria-label={`Delete ${key.name}`}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--eco-radius)] border border-[var(--eco-border)] text-[var(--eco-muted)] hover:text-[#ef5350]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Cost & Savings Breakdown by Provider */}
      <section className="eco-card">
        <div className="border-b border-[var(--eco-border)] px-5 py-4">
          <h3 className="text-base font-semibold text-[var(--eco-text)]">
            Provider Cost &amp; Commercial Savings Ledger
          </h3>
          <p className="mt-0.5 text-xs text-[var(--eco-muted)]">
            Compares real measured provider spend (computed from logged token cost or provider
            per-1M rates) against commercial baseline pricing.
          </p>
        </div>

        {/* Desktop Table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-[var(--eco-border)] text-xs font-medium text-[var(--eco-muted)]">
                <th className="px-5 py-3">Provider</th>
                <th className="px-4 py-3 text-right">Requests</th>
                <th className="px-4 py-3 text-right">Tokens Processed</th>
                <th className="px-4 py-3 text-right">Error Rate</th>
                <th className="px-4 py-3 text-right">Actual / Est. Cost</th>
                <th className="px-5 py-3 text-right">Est. Commercial Value Saved</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--eco-border)]/70">
              {providers
                .filter((p) => p.totalRequests > 0)
                .sort((a, b) => b.totalTokens - a.totalTokens)
                .map((p) => {
                  const errRate =
                    p.totalRequests > 0
                      ? ((p.totalErrors / p.totalRequests) * 100).toFixed(1)
                      : '0.0';
                  const loggedSpend = spendByProviderId.get(p.id);
                  const blendedRatePer1M = (p.inputCostPer1M + p.outputCostPer1M) / 2;
                  const computedCost =
                    loggedSpend !== undefined
                      ? loggedSpend
                      : (p.totalTokens / 1_000_000) * blendedRatePer1M;
                  const saved = Math.max(
                    0,
                    (p.totalTokens / 1_000_000) * p.commercialBaselinePer1M - computedCost,
                  );
                  return (
                    <tr key={p.id}>
                      <td className="px-5 py-3 font-medium text-[var(--eco-text)]">{p.name}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-[var(--eco-text)]">
                        {p.totalRequests.toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-[var(--eco-text)]">
                        {p.totalTokens.toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-[var(--eco-muted)]">
                        {errRate}%
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-[var(--eco-text)]">
                        ${computedCost.toFixed(4)}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs font-medium tabular-nums text-[#26a69a]">
                        ${saved.toFixed(2)}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>

        {/* Mobile Cards */}
        <div className="divide-y divide-[var(--eco-border)] md:hidden">
          {providers
            .filter((p) => p.totalRequests > 0)
            .sort((a, b) => b.totalTokens - a.totalTokens)
            .map((p) => {
              const errRate =
                p.totalRequests > 0 ? ((p.totalErrors / p.totalRequests) * 100).toFixed(1) : '0.0';
              const loggedSpend = spendByProviderId.get(p.id);
              const blendedRatePer1M = (p.inputCostPer1M + p.outputCostPer1M) / 2;
              const computedCost =
                loggedSpend !== undefined
                  ? loggedSpend
                  : (p.totalTokens / 1_000_000) * blendedRatePer1M;
              const saved = Math.max(
                0,
                (p.totalTokens / 1_000_000) * p.commercialBaselinePer1M - computedCost,
              );
              return (
                <div key={p.id} className="space-y-1.5 p-4 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--eco-text)]">{p.name}</span>
                    <span className="font-mono tabular-nums text-[#26a69a]">
                      saved ${saved.toFixed(2)}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1 font-mono text-[11px] tabular-nums text-[var(--eco-muted)]">
                    <div>{p.totalRequests.toLocaleString()} req</div>
                    <div className="text-right">{p.totalTokens.toLocaleString()} tok</div>
                    <div>Err: {errRate}%</div>
                    <div className="text-right text-[var(--eco-text)]">
                      Cost: ${computedCost.toFixed(4)}
                    </div>
                  </div>
                </div>
              );
            })}
        </div>
      </section>
    </div>
  );
}
