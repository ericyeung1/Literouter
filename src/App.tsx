import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Container,
  GitBranch,
  KeyRound,
  Lock,
  LogOut,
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
  AdminAuthRequiredError,
  addProviderSecret,
  clearAdminToken,
  clearGatewayCache,
  createCustomProvider,
  createModelGroup,
  createVirtualKey,
  deleteModelGroup,
  deleteVirtualKey,
  fetchHealth,
  fetchOverview,
  getAdminToken,
  removeProviderSecret,
  revokeVirtualKey,
  rotateVirtualKey,
  runDryRunTrace,
  setAdminToken,
  subscribeGatewayStream,
  updateModelGroup,
  updateProvider,
  updateRouterSettings,
  updateVirtualKey,
  type CreateKeyPayload,
  type CreateProviderPayload,
  type GatewayDeltaPayload,
} from './lib/api';
import { OverviewView } from './components/OverviewView';
import { ProvidersView } from './components/ProvidersView';
import { RoutingView } from './components/RoutingView';
import { VirtualKeysView } from './components/VirtualKeysView';
import { ObservabilityView } from './components/ObservabilityView';
import { DockerExportView } from './components/DockerExportView';

type NavSection = 'overview' | 'providers' | 'routing' | 'keys' | 'observability' | 'docker';

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  shortLabel: string;
  breadcrumb: string;
  icon: typeof Activity;
  showInMobileBar: boolean;
}> = [
  {
    id: 'overview',
    label: 'Overview',
    shortLabel: 'Overview',
    breadcrumb: 'Overview',
    icon: Activity,
    showInMobileBar: true,
  },
  {
    id: 'providers',
    label: 'Providers',
    shortLabel: 'Providers',
    breadcrumb: 'Free Providers',
    icon: Server,
    showInMobileBar: true,
  },
  {
    id: 'routing',
    label: 'Routing & Fallbacks',
    shortLabel: 'Routing',
    breadcrumb: 'Routing & Fallbacks',
    icon: GitBranch,
    showInMobileBar: true,
  },
  {
    id: 'keys',
    label: 'Virtual Keys',
    shortLabel: 'Keys',
    breadcrumb: 'Virtual Keys & Quotas',
    icon: KeyRound,
    showInMobileBar: true,
  },
  {
    id: 'observability',
    label: 'Observability & Alerts',
    shortLabel: 'Metrics',
    breadcrumb: 'Observability & Alerts',
    icon: BarChart3,
    showInMobileBar: true,
  },
  {
    id: 'docker',
    label: 'API Port & Docker',
    shortLabel: 'Docker',
    breadcrumb: 'External API Port & Docker',
    icon: Container,
    showInMobileBar: false,
  },
];

