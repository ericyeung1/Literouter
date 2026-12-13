import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  PRICING_VERSION,
  classifyRequestCost,
  computeObservabilityMetrics,
  evaluateGatewayAlerts,
  type SecurityEvent,
} from './observability';
import { createGatewayServer } from './server-runtime';
import type { ProviderConfig, RequestLogEntry, VirtualKeyRecord } from './types';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'fake-p',
    name: 'Fake Provider',
    protocol: 'openai-compatible',
    category: 'open-source-host',
    baseUrl: 'https://fake.example.com/v1',
    envVarName: 'FAKE_KEY',
    requiresApiKey: true,
    docsUrl: 'https://fake.example.com',
    freeTierSummary: 'Fake test provider',
    recommendedModels: ['fake-m'],
    defaultModel: 'fake-m',
    enabled: true,
    priority: 1,
    weight: 100,
    rpmLimit: 1000,
    rpdLimit: 10000,
    contextWindow: '128k',
    inputCostPer1M: 10,
    outputCostPer1M: 20,
    commercialBaselinePer1M: 15,
    simulatedOutage: false,
    avgLatencyMs: 50,
    consecutiveFailures: 0,
    circuitState: 'closed',
    circuitOpenedAt: null,
    requestsLastMinute: 0,
    totalRequests: 0,
    totalErrors: 0,
    totalTokens: 0,
    lastError: null,
    lastUsedAt: null,
    ...overrides,
  };
}

function makeVirtualKey(overrides: Partial<VirtualKeyRecord> = {}): VirtualKeyRecord {
  return {
    id: 'vk-test',
    name: 'Terminal Staging',
    team: 'Terminal',
    appId: 'terminal',
    environment: 'staging',
    role: 'inference',
    keyPrefix: 'lgw_test...0001',
    active: true,
    rpmLimit: 60,
    tpmLimit: 100_000,
    dailyBudgetUsd: 10,
    monthlyBudgetUsd: 100,
    hardBudgetCap: true,
    allowedAliases: ['terminal-assistant'],
    createdAt: Date.now() - 10_000,
    lastUsedAt: Date.now(),
    totalRequests: 10,
    totalTokens: 5000,
    totalCostUsd: 0,
    dailyCostUsd: 0,
    monthlyCostUsd: 0,
    estimatedSavedUsd: 0,
    recentWindow: [],
    ...overrides,
  };
}

