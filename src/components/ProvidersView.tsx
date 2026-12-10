import { useMemo, useState } from 'react';
import { ExternalLink, KeyRound, Lock, Plus, Search, Trash2, X } from 'lucide-react';
import { parseContextWindowTokens } from '../gateway/engine';
import type { ProviderCategory, ProviderConfig } from '../gateway/types';
import type { CreateProviderPayload } from '../lib/api';

interface ProvidersViewProps {
  providers: ProviderConfig[];
  busyProviderId: string | null;
  onPatchProvider: (
    providerId: string,
    patch: Partial<ProviderConfig> & { resetCircuit?: boolean },
  ) => Promise<void>;
  onCreateProvider: (payload: CreateProviderPayload) => Promise<void>;
  onAddSecret: (providerId: string, label: string, secret: string) => Promise<void>;
  onRemoveSecret: (providerId: string, secretId: string) => Promise<void>;
}

const CATEGORY_TABS: Array<{
  id: 'all' | ProviderCategory | 'long-context' | 'ready';
  label: string;
}> = [
  { id: 'all', label: 'All Providers' },
  { id: 'no-api-key', label: 'No API Key Needed' },
  { id: 'long-context', label: 'Long Context (128k–1M)' },
  { id: 'lpu-wafer', label: 'Fastest LPU / Wafer' },
  { id: 'open-source-host', label: 'Open-Source Hosts' },
  { id: 'aggregator', label: 'Free Aggregators' },
  { id: 'cloud-free-tier', label: 'Cloud Free Tiers' },
  { id: 'ready', label: 'Ready to Route' },
];

