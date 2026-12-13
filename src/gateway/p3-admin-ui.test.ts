import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGatewayServer } from './server-runtime.ts';

function startFakeProvider(): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-p3',
            object: 'chat.completion',
            model: 'fake-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'P3 isolated inference OK.' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
          }),
        );
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/v1` });
    });
  });
}

test('P3: admin Bearer auth gate, isolated inference port, rotate/revoke, observability & SSE stream', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'literouter-p3-'));
  const fake = await startFakeProvider();
  const adminToken = 'p3-admin-bearer-secret-999';
  const proxyPort = 21000 + Math.floor(Math.random() * 5000);

  const gw = await createGatewayServer({
    port: 0,
    host: '127.0.0.1',
    proxyHost: '127.0.0.1',
    proxyPort,
    proxyPortEnabled: true,
    dataDir: tmpDir,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    requireAdminAuth: true,
    adminToken,
    disableInferenceOnAdminPort: true,
  });

  try {
    const adminBase = `http://127.0.0.1:${gw.mainPort}`;
    const inferenceBase = `http://127.0.0.1:${gw.proxyPort ?? proxyPort}`;

    // 1. /api/health is unauthenticated and advertises auth & isolation flags
    const healthRes = await fetch(`${adminBase}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      contractVersion: string;
      adminAuthRequired: boolean;
      inferenceDisabledOnAdminPort: boolean;
    };
    assert.equal(healthJson.contractVersion, '1.0.0');
    assert.equal(healthJson.adminAuthRequired, true);
    assert.equal(healthJson.inferenceDisabledOnAdminPort, true);

    // 2. Admin routes reject unauthenticated calls with 401
    for (const p of ['/api/gateway/overview', '/api/gateway/observability', '/api/gateway/stream', '/metrics']) {
      const r = await fetch(`${adminBase}${p}`);
      assert.equal(r.status, 401, `Expected 401 on ${p} without Bearer token`);
    }

    // 3. Authenticated SSE stream receives initial snapshot frame
    const sseController = new AbortController();
    const sseRes = await fetch(`${adminBase}/api/gateway/stream`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const firstText = new TextDecoder().decode(firstChunk.value);
    assert.ok(firstText.includes('data: {'), 'Expected SSE initial snapshot');
    sseController.abort();

    // 4. Register fake provider and point terminal-assistant to it
    gw.registerTestProvider({
      id: 'fake-p3',
      name: 'Fake P3 Provider',
      baseUrl: fake.baseUrl,
      defaultModel: 'fake-model',
      envVarName: 'FAKE_P3_KEY',
      requiresApiKey: false,
    });

    const groups = gw.getState().modelGroups;
    const termGroup = groups.find((g) => g.alias === 'terminal-assistant');
    assert.ok(termGroup, 'Expected terminal-assistant model group');

    const putGroupRes = await fetch(`${adminBase}/api/gateway/model-groups/${termGroup.id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        targets: [
          {
            providerId: 'fake-p3',
            upstreamModel: 'fake-model',
            supportsTools: true,
            supportsStructuredOutput: true,
            supportsStreaming: true,
          },
        ],
      }),
    });
    assert.equal(putGroupRes.status, 200);

    const createKeyRes = await fetch(`${adminBase}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'terminal-p3',
        team: 'Terminal',
        appId: 'terminal',
        environment: 'staging',
        rpmLimit: 30,
        tpmLimit: 60000,
        maxOutputTokens: 1024,
        maxConcurrentRequests: 4,
        perUserRpmLimit: 10,
        allowUserAttribution: true,
        dailyBudgetUsd: 5,
        monthlyBudgetUsd: 50,
        hardBudgetCap: true,
        allowedAliases: ['terminal-assistant'],
      }),
    });
    assert.equal(createKeyRes.status, 201);
    const created = (await createKeyRes.json()) as { createdToken: string; keyId: string };
    assert.ok(created.createdToken.startsWith('lgw_'));

    // 5. /v1/chat/completions is disabled on admin port (404) but works on inference port
    const adminInferRes = await fetch(`${adminBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${created.createdToken}`,
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    assert.equal(adminInferRes.status, 404);

    const proxyInferRes = await fetch(`${inferenceBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${created.createdToken}`,
        'X-App-User-Id': 'user_p3',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'hello from inference port' }],
      }),
    });
    assert.equal(proxyInferRes.status, 200);

    // 6. Rotate key with overlap, then revoke old key
    const rotRes = await fetch(`${adminBase}/api/gateway/keys/${created.keyId}/rotate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ overlapSec: 300 }),
    });
    assert.equal(rotRes.status, 201);
    const rotated = (await rotRes.json()) as { createdToken: string; keyId: string; oldKeyId: string };
    assert.notEqual(rotated.createdToken, created.createdToken);

    const revRes = await fetch(`${adminBase}/api/gateway/keys/${rotated.oldKeyId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(revRes.status, 200);

    // 7. Observability endpoint reflects the inference call under app/alias/user rollups
    const obsRes = await fetch(`${adminBase}/api/gateway/observability`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(obsRes.status, 200);
    const obsJson = (await obsRes.json()) as {
      metrics: {
        byApp: Record<string, { requests: number }>;
        byAlias: Record<string, { requests: number }>;
        byUser: Record<string, { requests: number }>;
      };
    };
    assert.ok(obsJson.metrics.byApp.terminal?.requests >= 1);
    assert.ok(obsJson.metrics.byAlias['terminal-assistant']?.requests >= 1);
    assert.ok(obsJson.metrics.byUser['terminal:staging:user_p3']?.requests >= 1);
  } finally {
    await gw.close();
    fake.server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P3: static asset hygiene — self-hosted fonts, valid PWA manifest, and memory-only admin token', () => {
  const rootDir = path.resolve(process.cwd());

  const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.equal(/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(indexHtml), false);
  assert.ok(indexHtml.includes('manifest.webmanifest'));

  const manifestRaw = fs.readFileSync(path.join(rootDir, 'public', 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as {
    name: string;
    background_color: string;
    theme_color: string;
    display: string;
  };
  assert.equal(manifest.background_color, '#0b0e14');
  assert.equal(manifest.theme_color, '#0b0e14');
  assert.equal(manifest.display, 'standalone');

  const apiClientSrc = fs
    .readFileSync(path.join(rootDir, 'src', 'lib', 'api.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.equal(/localStorage|sessionStorage/.test(apiClientSrc), false);

  const indexCss = fs.readFileSync(path.join(rootDir, 'src', 'index.css'), 'utf8');
  for (const token of [
    '--eco-bg: #0b0e14',
    '--eco-surface: #131722',
    '--eco-border: #2a2e39',
    '--eco-text: #d1d4dc',
    '--eco-muted: #787b86',
    '--eco-accent: #2962ff',
    '--eco-up: #26a69a',
    '--eco-down: #ef5350',
  ]) {
    assert.ok(indexCss.includes(token), `Missing design token ${token} in src/index.css`);
  }
});
