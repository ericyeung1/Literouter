import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Container,
  GitBranch,
  KeyRound,
  Menu,
  Moon,
  Server,
  Sun,
  X,
} from 'lucide-react';
import type {
  GatewayOverviewResponse,
  ModelAliasGroup,
  ProviderConfig,
  RouterSettings,
  VirtualKeyRecord,
} from './gateway/types';
import {
  addProviderSecret,
  clearGatewayCache,
  createCustomProvider,
  createModelGroup,
  createVirtualKey,
  deleteModelGroup,
  deleteVirtualKey,
  fetchOverview,
  removeProviderSecret,
  runDryRunTrace,
  updateModelGroup,
  updateProvider,
  updateRouterSettings,
  updateVirtualKey,
  type CreateKeyPayload,
  type CreateProviderPayload,
} from './lib/api';
import { OverviewView } from './components/OverviewView';
import { ProvidersView } from './components/ProvidersView';
import { RoutingView } from './components/RoutingView';
import { VirtualKeysView } from './components/VirtualKeysView';
import { DockerExportView } from './components/DockerExportView';

type NavSection = 'overview' | 'providers' | 'routing' | 'keys' | 'docker';

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  breadcrumb: string;
  icon: typeof Activity;
}> = [
  { id: 'overview', label: 'Overview', breadcrumb: 'Overview', icon: Activity },
  { id: 'providers', label: 'Providers', breadcrumb: 'Free Providers', icon: Server },
  { id: 'routing', label: 'Routing & Fallbacks', breadcrumb: 'Routing & Fallbacks', icon: GitBranch },
  { id: 'keys', label: 'Virtual Keys', breadcrumb: 'Virtual Keys & Limits', icon: KeyRound },
  { id: 'docker', label: 'API Port & Docker', breadcrumb: 'External API Port & Docker', icon: Container },
];

