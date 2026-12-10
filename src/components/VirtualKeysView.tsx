import { useState } from 'react';
import { Check, Copy, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import type { ModelAliasGroup, ProviderConfig, VirtualKeyRecord } from '../gateway/types';
import type { CreateKeyPayload } from '../lib/api';

interface VirtualKeysViewProps {
  virtualKeys: VirtualKeyRecord[];
  providers: ProviderConfig[];
  modelGroups: ModelAliasGroup[];
  onCreateKey: (payload: CreateKeyPayload) => Promise<string>;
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
  onCreateKey,
  onPatchKey,
  onDeleteKey,
}: VirtualKeysViewProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [name, setName] = useState('');
  const [team, setTeam] = useState('Engineering');
  const [rpmLimit, setRpmLimit] = useState('30');
  const [tpmLimit, setTpmLimit] = useState('60000');
  const [dailyBudget, setDailyBudget] = useState('5.00');
  const [monthlyBudget, setMonthlyBudget] = useState('50.00');
  const [hardBudgetCap, setHardBudgetCap] = useState(true);
  const [aliasScope, setAliasScope] = useState<string>('*');
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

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

    setCreating(true);
    try {
      const token = await onCreateKey({
        name: name.trim(),
        team: team.trim() || 'General',
        rpmLimit: Math.round(rpm),
        tpmLimit: Math.round(tpm),
        dailyBudgetUsd: Math.max(0, Number(dailyBudget) || 0),
        monthlyBudgetUsd: Math.max(0, Number(monthlyBudget) || 0),
        hardBudgetCap,
        allowedAliases: aliasScope === '*' ? ['*'] : [aliasScope],
      });
      setFreshToken(token);
      setCopiedToken(false);
      setName('');
      setShowCreateForm(false);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Unable to create virtual key.');
    } finally {
      setCreating(false);
    }
  }

  async function copyFreshToken() {
    if (!freshToken) return;
    try {
      await navigator.clipboard.writeText(freshToken);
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
          <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
            Virtual Keys, Rate Limits &amp; Cost Tracking
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-slate-600 dark:text-slate-400">
            Issue scoped gateway tokens for your apps, CI runners, and IDE tools. Each key enforces
            independent sliding-window RPM/TPM ceilings and USD budget caps on{' '}
            <code className="font-mono text-xs text-slate-800 dark:text-slate-200">
              /v1/chat/completions
            </code>
            .
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setFormError(null);
            setShowCreateForm((v) => !v);
          }}
          className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-medium text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap shrink-0"
        >
          {showCreateForm ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          {showCreateForm ? 'Close Form' : 'Create Virtual Key'}
        </button>
      </div>

      {/* One-time generated token banner */}
      {freshToken && (
        <div
          role="status"
          data-testid="fresh-key-banner"
          className="rounded-lg border border-emerald-300 bg-emerald-50 p-4 dark:border-emerald-800 dark:bg-emerald-950/40"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                Virtual Key Created — Copy Now (Stored Hashed on Server)
              </div>
              <div className="mt-1 font-mono text-sm text-emerald-950 dark:text-emerald-100">
                {freshToken}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={copyFreshToken}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-emerald-700 px-3.5 text-xs font-medium text-white hover:bg-emerald-800"
              >
                {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedToken ? 'Copied' : 'Copy Token'}
              </button>
              <button
                type="button"
                onClick={() => setFreshToken(null)}
                aria-label="Dismiss newly created key notice"
                className="h-9 rounded-md border border-emerald-300 px-3 text-xs font-medium text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:text-emerald-200 dark:hover:bg-emerald-900/50"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Key Form */}
      {showCreateForm && (
        <form
          onSubmit={handleCreateSubmit}
          noValidate
          className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
        >
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
            Mint Scoped Virtual Gateway Key
          </h3>

          {formError && (
            <div
              role="alert"
              className="mt-3 rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
            >
              {formError}
            </div>
          )}

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            <div>
              <label
                htmlFor="vk-name"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Key Label
              </label>
              <input
                id="vk-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g., staging-agent-service"
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="vk-team"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Team / Application
              </label>
              <input
                id="vk-team"
                type="text"
                value={team}
                onChange={(e) => setTeam(e.target.value)}
                placeholder="e.g., Backend Platform"
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="vk-alias"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Allowed Model Aliases
              </label>
              <select
                id="vk-alias"
                value={aliasScope}
                onChange={(e) => setAliasScope(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="*">All aliases (*)</option>
                {modelGroups.map((g) => (
                  <option key={g.id} value={g.alias}>
                    {g.alias} only
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="vk-rpm"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Rate Limit (RPM)
              </label>
              <input
                id="vk-rpm"
                type="number"
                min={1}
                value={rpmLimit}
                onChange={(e) => setRpmLimit(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="vk-tpm"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Token Limit (TPM)
              </label>
              <input
                id="vk-tpm"
                type="number"
                min={100}
                step={1000}
                value={tpmLimit}
                onChange={(e) => setTpmLimit(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="vk-daily-budget"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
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
                  className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div>
                <label
                  htmlFor="vk-monthly-budget"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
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
                  className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={hardBudgetCap}
                onChange={(e) => setHardBudgetCap(e.target.checked)}
                className="h-4 w-4 accent-blue-600"
              />
              Return HTTP 402 automatically when daily or monthly budget cap is reached
            </label>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowCreateForm(false)}
                className="h-9 rounded-md border border-slate-300 px-4 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creating}
                className="h-9 rounded-md bg-blue-600 px-4 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {creating ? 'Creating…' : 'Generate Virtual Key'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Virtual Keys Table */}
      <section className="rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
            Active Virtual Keys ({virtualKeys.length})
          </h3>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <th className="px-5 py-3">Key &amp; Team</th>
                <th className="px-4 py-3">Allowed Scope</th>
                <th className="px-4 py-3 text-right">Live Window (60s)</th>
                <th className="px-4 py-3 text-right">Total Usage</th>
                <th className="px-4 py-3 text-right">Spend / Saved</th>
                <th className="px-5 py-3 text-right">Controls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {virtualKeys.map((key) => {
                const liveRpm = key.recentWindow.length;
                const liveTpm = key.recentWindow.reduce((sum, s) => sum + s.tokens, 0);
                const rpmPct = Math.min(100, Math.round((liveRpm / Math.max(1, key.rpmLimit)) * 100));

                return (
                  <tr
                    key={key.id}
                    className="transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                  >
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          {key.name}
                        </span>
                        <span
                          className={`text-xs font-medium ${
                            key.active
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {key.active ? 'Active' : 'Revoked'}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-xs text-slate-500 dark:text-slate-400">
                        {key.keyPrefix} · {key.team}
                      </div>
                    </td>

                    <td className="px-4 py-3.5 font-mono text-xs text-slate-600 dark:text-slate-300">
                      {key.allowedAliases.join(', ')}
                    </td>

                    <td className="px-4 py-3.5 text-right">
                      <div className="inline-flex flex-col items-end gap-1 font-mono text-xs tabular-nums">
                        <span className="text-slate-900 dark:text-slate-100">
                          {liveRpm}/{key.rpmLimit} RPM
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {liveTpm.toLocaleString()}/{key.tpmLimit.toLocaleString()} TPM
                        </span>
                        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                          <div
                            className={`h-full ${rpmPct >= 90 ? 'bg-red-500' : 'bg-blue-600'}`}
                            style={{ width: `${rpmPct}%` }}
                          />
                        </div>
                      </div>
                    </td>

                    <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums">
                      <div className="text-slate-900 dark:text-slate-100">
                        {key.totalRequests.toLocaleString()} req
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {(key.totalTokens / 1000).toFixed(1)}k tok
                      </div>
                    </td>

                    <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums">
                      <div className="text-slate-900 dark:text-slate-100">
                        ${key.totalCostUsd.toFixed(2)} / ${key.monthlyBudgetUsd.toFixed(0)} cap
                      </div>
                      <div className="text-[11px] text-emerald-600 dark:text-emerald-400">
                        saved ${key.estimatedSavedUsd.toFixed(2)}
                      </div>
                    </td>

                    <td className="px-5 py-3.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onPatchKey(key.id, { resetUsage: true })}
                          aria-label={`Reset rate window for ${key.name}`}
                          title="Reset 60s window & daily spend"
                          className="flex h-8 w-8 items-center justify-center rounded-md border border-slate-300 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onPatchKey(key.id, { active: !key.active })}
                          aria-label={
                            key.active ? `Revoke ${key.name}` : `Reactivate ${key.name}`
                          }
                          className="h-8 rounded-md border border-slate-300 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          {key.active ? 'Revoke' : 'Enable'}
                        </button>
                        {key.id !== 'vk-local-dev' && (
                          <button
                            type="button"
                            onClick={() => onDeleteKey(key.id)}
                            aria-label={`Delete ${key.name}`}
                            className="flex h-8 w-8 items-center justify-center rounded-md border border-slate-300 text-slate-400 hover:border-red-300 hover:text-red-600 dark:border-slate-700 dark:hover:border-red-700 dark:hover:text-red-400"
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
      </section>

      {/* Cost & Savings Breakdown by Provider */}
      <section className="rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
            Provider Cost &amp; Commercial Savings Ledger
          </h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Compares actual free-tier spend ($0.00) against equivalent commercial token pricing.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <th className="px-5 py-3">Provider</th>
                <th className="px-4 py-3 text-right">Requests</th>
                <th className="px-4 py-3 text-right">Tokens Processed</th>
                <th className="px-4 py-3 text-right">Error Rate</th>
                <th className="px-4 py-3 text-right">Actual Cost</th>
                <th className="px-5 py-3 text-right">Est. Commercial Value Saved</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {providers
                .filter((p) => p.totalRequests > 0)
                .sort((a, b) => b.totalTokens - a.totalTokens)
                .map((p) => {
                  const errRate =
                    p.totalRequests > 0
                      ? ((p.totalErrors / p.totalRequests) * 100).toFixed(1)
                      : '0.0';
                  const saved = (p.totalTokens / 1_000_000) * p.commercialBaselinePer1M;
                  return (
                    <tr key={p.id}>
                      <td className="px-5 py-3 font-medium text-slate-900 dark:text-slate-100">
                        {p.name}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {p.totalRequests.toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {p.totalTokens.toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {errRate}%
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        $0.00
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs font-medium tabular-nums text-emerald-700 dark:text-emerald-400">
                        ${saved.toFixed(2)}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
