import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Play, Plus, Trash2, Upload } from 'lucide-react';
import { DEMO_LOCAL_KEY } from '../gateway/catalog';
import { classifyPromptIntent, parseContextWindowTokens } from '../gateway/intent';
import type {
  ModelAliasGroup,
  ProviderConfig,
  RequestLogEntry,
  RouterSettings,
  RoutingStrategy,
  VirtualKeyRecord,
} from '../gateway/types';
import {
  runDryRunTrace,
  runLiveChatCompletion,
  type LiveCompletionResult,
} from '../lib/api';

interface RoutingViewProps {
  router: RouterSettings;
  providers: ProviderConfig[];
  modelGroups: ModelAliasGroup[];
  virtualKeys: VirtualKeyRecord[];
  cacheEntryCount: number;
  inferenceDisabledOnAdminPort?: boolean;
  onSaveRouter: (patch: Partial<RouterSettings>) => Promise<void>;
  onClearCache: () => Promise<void>;
  onUpdateModelGroup: (groupId: string, payload: Partial<ModelAliasGroup>) => Promise<void>;
  onCreateModelGroup: (payload: Omit<ModelAliasGroup, 'id'>) => Promise<void>;
  onDeleteModelGroup: (groupId: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}

const STRATEGIES: Array<{ id: RoutingStrategy; name: string; description: string }> = [
  {
    id: 'smart-auto',
    name: 'Smart Auto (Context + Intent)',
    description:
      'Classifies prompt size & intent, skips small context windows, and scores ready low-latency pools.',
  },
  {
    id: 'priority',
    name: 'Priority Failover',
    description: 'Always try target #1 first; cascade down the chain on 429, 5xx, or timeout.',
  },
  {
    id: 'lowest-latency',
    name: 'Lowest Latency',
    description: 'Dynamically pick the healthy provider with the lowest rolling response time.',
  },
  {
    id: 'least-used',
    name: 'Least-Used Quota',
    description: 'Route to the pool with the lowest RPM saturation to stretch free daily quotas.',
  },
  {
    id: 'weighted',
    name: 'Weighted Distribution',
    description: 'Spread traffic proportionally by provider weight across healthy pools.',
  },
];

function buildLargeContextSample(targetTokens: number): string {
  const header = `Analyze the following production microservices gateway architecture log & configuration dump (~${targetTokens.toLocaleString()} tokens) and list the top 3 latency bottlenecks and failover recommendations:\n\n`;
  const block =
    `[service=api-gateway region=us-east-1 pool=primary-lpu] request_id=req_9f41a latency_ms=214 status=200 upstream=groq/llama-3.3-70b-versatile tokens_in=4820 tokens_out=312 cache=MISS compression=balanced\n` +
    `[service=api-gateway region=eu-west-1 pool=backup-oss] request_id=req_9f41b latency_ms=488 status=429 upstream=mistral/mistral-small-latest action=failover_next_pool retry_after=15s circuit_failures=1\n` +
    `[service=worker-ingest region=ap-south-1 pool=long-ctx] request_id=req_9f41c latency_ms=890 status=200 upstream=gemini/gemini-2.5-flash tokens_in=142000 tokens_out=1140 intent=long-context\n`;
  const targetChars = targetTokens * 4;
  const repeats = Math.max(1, Math.ceil((targetChars - header.length) / block.length));
  return `${header}${block.repeat(repeats).slice(0, Math.max(0, targetChars - header.length))}\n\nSummary question: Which upstream pool should handle >128k token ingestion workloads?`;
}

export function RoutingView({
  router,
  providers,
  modelGroups,
  virtualKeys,
  cacheEntryCount,
  inferenceDisabledOnAdminPort = false,
  onSaveRouter,
  onClearCache,
  onUpdateModelGroup,
  onCreateModelGroup,
  onDeleteModelGroup,
  onRefresh,
}: RoutingViewProps) {
  const [draft, setDraft] = useState<RouterSettings>(router);
  const [savingRouter, setSavingRouter] = useState(false);

  // Add target state per group
  const [addProviderByGroup, setAddProviderByGroup] = useState<Record<string, string>>({});
  const [showNewGroupForm, setShowNewGroupForm] = useState(false);
  const [newAlias, setNewAlias] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newTargetProviderId, setNewTargetProviderId] = useState(providers[0]?.id ?? 'groq');
  const [groupError, setGroupError] = useState<string | null>(null);