export default function App() {
  const [activeNav, setActiveNav] = useState<NavSection>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const stored = localStorage.getItem('litegate-theme');
    return stored ? stored === 'dark' : true;
  });

  // Admin auth state (token lives in JS memory only via setAdminToken)
  const [adminAuthRequired, setAdminAuthRequired] = useState(false);
  const [authLocked, setAuthLocked] = useState(false);
  const [authSessionVersion, setAuthSessionVersion] = useState(0);
  const [tokenInput, setTokenInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [inferenceDisabledOnAdminPort, setInferenceDisabledOnAdminPort] = useState(false);
  const [contractVersion, setContractVersion] = useState<string>('1.0.0');

  const [overview, setOverview] = useState<GatewayOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [isDryRunning, setIsDryRunning] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);

  const showToast = useCallback((message: string, tone: 'ok' | 'error' = 'ok') => {
    setToast({ message, tone });
  }, []);

  const handleAuthLock = useCallback((message?: string) => {
    clearAdminToken();
    setAdminAuthRequired(true);
    setAuthLocked(true);
    setOverview(null);
    setLoading(false);
    setAuthError(message || null);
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

  const applyDelta = useCallback((delta: GatewayDeltaPayload) => {
    setOverview((prev) => {
      if (!prev) return prev;
      let nextLogs = prev.state.logs;
      if (delta.latestLog) {
        const deduped = prev.state.logs.filter((l) => l.id !== delta.latestLog!.id);
        nextLogs = [delta.latestLog, ...deduped].slice(0, 150);
      }
      return {
        ...prev,
        serverTime: delta.serverTime,
        metrics: delta.metrics,
        activeConnections: delta.activeConnections,
        cacheEntryCount: delta.cacheEntryCount,
        state: {
          ...prev.state,
          trafficHistory: delta.trafficHistory,
          logs: nextLogs,
        },
      };
    });
  }, []);

  const refreshOverview = useCallback(async () => {
    try {
      const data = await fetchOverview();
      setOverview(data);
      setLoadError(null);
      setAuthLocked(false);
    } catch (err: unknown) {
      if (err instanceof AdminAuthRequiredError) {
        handleAuthLock();
        return;
      }
      setLoadError(err instanceof Error ? err.message : 'Unable to reach gateway backend.');
    } finally {
      setLoading(false);
    }
  }, [handleAuthLock]);

  useEffect(() => {
    let active = true;
    let unsubscribeStream: (() => void) | null = null;

    async function bootstrap() {
      try {
        const health = await fetchHealth();
        if (!active) return;
        setAdminAuthRequired(Boolean(health.adminAuthRequired));
        setInferenceDisabledOnAdminPort(Boolean(health.inferenceDisabledOnAdminPort));
        if (health.contractVersion) setContractVersion(health.contractVersion);

        if (health.adminAuthRequired && !getAdminToken()) {
          setAuthLocked(true);
          setLoading(false);
          return;
        }
      } catch {
        // Proceed to overview attempt; surface error cleanly if backend is unreachable
      }

      if (!active) return;
      await refreshOverview();
      if (!active) return;

      unsubscribeStream = subscribeGatewayStream({
        onSnapshot: (snap) => {
          if (!active) return;
          setOverview(snap);
          setLoading(false);
          setAuthLocked(false);
        },
        onDelta: (delta) => {
          if (!active) return;
          applyDelta(delta);
        },
        onAuthError: () => {
          if (!active) return;
          handleAuthLock('Admin session expired or token rejected. Sign in again.');
        },
      });
    }

    void bootstrap();

    return () => {
      active = false;
      unsubscribeStream?.();
    };
  }, [authSessionVersion, refreshOverview, applyDelta, handleAuthLock]);

  async function handleAdminSignIn(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setAuthError('Enter your GATEWAY_ADMIN_TOKEN to unlock the admin console.');
      return;
    }
    setSigningIn(true);
    setAdminToken(trimmed);
    try {
      const data = await fetchOverview();
      setOverview(data);
      setAuthLocked(false);
      setLoadError(null);
      setTokenInput('');
      setAuthSessionVersion((v) => v + 1);
      showToast('Signed in to Literouter Admin (in-memory session).');
    } catch (err: unknown) {
      clearAdminToken();
      setAuthError(
        err instanceof Error ? err.message : 'Invalid admin bearer token. Please try again.',
      );
    } finally {
      setSigningIn(false);
    }
  }

  function handleAdminSignOut() {
    clearAdminToken();
    setOverview(null);
    setAuthLocked(true);
    setAuthError(null);
    setMobileMenuOpen(false);
    showToast('Signed out. Admin token cleared from memory.');
  }

  async function runAdminMutation<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err: unknown) {
      if (err instanceof AdminAuthRequiredError) {
        handleAuthLock('Admin session requires re-authentication.');
        return undefined;
      }
      throw err;
    }
  }

  async function handlePatchProvider(
    providerId: string,
    patch: Partial<ProviderConfig> & { resetCircuit?: boolean },
  ) {
    setBusyProviderId(providerId);
    try {
      const updated = await runAdminMutation(() => updateProvider(providerId, patch));
      if (!updated) return;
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
    const updated = await runAdminMutation(() => createCustomProvider(payload));
    if (!updated) return;
    setOverview(updated);
    showToast(`Provider "${payload.name}" registered.`);
  }

  async function handleAddSecret(providerId: string, label: string, secret: string) {
    const result = await runAdminMutation(() => addProviderSecret(providerId, { label, secret }));
    if (!result) return;
    setOverview(result.overview);
    showToast('Secret encrypted with AES-256-GCM and saved to server vault.');
  }

  async function handleRemoveSecret(providerId: string, secretId: string) {
    try {
      const updated = await runAdminMutation(() => removeProviderSecret(providerId, secretId));
      if (!updated) return;
      setOverview(updated);
      showToast('Secret removed from server vault.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to remove secret.', 'error');
    }
  }

  async function handleClearCache() {
    try {
      const updated = await runAdminMutation(() => clearGatewayCache());
      if (!updated) return;
      setOverview(updated);
      showToast('Semantic response & idempotency cache cleared.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to clear cache.', 'error');
    }
  }

  async function handleSaveRouter(patch: Partial<RouterSettings>) {
    try {
      const updated = await runAdminMutation(() => updateRouterSettings(patch));
      if (!updated) return;
      setOverview(updated);
      showToast('Router settings saved.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to save router settings.', 'error');
    }
  }

  async function handleUpdateModelGroup(groupId: string, payload: Partial<ModelAliasGroup>) {
    try {
      const updated = await runAdminMutation(() => updateModelGroup(groupId, payload));
      if (!updated) return;
      setOverview(updated);
      showToast('Fallback chain updated.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to update fallback chain.', 'error');
    }
  }

  async function handleCreateModelGroup(payload: Omit<ModelAliasGroup, 'id'>) {
    const updated = await runAdminMutation(() => createModelGroup(payload));
    if (!updated) return;
    setOverview(updated);
    showToast(`Model alias "${payload.alias}" created.`);
  }

  async function handleDeleteModelGroup(groupId: string) {
    try {
      const updated = await runAdminMutation(() => deleteModelGroup(groupId));
      if (!updated) return;
      setOverview(updated);
      showToast('Model alias removed.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to remove alias.', 'error');
    }
  }

  async function handleCreateKey(payload: CreateKeyPayload): Promise<string> {
    const result = await runAdminMutation(() => createVirtualKey(payload));
    if (!result) throw new Error('Authentication required.');
    setOverview(result.overview);
    showToast(`Virtual key "${payload.name}" minted.`);
    return result.createdToken;
  }

  async function handleRotateKey(keyId: string, overlapSec: number): Promise<string> {
    const result = await runAdminMutation(() => rotateVirtualKey(keyId, overlapSec));
    if (!result) throw new Error('Authentication required.');
    setOverview(result.overview);
    showToast(`Key rotated cleanly (${overlapSec}s overlap window).`);
    return result.createdToken;
  }

  async function handleRevokeKey(keyId: string) {
    try {
      const result = await runAdminMutation(() => revokeVirtualKey(keyId));
      if (!result) return;
      setOverview(result.overview);
      showToast('Virtual key revoked immediately.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to revoke key.', 'error');
    }
  }

  async function handlePatchKey(
    keyId: string,
    patch: Partial<VirtualKeyRecord> & { resetUsage?: boolean },
  ) {
    try {
      const updated = await runAdminMutation(() => updateVirtualKey(keyId, patch));
      if (!updated) return;
      setOverview(updated);
      showToast(patch.resetUsage ? 'Key rate window reset.' : 'Virtual key updated.');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to update virtual key.', 'error');
    }
  }

  async function handleDeleteKey(keyId: string) {
    try {
      const updated = await runAdminMutation(() => deleteVirtualKey(keyId));
      if (!updated) return;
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
      const alias = overview.state.modelGroups[0]?.alias ?? 'terminal-assistant';
      const keyId = overview.state.virtualKeys[0]?.id ?? 'vk-local-dev';
      const result = await runAdminMutation(() =>
        runDryRunTrace({
          virtualKeyId: keyId,
          modelAlias: alias,
          prompt: 'Automated health and failover verification probe',
        }),
      );
      if (!result) return;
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
        showToast(
          `Probe routed cleanly to ${result.log.routedProviderName} (${result.log.latencyMs}ms).`,
        );
      }
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Probe failed.', 'error');
    } finally {
      setIsDryRunning(false);
    }
  }

  // Admin Sign-In Gate (in-memory Bearer token only)
  if (authLocked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--eco-bg)] px-4 py-8 text-[var(--eco-text)]">
        <form
          onSubmit={handleAdminSignIn}
          data-testid="admin-signin-form"
          className="eco-card w-full max-w-md p-6"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--eco-radius)] bg-[var(--eco-accent)]/15 text-[var(--eco-accent)]">
              <Lock className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold text-[var(--eco-text)]">
                Literouter Admin Sign-In
              </h1>
              <p className="text-xs text-[var(--eco-muted)]">
                Contract v{contractVersion} · Loopback / VPN Control Plane
              </p>
            </div>
          </div>

          <p className="mt-4 text-xs leading-relaxed text-[var(--eco-muted)]">
            Enter your <code className="font-mono text-[var(--eco-text)]">GATEWAY_ADMIN_TOKEN</code>{' '}
            to access admin endpoints and live telemetry. The token is kept strictly in memory and
            is never written to <code className="font-mono">localStorage</code> or{' '}
            <code className="font-mono">sessionStorage</code>.
          </p>

          {authError && (
            <div
              role="alert"
              className="mt-4 rounded-[var(--eco-radius)] border border-[#ef5350]/50 bg-[#ef5350]/10 px-3.5 py-2.5 text-xs font-medium text-[#ef5350]"
            >
              {authError}
            </div>
          )}

          <div className="mt-4">
            <label
              htmlFor="admin-bearer-token"
              className="block text-xs font-medium text-[var(--eco-text)]"
            >
              Admin Bearer Token
            </label>
            <input
              id="admin-bearer-token"
              type="password"
              autoComplete="off"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Paste GATEWAY_ADMIN_TOKEN…"
              className="mt-1.5 h-11 w-full rounded-[var(--eco-radius)] border border-[var(--eco-border)] bg-[var(--eco-bg)] px-3 font-mono text-sm text-[var(--eco-text)] focus:border-[var(--eco-accent)] focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={signingIn}
            className="mt-5 h-11 w-full rounded-[var(--eco-radius)] bg-[var(--eco-accent)] px-4 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {signingIn ? 'Verifying Token…' : 'Sign In to Admin Console'}
          </button>
        </form>
      </div>
    );
  }

  const currentNavMeta = NAV_ITEMS.find((n) => n.id === activeNav) ?? NAV_ITEMS[0];
  const mobileBarItems = NAV_ITEMS.filter((item) => item.showInMobileBar);

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-[var(--eco-surface)] text-[var(--eco-text)]">
      <div>
        <div className="flex h-14 items-center justify-between border-b border-[var(--eco-border)] px-5">
          <button
            type="button"
            onClick={() => {
              setActiveNav('overview');
              setMobileMenuOpen(false);
            }}
            className="flex items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--eco-accent)]"
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
              className="shrink-0 text-[var(--eco-accent)]"
            >
              <rect x="3" y="4" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
              <rect x="14" y="4" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
              <rect x="8.5" y="13" width="7" height="7" rx="1.5" fill="currentColor" />
              <path d="M6.5 11V16.5H8.5M17.5 11V16.5H15.5" stroke="currentColor" strokeWidth="1.75" />
            </svg>
            <span className="font-display text-base font-bold tracking-tight text-[var(--eco-text)] whitespace-nowrap">
              Literouter
            </span>
          </button>

          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            aria-label="Close navigation menu"
            className="flex h-11 w-11 items-center justify-center rounded-md text-[var(--eco-muted)] hover:bg-[var(--eco-bg)] lg:hidden"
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
                className={`flex min-h-[44px] w-full items-center gap-3 rounded-[var(--eco-radius)] px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--eco-accent)] whitespace-nowrap lg:min-h-[40px] ${
                  active
                    ? 'bg-[var(--eco-accent)]/15 text-[var(--eco-text)]'
                    : 'text-[var(--eco-muted)] hover:bg-[var(--eco-bg)]/60 hover:text-[var(--eco-text)]'
                }`}
              >
                <Icon
                  className={`h-4 w-4 shrink-0 ${
                    active ? 'text-[var(--eco-accent)]' : 'text-[var(--eco-muted)]'
                  }`}
                />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="space-y-1 border-t border-[var(--eco-border)] p-3">
        <div className="mb-1.5 px-3 text-xs text-[var(--eco-muted)]">
          {overview?.proxyListener?.listening ? (
            <>
              Inference API ·{' '}
              <span className="font-mono font-medium text-[var(--eco-up)]">
                :{overview.proxyListener.port}/v1
              </span>
            </>
          ) : (
            <>
              Contract <span className="font-mono">v{contractVersion}</span>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={() => setDarkMode((d) => !d)}
          className="flex min-h-[44px] w-full items-center gap-2.5 rounded-[var(--eco-radius)] px-3 text-xs font-medium text-[var(--eco-muted)] transition-colors hover:bg-[var(--eco-bg)] hover:text-[var(--eco-text)] lg:min-h-[40px]"
        >
          {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          <span>{darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</span>
        </button>
        {adminAuthRequired && (
          <button
            type="button"
            onClick={handleAdminSignOut}
            className="flex min-h-[44px] w-full items-center gap-2.5 rounded-[var(--eco-radius)] px-3 text-xs font-medium text-[#ef5350] transition-colors hover:bg-[#ef5350]/10 lg:min-h-[40px]"
          >
            <LogOut className="h-4 w-4" />
            <span>Sign Out</span>
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[var(--eco-bg)] text-[var(--eco-text)]">
      {/* Desktop Sidebar */}
      <aside className="hidden w-60 shrink-0 border-r border-[var(--eco-border)] lg:block">
        <div className="sticky top-0 h-screen">{sidebarContent}</div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-64 max-w-[82vw] border-r border-[var(--eco-border)]">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Single-Row Top Header */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-[var(--eco-border)] bg-[var(--eco-surface)]/95 px-4 backdrop-blur-xs sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="flex h-11 w-11 items-center justify-center rounded-md text-[var(--eco-muted)] hover:bg-[var(--eco-bg)] lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>

            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="hidden text-[var(--eco-muted)] sm:inline">Literouter</span>
              <span className="hidden text-[var(--eco-border)] sm:inline">/</span>
              <h1 className="truncate font-display text-sm font-semibold text-[var(--eco-text)]">
                {currentNavMeta.breadcrumb}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setActiveNav('routing')}
              className="h-10 rounded-[var(--eco-radius)] bg-[var(--eco-accent)] px-3.5 text-xs font-medium text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--eco-accent)] whitespace-nowrap shrink-0 sm:h-9 sm:px-4"
            >
              Test Route
            </button>
          </div>
        </header>

        {/* Feedback Toast */}
        {toast && (
          <div className="fixed right-4 bottom-20 z-50 max-w-md lg:bottom-5">
            <div
              role="status"
              className={`rounded-[var(--eco-radius)] border px-4 py-2.5 text-xs font-medium shadow-lg ${
                toast.tone === 'error'
                  ? 'border-[#ef5350]/60 bg-[#1a0d0f] text-[#ef5350]'
                  : 'border-[var(--eco-border)] bg-[var(--eco-surface)] text-[var(--eco-text)]'
              }`}
            >
              {toast.message}
            </div>
          </div>
        )}

        {/* Viewport Body (padded for mobile bottom navigation bar) */}
        <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 pt-5 pb-24 sm:px-6 lg:px-8 lg:py-6">
          {loading && !overview ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="eco-card h-24 animate-pulse" />
                ))}
              </div>
              <div className="eco-card h-64 animate-pulse" />
            </div>
          ) : loadError && !overview ? (
            <div role="alert" className="eco-card border-[#ef5350]/50 p-6">
              <h2 className="text-base font-semibold text-[#ef5350]">
                Unable to load gateway telemetry
              </h2>
              <p className="mt-1 text-sm text-[var(--eco-muted)]">{loadError}</p>
              <button
                type="button"
                onClick={() => void refreshOverview()}
                className="mt-4 h-10 rounded-[var(--eco-radius)] bg-[var(--eco-accent)] px-4 text-xs font-medium text-white hover:opacity-90"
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
                  inferenceDisabledOnAdminPort={inferenceDisabledOnAdminPort}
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
                  logs={overview.state.logs}
                  onCreateKey={handleCreateKey}
                  onRotateKey={handleRotateKey}
                  onRevokeKey={handleRevokeKey}
                  onPatchKey={handlePatchKey}
                  onDeleteKey={handleDeleteKey}
                />
              )}

              {activeNav === 'observability' && (
                <ObservabilityView
                  router={overview.state.router}
                  onSaveRouter={handleSaveRouter}
                  onAuthError={() => handleAuthLock('Admin authentication required.')}
                  onNotify={showToast}
                  onRefreshOverview={refreshOverview}
                />
              )}

              {activeNav === 'docker' && (
                <DockerExportView overview={overview} onSaveRouter={handleSaveRouter} />
              )}
            </>
          ) : null}
        </main>

        {/* Mobile Bottom Navigation Bar (56px + safe-area-inset-bottom) */}
        <nav
          aria-label="Mobile bottom navigation"
          data-testid="mobile-bottom-nav"
          className="mobile-nav-safe fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-[var(--eco-border)] bg-[var(--eco-surface)]/95 backdrop-blur-xs lg:hidden"
        >
          {mobileBarItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={`mob-nav-${item.id}`}
                type="button"
                onClick={() => setActiveNav(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`flex min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-[11px] font-medium transition-colors ${
                  active ? 'text-[var(--eco-accent)]' : 'text-[var(--eco-muted)]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