test('L04 pure observability: cost classification, TTFT/latency/cancel metrics, and alert rules', () => {
  assert.ok(PRICING_VERSION && PRICING_VERSION.length >= 4);

  const provider = makeProvider({ inputCostPer1M: 10, outputCostPer1M: 20 });

  // 1. Provider-confirmed billing
  const confirmed = classifyRequestCost({
    promptTokens: 1000,
    completionTokens: 500,
    provider,
    usageReportedByProvider: true,
    providerReportedCostUsd: 0.0175,
  });
  assert.equal(confirmed.costStatus, 'provider-confirmed');
  assert.equal(confirmed.usageSource, 'provider-reported');
  assert.equal(confirmed.costUsd, 0.0175);
  assert.equal(confirmed.pricingVersion, PRICING_VERSION);

  // 2. Estimated billing from provider-reported token usage
  const estimated = classifyRequestCost({
    promptTokens: 1000,
    completionTokens: 500,
    provider,
    usageReportedByProvider: true,
  });
  assert.equal(estimated.costStatus, 'estimated');
  assert.equal(estimated.usageSource, 'provider-reported');
  assert.equal(estimated.costUsd, 0.02); // (1000/1e6)*10 + (500/1e6)*20 = 0.01 + 0.01
  assert.equal(estimated.pricingVersion, PRICING_VERSION);

  // 3. Missing usage (gateway fell back to char-length estimate)
  const missing = classifyRequestCost({
    promptTokens: 200,
    completionTokens: 100,
    provider,
    usageReportedByProvider: false,
  });
  assert.equal(missing.costStatus, 'missing-usage');
  assert.equal(missing.usageSource, 'estimated');
  assert.equal(missing.pricingVersion, PRICING_VERSION);

  // 4. Metrics aggregation (latency, TTFT, cancellations, tokens, cost breakdown by status & app)
  const now = Date.now();
  const logs: RequestLogEntry[] = [
    {
      id: 'gw_1',
      appRequestId: 'app_1',
      gatewayRequestId: 'gw_1',
      upstreamRequestId: 'up_1',
      timestamp: now - 5000,
      virtualKeyId: 'vk-1',
      virtualKeyName: 'Terminal Staging',
      appId: 'terminal',
      requestedAlias: 'terminal-assistant',
      routedProviderId: 'fake-p',
      routedProviderName: 'Fake',
      upstreamModel: 'fake-m',
      status: 'success',
      httpStatus: 200,
      latencyMs: 120,
      ttftMs: 40,
      promptTokens: 100,
      completionTokens: 50,
      costUsd: 0.015,
      costStatus: 'provider-confirmed',
      usageSource: 'provider-reported',
      pricingVersion: PRICING_VERSION,
      savedUsd: 0.01,
      fallbackCount: 0,
      mode: 'live',
      hops: [],
    },
    {
      id: 'gw_2',
      appRequestId: 'app_2',
      gatewayRequestId: 'gw_2',
      timestamp: now - 4000,
      virtualKeyId: 'vk-2',
      virtualKeyName: 'StratLab Staging',
      appId: 'stratlab',
      requestedAlias: 'research-assistant',
      routedProviderId: 'fake-p',
      routedProviderName: 'Fake',
      upstreamModel: 'fake-m',
      status: 'success',
      httpStatus: 200,
      latencyMs: 300,
      ttftMs: 90,
      promptTokens: 200,
      completionTokens: 100,
      costUsd: 0.02,
      costStatus: 'estimated',
      usageSource: 'provider-reported',
      pricingVersion: PRICING_VERSION,
      savedUsd: 0.01,
      fallbackCount: 0,
      mode: 'live',
      hops: [],
    },
    {
      id: 'gw_3',
      appRequestId: 'app_3',
      gatewayRequestId: 'gw_3',
      timestamp: now - 3000,
      virtualKeyId: 'vk-1',
      virtualKeyName: 'Terminal Staging',
      appId: 'terminal',
      requestedAlias: 'terminal-assistant',
      routedProviderId: 'fake-p',
      routedProviderName: 'Fake',
      upstreamModel: 'fake-m',
      status: 'cancelled',
      httpStatus: 499,
      latencyMs: 250,
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      costStatus: 'missing-usage',
      usageSource: 'estimated',
      pricingVersion: PRICING_VERSION,
      savedUsd: 0,
      fallbackCount: 0,
      mode: 'live',
      cancelled: true,
      residualBillingPossible: true,
      hops: [],
    },
    {
      id: 'gw_4',
      appRequestId: 'app_4',
      gatewayRequestId: 'gw_4',
      timestamp: now - 2000,
      virtualKeyId: 'vk-1',
      virtualKeyName: 'Terminal Staging',
      appId: 'terminal',
      requestedAlias: 'terminal-assistant',
      routedProviderId: null,
      routedProviderName: 'All Providers Exhausted',
      upstreamModel: '—',
      status: 'failed',
      httpStatus: 503,
      latencyMs: 400,
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      costStatus: 'missing-usage',
      usageSource: 'estimated',
      pricingVersion: PRICING_VERSION,
      savedUsd: 0,
      fallbackCount: 1,
      mode: 'live',
      hops: [],
    },
  ];

  const metrics = computeObservabilityMetrics(logs, [provider]);
  assert.equal(metrics.totalRequests, 4);
  assert.equal(metrics.cancelledRequests, 1);
  assert.equal(metrics.cancellationRatePct, 25);
  assert.equal(metrics.residualBillingPossibleCount, 1);
  assert.equal(metrics.totalPromptTokens, 300);
  assert.equal(metrics.totalCompletionTokens, 150);
  assert.equal(metrics.totalTokens, 450);
  assert.equal(metrics.avgTtftMs, 65);
  assert.equal(metrics.p50TtftMs, 40);
  assert.equal(metrics.p95TtftMs, 90);
  assert.equal(metrics.confirmedSpendUsd, 0.015);
  assert.equal(metrics.estimatedSpendUsd, 0.02);
  assert.equal(metrics.missingUsageCount, 2);
  assert.equal(metrics.byApp.terminal.requests, 3);
  assert.equal(metrics.byApp.terminal.cancelled, 1);
  assert.equal(metrics.byApp.stratlab.requests, 1);

  // 5. Alert rules evaluation
  const securityEvents: SecurityEvent[] = [
    { id: 's1', timestamp: now - 1000, type: 'auth_failed', detail: 'Invalid key' },
    { id: 's2', timestamp: now - 900, type: 'alias_forbidden', keyId: 'vk-1', detail: 'Forbidden alias' },
    { id: 's3', timestamp: now - 800, type: 'forged_identity_header', keyId: 'vk-1', detail: 'Stripped X-User-Id' },
    { id: 's4', timestamp: now - 700, type: 'storage_failure', detail: 'ENOSPC' },
  ];
  const keys: VirtualKeyRecord[] = [
    makeVirtualKey({ id: 'vk-near', name: 'Near Cap Key', dailyBudgetUsd: 10, dailyCostUsd: 8.5 }),
    makeVirtualKey({ id: 'vk-over', name: 'Over Cap Key', dailyBudgetUsd: 5, dailyCostUsd: 5.0 }),
  ];
  const degradedProvider = makeProvider({ circuitState: 'open', circuitOpenedAt: now - 1000 });

  const alerts = evaluateGatewayAlerts({
    logs,
    keys,
    providers: [degradedProvider],
    securityEvents,
    now,
    thresholds: {
      minRequestsForErrorRate: 3,
      errorRateWarningPct: 10,
      errorRateCriticalPct: 20,
      budgetWarningPct: 80,
      keyMisuseThresholdCount: 3,
      quotaFailureThresholdCount: 3,
      windowMs: 15 * 60_000,
    },
  });

  const codes = new Set(alerts.map((a) => a.code));
  assert.ok(codes.has('error_rate_high'), `Expected error_rate_high in ${[...codes]}`);
  assert.ok(codes.has('budget_near_limit'), `Expected budget_near_limit in ${[...codes]}`);
  assert.ok(codes.has('budget_exceeded'), `Expected budget_exceeded in ${[...codes]}`);
  assert.ok(codes.has('key_misuse'), `Expected key_misuse in ${[...codes]}`);
  assert.ok(codes.has('upstream_degradation'), `Expected upstream_degradation in ${[...codes]}`);
  assert.ok(codes.has('storage_failure'), `Expected storage_failure in ${[...codes]}`);
});

