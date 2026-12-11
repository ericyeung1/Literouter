import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGatewayBackup, restoreGatewayBackup } from './backup';
import {
  detectForbiddenRequestOverrides,
  loadInjectedSecrets,
  parseTrustedProxies,
  redactSecrets,
} from './security';
import { createGatewayServer } from './server-runtime';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startFakeUpstream(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void>; hitCount: () => number }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    hitCount: () => hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}

test('L01 security helpers detect request upstream overrides, redact secret canaries, and parse trusted proxies', () => {
  assert.deepEqual(
    detectForbiddenRequestOverrides({ model: 'x', base_url: 'http://169.254.169.254', api_key: 'sk-123' }),
    ['base_url', 'api_key'],
  );
  assert.deepEqual(detectForbiddenRequestOverrides({ model: 'x', messages: [] }), []);

  const canary = 'sk-canary-ultra-secret-987654321';
  const scrubbed = redactSecrets(
    `Upstream error Authorization: Bearer ${canary} with key lgw_abcd1234efgh5678`,
    [canary],
  );
  assert.equal(scrubbed.includes(canary), false);
  assert.equal(scrubbed.includes('lgw_abcd1234efgh5678'), false);
  assert.match(scrubbed, /\[REDACTED\]/);

  assert.equal(parseTrustedProxies(undefined), false);
  assert.equal(parseTrustedProxies('false'), false);
  assert.equal(parseTrustedProxies('loopback'), 'loopback');
  assert.equal(parseTrustedProxies('1'), 1);
  assert.deepEqual(parseTrustedProxies('127.0.0.1, 10.0.0.1'), ['127.0.0.1', '10.0.0.1']);
});

