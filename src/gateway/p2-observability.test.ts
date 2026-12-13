import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGatewayServer } from './server-runtime.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startFakeOpenAIUpstream(opts?: {
  chunks?: string[];
  chunkDelayMs?: number;
  failStatus?: number;
  onAbort?: () => void;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c.toString();
    });
    await new Promise<void>((resolve) => req.on('end', () => resolve()));

    if (opts?.failStatus) {
      res.writeHead(opts.failStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Simulated upstream error' } }));
      return;
    }

    const body = raw ? (JSON.parse(raw) as { stream?: boolean; model?: string }) : {};
    const chunks = opts?.chunks ?? ['Hello ', 'Anthropic ', 'stream!'];

    if (body.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'x-request-id': 'up_stream_p2',
      });
      let aborted = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          aborted = true;
          opts?.onAbort?.();
        }
      });

      for (const piece of chunks) {
        if (aborted) return;
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-up-p2',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model || 'fake-model',
            choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
          })}\n\n`,
        );
        if (opts?.chunkDelayMs) {
          await new Promise((r) => setTimeout(r, opts.chunkDelayMs));
        }
      }
      if (aborted) return;
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-up-p2',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'fake-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 24, completion_tokens: 18, total_tokens: 42 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'x-request-id': 'up_json_p2',
      'x-provider-cost-usd': '0.0042',
    });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-up-p2-json',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model || 'fake-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Confirmed cost response.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}

async function startMockWebhookReceiver(): Promise<{
  url: string;
  received: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const received: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c.toString();
    });
    req.on('end', () => {
      try {
        received.push({
          headers: req.headers,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
      } catch {
        // ignore invalid json
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/webhook`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}

