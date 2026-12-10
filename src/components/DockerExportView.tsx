import { useEffect, useState } from 'react';
import { Check, Copy, Download, Radio, ShieldCheck, Shuffle } from 'lucide-react';
import { DEMO_LOCAL_KEY } from '../gateway/catalog';
import {
  DEFAULT_DOCKER_GUI_PORT,
  pickRandomUncommonPort,
  validateDockerGuiPort,
  validateProxyPort,
} from '../gateway/ports';
import type { GatewayOverviewResponse, RouterSettings } from '../gateway/types';
import { fetchExportArtifacts, type ExportArtifacts } from '../lib/api';

type ArtifactTab = 'connect' | 'compose' | 'dockerfile' | 'litellm' | 'env';
type SdkPreset = 'curl' | 'python' | 'node' | 'anthropic' | 'platforms';

interface DockerExportViewProps {
  overview: GatewayOverviewResponse;
  onSaveRouter: (patch: Partial<RouterSettings>) => Promise<void>;
}

export function DockerExportView({ overview, onSaveRouter }: DockerExportViewProps) {
  const { router } = overview.state;
  const { proxyListener } = overview;

  const [artifacts, setArtifacts] = useState<ExportArtifacts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ArtifactTab>('connect');
  const [sdkPreset, setSdkPreset] = useState<SdkPreset>('curl');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Live External API Port, Docker GUI Port & CORS Allowlist Form State
  const [portEnabled, setPortEnabled] = useState<boolean>(router.proxyPortEnabled);
  const [portValue, setPortValue] = useState<string>(String(router.proxyPort));
  const [guiPortValue, setGuiPortValue] = useState<string>(
    String(router.dockerGuiPort ?? DEFAULT_DOCKER_GUI_PORT),
  );
  const [corsText, setCorsText] = useState<string>(router.allowedCorsOrigins.join('\n'));
  const [savingPort, setSavingPort] = useState(false);
  const [portFormError, setPortFormError] = useState<string | null>(null);

  useEffect(() => {
    setPortEnabled(router.proxyPortEnabled);
    setPortValue(String(router.proxyPort));
    setGuiPortValue(String(router.dockerGuiPort ?? DEFAULT_DOCKER_GUI_PORT));
    setCorsText(router.allowedCorsOrigins.join('\n'));
  }, [router.proxyPortEnabled, router.proxyPort, router.dockerGuiPort, router.allowedCorsOrigins]);

  useEffect(() => {
    let mounted = true;
    fetchExportArtifacts()
      .then((data) => {
        if (mounted) {
          setArtifacts(data);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (mounted) {
          setError(err instanceof Error ? err.message : 'Unable to load deployment artifacts.');
          setLoading(false);
        }
      });
    return () => {
      mounted = false;
    };
  }, [router.proxyPort, router.dockerGuiPort, router.strategy, router.autoEscalateLargeContext]);

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : `http://localhost:${router.dockerGuiPort ?? DEFAULT_DOCKER_GUI_PORT}`;
  const currentHost =
    typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'localhost';
  const dedicatedBaseUrl = `http://${currentHost}:${router.proxyPort}/v1`;
  const sharedBaseUrl = `${currentOrigin}/v1`;
  const activeKeyToken =
    overview.state.virtualKeys.find((k) => k.demoToken)?.demoToken ?? DEMO_LOCAL_KEY;

  function handleRandomizePorts() {
    setPortFormError(null);
    const nextProxy = pickRandomUncommonPort([proxyListener.mainPort, Number(portValue)]);
    const nextGui = pickRandomUncommonPort([proxyListener.mainPort, nextProxy, Number(guiPortValue)]);
    setPortValue(String(nextProxy));
    setGuiPortValue(String(nextGui));
  }

  async function handleSavePortSettings(e: React.FormEvent) {
    e.preventDefault();
    setPortFormError(null);

    const parsedGuiPort = Number(guiPortValue);
    const parsedPort = Number(portValue);

    const guiCheck = validateDockerGuiPort(parsedGuiPort, parsedPort);
    if (!guiCheck.valid || !guiCheck.port) {
      setPortFormError(guiCheck.reason ?? 'Invalid Docker GUI port.');
      return;
    }

    const proxyCheck = validateProxyPort(parsedPort, proxyListener.mainPort, guiCheck.port);
    if (!proxyCheck.valid || !proxyCheck.port) {
      setPortFormError(proxyCheck.reason ?? 'Invalid external API proxy port.');
      return;
    }

    const rawOrigins = corsText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const item of rawOrigins) {
      if (item === '*') {
        setPortFormError(
          'Wildcard "*" is not allowed on authenticated proxy endpoints. Enter explicit http:// or https:// origins.',
        );
        return;
      }
      try {
        const u = new URL(item);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          throw new Error('scheme');
        }
      } catch {
        setPortFormError(
          `Invalid CORS origin "${item}". Use a full origin like https://app.example.com or http://localhost:${guiCheck.port}.`,
        );
        return;
      }
    }

    setSavingPort(true);
    try {
      await onSaveRouter({
        proxyPortEnabled: portEnabled,
        proxyPort: proxyCheck.port,
        dockerGuiPort: guiCheck.port,
        allowedCorsOrigins: rawOrigins,
      });
    } catch (err: unknown) {
      setPortFormError(err instanceof Error ? err.message : 'Unable to update port settings.');
    } finally {
      setSavingPort(false);
    }
  }

  function copyText(id: string, text: string) {
    if (!text) return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === id ? null : prev));
    }, 1800);
  }

  const sdkSnippets: Record<SdkPreset, { label: string; filename: string; content: string }> = {
    curl: {
      label: 'cURL (Dedicated Port)',
      filename: 'litegate-curl.sh',
      content: `# Send requests from any platform directly to the open External Proxy Port (${router.proxyPort})
# Smart Auto routes across all 29 free/keyless/long-context providers automatically.

# 1. Standard JSON Chat Completion
curl http://localhost:${router.proxyPort}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${activeKeyToken}" \\
  -H "Idempotency-Key: job-001" \\
  -d '{
    "model": "auto-smart",
    "messages": [{"role": "user", "content": "Explain circuit breakers in 2 sentences."}]
  }'

# 2. Streaming SSE Chat Completion (stream: true)
curl -N http://localhost:${router.proxyPort}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${activeKeyToken}" \\
  -d '{
    "model": "zero-key-free",
    "stream": true,
    "messages": [{"role": "user", "content": "List 3 benefits of API failover."}]
  }'

# 3. List Available Smart & Free Model Aliases
curl http://localhost:${router.proxyPort}/v1/models
`,
    },
    python: {
      label: 'Python (OpenAI SDK)',
      filename: 'litegate_client.py',
      content: `# pip install openai
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:${router.proxyPort}/v1",  # Or "${sharedBaseUrl}" over HTTPS
    api_key="${activeKeyToken}",
)

# Smart Auto classifies intent & context length (up to 1M tokens) and fails over on 429/5xx
response = client.chat.completions.create(
    model="auto-smart",  # or "long-context-free", "coding-free", "zero-key-free"
    messages=[
        {"role": "system", "content": "Be concise and technical."},
        {"role": "user", "content": "Review this service architecture for failover gaps."},
    ],
    stream=False,  # Set stream=True for real-time SSE chunks
)

print(response.choices[0].message.content)
`,
    },
    node: {
      label: 'Node.js / TypeScript',
      filename: 'litegate-client.ts',
      content: `// npm install openai
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:${router.proxyPort}/v1', // Or '${sharedBaseUrl}'
  apiKey: '${activeKeyToken}',
});

const completion = await client.chat.completions.create({
  model: 'auto-smart',
  messages: [{ role: 'user', content: 'Generate a SQL index optimization checklist.' }],
});

console.log(completion.choices[0]?.message?.content);
`,
    },
    anthropic: {
      label: 'Anthropic / Claude Code',
      filename: 'claude-code-setup.sh',
      content: `# Point Claude Code or any Anthropic SDK directly to LiteGate's /v1/messages translator
export ANTHROPIC_BASE_URL="http://localhost:${router.proxyPort}"
export ANTHROPIC_API_KEY="${activeKeyToken}"

# Claude Code automatically routes through LiteGate's smart coding & long-context pools
claude --model coding-free

# Direct Anthropic Messages API test
curl http://localhost:${router.proxyPort}/v1/messages \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: ${activeKeyToken}" \\
  -H "anthropic-version: 2023-06-01" \\
  -d '{
    "model": "auto-smart",
    "max_tokens": 512,
    "messages": [{"role": "user", "content": "Write a TypeScript retry helper."}]
  }'
`,
    },
    platforms: {
      label: 'n8n / Open WebUI / Cursor / Docker',
      filename: 'external-platforms.txt',
      content: `# Connect Any External Platform to LiteGate
# -------------------------------------------------------------
# Dedicated External Proxy Port:  ${router.proxyPort} (proxy-only; Docker GUI isolated on ${router.dockerGuiPort ?? DEFAULT_DOCKER_GUI_PORT})
# Docker Internal Network URL:    http://litegate-gateway:${router.proxyPort}/v1
# Host / LAN Base URL:            http://<your-server-ip>:${router.proxyPort}/v1
# Cloud / Reverse-Proxy URL:      ${sharedBaseUrl}
# API Key (Virtual Key):          ${activeKeyToken}
# Recommended Model Aliases:      auto-smart | long-context-free | zero-key-free | coding-free

# Open WebUI (Docker):
#   OPENAI_API_BASE_URL=http://host.docker.internal:${router.proxyPort}/v1
#   OPENAI_API_KEY=${activeKeyToken}

# n8n / LangFlow / Dify / Flowise:
#   Credential Type: OpenAI API
#   Base URL:        http://<host>:${router.proxyPort}/v1
#   API Key:         ${activeKeyToken}
#   Model:           auto-smart

# Cursor / Cline / Continue.dev:
#   Override OpenAI Base URL: http://localhost:${router.proxyPort}/v1
#   API Key:                  ${activeKeyToken}
#   Custom Model ID:          coding-free (or auto-smart)
`,
    },
  };

  const tabContent: Record<ArtifactTab, { filename: string; content: string; label: string }> = {
    connect: {
      filename: sdkSnippets[sdkPreset].filename,
      label: 'Connect External Platform',
      content: sdkSnippets[sdkPreset].content,
    },
    compose: {
      filename: 'docker-compose.yml',
      label: 'docker-compose.yml',
      content: artifacts?.dockerCompose ?? '',
    },
    dockerfile: {
      filename: 'Dockerfile',
      label: 'Dockerfile',
      content: artifacts?.dockerfile ?? '',
    },
    litellm: {
      filename: 'litellm_config.yaml',
      label: 'litellm_config.yaml',
      content: artifacts?.litellmYaml ?? '',
    },
    env: {
      filename: '.env.example',
      label: '.env.example',
      content: artifacts?.envExample ?? '',
    },
  };

  const current = tabContent[activeTab];

  function handleDownload() {
    if (!current.content) return;
    const blob = new Blob([current.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = current.filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
          External Platform API Port &amp; Docker Deployment
        </h2>
        <p className="mt-1 max-w-3xl text-sm text-slate-600 dark:text-slate-400">
          LiteGate uses uncommon high ports (default{' '}
          <code className="font-mono text-xs text-slate-800 dark:text-slate-200">
            {router.proxyPort}
          </code>{' '}
          for external API requests and{' '}
          <code className="font-mono text-xs text-slate-800 dark:text-slate-200">
            {router.dockerGuiPort ?? DEFAULT_DOCKER_GUI_PORT}
          </code>{' '}
          for the Docker Web GUI) and blocks common ports like 3000, 4000, 5000, and 8080 so your
          other services never collide.
        </p>
      </div>

      {/* Live External Proxy Port Listener & Access Control */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4 dark:border-slate-800">
          <div className="flex items-start gap-3">
            <Radio
              className={`mt-0.5 h-5 w-5 shrink-0 ${
                proxyListener.listening
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-400'
              }`}
            />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                  Dedicated External API Listener
                </h3>
                <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">
                  ·
                </span>
                <span
                  data-testid="proxy-listener-status"
                  className={`font-mono text-xs font-semibold ${
                    proxyListener.listening
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : proxyListener.error
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {proxyListener.listening
                    ? `Listening on ${proxyListener.host}:${proxyListener.port} (Proxy-Only)`
                    : proxyListener.error
                      ? `Bind Error on :${proxyListener.port} — ${proxyListener.error}`
                      : `Stopped (Using main port :${proxyListener.mainPort} only)`}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Exposes{' '}
                <code className="font-mono text-slate-700 dark:text-slate-300">
                  POST /v1/chat/completions
                </code>{' '}
                (JSON &amp; SSE streaming),{' '}
                <code className="font-mono text-slate-700 dark:text-slate-300">
                  POST /v1/messages
                </code>
                ,{' '}
                <code className="font-mono text-slate-700 dark:text-slate-300">GET /v1/models</code>
                , and{' '}
                <code className="font-mono text-slate-700 dark:text-slate-300">GET /health</code>.
                Admin GUI routes (<code className="font-mono">/api/gateway/*</code>) return 404 on
                this port.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
            <ShieldCheck className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            <span>Virtual Key Auth Required</span>
          </div>
        </div>

        {/* Ready-to-Copy Base URLs */}
        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-800/50">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Dedicated Open Port (LAN / Docker / Local)
              </span>
              <button
                type="button"
                onClick={() => copyText('dedicated-url', dedicatedBaseUrl)}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                {copiedId === 'dedicated-url' ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-600" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    Copy URL
                  </>
                )}
              </button>
            </div>
            <div
              data-testid="dedicated-base-url"
              className="mt-1.5 truncate font-mono text-xs font-medium text-slate-900 dark:text-slate-100"
            >
              {dedicatedBaseUrl}
            </div>
          </div>

          <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-800/50">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Shared HTTPS / Main Port Endpoint
              </span>
              <button
                type="button"
                onClick={() => copyText('shared-url', sharedBaseUrl)}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                {copiedId === 'shared-url' ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-600" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    Copy URL
                  </>
                )}
              </button>
            </div>
            <div className="mt-1.5 truncate font-mono text-xs font-medium text-slate-900 dark:text-slate-100">
              {sharedBaseUrl}
            </div>
          </div>
        </div>

        {/* Live Port & Strict CORS Form */}
        <form onSubmit={handleSavePortSettings} noValidate className="mt-5 space-y-4">
          {portFormError && (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
            >
              {portFormError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="lg:col-span-3">
              <label
                htmlFor="external-proxy-port"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                External API Proxy Port
              </label>
              <input
                id="external-proxy-port"
                type="number"
                min={1024}
                max={65535}
                value={portValue}
                onChange={(e) => setPortValue(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
              <label className="mt-2.5 inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  id="external-proxy-enabled"
                  type="checkbox"
                  checked={portEnabled}
                  onChange={(e) => setPortEnabled(e.target.checked)}
                  className="h-4 w-4 accent-blue-600"
                />
                Open dedicated proxy port
              </label>
            </div>

            <div className="lg:col-span-3">
              <label
                htmlFor="docker-gui-port"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Docker Web GUI Port
              </label>
              <input
                id="docker-gui-port"
                type="number"
                min={1024}
                max={65535}
                value={guiPortValue}
                onChange={(e) => setGuiPortValue(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
              <button
                type="button"
                onClick={handleRandomizePorts}
                className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
              >
                <Shuffle className="h-3.5 w-3.5" />
                Pick random uncommon ports
              </button>
            </div>

            <div className="lg:col-span-4">
              <label
                htmlFor="cors-origins-input"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Allowed Browser CORS Origins (backends work automatically)
              </label>
              <textarea
                id="cors-origins-input"
                rows={3}
                value={corsText}
                onChange={(e) => setCorsText(e.target.value)}
                placeholder={`http://localhost:${router.dockerGuiPort ?? DEFAULT_DOCKER_GUI_PORT}\nhttps://my-platform.example.com`}
                className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div className="flex items-end lg:col-span-2 lg:justify-end">
              <button
                type="submit"
                disabled={savingPort}
                className="h-10 w-full rounded-md bg-blue-600 px-4 text-xs font-medium text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50 whitespace-nowrap"
              >
                {savingPort ? 'Applying…' : 'Apply Ports'}
              </button>
            </div>
          </div>
        </form>
      </section>

      {/* Artifact & Platform Integration Code Viewer */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div
            className="flex flex-wrap items-center gap-1 rounded-md bg-slate-100 p-1 dark:bg-slate-800"
            role="tablist"
            aria-label="Platform integration and Docker configuration files"
          >
            {(Object.keys(tabContent) as ArtifactTab[]).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={activeTab === key}
                onClick={() => {
                  setActiveTab(key);
                  setCopiedId(null);
                }}
                className={`rounded px-3 py-1.5 font-mono text-xs font-medium whitespace-nowrap ${
                  activeTab === key
                    ? 'bg-white text-blue-700 ring-1 ring-slate-200/90 shadow-xs dark:bg-slate-700 dark:text-white dark:ring-slate-600'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {tabContent[key].label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => copyText('artifact-code', current.content)}
              disabled={(activeTab !== 'connect' && loading) || !current.content}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              {copiedId === 'artifact-code' ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedId === 'artifact-code' ? 'Copied' : 'Copy'}
            </button>
            <button
              type="button"
              onClick={handleDownload}
              disabled={(activeTab !== 'connect' && loading) || !current.content}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 whitespace-nowrap disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              Download {current.filename}
            </button>
          </div>
        </div>

        {/* Sub-selector for External Platform SDKs */}
        {activeTab === 'connect' && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 bg-slate-50 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-900/60">
            <span className="mr-1 text-xs font-medium text-slate-500 dark:text-slate-400">
              Platform / SDK:
            </span>
            {(Object.keys(sdkSnippets) as SdkPreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setSdkPreset(preset)}
                className={`rounded border px-2.5 py-1 text-xs font-medium whitespace-nowrap ${
                  sdkPreset === preset
                    ? 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-950/40 dark:text-blue-300'
                    : 'border-slate-200 bg-white text-slate-600 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {sdkSnippets[preset].label}
              </button>
            ))}
          </div>
        )}

        {activeTab !== 'connect' && loading ? (
          <div className="p-6 font-mono text-xs text-slate-500">Loading configuration files…</div>
        ) : activeTab !== 'connect' && error ? (
          <div role="alert" className="p-6 text-sm text-red-600 dark:text-red-400">
            {error}
          </div>
        ) : (
          <pre
            data-testid="export-code-block"
            className="max-h-[520px] overflow-auto bg-slate-950 p-5 font-mono text-xs leading-relaxed text-slate-100"
          >
            <code>{current.content}</code>
          </pre>
        )}
      </div>
    </div>
  );
}
