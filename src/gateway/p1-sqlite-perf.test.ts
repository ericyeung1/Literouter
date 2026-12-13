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

async function startFakeUpstream(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-p1-ok',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'SQLite WAL response' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
      }),
    );
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

test('P1-01: SQLite WAL persists logs, audit/security trails, virtual key spend, and per-user rate windows across restart with ZERO fs.writeFileSync on inference hot path', async () => {
  const dataDir = createTempDir('literouter-p1-sqlite-');
  const upstream = await startFakeUpstream();

  const adminToken = 'p1-admin-token-secret-xyz';
  let issuedToken = '';
  let issuedKeyId = '';

  const gw1 = await createGatewayServer({
    port: 0,
    host: '127.0.0.1',
    proxyPortEnabled: false,
    dataDir,
    adminToken,
    requireAdminAuth: true,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    injectedSecrets: { FAKE_P1_KEY: 'sk-fake-p1-secret' },
  });

  try {
    gw1.registerTestProvider({
      id: 'fake-p1',
      name: 'Fake P1 Provider',
      baseUrl: upstream.baseUrl,
      envVarName: 'FAKE_P1_KEY',
      defaultModel: 'fake-p1-model',
      alias: 'terminal-assistant',
      inputCostPer1M: 100,
      outputCostPer1M: 100,
    });
    const ta = gw1.getState().modelGroups.find((g) => g.alias === 'terminal-assistant');
    assert.ok(ta);
    ta.targets = [{ providerId: 'fake-p1', upstreamModel: 'fake-p1-model', supportsTools: true, supportsStructuredOutput: true, supportsStreaming: true }];

    // Issue scoped key with perUserRpmLimit = 2
    const keyRes = await fetch(`http://127.0.0.1:${gw1.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'Terminal P1 Persistence Key',
        appId: 'terminal',
        environment: 'staging',
        rpmLimit: 60,
        tpmLimit: 100000,
        perUserRpmLimit: 2,
        allowUserAttribution: true,
        dailyBudgetUsd: 50,
        monthlyBudgetUsd: 500,
        allowedAliases: ['terminal-assistant'],
      }),
    });
    assert.equal(keyRes.status, 201);
    const keyJson = (await keyRes.json()) as { createdToken: string; keyId: string };
    issuedToken = keyJson.createdToken;
    issuedKeyId = keyJson.keyId;

    // Trigger a security event (unauthorized alias) to verify security_events persistence
    const badAliasRes = await fetch(`http://127.0.0.1:${gw1.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${issuedToken}`,
      },
      body: JSON.stringify({
        model: 'research-assistant',
        messages: [{ role: 'user', content: 'forbidden alias' }],
      }),
    });
    assert.equal(badAliasRes.status, 403);

    // Spy on fs.writeFileSync during hot-path /v1/chat/completions calls -> MUST BE ZERO!
    const origWriteFileSync = fs.writeFileSync;
    let writeFileSyncCalls = 0;
    (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((
      ...args: Parameters<typeof fs.writeFileSync>
    ) => {
      writeFileSyncCalls += 1;
      return origWriteFileSync.apply(fs, args);
    }) as typeof fs.writeFileSync;

    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`http://127.0.0.1:${gw1.mainPort}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${issuedToken}`,
            'X-App-User-Id': 'user-persist-77',
            'X-Request-Id': `p1-req-${i + 1}`,
          },
          body: JSON.stringify({
            model: 'terminal-assistant',
            messages: [{ role: 'user', content: `Request ${i + 1}` }],
          }),
        });
        assert.equal(res.status, 200);
      }
      assert.equal(
        writeFileSyncCalls,
        0,
        `Expected ZERO fs.writeFileSync calls on /v1/chat/completions hot path, got ${writeFileSyncCalls}`,
      );
    } finally {
      (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = origWriteFileSync;
    }

    // Verify gateway.db exists and litellm_config.yaml was NOT written on hot path
    assert.equal(fs.existsSync(path.join(dataDir, 'gateway.db')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'litellm_config.yaml')), false);

    // Verify on-demand YAML export endpoint works
    const yamlRes = await fetch(`http://127.0.0.1:${gw1.mainPort}/api/gateway/export/litellm.yaml`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(yamlRes.status, 200);
    const yamlText = await yamlRes.text();
    assert.ok(yamlText.includes('model_list:'));

    await gw1.close();

    // Restart fresh gateway server against the SAME dataDir
    const gw2 = await createGatewayServer({
      port: 0,
      host: '127.0.0.1',
      proxyPortEnabled: false,
      dataDir,
      adminToken,
      requireAdminAuth: true,
      mountFrontend: false,
      allowFakeLocalhostProviders: true,
      injectedSecrets: { FAKE_P1_KEY: 'sk-fake-p1-secret' },
    });

    try {
      gw2.registerTestProvider({
        id: 'fake-p1',
        name: 'Fake P1 Provider',
        baseUrl: upstream.baseUrl,
        envVarName: 'FAKE_P1_KEY',
        defaultModel: 'fake-p1-model',
        alias: 'terminal-assistant',
        inputCostPer1M: 100,
        outputCostPer1M: 100,
      });

      const obsRes = await fetch(`http://127.0.0.1:${gw2.mainPort}/api/gateway/observability`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(obsRes.status, 200);
      const obs = (await obsRes.json()) as {
        recentAuditEvents: Array<{ action: string }>;
        recentSecurityEvents: Array<{ type: string }>;
      };
      assert.ok(obs.recentAuditEvents.some((a) => a.action === 'key.create'));
      assert.ok(obs.recentSecurityEvents.some((s) => s.type === 'alias_forbidden'));

      const state2 = gw2.getState();
      assert.ok(state2.logs.some((l) => l.appRequestId === 'p1-req-1'));
      assert.ok(state2.logs.some((l) => l.appRequestId === 'p1-req-2'));

      const persistedKey = state2.virtualKeys.find((k) => k.id === issuedKeyId);
      assert.ok(persistedKey);
      assert.equal(persistedKey.totalRequests, 2);
      assert.equal(persistedKey.totalTokens, 120);
      assert.ok(persistedKey.dailyCostUsd > 0);
      assert.ok(persistedKey.monthlyCostUsd > 0);

      // 3rd request for same user within 60s MUST be rate-limited across restart (perUserRpmLimit=2)!
      const rLimited = await fetch(`http://127.0.0.1:${gw2.mainPort}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${issuedToken}`,
          'X-App-User-Id': 'user-persist-77',
        },
        body: JSON.stringify({
          model: 'terminal-assistant',
          messages: [{ role: 'user', content: 'Should hit persisted per-user RPM' }],
        }),
      });
      assert.equal(rLimited.status, 429);
      const jLim = (await rLimited.json()) as { error: { code: string } };
      assert.equal(jLim.error.code, 'rate_limit_error');
    } finally {
      await gw2.close();
    }
  } finally {
    await upstream.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('P1-02: Delta SSE broadcasts emit compact delta events on hot path and trafficHistory rotates UTC buckets', async () => {
  const dataDir = createTempDir('literouter-p1-sse-');
  const upstream = await startFakeUpstream();

  const gw = await createGatewayServer({
    port: 0,
    host: '127.0.0.1',
    proxyPortEnabled: false,
    dataDir,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    injectedSecrets: { FAKE_P1_SSE: 'sk-fake-p1-sse' },
  });

  try {
    gw.registerTestProvider({
      id: 'fake-p1-sse',
      name: 'Fake P1 SSE',
      baseUrl: upstream.baseUrl,
      envVarName: 'FAKE_P1_SSE',
      defaultModel: 'fake-p1-model',
      alias: 'terminal-assistant',
    });
    const state = gw.getState();
    const ta = state.modelGroups.find((g) => g.alias === 'terminal-assistant');
    assert.ok(ta);
    ta.targets = [{ providerId: 'fake-p1-sse', upstreamModel: 'fake-p1-model', supportsTools: true, supportsStructuredOutput: true, supportsStreaming: true }];

    // Set stale bucket label on tail so next request triggers rotation
    state.trafficHistory[state.trafficHistory.length - 1].label = '99:00';

    const abortController = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/stream`, {
      signal: abortController.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Read initial snapshot frame
    let buffer = '';
    const firstRead = await reader.read();
    buffer += decoder.decode(firstRead.value, { stream: true });
    assert.ok(buffer.includes('"state"'));

    // Fire a live inference request -> must trigger compact `event: delta` frames
    const devKey = state.virtualKeys[0]?.demoToken;
    assert.ok(devKey);
    const chatRes = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${devKey}`,
        'X-Request-Id': 'p1-sse-delta-req',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'Trigger delta SSE' }],
      }),
    });
    assert.equal(chatRes.status, 200);

    // Collect SSE frames until we see the delta with latestLog
    let sawDeltaWithLog = false;
    const deadline = Date.now() + 2500;
    while (!sawDeltaWithLog && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('event: delta') && buffer.includes('p1-sse-delta-req')) {
        sawDeltaWithLog = true;
      }
    }
    abortController.abort();
    assert.equal(sawDeltaWithLog, true, 'Expected compact event: delta containing latestLog');

    // Verify trafficHistory rotated out the stale '99:00' tail bucket to current 2h UTC bucket
    const tail = state.trafficHistory[state.trafficHistory.length - 1];
    assert.notEqual(tail.label, '99:00');
    assert.match(tail.label, /^\d{2}:00$/);
    assert.equal(tail.requests, 1);
    assert.equal(state.trafficHistory.length, 12);
  } finally {
    await gw.close();
    await upstream.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