test('P2: real SSE streaming on Anthropic POST /v1/messages and cancellation propagation', async () => {
  const dataDir = createTempDir('literouter-p2-anthropic-');
  const adminToken = 'p2-admin-secret-token-xyz';
  let upstreamSawAbort = false;
  const fakeUpstream = await startFakeOpenAIUpstream({
    chunks: ['Alpha ', 'Beta ', 'Gamma'],
    chunkDelayMs: 25,
    onAbort: () => {
      upstreamSawAbort = true;
    },
  });

  const gw = await createGatewayServer({
    port: 0,
    proxyPort: 0,
    proxyPortEnabled: true,
    dataDir,
    adminToken,
    requireAdminAuth: true,
    disableInferenceOnAdminPort: true,
    disableDemoKey: true,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    injectedSecrets: { FAKE_P2_KEY: 'fake-p2-secret' },
  });

  try {
    gw.registerTestProvider({
      id: 'fake-p2-stream',
      name: 'Fake P2 Streamer',
      baseUrl: fakeUpstream.url,
      envVarName: 'FAKE_P2_KEY',
      defaultModel: 'fake-stream-v1',
      alias: 'terminal-assistant',
      supportsStreaming: true,
    });

    const keyRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'P2 Terminal Key',
        appId: 'terminal',
        environment: 'staging',
        rpmLimit: 60,
        tpmLimit: 200_000,
        dailyBudgetUsd: 5,
        monthlyBudgetUsd: 50,
        allowedAliases: ['terminal-assistant'],
        allowUserAttribution: true,
      }),
    });
    assert.equal(keyRes.status, 201);
    const { createdToken } = (await keyRes.json()) as { createdToken: string };

    // 1. Full Anthropic SSE stream
    const streamRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-App-User-Id': 'usr-p2-stream',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        max_tokens: 256,
        stream: true,
        messages: [{ role: 'user', content: 'Stream me three words.' }],
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/i);

    const sseBody = await streamRes.text();
    assert.match(sseBody, /event: message_start/);
    assert.match(sseBody, /event: content_block_start/);
    assert.match(sseBody, /event: content_block_delta/);
    assert.match(sseBody, /"text":"Alpha "/);
    assert.match(sseBody, /"text":"Beta "/);
    assert.match(sseBody, /"text":"Gamma"/);
    assert.match(sseBody, /event: content_block_stop/);
    assert.match(sseBody, /event: message_delta/);
    assert.match(sseBody, /event: message_stop/);

    // 2. Cancellation propagation on Anthropic SSE stream
    const slowUpstream = await startFakeOpenAIUpstream({
      chunks: ['One ', 'Two ', 'Three ', 'Four ', 'Five'],
      chunkDelayMs: 120,
      onAbort: () => {
        upstreamSawAbort = true;
      },
    });
    try {
      gw.registerTestProvider({
        id: 'fake-p2-stream',
        name: 'Fake P2 Streamer',
        baseUrl: slowUpstream.url,
        envVarName: 'FAKE_P2_KEY',
        defaultModel: 'fake-stream-v1',
        alias: 'terminal-assistant',
        supportsStreaming: true,
      });

      const controller = new AbortController();
      const cancelRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${createdToken}`,
        },
        body: JSON.stringify({
          model: 'terminal-assistant',
          max_tokens: 256,
          stream: true,
          messages: [{ role: 'user', content: 'Long stream to cancel' }],
        }),
        signal: controller.signal,
      });
      assert.equal(cancelRes.status, 200);
      const reader = cancelRes.body!.getReader();
      const firstRead = await reader.read();
      assert.equal(firstRead.done, false);
      controller.abort();
      await reader.cancel().catch(() => {});

      // Wait briefly for upstream socket abort notification
      for (let i = 0; i < 20 && !upstreamSawAbort; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(upstreamSawAbort, true, 'Upstream must observe abort when Anthropic SSE client cancels');
    } finally {
      await slowUpstream.close();
    }
  } finally {
    await gw.close();
    await fakeUpstream.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('P2: Prometheus /metrics, observability byAlias/byUser rollups, and push alert webhooks (budget + circuit breaker)', async () => {
  const dataDir = createTempDir('literouter-p2-metrics-');
  const adminToken = 'p2-metrics-admin-token-999';
  const okUpstream = await startFakeOpenAIUpstream();
  const failUpstream = await startFakeOpenAIUpstream({ failStatus: 503 });
  const webhook = await startMockWebhookReceiver();

  const gw = await createGatewayServer({
    port: 0,
    proxyPort: 0,
    proxyPortEnabled: true,
    dataDir,
    adminToken,
    requireAdminAuth: true,
    disableInferenceOnAdminPort: true,
    disableDemoKey: true,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    injectedSecrets: { FAKE_P2_KEY: 'fake-p2-secret' },
  });

  try {
    // Configure router with low circuitFailureThreshold and Slack webhook
    const routerRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/router`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        circuitFailureThreshold: 1,
        maxRetriesPerProvider: 0,
        alertWebhookUrl: webhook.url,
        alertWebhookFormat: 'slack',
      }),
    });
    assert.equal(routerRes.status, 200);

    // Register working provider for terminal-assistant
    gw.registerTestProvider({
      id: 'fake-p2-ok',
      name: 'Fake P2 OK',
      baseUrl: okUpstream.url,
      envVarName: 'FAKE_P2_KEY',
      defaultModel: 'fake-ok-v1',
      alias: 'terminal-assistant',
      supportsStreaming: true,
    });

    // Create a key with a tiny dailyBudgetUsd so 1 request ($0.0042 confirmed cost) breaches 100% budget!
    const keyRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'P2 Budget Watch Key',
        appId: 'terminal',
        environment: 'staging',
        rpmLimit: 60,
        tpmLimit: 200_000,
        dailyBudgetUsd: 0.003,
        monthlyBudgetUsd: 10,
        hardBudgetCap: true,
        allowedAliases: ['terminal-assistant', 'fast-research'],
        allowUserAttribution: true,
      }),
    });
    assert.equal(keyRes.status, 201);
    const { createdToken } = (await keyRes.json()) as { createdToken: string };

    // 1. Call inference — succeeds and reports $0.0042 cost, crossing $0.003 daily budget -> budget_exceeded webhook fires!
    const chatRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-App-User-Id': 'usr-analyst-7',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'Analyze market structure.' }],
      }),
    });
    assert.equal(chatRes.status, 200);

    // Wait for async webhook delivery of budget_exceeded
    for (let i = 0; i < 30 && webhook.received.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(webhook.received.length >= 1, 'Expected Slack webhook to fire on budget cap breach');
    const firstPayload = webhook.received[0].body;
    assert.equal(typeof firstPayload.text, 'string');
    assert.match(firstPayload.text as string, /budget_exceeded/i);
    assert.ok(Array.isArray(firstPayload.blocks), 'Slack payload should contain Block Kit blocks');

    // 2. Switch webhook format to Discord and trip circuit breaker on fast-research
    const discordRouterRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/router`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        alertWebhookFormat: 'discord',
      }),
    });
    assert.equal(discordRouterRes.status, 200);

    // Create a second key with plenty of budget to hit the failing provider
    const key2Res = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'P2 Breaker Key',
        appId: 'stratlab',
        environment: 'staging',
        rpmLimit: 60,
        tpmLimit: 200_000,
        dailyBudgetUsd: 10,
        monthlyBudgetUsd: 100,
        allowedAliases: ['fast-research'],
        allowUserAttribution: true,
      }),
    });
    const { createdToken: key2Token } = (await key2Res.json()) as { createdToken: string };

    // Disable all other targets for fast-research so failing provider is the sole candidate
    const frGroup = gw.getState().modelGroups.find((g) => g.alias === 'fast-research');
    assert.ok(frGroup);
    frGroup.targets = [];
    gw.registerTestProvider({
      id: 'fake-p2-fail',
      name: 'Fake P2 Failing',
      baseUrl: failUpstream.url,
      envVarName: 'FAKE_P2_KEY',
      defaultModel: 'fake-fail-v1',
      alias: 'fast-research',
    });

    const countBeforeBreaker = webhook.received.length;
    const failRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key2Token}`,
        'X-App-User-Id': 'usr-quant-9',
      },
      body: JSON.stringify({
        model: 'fast-research',
        messages: [{ role: 'user', content: 'Trigger circuit breaker.' }],
      }),
    });
    assert.equal(failRes.status, 503);

    for (let i = 0; i < 30 && webhook.received.length <= countBeforeBreaker; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(
      webhook.received.length > countBeforeBreaker,
      'Expected Discord webhook to fire on circuit breaker trip',
    );
    const breakerPayload = webhook.received[webhook.received.length - 1].body;
    assert.ok(Array.isArray(breakerPayload.embeds), 'Discord payload should contain embeds');
    const embedsText = JSON.stringify(breakerPayload.embeds);
    assert.match(embedsText, /upstream_degradation/i);

    // 3. Test synthetic test-webhook endpoint (generic format)
    const testWebhookRes = await fetch(
      `http://127.0.0.1:${gw.mainPort}/api/gateway/alerts/test-webhook`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ format: 'generic' }),
      },
    );
    assert.equal(testWebhookRes.status, 200);
    const testWebhookJson = (await testWebhookRes.json()) as { ok: boolean };
    assert.equal(testWebhookJson.ok, true);
    const genericPayload = webhook.received[webhook.received.length - 1].body;
    assert.equal(genericPayload.service, 'literouter');
    assert.equal(genericPayload.contractVersion, '1.0.0');

    // 4. Verify /api/gateway/observability byAlias and byUser rollups
    const obsRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/observability`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(obsRes.status, 200);
    const obs = (await obsRes.json()) as {
      metrics: {
        byApp: Record<string, { requests: number; totalTokens: number }>;
        byAlias: Record<string, { requests: number; totalTokens: number; confirmedSpendUsd: number }>;
        byUser: Record<string, { requests: number; totalTokens: number }>;
      };
    };
    assert.equal(obs.metrics.byAlias['terminal-assistant']?.requests, 1);
    assert.equal(obs.metrics.byAlias['terminal-assistant']?.totalTokens, 150);
    assert.equal(obs.metrics.byAlias['terminal-assistant']?.confirmedSpendUsd, 0.0042);
    assert.equal(obs.metrics.byAlias['fast-research']?.requests, 1);
    assert.equal(obs.metrics.byUser['terminal:staging:usr-analyst-7']?.requests, 1);
    assert.equal(obs.metrics.byUser['stratlab:staging:usr-quant-9']?.requests, 1);

    // 5. Verify Prometheus GET /metrics (requires admin auth!)
    const unauthMetrics = await fetch(`http://127.0.0.1:${gw.mainPort}/metrics`);
    assert.equal(unauthMetrics.status, 401);

    const metricsRes = await fetch(`http://127.0.0.1:${gw.mainPort}/metrics`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(metricsRes.status, 200);
    assert.match(metricsRes.headers.get('content-type') || '', /text\/plain; version=0\.0\.4/i);
    const prom = await metricsRes.text();
    assert.match(prom, /# TYPE literouter_requests_total counter/);
    assert.match(prom, /literouter_requests_total\{.*alias="terminal-assistant".*\} 1/);
    assert.match(prom, /# TYPE literouter_errors_total counter/);
    assert.match(prom, /literouter_errors_total\{.*error_code="upstream_exhausted".*\} 1/);
    assert.match(prom, /# TYPE literouter_request_duration_ms histogram/);
    assert.match(prom, /literouter_request_duration_ms_bucket\{le="\+Inf"\} 2/);
    assert.match(prom, /# TYPE literouter_ttft_ms histogram/);
    assert.match(prom, /# TYPE literouter_tokens_total counter/);
    assert.match(prom, /literouter_tokens_total\{type="prompt",alias="terminal-assistant",app="terminal"\} 100/);
    assert.match(prom, /# TYPE literouter_spend_usd_total counter/);
    assert.match(prom, /literouter_spend_usd_total\{cost_status="provider-confirmed",alias="terminal-assistant",app="terminal"\} 0\.0042/);
    assert.match(prom, /# TYPE literouter_active_connections gauge/);
    assert.match(prom, /literouter_provider_circuit_open\{provider="fake-p2-fail"\} 1/);
  } finally {
    await gw.close();
    await okUpstream.close();
    await failUpstream.close();
    await webhook.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