export default function App() {
  const [activeNav, setActiveNav] = useState<NavSection>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('litegate-theme') === 'dark';
  });

  const [overview, setOverview] = useState<GatewayOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [isDryRunning, setIsDryRunning] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);

  const showToast = useCallback((message: string, tone: 'ok' | 'error' = 'ok') => {
    setToast({ message, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
      localStorage.setItem('litegate-theme', 'dark');
    } else {
      root.classList.remove('dark');
      localStorage.setItem('litegate-theme', 'light');
    }
  }, [darkMode]);

  const refreshOverview = useCallback(async () => {
    try {
      const data = await fetchOverview();
      setOverview(data);
      setLoadError(null);
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach gateway backend.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshOverview();
    const es = new EventSource('/api/gateway/stream');
    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as GatewayOverviewResponse;
        setOverview(parsed);
        setLoading(false);
      } catch {
        // ignore malformed heartbeat frames
      }
    };
    return () => {
      es.close();
    };
  }, [refreshOverview]);

  async function handlePatchProvider(
    providerId: string,
    patch: Partial<ProviderConfig> & { resetCircuit?: boolean },
  ) {
    setBusyProviderId(providerId);
    try {
      const updated = await updateProvider(providerId, patch);
      setOverview(updated);
      if (typeof patch.simulatedOutage === 'boolean') {
        showToast(
          patch.simulatedOutage
            ? 'Simulated outage enabled — traffic will auto-failover.'
            : 'Provider restored to healthy pool.',
        );
      } else if (patch.resetCircuit) {
        showToast('Circuit breaker reset to closed.');
      } else {
        showToast('Provider settings saved.');
      }
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Update failed.', 'error');
    } finally {
      setBusyProviderId(null);
    }
  }

  async function handleCreateProvider(payload: CreateProviderPayload) {
    const updated = await createCustomProvider(payload);
    setOverview(updated);
    showToast(`Provider "${payload.name}" registered.`);
  }

  async function handleAddSecret(providerId: string, label: string, secret: string) {
    const result = await addProviderSecret(providerId, { label, secret });
    setOverview(result.overview);
    showToast('Secret encrypted with AES-256-GCM and saved to server vault.');
  }

  async function handleRemoveSecret(providerId: string, secretId: string) {
    try {
      const updated = await removeProviderSecret(providerId, secretId);
      setOverview(updated);
      showToast('Secret removed from server vault.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to remove secret.', 'error');
    }
  }

  async function handleClearCache() {
    try {
      const updated = await clearGatewayCache();
      setOverview(updated);
      showToast('Semantic response & idempotency cache cleared.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to clear cache.', 'error');
    }
  }

  async function handleSaveRouter(patch: Partial<RouterSettings>) {
    try {
      const updated = await updateRouterSettings(patch);
      setOverview(updated);
      showToast('Router and circuit breaker settings saved.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to save router settings.', 'error');
    }
  }

  async function handleUpdateModelGroup(groupId: string, payload: Partial<ModelAliasGroup>) {
    try {
      const updated = await updateModelGroup(groupId, payload);
      setOverview(updated);
      showToast('Fallback chain updated.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to update fallback chain.', 'error');
    }
  }

  async function handleCreateModelGroup(payload: Omit<ModelAliasGroup, 'id'>) {
    const updated = await createModelGroup(payload);
    setOverview(updated);
    showToast(`Model alias "${payload.alias}" created.`);
  }

  async function handleDeleteModelGroup(groupId: string) {
    try {
      const updated = await deleteModelGroup(groupId);
      setOverview(updated);
      showToast('Model alias removed.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to remove alias.', 'error');
    }
  }

  async function handleCreateKey(payload: CreateKeyPayload): Promise<string> {
    const result = await createVirtualKey(payload);
    setOverview(result.overview);
    showToast(`Virtual key "${payload.name}" minted.`);
    return result.createdToken;
  }

  async function handlePatchKey(
    keyId: string,
    patch: Partial<VirtualKeyRecord> & { resetUsage?: boolean },
  ) {
    try {
      const updated = await updateVirtualKey(keyId, patch);
      setOverview(updated);
      showToast(patch.resetUsage ? 'Key rate window reset.' : 'Virtual key updated.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to update virtual key.', 'error');
    }
  }

  async function handleDeleteKey(keyId: string) {
    try {
      const updated = await deleteVirtualKey(keyId);
      setOverview(updated);
      showToast('Virtual key deleted.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to delete virtual key.', 'error');
    }
  }

  async function handleQuickDryRun() {
    if (!overview) return;
    setIsDryRunning(true);
    try {
      const alias = overview.state.modelGroups[0]?.alias ?? 'open-70b-fast';
      const keyId = overview.state.virtualKeys[0]?.id ?? 'vk-local-dev';
      const result = await runDryRunTrace({
        virtualKeyId: keyId,
        modelAlias: alias,
        prompt: 'Automated health and failover verification probe',
      });
      if (result.overview) {
        setOverview(result.overview);
      } else {
        await refreshOverview();
      }
      if (result.error) {
        showToast(result.error, 'error');
      } else if (result.log.fallbackCount > 0) {
        showToast(
          `Failover succeeded: routed to ${result.log.routedProviderName} after ${result.log.fallbackCount} hop${result.log.fallbackCount > 1 ? 's' : ''}.`,
        );
      } else {
        showToast(`Probe routed cleanly to ${result.log.routedProviderName} (${result.log.latencyMs}ms).`);
      }
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Probe failed.', 'error');
    } finally {
      setIsDryRunning(false);
    }
  }

  const currentNavMeta = NAV_ITEMS.find((n) => n.id === activeNav) ?? NAV_ITEMS[0];

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-white dark:bg-slate-900">
      <div>
        <div className="flex h-14 items-center justify-between border-b border-slate-200 px-5 dark:border-slate-800">
          <button
            type="button"
            onClick={() => {
              setActiveNav('overview');
              setMobileMenuOpen(false);
            }}
            className="flex items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
              className="shrink-0 text-blue-600 dark:text-blue-500"
            >
              <rect x="3" y="4" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
              <rect x="14" y="4" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
              <rect x="8.5" y="13" width="7" height="7" rx="1.5" fill="currentColor" />
              <path d="M6.5 11V16.5H8.5M17.5 11V16.5H15.5" stroke="currentColor" strokeWidth="1.75" />
            </svg>
            <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap dark:text-white">
              LiteGate
            </span>
          </button>

          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            aria-label="Close navigation menu"
            className="flex h-9 w-9 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 lg:hidden dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav aria-label="Primary gateway navigation" className="space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveNav(item.id);
                  setMobileMenuOpen(false);
                }}
                aria-current={active ? 'page' : undefined}
                className={`flex h-10 w-full items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap ${
                  active
                    ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-white'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100'
                }`}
              >
                <Icon
                  className={`h-4 w-4 shrink-0 ${
                    active ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400'
                  }`}
                />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="border-t border-slate-200 p-3 dark:border-slate-800">
        <div className="mb-2 px-3 text-xs text-slate-500 dark:text-slate-400">
          {overview?.proxyListener?.listening ? (
            <>
              External API ·{' '}
              <span className="font-mono font-medium text-emerald-600 dark:text-emerald-400">
                :{overview.proxyListener.port}/v1
              </span>
            </>
          ) : (
            <>
              OpenAI + Anthropic · <span className="font-mono">/v1</span>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={() => setDarkMode((d) => !d)}
          className="flex h-10 w-full items-center gap-2.5 rounded-md px-3 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
        >
          {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          <span>{darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#F8FAFC] text-[#0F172A] dark:bg-[#0B1120] dark:text-[#F1F5F9]">
      {/* Desktop Sidebar */}
      <aside className="hidden w-60 shrink-0 border-r border-slate-200 lg:block dark:border-slate-800">
        <div className="sticky top-0 h-screen">{sidebarContent}</div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/50"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-64 max-w-[80vw] border-r border-slate-200 dark:border-slate-800">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Single-Row Top Header */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur-xs sm:px-6 dark:border-slate-800 dark:bg-slate-900/95">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="flex h-10 w-10 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 lg:hidden dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Menu className="h-5 w-5" />
            </button>

            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="hidden text-slate-400 sm:inline">LiteGate</span>
              <span className="hidden text-slate-300 sm:inline dark:text-slate-600">/</span>
              <h1 className="truncate font-display text-sm font-semibold text-slate-900 dark:text-slate-50">
                {currentNavMeta.breadcrumb}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setActiveNav('routing')}
              className="h-9 rounded-md bg-blue-600 px-4 text-xs font-medium text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap shrink-0"
            >
              Test Route
            </button>
          </div>
        </header>

        {/* Feedback Toast */}
        {toast && (
          <div className="fixed right-5 bottom-5 z-50 max-w-md">
            <div
              role="status"
              className={`rounded-md border px-4 py-2.5 text-xs font-medium shadow-lg ${
                toast.tone === 'error'
                  ? 'border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200'
                  : 'border-slate-200 bg-slate-900 text-white dark:border-slate-700 dark:bg-slate-100 dark:text-slate-900'
              }`}
            >
              {toast.message}
            </div>
          </div>
        )}

        {/* Viewport Body */}
        <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {loading && !overview ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {[1, 2, 3, 4].map((i) => (
                  <div
                    key={i}
                    className="h-24 animate-pulse rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
                  />
                ))}
              </div>
              <div className="h-64 animate-pulse rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" />
            </div>
          ) : loadError && !overview ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-white p-6 dark:border-red-900/60 dark:bg-slate-900"
            >
              <h2 className="text-base font-semibold text-red-700 dark:text-red-400">
                Unable to load gateway telemetry
              </h2>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">{loadError}</p>
              <button
                type="button"
                onClick={refreshOverview}
                className="mt-4 h-9 rounded-md bg-blue-600 px-4 text-xs font-medium text-white hover:bg-blue-700"
              >
                Retry Connection
              </button>
            </div>
          ) : overview ? (
            <>
              {activeNav === 'overview' && (
                <OverviewView
                  overview={overview}
                  busyProviderId={busyProviderId}
                  onToggleOutage={(provider) =>
                    handlePatchProvider(provider.id, {
                      simulatedOutage: !provider.simulatedOutage,
                    })
                  }
                  onResetCircuit={(provider) =>
                    handlePatchProvider(provider.id, { resetCircuit: true })
                  }
                  onQuickDryRun={handleQuickDryRun}
                  isDryRunning={isDryRunning}
                />
              )}

              {activeNav === 'providers' && (
                <ProvidersView
                  providers={overview.state.providers}
                  busyProviderId={busyProviderId}
                  onPatchProvider={handlePatchProvider}
                  onCreateProvider={handleCreateProvider}
                  onAddSecret={handleAddSecret}
                  onRemoveSecret={handleRemoveSecret}
                />
              )}

              {activeNav === 'routing' && (
                <RoutingView
                  router={overview.state.router}
                  providers={overview.state.providers}
                  modelGroups={overview.state.modelGroups}
                  virtualKeys={overview.state.virtualKeys}
                  cacheEntryCount={overview.cacheEntryCount}
                  onSaveRouter={handleSaveRouter}
                  onClearCache={handleClearCache}
                  onUpdateModelGroup={handleUpdateModelGroup}
                  onCreateModelGroup={handleCreateModelGroup}
                  onDeleteModelGroup={handleDeleteModelGroup}
                  onRefresh={refreshOverview}
                />
              )}

              {activeNav === 'keys' && (
                <VirtualKeysView
                  virtualKeys={overview.state.virtualKeys}
                  providers={overview.state.providers}
                  modelGroups={overview.state.modelGroups}
                  onCreateKey={handleCreateKey}
                  onPatchKey={handlePatchKey}
                  onDeleteKey={handleDeleteKey}
                />
              )}

              {activeNav === 'docker' && (
                <DockerExportView
                  overview={overview}
                  onSaveRouter={handleSaveRouter}
                />
              )}
            </>
          ) : null}
        </main>
      </div>
    </div>
  );
}