test('L04 end-to-end: correlation, TTFT/cancel/cost tracking, default cache/prompt-logging OFF, alerts, audit, purge, and canary secret redaction', async () => {
  const dataDir = createTempDir('literoute-l04-');

  // Deliberately non-standard canary secrets (do not rely solely on sk-/lgw_ regexes!)
  const CANARY_PROVIDER_SECRET = 'CANARY_PROV_9911_ALPHA_SECRET';
  const CANARY_ADMIN_SECRET = 'CANARY_ADMIN_8822_BETA_SECRET';
  const CANARY_INVALID_CALLER_TOKEN = 'CANARY_CALLER_7733_GAMMA_SECRET';
  const SENSITIVE_PROMPT_MARKER = 'PRIVATE_TRADING_ALPHA_PROMPT_XYZ987';
  const SENSITIVE_COMPLETION_MARKER = 'PRIVATE_STRATEGY_OUTPUT_QWE654';

  let upstreamMode: 'confirmed-cost' | 'estimated-cost' | 'missing-usage' | 'stream-ok' | 'stream-slow-cancel' | 'error-canary' | 'stream-error-canary' =
    'confirmed-cost';
  let upstreamHits = 0;
  let lastUpstreamReceivedReqId: string | undefined;
  let upstreamAbortedCount = 0;

  const fakeUpstream = http.createServer((req, res) => {
    upstreamHits += 1;
    lastUpstreamReceivedReqId =
      typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;

    let raw = '';
    req.on('data', (c) => {
      raw += c.toString();
    });
    req.on('end', () => {
      const upstreamReqId = `up_req_${upstreamHits}`;

      if (upstreamMode === 'error-canary') {
        res.writeHead(502, {
          'Content-Type': 'application/json',
          'x-request-id': upstreamReqId,
        });
        res.end(
          JSON.stringify({
            error: `Upstream auth failure with key ${CANARY_PROVIDER_SECRET} and Bearer ${CANARY_PROVIDER_SECRET}`,
          }),
        );
        return;
      }

      if (upstreamMode === 'stream-error-canary') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'x-request-id': upstreamReqId,
        });
        res.write(`event: error\ndata: Upstream exploded using ${CANARY_PROVIDER_SECRET}\n\n`);
        res.end();
        return;
      }

      if (upstreamMode === 'stream-ok') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'x-request-id': upstreamReqId,
        });
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-s1',
              object: 'chat.completion.chunk',
              model: 'fake-l04-model',
              choices: [{ index: 0, delta: { role: 'assistant', content: `${SENSITIVE_COMPLETION_MARKER} ` }, finish_reason: null }],
            })}\n\n`,
          );
          setTimeout(() => {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-s1',
                object: 'chat.completion.chunk',
                model: 'fake-l04-model',
                choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }, 15);
        }, 35);
        return;
      }

      if (upstreamMode === 'stream-slow-cancel') {
        req.on('close', () => {
          if (!res.writableEnded) upstreamAbortedCount += 1;
        });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'x-request-id': upstreamReqId,
        });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-c1',
            object: 'chat.completion.chunk',
            model: 'fake-l04-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }],
          })}\n\n`,
        );
        // Stay open until client disconnects
        return;
      }

      if (upstreamMode === 'missing-usage') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-request-id': upstreamReqId,
        });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-no-usage',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'fake-l04-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: SENSITIVE_COMPLETION_MARKER },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }

      if (upstreamMode === 'estimated-cost') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-request-id': upstreamReqId,
        });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-est',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'fake-l04-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: SENSITIVE_COMPLETION_MARKER },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
          }),
        );
        return;
      }

      // confirmed-cost
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-request-id': upstreamReqId,
        'x-provider-cost-usd': '0.0125',
      });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-conf',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'fake-l04-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: SENSITIVE_COMPLETION_MARKER },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamAddr = fakeUpstream.address();
  const upstreamUrl = `http://127.0.0.1:${typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0}/v1`;

  const gw = await createGatewayServer({
    port: 0,
    proxyPort: 0,
    proxyPortEnabled: true,
    dataDir,
    adminToken: CANARY_ADMIN_SECRET,
    requireAdminAuth: true,
    disableInferenceOnAdminPort: true,
    disableDemoKey: true,
    lockUpstreamCatalog: true,
    disableUiSecretVault: true,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    injectedSecrets: {
      FAKE_L04_KEY: CANARY_PROVIDER_SECRET,
    },
  });

  gw.registerTestProvider({
    id: 'fake-l04-provider',
    name: 'Fake L04 Provider',
    baseUrl: upstreamUrl,
    envVarName: 'FAKE_L04_KEY',
    defaultModel: 'fake-l04-model',
    alias: 'terminal-assistant',
    supportsTools: true,
    supportsStructuredOutput: true,
    supportsStreaming: true,
    inputCostPer1M: 10,
    outputCostPer1M: 20,
  });

  // Isolate CI test strictly to the local fake provider (zero external/paid model calls)
  const st = gw.getState();
  for (const p of st.providers) {
    if (p.id !== 'fake-l04-provider') p.enabled = false;
  }
  const termGroup = st.modelGroups.find((g) => g.alias === 'terminal-assistant');
  if (termGroup) {
    termGroup.targets = termGroup.targets.filter((t) => t.providerId === 'fake-l04-provider');
  }

  const adminBase = `http://127.0.0.1:${gw.mainPort}`;
  const proxyBase = `http://127.0.0.1:${gw.proxyPort}`;
  const adminHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${CANARY_ADMIN_SECRET}`,
  };

  try {
    // 1. Verify privacy defaults: prompt caching OFF & prompt logging OFF
    const initialState = gw.getState();
    assert.equal(initialState.router.enableSemanticCache, false, 'Prompt caching must be OFF by default');
    assert.equal(initialState.router.logRawPrompts, false, 'Raw prompt logging must be OFF by default');

    // Mint a scoped Terminal staging key with a tight $0.035 daily budget so we can test budget alerts cleanly
    const mintRes = await fetch(`${adminBase}/api/gateway/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Terminal Staging L04',
        team: 'Terminal',
        appId: 'terminal',
        environment: 'staging',
        allowedAliases: ['terminal-assistant'],
        maxOutputTokens: 1024,
        maxConcurrentRequests: 4,
        rpmLimit: 60,
        tpmLimit: 100_000,
        dailyBudgetUsd: 0.035,
        monthlyBudgetUsd: 1.0,
        hardBudgetCap: true,
        allowUserAttribution: true,
      }),
    });
    assert.equal(mintRes.status, 201);
    const { createdToken: termToken } = (await mintRes.json()) as {
      createdToken: string;
      keyId: string;
    };

    // 2. Request correlation + provider-confirmed cost + NO caching across identical prompts
    upstreamMode = 'confirmed-cost';
    const r1 = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
        'X-Request-Id': 'term-app-req-001',
        'X-App-User-Id': 'usr_42',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        temperature: 0,
        messages: [{ role: 'user', content: SENSITIVE_PROMPT_MARKER }],
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-request-id'), 'term-app-req-001');
    const gwReqId1 = r1.headers.get('x-literoute-request-id');
    assert.ok(gwReqId1 && gwReqId1.startsWith('gw_'), `Expected gw_ correlation ID, got ${gwReqId1}`);
    assert.equal(r1.headers.get('x-literoute-upstream-request-id'), 'up_req_1');
    assert.equal(lastUpstreamReceivedReqId, gwReqId1, 'Gateway must forward its correlation ID upstream');
    const r1Body = (await r1.json()) as { x_litegate: Record<string, unknown> };
    assert.equal(r1Body.x_litegate.cost_status, 'provider-confirmed');
    assert.equal(r1Body.x_litegate.cost_usd, 0.0125);
    assert.equal(r1Body.x_litegate.pricing_version, PRICING_VERSION);
    assert.equal(r1Body.x_litegate.upstream_request_id, 'up_req_1');

    // Repeat identical deterministic prompt -> MUST NOT hit semantic cache (hits must increment to 2)
    upstreamMode = 'estimated-cost';
    const r2 = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
        'X-Request-Id': 'term-app-req-002',
        'X-App-User-Id': 'usr_42',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        temperature: 0,
        messages: [{ role: 'user', content: SENSITIVE_PROMPT_MARKER }],
      }),
    });
    assert.equal(r2.status, 200);
    assert.equal(upstreamHits, 2, 'Semantic/prompt caching must stay OFF by default');
    const r2Body = (await r2.json()) as { x_litegate: Record<string, unknown> };
    assert.equal(r2Body.x_litegate.cost_status, 'estimated');
    assert.equal(r2Body.x_litegate.cost_usd, 0.02); // Now daily spend = 0.0125 + 0.02 = 0.0325 (~92.9% of 0.035 -> budget_near_limit!)

    // 3. Missing usage tracking
    upstreamMode = 'missing-usage';
    const r3 = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
        'X-Request-Id': 'term-app-req-003',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'no usage test' }],
      }),
    });
    assert.equal(r3.status, 200);
    const r3Body = (await r3.json()) as { x_litegate: Record<string, unknown> };
    assert.equal(r3Body.x_litegate.cost_status, 'missing-usage');
    assert.equal(r3Body.x_litegate.usage_source, 'estimated');

    // 4. Streaming SSE TTFT tracking
    upstreamMode = 'stream-ok';
    const r4 = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
        'X-Request-Id': 'term-app-req-004',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        stream: true,
        messages: [{ role: 'user', content: SENSITIVE_PROMPT_MARKER }],
      }),
    });
    assert.equal(r4.status, 200);
    assert.equal(r4.headers.get('x-request-id'), 'term-app-req-004');
    assert.ok(r4.headers.get('x-literoute-request-id')?.startsWith('gw_'));
    const streamText = await r4.text();
    assert.ok(streamText.includes('[DONE]'));

    // 5. Cancellation metric tracking
    upstreamMode = 'stream-slow-cancel';
    const abortCtrl = new AbortController();
    const cancelRes = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
        'X-Request-Id': 'term-app-req-cancel',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        stream: true,
        messages: [{ role: 'user', content: 'slow stream to cancel' }],
      }),
      signal: abortCtrl.signal,
    });
    const reader = cancelRes.body!.getReader();
    await reader.read(); // first chunk arrived
    abortCtrl.abort();
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(upstreamAbortedCount >= 1, 'Upstream abort must propagate');

    // 6. Canary secret leak vectors:
    // (a) Invalid caller token carrying canary secret (also feeds key_misuse alert)
    for (let i = 0; i < 2; i += 1) {
      const badAuth = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CANARY_INVALID_CALLER_TOKEN}`,
        },
        body: JSON.stringify({
          model: 'terminal-assistant',
          messages: [{ role: 'user', content: 'unauthorized attempt' }],
        }),
      });
      assert.equal(badAuth.status, 401);
      const badAuthText = await badAuth.text();
      assert.ok(!badAuthText.includes(CANARY_INVALID_CALLER_TOKEN), 'Auth error must not echo token');
    }

    // (b) Forbidden alias attempt (feeds key_misuse alert)
    const forbAlias = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
      },
      body: JSON.stringify({
        model: 'research-assistant',
        messages: [{ role: 'user', content: 'wrong alias' }],
      }),
    });
    assert.equal(forbAlias.status, 403);

    // (c) Upstream 502 error echoing provider canary secret (also feeds error_rate_high alert)
    upstreamMode = 'error-canary';
    const errRes = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
        'X-Request-Id': 'term-app-req-err',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'trigger upstream error' }],
      }),
    });
    assert.equal(errRes.status, 503);
    const errText = await errRes.text();
    assert.ok(!errText.includes(CANARY_PROVIDER_SECRET), 'Error payload leaked provider canary secret!');
    assert.ok(!errText.includes(termToken), 'Error payload leaked virtual key token!');
    assert.ok(errText.includes('[REDACTED]'), 'Expected redacted marker in scrubbed upstream error');

    // (d) Upstream SSE error event echoing provider canary secret
    upstreamMode = 'stream-error-canary';
    const sseErrRes = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        stream: true,
        messages: [{ role: 'user', content: 'trigger sse error' }],
      }),
    });
    const sseErrText = await sseErrRes.text();
    assert.ok(!sseErrText.includes(CANARY_PROVIDER_SECRET), 'SSE error leaked provider canary secret!');

    // 7. Inspect Observability, Alerts, Audit, State, Export, and On-Disk persistence
    const obsRes = await fetch(`${adminBase}/api/gateway/observability`, { headers: adminHeaders });
    assert.equal(obsRes.status, 200);
    const obsData = (await obsRes.json()) as {
      pricingVersion: string;
      privacy: { logRawPrompts: boolean; enableSemanticCache: boolean };
      metrics: {
        avgTtftMs: number;
        p50TtftMs: number;
        p95TtftMs: number;
        cancelledRequests: number;
        residualBillingPossibleCount: number;
        confirmedSpendUsd: number;
        estimatedSpendUsd: number;
        missingUsageCount: number;
        totalPromptTokens: number;
        totalCompletionTokens: number;
        byApp: Record<string, { requests: number; cancelled: number }>;
      };
      alerts: Array<{ code: string; severity: string }>;
    };

    assert.equal(obsData.pricingVersion, PRICING_VERSION);
    assert.equal(obsData.privacy.logRawPrompts, false);
    assert.equal(obsData.privacy.enableSemanticCache, false);
    assert.ok(obsData.metrics.p50TtftMs >= 20, `Expected real TTFT >= 20ms, got ${obsData.metrics.p50TtftMs}`);
    assert.ok(obsData.metrics.cancelledRequests >= 1);
    assert.ok(obsData.metrics.residualBillingPossibleCount >= 1);
    assert.equal(obsData.metrics.confirmedSpendUsd, 0.0125);
    assert.ok(obsData.metrics.estimatedSpendUsd >= 0.02);
    assert.ok(obsData.metrics.missingUsageCount >= 1);
    assert.ok(obsData.metrics.totalPromptTokens >= 1320);
    assert.ok(obsData.metrics.totalCompletionTokens >= 640);
    assert.ok((obsData.metrics.byApp.terminal?.requests ?? 0) >= 4);

    // Check active alerts endpoint
    const alertsRes = await fetch(`${adminBase}/api/gateway/alerts`, { headers: adminHeaders });
    assert.equal(alertsRes.status, 200);
    const alertsJson = (await alertsRes.json()) as { alerts: Array<{ code: string }> };
    const activeAlertCodes = new Set(alertsJson.alerts.map((a) => a.code));
    assert.ok(
      activeAlertCodes.has('budget_near_limit') || activeAlertCodes.has('budget_exceeded'),
      `Expected budget alert in ${[...activeAlertCodes]}`,
    );
    assert.ok(activeAlertCodes.has('key_misuse'), `Expected key_misuse alert in ${[...activeAlertCodes]}`);
    assert.ok(activeAlertCodes.has('error_rate_high'), `Expected error_rate_high alert in ${[...activeAlertCodes]}`);

    // Check audit endpoint
    const auditRes = await fetch(`${adminBase}/api/gateway/audit`, { headers: adminHeaders });
    assert.equal(auditRes.status, 200);
    const auditJson = (await auditRes.json()) as { events: Array<{ action: string }> };
    assert.ok(auditJson.events.some((e) => e.action === 'key.create'));

    // Check NO sensitive prompt/completion text and NO canary secrets in ANY endpoint or disk file!
    const stateText = await (await fetch(`${adminBase}/api/gateway/overview`, { headers: adminHeaders })).text();
    const obsText = JSON.stringify(obsData);
    const alertsText = JSON.stringify(alertsJson);
    const auditText = JSON.stringify(auditJson);
    const exportText = await (await fetch(`${adminBase}/api/gateway/export`, { headers: adminHeaders })).text();
    const diskDbText = ['gateway.db', 'gateway.db-wal']
      .map((f) => path.join(dataDir, f))
      .filter((p) => fs.existsSync(p))
      .map((p) => fs.readFileSync(p).toString('utf8'))
      .join('\n');
    assert.ok(diskDbText.length > 0, 'Expected SQLite WAL database files on disk');
    const onDemandYamlText = await (
      await fetch(`${adminBase}/api/gateway/export/litellm.yaml`, { headers: adminHeaders })
    ).text();

    const allSurfaces: Array<[string, string]> = [
      ['state API', stateText],
      ['observability API', obsText],
      ['alerts API', alertsText],
      ['audit API', auditText],
      ['export API', exportText],
      ['disk gateway.db (+wal)', diskDbText],
      ['on-demand litellm.yaml', onDemandYamlText],
    ];

    const forbiddenStrings = [
      CANARY_PROVIDER_SECRET,
      CANARY_ADMIN_SECRET,
      CANARY_INVALID_CALLER_TOKEN,
      termToken,
      SENSITIVE_PROMPT_MARKER,
      SENSITIVE_COMPLETION_MARKER,
    ];

    for (const [surfaceName, body] of allSurfaces) {
      for (const secret of forbiddenStrings) {
        assert.ok(
          !body.includes(secret),
          `LEAK DETECTED: '${secret}' appeared in ${surfaceName}!`,
        );
      }
    }

    // 8. Verify opt-in prompt logging retention purge policy
    const enableLogRes = await fetch(`${adminBase}/api/gateway/router`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ logRawPrompts: true }),
    });
    assert.equal(enableLogRes.status, 200);

    upstreamMode = 'confirmed-cost';
    const debugRes = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termToken}`,
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'OPT_IN_DEBUG_PROMPT_MARKER_111' }],
      }),
    });
    assert.ok(debugRes.status === 200 || debugRes.status === 402);
    const readDiskDb = () =>
      ['gateway.db', 'gateway.db-wal']
        .map((f) => path.join(dataDir, f))
        .filter((p) => fs.existsSync(p))
        .map((p) => fs.readFileSync(p).toString('utf8'))
        .join('\n');
    const diskWithDebug = readDiskDb();
    assert.ok(diskWithDebug.includes('OPT_IN_DEBUG_PROMPT_MARKER_111'));

    const purgeRes = await fetch(`${adminBase}/api/gateway/logs/purge`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ mode: 'redact-prompts' }),
    });
    assert.equal(purgeRes.status, 200);
    const diskAfterPurge = readDiskDb();
    assert.ok(
      !diskAfterPurge.includes('OPT_IN_DEBUG_PROMPT_MARKER_111'),
      'Retention purge must delete prompt bodies from persisted SQLite WAL logs',
    );
  } finally {
    await gw.close();
    await new Promise<void>((resolve) => fakeUpstream.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