export function ProvidersView({
  providers,
  busyProviderId,
  onPatchProvider,
  onCreateProvider,
  onAddSecret,
  onRemoveSecret,
}: ProvidersViewProps) {
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [showAddForm, setShowAddForm] = useState(false);

  // Encrypted UI Secret Vault drawer state per provider
  const [openVaultProviderId, setOpenVaultProviderId] = useState<string | null>(null);
  const [secretLabel, setSecretLabel] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [secretError, setSecretError] = useState<string | null>(null);
  const [savingSecret, setSavingSecret] = useState(false);

  // Custom provider form state
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customEnvVar, setCustomEnvVar] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [customRpm, setCustomRpm] = useState('20');
  const [customSummary, setCustomSummary] = useState('');
  const [customRequiresKey, setCustomRequiresKey] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const filteredProviders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return providers.filter((p) => {
      if (categoryFilter === 'ready' && !p.credentialReady) return false;
      if (categoryFilter === 'long-context' && parseContextWindowTokens(p.contextWindow) < 128_000) {
        return false;
      }
      if (
        categoryFilter !== 'all' &&
        categoryFilter !== 'ready' &&
        categoryFilter !== 'long-context' &&
        p.category !== categoryFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.envVarName.toLowerCase().includes(q) ||
        p.freeTierSummary.toLowerCase().includes(q) ||
        p.contextWindow.toLowerCase().includes(q) ||
        p.recommendedModels.some((m) => m.toLowerCase().includes(q))
      );
    });
  }, [providers, categoryFilter, search]);

  const keylessCount = useMemo(
    () => providers.filter((p) => !p.requiresApiKey).length,
    [providers],
  );
  const longCtxCount = useMemo(
    () => providers.filter((p) => parseContextWindowTokens(p.contextWindow) >= 128_000).length,
    [providers],
  );

  async function handleAddSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!customName.trim()) {
      setFormError('Provider name is required.');
      return;
    }
    if (!customUrl.trim()) {
      setFormError('HTTPS Base URL is required.');
      return;
    }
    if (customRequiresKey && !customEnvVar.trim()) {
      setFormError('Server environment variable name is required.');
      return;
    }
    if (!customModel.trim()) {
      setFormError('Default model ID is required.');
      return;
    }

    setSubmitting(true);
    try {
      await onCreateProvider({
        name: customName.trim(),
        baseUrl: customUrl.trim(),
        envVarName: customRequiresKey ? customEnvVar.trim().toUpperCase() : 'OPTIONAL_KEY',
        defaultModel: customModel.trim(),
        rpmLimit: Number(customRpm) || 20,
        freeTierSummary: customSummary.trim(),
        requiresApiKey: customRequiresKey,
      });
      setCustomName('');
      setCustomUrl('');
      setCustomEnvVar('');
      setCustomModel('');
      setCustomRpm('20');
      setCustomSummary('');
      setCustomRequiresKey(true);
      setShowAddForm(false);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Unable to add provider.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSaveSecret(e: React.FormEvent, providerId: string) {
    e.preventDefault();
    setSecretError(null);
    if (secretValue.trim().length < 4) {
      setSecretError('Enter a valid secret value (minimum 4 characters).');
      return;
    }
    setSavingSecret(true);
    try {
      await onAddSecret(providerId, secretLabel.trim(), secretValue.trim());
      setSecretLabel('');
      setSecretValue('');
    } catch (err: unknown) {
      setSecretError(err instanceof Error ? err.message : 'Unable to save secret to vault.');
    } finally {
      setSavingSecret(false);
    }
  }

  function renderCredentialStatus(provider: ProviderConfig): { text: string; tone: string } {
    if (!provider.requiresApiKey) {
      return {
        text: provider.localNetworkOnly
          ? 'No Key Needed · Local Docker'
          : 'No API Key Needed',
        tone: 'text-emerald-600 dark:text-emerald-400',
      };
    }
    if (provider.protocol === 'gemini-sdk') {
      return provider.envConfigured
        ? {
            text: `Server Env Ready (${provider.envVarName})`,
            tone: 'text-emerald-600 dark:text-emerald-400',
          }
        : {
            text: `Server Env Managed (${provider.envVarName})`,
            tone: 'text-amber-600 dark:text-amber-400',
          };
    }
    const vaultCount = provider.vaultSecrets?.length ?? 0;
    if (vaultCount > 0 && provider.envConfigured) {
      return {
        text: `Vault (${vaultCount}) + Env Rotating`,
        tone: 'text-emerald-600 dark:text-emerald-400',
      };
    }
    if (vaultCount > 0) {
      return {
        text: `Encrypted Vault (${vaultCount} ${vaultCount === 1 ? 'secret' : 'secrets'})`,
        tone: 'text-emerald-600 dark:text-emerald-400',
      };
    }
    if (provider.envConfigured) {
      return {
        text: `Detected (${provider.envVarName})`,
        tone: 'text-emerald-600 dark:text-emerald-400',
      };
    }
    return {
      text: `Add Secret in Vault or ${provider.envVarName}`,
      tone: 'text-slate-500 dark:text-slate-400',
    };
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
            Free, Keyless &amp; Long-Context Provider Directory ({providers.length})
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-slate-600 dark:text-slate-400">
            {keylessCount} zero-key providers (Pollinations, LLM7, Hack Club AI, OVHcloud, Ollama,
            LM Studio) plus {providers.length - keylessCount} free-tier &amp; trial-credit clouds —
            including {longCtxCount} long-context pools (128k to 1M tokens). Store secrets in the
            AES-256-GCM vault for automatic multi-account 429 rotation.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setFormError(null);
            setShowAddForm((prev) => !prev);
          }}
          className="inline-flex h-10 items-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-medium text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap shrink-0"
        >
          {showAddForm ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          {showAddForm ? 'Close Form' : 'Add Custom Provider'}
        </button>
      </div>

      {/* Add Custom Provider Form */}
      {showAddForm && (
        <form
          onSubmit={handleAddSubmit}
          noValidate
          className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
        >
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
            Register OpenAI-Compatible Provider
          </h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Specify a public HTTPS endpoint. Loopback and private IP addresses are blocked.
          </p>

          {formError && (
            <div
              role="alert"
              className="mt-4 rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
            >
              {formError}
            </div>
          )}

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            <div>
              <label
                htmlFor="custom-provider-name"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Provider Name
              </label>
              <input
                id="custom-provider-name"
                type="text"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="e.g., Fireworks Free Tier"
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="custom-provider-url"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                OpenAI-Compatible HTTPS Base URL
              </label>
              <input
                id="custom-provider-url"
                type="url"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="https://api.fireworks.ai/inference/v1"
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="custom-provider-env"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Env Variable Name {customRequiresKey ? '' : '(Optional)'}
              </label>
              <input
                id="custom-provider-env"
                type="text"
                value={customEnvVar}
                disabled={!customRequiresKey}
                onChange={(e) => setCustomEnvVar(e.target.value)}
                placeholder="FIREWORKS_API_KEY"
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-xs uppercase text-slate-900 disabled:opacity-50 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="custom-provider-model"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Default Upstream Model ID
              </label>
              <input
                id="custom-provider-model"
                type="text"
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
                placeholder="accounts/fireworks/models/llama-v3p3-70b-instruct"
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="custom-provider-rpm"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Free Tier RPM Ceiling
              </label>
              <input
                id="custom-provider-rpm"
                type="number"
                min={1}
                max={10000}
                value={customRpm}
                onChange={(e) => setCustomRpm(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="custom-provider-summary"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Quota Notes (Optional)
              </label>
              <input
                id="custom-provider-summary"
                type="text"
                value={customSummary}
                onChange={(e) => setCustomSummary(e.target.value)}
                placeholder="e.g., Anonymous free endpoint · 20 RPM"
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={!customRequiresKey}
                onChange={(e) => setCustomRequiresKey(!e.target.checked)}
                className="h-4 w-4 accent-blue-600"
              />
              No API key required (anonymous public endpoint)
            </label>

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="h-9 rounded-md border border-slate-300 px-4 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="h-9 rounded-md bg-blue-600 px-4 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {submitting ? 'Saving…' : 'Save Provider'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Filter Tabs & Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80"
          role="tablist"
          aria-label="Filter providers by category"
        >
          {CATEGORY_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={categoryFilter === tab.id}
              onClick={() => setCategoryFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
                categoryFilter === tab.id
                  ? 'bg-white text-blue-700 ring-1 ring-slate-200/90 shadow-xs dark:bg-slate-700 dark:text-white dark:ring-slate-600'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <label htmlFor="provider-catalog-search" className="sr-only">
            Search free providers or models
          </label>
          <input
            id="provider-catalog-search"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search providers or models…"
            className="h-10 w-64 rounded-md border border-slate-300 bg-white pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
        </div>
      </div>

      {/* Providers Directory List */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        {filteredProviders.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
            No providers match the current filter.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {filteredProviders.map((provider) => {
              const isBusy = busyProviderId === provider.id;
              const credStatus = renderCredentialStatus(provider);
              const isVaultOpen = openVaultProviderId === provider.id;
              const canManageVault = provider.protocol !== 'gemini-sdk';
              const vaultSecrets = provider.vaultSecrets ?? [];

              return (
                <div key={provider.id} className="px-5 py-4">
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-center">
                    {/* Provider Name, Free Tier Limits, Open Models */}
                    <div className="lg:col-span-5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {provider.name}
                        </h3>
                        <span className="text-xs text-slate-400" aria-hidden="true">
                          ·
                        </span>
                        <span className={`text-xs font-medium ${credStatus.tone}`}>
                          {credStatus.text}
                        </span>
                      </div>

                      <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                        {provider.freeTierSummary}
                      </p>

                      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        <span>Models:</span>
                        {provider.recommendedModels.map((model, idx) => (
                          <span key={model}>
                            <span className="text-slate-700 dark:text-slate-300">{model}</span>
                            {idx < provider.recommendedModels.length - 1 && (
                              <span className="ml-2 text-slate-300 dark:text-slate-600">/</span>
                            )}
                          </span>
                        ))}
                      </div>
                    </div>

                    {/* Base Endpoint & Context */}
                    <div className="lg:col-span-3">
                      <div
                        className="truncate font-mono text-xs text-slate-600 dark:text-slate-300"
                        title={provider.baseUrl}
                      >
                        {provider.baseUrl}
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                        <span className="font-mono tabular-nums">
                          {provider.contextWindow} ctx
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {provider.avgLatencyMs}ms avg
                        </span>
                        <span aria-hidden="true">·</span>
                        <a
                          href={provider.docsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400"
                        >
                          Docs
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                    </div>

                    {/* Inline Priority, RPM, Secret Vault & Enable Controls */}
                    <div className="flex flex-wrap items-center gap-2.5 lg:col-span-4 lg:justify-end">
                      {canManageVault && (
                        <button
                          type="button"
                          onClick={() => {
                            setSecretError(null);
                            setSecretLabel('');
                            setSecretValue('');
                            setOpenVaultProviderId(isVaultOpen ? null : provider.id);
                          }}
                          aria-expanded={isVaultOpen}
                          aria-label={`Set secret for ${provider.name}`}
                          className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap ${
                            isVaultOpen
                              ? 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-950/40 dark:text-blue-300'
                              : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                          }`}
                        >
                          <KeyRound className="h-3.5 w-3.5" />
                          {vaultSecrets.length > 0
                            ? `Vault (${vaultSecrets.length})`
                            : provider.requiresApiKey
                              ? 'Set Secret'
                              : 'Optional Secret'}
                        </button>
                      )}

                      <div className="flex items-center gap-1">
                        <label
                          htmlFor={`prio-${provider.id}`}
                          className="text-xs text-slate-500 dark:text-slate-400"
                        >
                          Prio
                        </label>
                        <select
                          id={`prio-${provider.id}`}
                          value={provider.priority}
                          disabled={isBusy}
                          onChange={(e) =>
                            onPatchProvider(provider.id, { priority: Number(e.target.value) })
                          }
                          className="h-8 rounded-md border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        >
                          {[1, 2, 3, 4, 5].map((n) => (
                            <option key={n} value={n}>
                              P{n}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="flex items-center gap-1">
                        <label
                          htmlFor={`rpm-${provider.id}`}
                          className="text-xs text-slate-500 dark:text-slate-400"
                        >
                          RPM
                        </label>
                        <input
                          id={`rpm-${provider.id}`}
                          type="number"
                          min={1}
                          max={10000}
                          defaultValue={provider.rpmLimit}
                          disabled={isBusy}
                          onBlur={(e) => {
                            const val = Number(e.target.value);
                            if (Number.isFinite(val) && val >= 1 && val !== provider.rpmLimit) {
                              onPatchProvider(provider.id, { rpmLimit: val });
                            }
                          }}
                          className="h-8 w-16 rounded-md border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        />
                      </div>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          onPatchProvider(provider.id, { enabled: !provider.enabled })
                        }
                        aria-label={
                          provider.enabled
                            ? `Disable ${provider.name}`
                            : `Enable ${provider.name}`
                        }
                        className={`h-8 rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap ${
                          provider.enabled
                            ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-700'
                            : 'border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        {provider.enabled ? 'Enabled' : 'Disabled'}
                      </button>
                    </div>
                  </div>

                  {/* Inline Encrypted Secret Vault Panel (Write-Only, AES-256-GCM Multi-Key Rotation) */}
                  {isVaultOpen && canManageVault && (
                    <div
                      data-testid={`vault-panel-${provider.id}`}
                      className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/50"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                          <Lock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                          Encrypted Server Secret Vault — {provider.name}
                        </div>
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          AES-256-GCM at rest · Write-only · Add multiple keys for 429 rotation
                        </span>
                      </div>

                      {vaultSecrets.length > 0 && (
                        <ul className="mt-3 divide-y divide-slate-200 border-y border-slate-200 dark:divide-slate-700 dark:border-slate-700">
                          {vaultSecrets.map((sec) => (
                            <li
                              key={sec.id}
                              className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                            >
                              <div className="flex items-center gap-3">
                                <span className="font-medium text-slate-900 dark:text-slate-100">
                                  {sec.label}
                                </span>
                                <span className="font-mono text-slate-500 dark:text-slate-400">
                                  {sec.hint}
                                </span>
                              </div>
                              <div className="flex items-center gap-3">
                                <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                  {sec.requestsServed} calls
                                </span>
                                <button
                                  type="button"
                                  onClick={() => onRemoveSecret(provider.id, sec.id)}
                                  aria-label={`Remove secret ${sec.label} from ${provider.name}`}
                                  className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  Remove
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}

                      <form
                        onSubmit={(e) => handleSaveSecret(e, provider.id)}
                        noValidate
                        className="mt-3 flex flex-wrap items-end gap-3"
                      >
                        <div className="min-w-[160px] flex-1">
                          <label
                            htmlFor={`vault-label-${provider.id}`}
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                          >
                            Account Label
                          </label>
                          <input
                            id={`vault-label-${provider.id}`}
                            type="text"
                            value={secretLabel}
                            onChange={(e) => setSecretLabel(e.target.value)}
                            placeholder="e.g., Free Account #1"
                            className="mt-1 h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          />
                        </div>

                        <div className="min-w-[240px] flex-[2]">
                          <label
                            htmlFor={`vault-secret-${provider.id}`}
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                          >
                            Provider Secret (Encrypted on Save, Never Shown Again)
                          </label>
                          <input
                            id={`vault-secret-${provider.id}`}
                            type="password"
                            autoComplete="off"
                            value={secretValue}
                            onChange={(e) => setSecretValue(e.target.value)}
                            placeholder={`Paste ${provider.envVarName} secret…`}
                            className="mt-1 h-9 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          />
                        </div>

                        <button
                          type="submit"
                          disabled={savingSecret}
                          className="h-9 rounded-md bg-blue-600 px-4 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
                        >
                          {savingSecret ? 'Encrypting…' : 'Save to Vault'}
                        </button>
                      </form>

                      {secretError && (
                        <div
                          role="alert"
                          className="mt-2.5 text-xs font-medium text-red-600 dark:text-red-400"
                        >
                          {secretError}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