test('L01 loadInjectedSecrets loads from mounted secrets file and env without committing config', () => {
  const dir = createTempDir('literoute-sec-');
  try {
    const file = path.join(dir, 'secrets.json');
    fs.writeFileSync(file, JSON.stringify({ FAKE_PROVIDER_KEY: 'from-file-secret' }), { mode: 0o600 });
    const loaded = loadInjectedSecrets({ EXISTING_KEY: 'from-env' }, file);
    assert.equal(loaded.FAKE_PROVIDER_KEY, 'from-file-secret');
    assert.equal(loaded.EXISTING_KEY, 'from-env');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('L01 admin separation, upstream locking, readiness without paid calls, body limits, and graceful drain', async () => {
  const dataDir = createTempDir('literoute-l01-');
  const upstreamCanary = 'sk-upstream-canary-secret-xyz999';
  const fakeUpstream = await startFakeUpstream((_req, _body, res) => {
    // Deliberately echo secret in error body to verify gateway redaction
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Upstream rejected ${upstreamCanary}` }));
  });

  const adminToken = 'adm_test_secret_token_999999';
  const gw = await createGatewayServer({
    port: 0,
    proxyPort: 0,
    proxyPortEnabled: true,
    dataDir,
    adminToken,
    requireAdminAuth: true,
    disableInferenceOnAdminPort: true,
    disableDemoKey: true,
    lockUpstreamCatalog: true,
    trustedProxies: 'loopback',
    maxBodyBytes: 4096,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    injectedSecrets: { FAKE_TEST_KEY: upstreamCanary },
  });

  try {
    // 1. Readiness & liveness succeed WITHOUT calling upstream providers
    const liveRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/health/live`);
    assert.equal(liveRes.status, 200);
    const readyRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/health/ready`);
    assert.equal(readyRes.status, 200);
    const readyJson = (await readyRes.json()) as { status: string; checks: Record<string, boolean> };
    assert.equal(readyJson.status, 'ready');
    assert.equal(fakeUpstream.hitCount(), 0, 'Readiness must never call upstream/paid models');

    // 2. Admin routes return 404 on inference port
    const adminOnProxy = await fetch(`http://127.0.0.1:${gw.proxyPort}/api/gateway/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminOnProxy.status, 404);

    // 3. Inference routes are disabled on admin port when disableInferenceOnAdminPort=true
    const inferOnAdmin = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto-smart', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(inferOnAdmin.status, 404);

    // 4. Admin port rejects unauthenticated requests with 401
    const noAuthAdmin = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/overview`);
    assert.equal(noAuthAdmin.status, 401);

    // 5. Admin port accepts valid admin token and mints a non-admin inference key
    const mintRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'L01 Test App',
        team: 'QA',
        rpmLimit: 30,
        tpmLimit: 100000,
        dailyBudgetUsd: 5,
        monthlyBudgetUsd: 50,
        hardBudgetCap: true,
        allowedAliases: ['auto-smart'],
      }),
    });
    assert.equal(mintRes.status, 201);
    const minted = (await mintRes.json()) as { createdToken: string };
    assert.ok(minted.createdToken.startsWith('lgw_'));

    // 6. Non-admin inference key is denied on admin port with 403
    const appKeyOnAdmin = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/overview`, {
      headers: { Authorization: `Bearer ${minted.createdToken}` },
    });
    assert.equal(appKeyOnAdmin.status, 403);

    // 7. Locked upstream catalog prevents runtime creation of arbitrary custom providers
    const addProvRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'Evil',
        baseUrl: 'https://evil.example.com/v1',
        envVarName: 'EVIL_KEY',
        defaultModel: 'evil-1',
      }),
    });
    assert.equal(addProvRes.status, 403);

    // 8. Request cannot supply base_url or api_key on inference endpoint
    const overrideRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${minted.createdToken}`,
      },
      body: JSON.stringify({
        model: 'auto-smart',
        base_url: fakeUpstream.url,
        api_key: 'sk-injected',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    assert.equal(overrideRes.status, 400);
    const overrideJson = (await overrideRes.json()) as { error: { message: string } };
    assert.match(overrideJson.error.message, /base_url|upstream/i);

    // 9. Request exceeding body size limit returns 413
    const oversizedRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${minted.createdToken}`,
      },
      body: JSON.stringify({
        model: 'auto-smart',
        messages: [{ role: 'user', content: 'A'.repeat(8000) }],
      }),
    });
    assert.equal(oversizedRes.status, 413);

    // 10. Secret canary is redacted from upstream error responses
    gw.registerTestProvider({
      id: 'fake-canary-provider',
      name: 'Fake Canary Provider',
      baseUrl: fakeUpstream.url,
      envVarName: 'FAKE_TEST_KEY',
      defaultModel: 'fake-1',
      alias: 'auto-smart',
    });
    const canaryRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${minted.createdToken}`,
      },
      body: JSON.stringify({
        model: 'auto-smart',
        messages: [{ role: 'user', content: 'trigger error' }],
      }),
    });
    const canaryBodyText = await canaryRes.text();
    assert.equal(
      canaryBodyText.includes(upstreamCanary),
      false,
      'Upstream secret canary must NEVER appear in response payload',
    );

    // 11. Graceful drain flips readiness to 503
    gw.beginDrain();
    const drainingReady = await fetch(`http://127.0.0.1:${gw.proxyPort}/health/ready`);
    assert.equal(drainingReady.status, 503);
  } finally {
    await gw.close();
    await fakeUpstream.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('L01 backup and restore verifies SHA-256 checksum, rejects corruption, and restores state intact', async () => {
  const srcDir = createTempDir('literoute-bak-src-');
  const dstDir = createTempDir('literoute-bak-dst-');
  const bakFile = path.join(os.tmpdir(), `literoute-test-backup-${Date.now()}.json`);

  try {
    const gw = await createGatewayServer({
      port: 0,
      proxyPort: 0,
      proxyPortEnabled: false,
      dataDir: srcDir,
      adminToken: 'adm_backup_test',
      requireAdminAuth: true,
      disableDemoKey: true,
      mountFrontend: false,
    });
    try {
      // Mint a key so store has non-default state
      const mint = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer adm_backup_test',
        },
        body: JSON.stringify({
          name: 'Backup Verification Key',
          team: 'Ops',
          rpmLimit: 45,
          tpmLimit: 90000,
          dailyBudgetUsd: 10,
          monthlyBudgetUsd: 100,
          hardBudgetCap: true,
          allowedAliases: ['auto-smart'],
        }),
      });
      assert.equal(mint.status, 201);
    } finally {
      await gw.close();
    }

    const bakInfo = createGatewayBackup(srcDir, bakFile);
    assert.equal(bakInfo.schemaVersion, 1);
    assert.ok(bakInfo.sha256.length === 64);
    assert.ok(bakInfo.virtualKeyCount >= 1);

    // Tamper check: corrupted backup must fail restore
    const tamperedFile = `${bakFile}.tampered`;
    const parsed = JSON.parse(fs.readFileSync(bakFile, 'utf8')) as { sha256: string };
    fs.writeFileSync(tamperedFile, JSON.stringify({ ...parsed, sha256: '0'.repeat(64) }));
    assert.throws(() => restoreGatewayBackup(tamperedFile, dstDir), /checksum/i);
    fs.rmSync(tamperedFile, { force: true });

    // Valid restore succeeds and preserves key record
    const restored = restoreGatewayBackup(bakFile, dstDir);
    assert.equal(restored.virtualKeyCount, bakInfo.virtualKeyCount);
    const restoredStore = JSON.parse(
      fs.readFileSync(path.join(dstDir, 'gateway-store.json'), 'utf8'),
    ) as { virtualKeys: Array<{ name: string; rpmLimit: number }> };
    assert.ok(
      restoredStore.virtualKeys.some((k) => k.name === 'Backup Verification Key' && k.rpmLimit === 45),
    );
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
    fs.rmSync(bakFile, { force: true });
  }
});