  // Live / Dry-Run Route Tester state
  const [testAlias, setTestAlias] = useState(
    modelGroups.find((g) => g.alias === 'auto-smart')?.alias ??
      modelGroups[0]?.alias ??
      'auto-smart',
  );
  const [testKeyId, setTestKeyId] = useState(virtualKeys[0]?.id ?? 'vk-local-dev');
  const [testProtocol, setTestProtocol] = useState<'openai' | 'anthropic'>('openai');
  const [testPrompt, setTestPrompt] = useState(
    'Summarize why multi-provider fallback gateways prevent 429 rate-limit outages in 2 sentences.',
  );
  const [attachedFileName, setAttachedFileName] = useState<string | null>(null);
  const [runningMode, setRunningMode] = useState<'dry-run' | 'live' | null>(null);
  const [dryRunResult, setDryRunResult] = useState<RequestLogEntry | null>(null);
  const [liveResult, setLiveResult] = useState<LiveCompletionResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft(router);
  }, [router]);

  const providerMap = new Map(providers.map((p) => [p.id, p]));

  const estimatedPromptTokens = useMemo(
    () => (testPrompt.trim() ? Math.max(1, Math.ceil(testPrompt.length / 4)) : 0),
    [testPrompt],
  );
  const payloadKb = useMemo(() => (testPrompt.length / 1024).toFixed(1), [testPrompt]);
  const liveIntent = useMemo(
    () =>
      classifyPromptIntent(
        testPrompt.trim() ? [{ role: 'user', content: testPrompt }] : [],
        estimatedPromptTokens,
      ),
    [testPrompt, estimatedPromptTokens],
  );
  const enabledProvidersCount = useMemo(
    () => providers.filter((p) => p.enabled).length,
    [providers],
  );
  const compatiblePoolsCount = useMemo(
    () =>
      providers.filter(
        (p) =>
          p.enabled &&
          parseContextWindowTokens(p.contextWindow) >= Math.max(1, estimatedPromptTokens),
      ).length,
    [providers, estimatedPromptTokens],
  );
  const exceedsGatewayLimit = estimatedPromptTokens > router.maxContextTokens;

  function handleAttachFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setTestError('File exceeds the 2 MB JSON request body limit enforced by the gateway.');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      setTestPrompt(
        `Analyze the attached file "${file.name}" (${(file.size / 1024).toFixed(1)} KB) and summarize key findings:\n\n${content}`,
      );
      setAttachedFileName(file.name);
      setTestError(null);
    };
    reader.readAsText(file);
    e.target.value = '';
  }

  async function handleSaveRouter(e: React.FormEvent) {
    e.preventDefault();
    setSavingRouter(true);
    try {
      await onSaveRouter(draft);
    } finally {
      setSavingRouter(false);
    }
  }

  async function moveTarget(group: ModelAliasGroup, idx: number, dir: -1 | 1) {
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= group.targets.length) return;
    const copy = [...group.targets];
    const [item] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, item);
    await onUpdateModelGroup(group.id, { targets: copy });
  }

  async function removeTarget(group: ModelAliasGroup, idx: number) {
    if (group.targets.length <= 1) return;
    const copy = group.targets.filter((_, i) => i !== idx);
    await onUpdateModelGroup(group.id, { targets: copy });
  }

  async function addTargetToGroup(group: ModelAliasGroup) {
    const chosenId =
      addProviderByGroup[group.id] ||
      providers.find((p) => !group.targets.some((t) => t.providerId === p.id))?.id ||
      providers[0]?.id;
    const prov = providerMap.get(chosenId);
    if (!prov) return;
    await onUpdateModelGroup(group.id, {
      targets: [...group.targets, { providerId: prov.id, upstreamModel: prov.defaultModel }],
    });
  }

  async function handleCreateGroup(e: React.FormEvent) {
    e.preventDefault();
    setGroupError(null);
    const alias = newAlias.trim().toLowerCase();
    if (!alias) {
      setGroupError('Model alias name is required (e.g., team-default-free).');
      return;
    }
    const prov = providerMap.get(newTargetProviderId);
    if (!prov) {
      setGroupError('Select a valid initial provider.');
      return;
    }
    try {
      await onCreateModelGroup({
        alias,
        description: newDescription.trim(),
        targets: [{ providerId: prov.id, upstreamModel: prov.defaultModel }],
      });
      setNewAlias('');
      setNewDescription('');
      setShowNewGroupForm(false);
    } catch (err: unknown) {
      setGroupError(err instanceof Error ? err.message : 'Unable to create model group.');
    }
  }

  async function handleDryRun() {
    setRunningMode('dry-run');
    setTestError(null);
    setLiveResult(null);
    try {
      const result = await runDryRunTrace({
        virtualKeyId: testKeyId,
        modelAlias: testAlias,
        prompt: testPrompt,
        protocol: testProtocol,
      });
      setDryRunResult(result.log);
      if (result.error) {
        setTestError(result.error);
      }
      await onRefresh();
    } catch (err: unknown) {
      setTestError(err instanceof Error ? err.message : 'Dry-run request failed.');
    } finally {
      setRunningMode(null);
    }
  }

  async function handleLiveCall() {
    setRunningMode('live');
    setTestError(null);
    setDryRunResult(null);
    try {
      const selectedKey = virtualKeys.find((k) => k.id === testKeyId);
      const token = selectedKey?.demoToken || DEMO_LOCAL_KEY;
      const result = await runLiveChatCompletion({
        bearerToken: token,
        model: testAlias,
        prompt: testPrompt,
        protocol: testProtocol,
      });
      setLiveResult(result);
      if (!result.ok && result.errorMessage) {
        setTestError(result.errorMessage);
      }
      await onRefresh();
    } catch (err: unknown) {
      setTestError(err instanceof Error ? err.message : 'Live gateway call failed.');
    } finally {
      setRunningMode(null);
    }
  }

  return (
    <div className="space-y-8">
      {/* Section 1: Route Tester & Failover Playground */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Live Route, Protocol Translator &amp; Failover Tester
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Test automatic failover, prompt compression, semantic caching, and both{' '}
              <code className="font-mono text-slate-800 dark:text-slate-200">
                /v1/chat/completions
              </code>{' '}
              and Anthropic{' '}
              <code className="font-mono text-slate-800 dark:text-slate-200">/v1/messages</code>.
            </p>
          </div>

          <div
            className="flex items-center gap-1 rounded-md bg-slate-100 p-1 dark:bg-slate-800"
            role="tablist"
            aria-label="Gateway wire protocol"
          >
            <button
              type="button"
              role="tab"
              aria-selected={testProtocol === 'openai'}
              onClick={() => setTestProtocol('openai')}
              className={`rounded px-2.5 py-1 font-mono text-xs font-medium whitespace-nowrap ${
                testProtocol === 'openai'
                  ? 'bg-white text-blue-700 ring-1 ring-slate-200/90 dark:bg-slate-700 dark:text-white dark:ring-slate-600'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              OpenAI /v1/chat
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={testProtocol === 'anthropic'}
              onClick={() => setTestProtocol('anthropic')}
              className={`rounded px-2.5 py-1 font-mono text-xs font-medium whitespace-nowrap ${
                testProtocol === 'anthropic'
                  ? 'bg-white text-blue-700 ring-1 ring-slate-200/90 dark:bg-slate-700 dark:text-white dark:ring-slate-600'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Anthropic /v1/messages
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div>
            <label
              htmlFor="tester-alias"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Model Alias
            </label>
            <select
              id="tester-alias"
              value={testAlias}
              onChange={(e) => setTestAlias(e.target.value)}
              className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {modelGroups.map((g) => (
                <option key={g.id} value={g.alias}>
                  {g.alias} ({g.targets.length} pools)
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="tester-key"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Virtual Key (Rate Limit Scope)
            </label>
            <select
              id="tester-key"
              value={testKeyId}
              onChange={(e) => setTestKeyId(e.target.value)}
              className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {virtualKeys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name} ({k.rpmLimit} RPM)
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-end gap-2">
            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleDryRun}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5" />
              {runningMode === 'dry-run' ? 'Tracing…' : 'Run Failover Dry-Run'}
            </button>
            <button
              type="button"
              disabled={runningMode !== null || inferenceDisabledOnAdminPort}
              onClick={handleLiveCall}
              title={
                inferenceDisabledOnAdminPort
                  ? 'Live /v1 inference is disabled on the admin port; send inference calls to the internal proxy port.'
                  : undefined
              }
              className="inline-flex h-10 items-center justify-center rounded-md border border-slate-300 bg-white px-3.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              {runningMode === 'live' ? 'Calling…' : 'Send Live /v1 Call'}
            </button>
          </div>
        </div>

        {inferenceDisabledOnAdminPort && (
          <div
            role="status"
            data-testid="inference-disabled-banner"
            className="mt-3 rounded-md border border-blue-500/40 bg-blue-500/10 px-3.5 py-2.5 text-xs text-blue-700 dark:text-blue-300"
          >
            Live <code className="font-mono">/v1/*</code> inference is isolated from the admin
            surface (<code className="font-mono">DISABLE_INFERENCE_ON_ADMIN_PORT=true</code>). Use{' '}
            <strong>Run Failover Dry-Run</strong> here, or send live inference calls to the
            internal proxy port (<code className="font-mono">:{router.proxyPort}</code>).
          </div>
        )}

        <div className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="tester-prompt"
              className="text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Large-Context Prompt Composer (Supports up to {(router.maxContextTokens / 1_000).toFixed(0)}k tok · 2 MB JSON max)
            </label>

            <div className="flex flex-wrap items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.md,.json,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sql,.log,.csv,.yaml,.yml,.xml,.html"
                onChange={handleAttachFile}
                className="sr-only"
                aria-label="Attach text or code file to prompt"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex h-7 items-center gap-1 rounded border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <Upload className="h-3 w-3" />
                Attach File
              </button>
              <button
                type="button"
                onClick={() => {
                  setTestPrompt(buildLargeContextSample(50_000));
                  setAttachedFileName(null);
                  setTestError(null);
                }}
                className="h-7 rounded border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Load 50k-tok Sample
              </button>
              <button
                type="button"
                onClick={() => {
                  setTestPrompt(buildLargeContextSample(150_000));
                  setAttachedFileName(null);
                  setTestError(null);
                }}
                className="h-7 rounded border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Load 150k-tok Sample
              </button>
              {testPrompt.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setTestPrompt('');
                    setAttachedFileName(null);
                  }}
                  className="h-7 rounded border border-slate-200 px-2 text-[11px] font-medium text-slate-500 hover:text-slate-800 whitespace-nowrap dark:border-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          <textarea
            id="tester-prompt"
            rows={5}
            value={testPrompt}
            onChange={(e) => {
              setTestPrompt(e.target.value);
              if (attachedFileName) setAttachedFileName(null);
            }}
            placeholder="Paste a prompt, multi-file codebase, or long document (up to 1M tokens)…"
            className="mt-1.5 w-full resize-y rounded-md border border-slate-300 bg-white px-3 py-2.5 font-mono text-xs leading-relaxed text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />

          {/* Live Context Window & Smart Intent Meter */}
          <div
            data-testid="context-meter"
            className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[11px] tabular-nums text-slate-600 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-300"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                Context:{' '}
                <strong
                  className={
                    exceedsGatewayLimit
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-slate-900 dark:text-slate-100'
                  }
                >
                  ~{estimatedPromptTokens.toLocaleString()} tok
                </strong>{' '}
                ({payloadKb} KB)
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Detected Intent:{' '}
                <strong className="text-blue-700 dark:text-blue-400">{liveIntent}</strong>
              </span>
              {attachedFileName && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>File: {attachedFileName}</span>
                </>
              )}
            </div>
            <div
              className={
                compatiblePoolsCount === 0 || exceedsGatewayLimit
                  ? 'font-medium text-red-600 dark:text-red-400'
                  : 'text-emerald-700 dark:text-emerald-400'
              }
            >
              {exceedsGatewayLimit
                ? `Exceeds gateway limit (${router.maxContextTokens.toLocaleString()} tok)`
                : `${compatiblePoolsCount}/${enabledProvidersCount} enabled pools fit context`}
            </div>
          </div>
        </div>

        {testError && (
          <div
            role="alert"
            className="mt-4 rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
          >
            {testError}
          </div>
        )}

        {dryRunResult && (
          <div
            data-testid="dry-run-result"
            className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/50"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="font-medium text-slate-900 dark:text-slate-100">
                Dry-Run Trace <span className="font-mono text-slate-500">{dryRunResult.id}</span> ·
                Routed to <span className="text-blue-600 dark:text-blue-400">{dryRunResult.routedProviderName}</span>{' '}
                (<span className="font-mono">{dryRunResult.upstreamModel}</span>)
              </div>
              <div className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                HTTP {dryRunResult.httpStatus} · {dryRunResult.latencyMs}ms ·{' '}
                {dryRunResult.fallbackCount} failover hop
                {dryRunResult.fallbackCount === 1 ? '' : 's'}
              </div>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-200/80 pt-2.5 font-mono text-[11px] tabular-nums text-slate-600 dark:border-slate-700/80 dark:text-slate-300">
              <span>
                Tokens:{' '}
                <strong className="text-slate-900 dark:text-slate-100">
                  {(dryRunResult.promptTokens + dryRunResult.completionTokens).toLocaleString()}
                </strong>{' '}
                ({dryRunResult.promptTokens.toLocaleString()} in ·{' '}
                {dryRunResult.completionTokens.toLocaleString()} out)
              </span>
              {typeof dryRunResult.tokensPerSecond === 'number' &&
                dryRunResult.tokensPerSecond > 0 && (
                  <span>Throughput: {dryRunResult.tokensPerSecond} tok/s</span>
                )}
              {dryRunResult.tokensSavedByCompression ? (
                <span className="text-emerald-600 dark:text-emerald-400">
                  Compression saved {dryRunResult.tokensSavedByCompression} tok
                </span>
              ) : null}
              <span>
                Saved ${dryRunResult.savedUsd.toFixed(4)} vs paid API
              </span>
            </div>

            {(dryRunResult.routingReason || dryRunResult.detectedIntent) && (
              <div className="mt-2 font-mono text-[11px] text-blue-700 dark:text-blue-400">
                Smart Decision: {dryRunResult.routingReason ?? `intent=${dryRunResult.detectedIntent}`}
              </div>
            )}

            {dryRunResult.promptMessages && dryRunResult.promptMessages.length > 0 && (
              <div className="mt-2.5 rounded border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Prompt Sent
                </div>
                <div className="mt-1 max-h-36 space-y-1 overflow-y-auto font-mono text-xs text-slate-800 dark:text-slate-200">
                  {dryRunResult.promptMessages.map((m, idx) => (
                    <div key={`dry-msg-${idx}`} className="whitespace-pre-wrap break-words">
                      <span className="mr-1.5 text-slate-400">[{m.role}]</span>
                      {m.content}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {dryRunResult.hops.length > 0 && (
              <ol className="mt-3 space-y-1.5 border-t border-slate-200/80 pt-3 dark:border-slate-700/80">
                {dryRunResult.hops.map((hop, idx) => (
                  <li
                    key={`dry-hop-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <span>
                      <span className="mr-2 font-mono text-slate-400">0{idx + 1}.</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {hop.providerName}
                      </span>{' '}
                      <span className="font-mono text-slate-500 dark:text-slate-400">
                        {hop.upstreamModel}
                      </span>
                    </span>
                    <span className="font-mono tabular-nums">
                      <span
                        className={
                          hop.outcome === 'success'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : hop.outcome === 'skipped'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-red-600 dark:text-red-400'
                        }
                      >
                        {hop.outcome}
                        {hop.reason ? ` — ${hop.reason}` : ''}
                      </span>{' '}
                      <span className="text-slate-400">({hop.latencyMs}ms)</span>
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {liveResult && (
          <div className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/50">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-900 dark:text-slate-100">
                Live{' '}
                <code className="font-mono">
                  {liveResult.protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions'}
                </code>{' '}
                Response · HTTP {liveResult.httpStatus}
                {liveResult.xLitegate?.routed_provider
                  ? ` · ${liveResult.xLitegate.routed_provider}`
                  : ''}
                {liveResult.cacheHeader ? ` · Cache ${liveResult.cacheHeader}` : ''}
              </span>
              {typeof liveResult.xLitegate?.latency_ms === 'number' && (
                <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                  {liveResult.xLitegate.latency_ms}ms · {liveResult.xLitegate.fallback_count ?? 0}{' '}
                  fallbacks
                </span>
              )}
            </div>

            {liveResult.usage && (
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-200/80 pt-2 font-mono text-[11px] tabular-nums text-slate-600 dark:border-slate-700/80 dark:text-slate-300">
                <span>
                  Tokens:{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {liveResult.usage.totalTokens.toLocaleString()}
                  </strong>{' '}
                  ({liveResult.usage.promptTokens.toLocaleString()} in ·{' '}
                  {liveResult.usage.completionTokens.toLocaleString()} out)
                </span>
                {typeof liveResult.xLitegate?.latency_ms === 'number' &&
                  liveResult.xLitegate.latency_ms > 0 &&
                  liveResult.usage.completionTokens > 0 && (
                    <span>
                      Throughput:{' '}
                      {(
                        liveResult.usage.completionTokens /
                        (liveResult.xLitegate.latency_ms / 1000)
                      ).toFixed(1)}{' '}
                      tok/s
                    </span>
                  )}
                {liveResult.xLitegate?.tokens_saved_by_compression ? (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    Compression saved {liveResult.xLitegate.tokens_saved_by_compression} tok
                  </span>
                ) : null}
              </div>
            )}

            {(liveResult.xLitegate?.routing_reason || liveResult.xLitegate?.detected_intent) && (
              <div className="mt-2 font-mono text-[11px] text-blue-700 dark:text-blue-400">
                Smart Decision:{' '}
                {liveResult.xLitegate.routing_reason ??
                  `intent=${liveResult.xLitegate.detected_intent}`}
              </div>
            )}

            <div className="mt-2.5 rounded border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Prompt Sent
              </div>
              <p className="mt-1 max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs text-slate-800 dark:text-slate-200">
                {liveResult.promptSent.length > 4000
                  ? `${liveResult.promptSent.slice(0, 4000)}… [truncated in preview]`
                  : liveResult.promptSent}
              </p>
            </div>

            {liveResult.content && (
              <div className="mt-2.5 rounded border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Response
                </div>
                <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800 dark:text-slate-200">
                  {liveResult.content}
                </p>
              </div>
            )}
            {liveResult.xLitegate?.hops && liveResult.xLitegate.hops.length > 0 && (
              <ol className="mt-3 space-y-1 border-t border-slate-200 pt-2.5 text-xs dark:border-slate-700">
                {liveResult.xLitegate.hops.map((hop, idx) => (
                  <li key={`live-hop-${idx}`} className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      0{idx + 1}. {hop.providerName}{' '}
                      <span className="font-mono font-normal text-slate-500">
                        ({hop.upstreamModel})
                      </span>
                    </span>
                    <span
                      className={`font-mono ${
                        hop.outcome === 'success'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      {hop.outcome}
                      {hop.reason ? ` — ${hop.reason}` : ''}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </section>

      {/* Section 2: Routing Strategy & Resilience Settings */}
      <form
        onSubmit={handleSaveRouter}
        className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Router Strategy &amp; Circuit Breaker
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Control how incoming requests select free pools and recover automatically from rate
              limits or upstream downtime.
            </p>
          </div>
          <button
            type="submit"
            disabled={savingRouter}
            className="h-9 rounded-md bg-blue-600 px-4 text-xs font-medium text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50 whitespace-nowrap"
          >
            {savingRouter ? 'Saving…' : 'Save Router Settings'}
          </button>
        </div>

        {/* Strategy Radio Cards */}
        <fieldset className="mt-5">
          <legend className="text-xs font-medium text-slate-700 dark:text-slate-300">
            Active Routing Strategy
          </legend>
          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {STRATEGIES.map((strat) => {
              const selected = draft.strategy === strat.id;
              return (
                <label
                  key={strat.id}
                  className={`flex cursor-pointer flex-col rounded-md border p-3.5 transition-colors ${
                    selected
                      ? 'border-blue-600 bg-blue-50/50 dark:border-blue-500 dark:bg-blue-950/30'
                      : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="routing-strategy"
                      value={strat.id}
                      checked={selected}
                      onChange={() => setDraft({ ...draft, strategy: strat.id })}
                      className="h-4 w-4 accent-blue-600"
                    />
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {strat.name}
                    </span>
                  </div>
                  <span className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    {strat.description}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {/* Numeric Resilience Thresholds */}
        <div className="mt-6 grid grid-cols-1 gap-4 border-t border-slate-100 pt-5 sm:grid-cols-2 lg:grid-cols-4 dark:border-slate-800">
          <div>
            <label
              htmlFor="router-timeout"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Request Timeout (ms)
            </label>
            <input
              id="router-timeout"
              type="number"
              min={1000}
              max={120000}
              step={500}
              value={draft.timeoutMs}
              onChange={(e) => setDraft({ ...draft, timeoutMs: Number(e.target.value) })}
              className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </div>

          <div>
            <label
              htmlFor="router-retries"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Max Retries / Provider
            </label>
            <input
              id="router-retries"
              type="number"
              min={0}
              max={5}
              value={draft.maxRetriesPerProvider}
              onChange={(e) =>
                setDraft({ ...draft, maxRetriesPerProvider: Number(e.target.value) })
              }
              className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </div>

          <div>
            <label
              htmlFor="router-cb-fails"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Circuit Failure Threshold
            </label>
            <input
              id="router-cb-fails"
              type="number"
              min={1}
              max={20}
              value={draft.circuitFailureThreshold}
              onChange={(e) =>
                setDraft({ ...draft, circuitFailureThreshold: Number(e.target.value) })
              }
              className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </div>

          <div>
            <label
              htmlFor="router-cb-cooldown"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Circuit Cooldown (sec)
            </label>
            <input
              id="router-cb-cooldown"
              type="number"
              min={5}
              max={600}
              value={draft.circuitCooldownSec}
              onChange={(e) =>
                setDraft({ ...draft, circuitCooldownSec: Number(e.target.value) })
              }
              className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </div>
        </div>

        {/* Fallback Trigger Checkboxes */}
        <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2.5 border-t border-slate-100 pt-4 text-xs text-slate-700 dark:border-slate-800 dark:text-slate-300">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.fallbackOn429}
              onChange={(e) => setDraft({ ...draft, fallbackOn429: e.target.checked })}
              className="h-4 w-4 accent-blue-600"
            />
            Fallback on HTTP 429 (Rate Limit)
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.fallbackOn5xx}
              onChange={(e) => setDraft({ ...draft, fallbackOn5xx: e.target.checked })}
              className="h-4 w-4 accent-blue-600"
            />
            Fallback on HTTP 5xx (Upstream Error)
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.fallbackOnTimeout}
              onChange={(e) => setDraft({ ...draft, fallbackOnTimeout: e.target.checked })}
              className="h-4 w-4 accent-blue-600"
            />
            Fallback on Timeout
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enableRateLimiting}
              onChange={(e) => setDraft({ ...draft, enableRateLimiting: e.target.checked })}
              className="h-4 w-4 accent-blue-600"
            />
            Enforce Per-Key Rate Limits
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enableCostTracking}
              onChange={(e) => setDraft({ ...draft, enableCostTracking: e.target.checked })}
              className="h-4 w-4 accent-blue-600"
            />
            Track Costs &amp; Enforce Budget Caps
          </label>
        </div>

        {/* OmniRoute Performance Engine: Semantic Cache, Prompt Compression & Idempotency */}
        <div className="mt-6 border-t border-slate-200 pt-5 dark:border-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                OmniRoute Performance Engine (Cache, Compression &amp; Idempotency)
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Save free-tier RPM/TPM quota by caching deterministic prompts, trimming redundant
                prompt tokens, and deduplicating retried requests.
              </p>
            </div>
            <button
              type="button"
              onClick={onClearCache}
              className="h-8 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              Clear Cache ({cacheEntryCount})
            </button>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label
                htmlFor="router-compression"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Prompt Compression
              </label>
              <select
                id="router-compression"
                value={draft.promptCompression}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    promptCompression: e.target.value as RouterSettings['promptCompression'],
                  })
                }
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="off">Off (Verbatim)</option>
                <option value="balanced">Balanced (Trim whitespace)</option>
                <option value="aggressive">Aggressive (Trim dividers &amp; filler)</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="router-cache-ttl"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Semantic Cache TTL (sec)
              </label>
              <input
                id="router-cache-ttl"
                type="number"
                min={10}
                max={86400}
                value={draft.cacheTtlSec}
                onChange={(e) => setDraft({ ...draft, cacheTtlSec: Number(e.target.value) })}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="router-max-context"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Max Context Limit (tokens)
              </label>
              <input
                id="router-max-context"
                type="number"
                min={16000}
                max={2000000}
                step={16000}
                value={draft.maxContextTokens}
                onChange={(e) => setDraft({ ...draft, maxContextTokens: Number(e.target.value) })}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div className="flex flex-col justify-end gap-2 pb-1">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={draft.autoEscalateLargeContext}
                  onChange={(e) =>
                    setDraft({ ...draft, autoEscalateLargeContext: e.target.checked })
                  }
                  className="h-4 w-4 accent-blue-600"
                />
                Auto-Escalate Large Context (&gt;24k tok)
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={draft.enableSemanticCache}
                  onChange={(e) => setDraft({ ...draft, enableSemanticCache: e.target.checked })}
                  className="h-4 w-4 accent-blue-600"
                />
                Enable Semantic Response Cache
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={draft.enableIdempotency}
                  onChange={(e) => setDraft({ ...draft, enableIdempotency: e.target.checked })}
                  className="h-4 w-4 accent-blue-600"
                />
                Deduplicate Idempotency-Key Retries
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={Boolean(draft.logRawPrompts)}
                  onChange={(e) => setDraft({ ...draft, logRawPrompts: e.target.checked })}
                  className="h-4 w-4 accent-blue-600"
                />
                Log raw prompts at rest (off by default)
              </label>
            </div>
          </div>
        </div>
      </form>

      {/* Section 3: Model Alias Fallback Chains */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Model Alias Fallback Chains
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Clients call a single unified model name (e.g.{' '}
              <code className="font-mono text-slate-800 dark:text-slate-200">open-70b-fast</code>)
              and LiteGate cascades down these free providers automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setGroupError(null);
              setShowNewGroupForm((v) => !v);
            }}
            className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <Plus className="h-3.5 w-3.5" />
            New Model Alias
          </button>
        </div>

        {showNewGroupForm && (
          <form
            onSubmit={handleCreateGroup}
            noValidate
            className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
          >
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Create Unified Model Alias
            </h3>
            {groupError && (
              <div
                role="alert"
                className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
              >
                {groupError}
              </div>
            )}
            <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-3">
              <div>
                <label
                  htmlFor="new-alias-name"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Alias Name
                </label>
                <input
                  id="new-alias-name"
                  type="text"
                  value={newAlias}
                  onChange={(e) => setNewAlias(e.target.value)}
                  placeholder="e.g., summarize-free"
                  className="mt-1.5 h-9 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div>
                <label
                  htmlFor="new-alias-provider"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Primary Provider
                </label>
                <select
                  id="new-alias-provider"
                  value={newTargetProviderId}
                  onChange={(e) => setNewTargetProviderId(e.target.value)}
                  className="mt-1.5 h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.defaultModel})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="new-alias-desc"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Description
                </label>
                <input
                  id="new-alias-desc"
                  type="text"
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Purpose of this pool"
                  className="mt-1.5 h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewGroupForm(false)}
                className="h-8 rounded-md border border-slate-300 px-3 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="h-8 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-700"
              >
                Create Alias
              </button>
            </div>
          </form>
        )}

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          {modelGroups.map((group) => (
            <div
              key={group.id}
              className="flex flex-col rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-50">
                    {group.alias}
                  </h3>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {group.description}
                  </p>
                </div>
                {modelGroups.length > 1 && (
                  <button
                    type="button"
                    onClick={() => onDeleteModelGroup(group.id)}
                    aria-label={`Delete model alias ${group.alias}`}
                    className="flex h-8 w-8 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-red-600 dark:hover:bg-slate-800 dark:hover:text-red-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>

              <ol className="mt-4 divide-y divide-slate-100 border-y border-slate-100 dark:divide-slate-800 dark:border-slate-800">
                {group.targets.map((target, idx) => {
                  const prov = providerMap.get(target.providerId);
                  return (
                    <li
                      key={`${group.id}-${target.providerId}-${idx}`}
                      className="flex items-center justify-between gap-2 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-slate-400">0{idx + 1}.</span>
                          <span className="font-medium text-slate-900 dark:text-slate-100">
                            {prov?.name ?? target.providerId}
                          </span>
                          {prov && !prov.enabled && (
                            <span className="text-slate-400">(disabled)</span>
                          )}
                          {prov?.simulatedOutage && (
                            <span className="text-red-600 dark:text-red-400">(outage)</span>
                          )}
                        </div>
                        <div className="truncate pl-6 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {target.upstreamModel}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveTarget(group, idx, -1)}
                          aria-label={`Move ${prov?.name ?? target.providerId} up in ${group.alias}`}
                          className="flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-slate-100 disabled:opacity-30 dark:hover:bg-slate-800"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === group.targets.length - 1}
                          onClick={() => moveTarget(group, idx, 1)}
                          aria-label={`Move ${prov?.name ?? target.providerId} down in ${group.alias}`}
                          className="flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-slate-100 disabled:opacity-30 dark:hover:bg-slate-800"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={group.targets.length <= 1}
                          onClick={() => removeTarget(group, idx)}
                          aria-label={`Remove ${prov?.name ?? target.providerId} from ${group.alias}`}
                          className="flex h-7 w-7 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-red-600 disabled:opacity-30 dark:hover:bg-slate-800"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ol>

              <div className="mt-3 flex items-center gap-2">
                <label htmlFor={`add-prov-${group.id}`} className="sr-only">
                  Add fallback provider to {group.alias}
                </label>
                <select
                  id={`add-prov-${group.id}`}
                  value={addProviderByGroup[group.id] ?? providers[0]?.id ?? ''}
                  onChange={(e) =>
                    setAddProviderByGroup({ ...addProviderByGroup, [group.id]: e.target.value })
                  }
                  className="h-8 flex-1 rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} — {p.defaultModel}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => addTargetToGroup(group)}
                  className="h-8 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Add Fallback
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
