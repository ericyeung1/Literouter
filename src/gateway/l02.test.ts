import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  resolveBackendUserAttribution,
  UNTRUSTED_IDENTITY_HEADERS,
} from './attribution';
import { QuotaReservationManager } from './quota';
import { createGatewayServer } from './server-runtime';
import type { RouterSettings, VirtualKeyRecord } from './types';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startFakeOpenAIUpstream(opts: {
  delayMs?: number;
  onRequest?: (req: http.IncomingMessage, body: Record<string, unknown>) => void;
}): Promise<{
  url: string;
  close: () => Promise<void>;
  getPeakConcurrency: () => number;
  getHitCount: () => number;
}> {
  let inFlight = 0;
  let peak = 0;
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    inFlight += 1;
    if (inFlight > peak) peak = inFlight;

    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString();
    });
    req.on('end', () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // ignore
      }
      opts.onRequest?.(req, parsed);
      const finish = () => {
        inFlight -= 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-fake-${hits}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: typeof parsed.model === 'string' ? parsed.model : 'fake-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `ok-${hits}` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }),
        );
      };
      if (opts.delayMs && opts.delayMs > 0) {
        setTimeout(finish, opts.delayMs);
      } else {
        finish();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    getPeakConcurrency: () => peak,
    getHitCount: () => hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}

test('L02 attribution strips untrusted client identity headers and namespaces trusted backend X-App-User-Id', () => {
  assert.ok(UNTRUSTED_IDENTITY_HEADERS.includes('x-user-id'));
  assert.ok(UNTRUSTED_IDENTITY_HEADERS.includes('x-forwarded-user'));
  assert.ok(UNTRUSTED_IDENTITY_HEADERS.includes('x-remote-user'));

  const trustedKey = {
    id: 'vk-term-stg',
    appId: 'terminal',
    environment: 'staging',
    allowUserAttribution: true,
  } as VirtualKeyRecord;

  // Forged client headers alone produce NO attributedUser
  const forgedOnly = resolveBackendUserAttribution(
    { 'x-user-id': 'victim', 'x-forwarded-user': 'admin' },
    trustedKey,
  );
  assert.equal(forgedOnly.valid, true);
  assert.equal(forgedOnly.attributedUser, undefined);
  assert.deepEqual(forgedOnly.discardedHeaders.sort(), ['x-forwarded-user', 'x-user-id']);

  // Valid backend X-App-User-Id is forcibly namespaced by key's appId + environment
  const attributed = resolveBackendUserAttribution(
    { 'x-user-id': 'spoofed', 'x-app-user-id': 'usr_42' },
    trustedKey,
  );
  assert.equal(attributed.valid, true);
  assert.equal(attributed.attributedUser, 'terminal:staging:usr_42');

  // Cannot spoof another app or inject CRLF / spaces
  const badHeader = resolveBackendUserAttribution(
    { 'x-app-user-id': 'stratlab:prod:evil\r\nX-Inject: 1' },
    trustedKey,
  );
  assert.equal(badHeader.valid, false);

  // Untrusted key ignores X-App-User-Id
  const noAttrKey = { ...trustedKey, allowUserAttribution: false } as VirtualKeyRecord;
  const ignored = resolveBackendUserAttribution({ 'x-app-user-id': 'usr_42' }, noAttrKey);
  assert.equal(ignored.valid, true);
  assert.equal(ignored.attributedUser, undefined);
});

test('L02 QuotaReservationManager enforces atomic concurrency, RPM, TPM, and per-user RPM without race', () => {
  const mgr = new QuotaReservationManager();
  const router = { enableRateLimiting: true, enableCostTracking: true } as RouterSettings;
  const key: VirtualKeyRecord = {
    id: 'vk-race',
    name: 'Race Key',
    team: 'QA',
    keyPrefix: 'lgw_race...0001',
    active: true,
    rpmLimit: 3,
    tpmLimit: 1000,
    maxConcurrentRequests: 2,
    perUserRpmLimit: 2,
    dailyBudgetUsd: 5,
    monthlyBudgetUsd: 50,
    hardBudgetCap: true,
    allowedAliases: ['terminal-assistant'],
    createdAt: Date.now(),
    lastUsedAt: null,
    totalRequests: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    dailyCostUsd: 0,
    monthlyCostUsd: 0,
    estimatedSavedUsd: 0,
    recentWindow: [],
  };

  const now = Date.now();
  const r1 = mgr.tryAcquire({ key, estimatedTokens: 100, router, now, attributedUser: 'terminal:staging:u1' });
  const r2 = mgr.tryAcquire({ key, estimatedTokens: 100, router, now, attributedUser: 'terminal:staging:u1' });
  const r3 = mgr.tryAcquire({ key, estimatedTokens: 100, router, now, attributedUser: 'terminal:staging:u2' });

  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false, 'Third concurrent request must be blocked by maxConcurrentRequests=2');
  assert.equal(r3.httpStatus, 429);

  // Release r1, then u1 hits perUserRpmLimit=2, while u2 can acquire the 3rd RPM slot
  mgr.release(r1.reservationId!, key, { actualTokens: 80, actualCostUsd: 0, succeeded: true });
  const r4u1 = mgr.tryAcquire({ key, estimatedTokens: 100, router, now: now + 10, attributedUser: 'terminal:staging:u1' });
  assert.equal(r4u1.allowed, false, 'Per-user RPM=2 must block 3rd request for u1');

  const r4u2 = mgr.tryAcquire({ key, estimatedTokens: 100, router, now: now + 10, attributedUser: 'terminal:staging:u2' });
  assert.equal(r4u2.allowed, true);

  mgr.release(r2.reservationId!, key, { actualTokens: 80, actualCostUsd: 0, succeeded: true });
  mgr.release(r4u2.reservationId!, key, { actualTokens: 80, actualCostUsd: 0, succeeded: true });

  // 4th request within 60s hits key rpmLimit=3
  const r5 = mgr.tryAcquire({ key, estimatedTokens: 100, router, now: now + 20, attributedUser: 'terminal:staging:u3' });
  assert.equal(r5.allowed, false);
  assert.equal(r5.httpStatus, 429);
});

test('L02 scoped app keys, alias/output enforcement, rotation with overlap, revocation, attribution, race test, and persistence', async () => {
  const dataDir = createTempDir('literoute-l02-');
  const seenUpstreamHeaders: Array<Record<string, unknown>> = [];
  const seenUpstreamBodies: Array<Record<string, unknown>> = [];

  const fakeUpstream = await startFakeOpenAIUpstream({
    delayMs: 90,
    onRequest: (req, body) => {
      seenUpstreamHeaders.push({ ...req.headers });
      seenUpstreamBodies.push(body);
    },
  });

  const adminToken = 'adm_l02_test_token_123456';

  const startGw = async () => {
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
      disableUiSecretVault: true,
      mountFrontend: false,
      allowFakeLocalhostProviders: true,
      injectedSecrets: { FAKE_L02_KEY: 'sk-fake-l02-upstream-secret' },
    });
    gw.registerTestProvider({
      id: 'fake-l02-provider',
      name: 'Fake L02 Provider',
      baseUrl: fakeUpstream.url,
      envVarName: 'FAKE_L02_KEY',
      defaultModel: 'fake-l02-model',
      alias: 'terminal-assistant',
    });
    gw.registerTestProvider({
      id: 'fake-l02-provider',
      name: 'Fake L02 Provider',
      baseUrl: fakeUpstream.url,
      envVarName: 'FAKE_L02_KEY',
      defaultModel: 'fake-l02-model',
      alias: 'research-assistant',
    });
    return gw;
  };

  let gw = await startGw();

  try {
    // Mint 4 separate non-admin keys for Terminal and StratLab (staging + production)
    const mintKey = async (payload: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 201);
      return (await res.json()) as { createdToken: string; keyId: string };
    };

    const termStg = await mintKey({
      name: 'Terminal Staging',
      team: 'Terminal',
      appId: 'terminal',
      environment: 'staging',
      allowedAliases: ['terminal-assistant'],
      maxOutputTokens: 512,
      maxConcurrentRequests: 3,
      rpmLimit: 5,
      tpmLimit: 100000,
      dailyBudgetUsd: 10,
      monthlyBudgetUsd: 100,
      hardBudgetCap: true,
      allowUserAttribution: true,
    });

    const termProd = await mintKey({
      name: 'Terminal Production',
      team: 'Terminal',
      appId: 'terminal',
      environment: 'production',
      allowedAliases: ['terminal-assistant'],
      maxOutputTokens: 2048,
      maxConcurrentRequests: 10,
      rpmLimit: 60,
      tpmLimit: 200000,
      dailyBudgetUsd: 50,
      monthlyBudgetUsd: 500,
      hardBudgetCap: true,
      allowUserAttribution: true,
    });

    const stratStg = await mintKey({
      name: 'StratLab Staging',
      team: 'StratLab',
      appId: 'stratlab',
      environment: 'staging',
      allowedAliases: ['research-assistant'],
      maxOutputTokens: 1024,
      maxConcurrentRequests: 4,
      rpmLimit: 30,
      tpmLimit: 150000,
      dailyBudgetUsd: 15,
      monthlyBudgetUsd: 150,
      hardBudgetCap: true,
      allowUserAttribution: false,
    });

    const stratProd = await mintKey({
      name: 'StratLab Production',
      team: 'StratLab',
      appId: 'stratlab',
      environment: 'production',
      allowedAliases: ['research-assistant'],
      maxOutputTokens: 4096,
      maxConcurrentRequests: 12,
      rpmLimit: 100,
      tpmLimit: 500000,
      dailyBudgetUsd: 100,
      monthlyBudgetUsd: 1000,
      hardBudgetCap: true,
      allowUserAttribution: true,
    });

    assert.ok(termProd.createdToken && stratProd.createdToken);

    // 1. GET /v1/models requires auth and scopes aliases to the calling key
    const unauthModels = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`);
    assert.equal(unauthModels.status, 401);

    const termModelsRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`, {
      headers: { Authorization: `Bearer ${termStg.createdToken}` },
    });
    assert.equal(termModelsRes.status, 200);
    const termModels = (await termModelsRes.json()) as { data: Array<{ id: string }> };
    assert.deepEqual(
      termModels.data.map((d) => d.id),
      ['terminal-assistant'],
    );

    const stratModelsRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`, {
      headers: { Authorization: `Bearer ${stratStg.createdToken}` },
    });
    const stratModels = (await stratModelsRes.json()) as { data: Array<{ id: string }> };
    assert.deepEqual(
      stratModels.data.map((d) => d.id),
      ['research-assistant'],
    );

    // 2. Cross-app alias & raw provider/model bypass are rejected (403)
    const crossAlias = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termStg.createdToken}`,
      },
      body: JSON.stringify({
        model: 'research-assistant',
        messages: [{ role: 'user', content: 'cross-app attempt' }],
      }),
    });
    assert.equal(crossAlias.status, 403);

    const rawBypass = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termStg.createdToken}`,
      },
      body: JSON.stringify({
        model: 'fake-l02-provider/fake-l02-model',
        messages: [{ role: 'user', content: 'raw bypass' }],
      }),
    });
    assert.equal(rawBypass.status, 403);

    // 3. Per-key maxOutputTokens enforcement (max_tokens > 512 -> 400)
    const overOutput = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termStg.createdToken}`,
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        max_tokens: 2000,
        messages: [{ role: 'user', content: 'too many tokens' }],
      }),
    });
    assert.equal(overOutput.status, 400);

    // 4. Backend-only attribution, forged header stripping, and raw prompt logging OFF by default
    const attrRes = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termProd.createdToken}`,
        'X-User-Id': 'forged-victim',
        'X-Forwarded-User': 'forged-admin',
        'X-App-User-Id': 'user_99',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'SENSITIVE_PROMPT_TEXT_DO_NOT_LOG' }],
      }),
    });
    assert.equal(attrRes.status, 200);
    const attrBody = (await attrRes.json()) as { x_litegate: { attributed_user?: string } };
    assert.equal(attrBody.x_litegate.attributed_user, 'terminal:production:user_99');

    // Verify forged identity headers were NOT forwarded upstream and omitted max_tokens was clamped
    const lastUpHeaders = seenUpstreamHeaders[seenUpstreamHeaders.length - 1];
    assert.equal(lastUpHeaders['x-user-id'], undefined);
    assert.equal(lastUpHeaders['x-forwarded-user'], undefined);
    assert.equal(lastUpHeaders['x-app-user-id'], undefined);
    assert.equal(seenUpstreamBodies[seenUpstreamBodies.length - 1].max_tokens, 2048);

    // Verify raw prompt logging is OFF by default in persisted SQLite WAL store
    const storedText = ['gateway.db', 'gateway.db-wal', 'gateway-store.json']
      .map((f) => path.join(dataDir, f))
      .filter((p) => fs.existsSync(p))
      .map((p) => fs.readFileSync(p).toString('utf8'))
      .join('\n');
    assert.ok(storedText.length > 0, 'Expected persisted SQLite store in dataDir');
    assert.equal(
      storedText.includes('SENSITIVE_PROMPT_TEXT_DO_NOT_LOG'),
      false,
      'Raw prompt text must NOT be persisted when logRawPrompts=false',
    );

    // 5. Key rotation with overlap and revocation
    const rotateRes = await fetch(
      `http://127.0.0.1:${gw.mainPort}/api/gateway/keys/${stratStg.keyId}/rotate`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ overlapSec: 1 }),
      },
    );
    assert.equal(rotateRes.status, 201);
    const rotated = (await rotateRes.json()) as { createdToken: string; keyId: string };
    assert.notEqual(rotated.createdToken, stratStg.createdToken);

    // Both old and new keys work during overlap
    const oldDuringOverlap = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`, {
      headers: { Authorization: `Bearer ${stratStg.createdToken}` },
    });
    const newDuringOverlap = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`, {
      headers: { Authorization: `Bearer ${rotated.createdToken}` },
    });
    assert.equal(oldDuringOverlap.status, 200);
    assert.equal(newDuringOverlap.status, 200);

    // Wait for 1s overlap to expire -> old key rejected (401), new key still works (200)
    await new Promise((r) => setTimeout(r, 1150));
    const oldAfterExpiry = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`, {
      headers: { Authorization: `Bearer ${stratStg.createdToken}` },
    });
    assert.equal(oldAfterExpiry.status, 401);
    const newAfterExpiry = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`, {
      headers: { Authorization: `Bearer ${rotated.createdToken}` },
    });
    assert.equal(newAfterExpiry.status, 200);

    // Revoke rotated key -> immediate 401
    const revokeRes = await fetch(
      `http://127.0.0.1:${gw.mainPort}/api/gateway/keys/${rotated.keyId}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      },
    );
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/models`, {
      headers: { Authorization: `Bearer ${rotated.createdToken}` },
    });
    assert.equal(afterRevoke.status, 401);

    // 6. Concurrency race test: 20 simultaneous calls against termStg (rpmLimit=5, maxConcurrentRequests=3)
    const burst = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${termStg.createdToken}`,
          },
          body: JSON.stringify({
            model: 'terminal-assistant',
            temperature: 0.7,
            messages: [{ role: 'user', content: `burst-msg-${i}` }],
          }),
        }),
      ),
    );

    const okCount = burst.filter((r) => r.status === 200).length;
    const rateLimited = burst.filter((r) => r.status === 429);
    assert.ok(okCount >= 1 && okCount <= 3, `Simultaneous burst must respect maxConcurrentRequests=3, got ${okCount}`);
    assert.equal(okCount + rateLimited.length, 20);
    assert.ok(
      fakeUpstream.getPeakConcurrency() <= 3,
      `Peak upstream concurrency must be <= 3, observed ${fakeUpstream.getPeakConcurrency()}`,
    );
    assert.ok(rateLimited[0].headers.get('retry-after'), '429 response must include Retry-After');

    // Fill remaining RPM up to 5 sequentially, then verify 6th is 429 even across restart
    for (let i = okCount; i < 5; i++) {
      const r = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${termStg.createdToken}`,
        },
        body: JSON.stringify({
          model: 'terminal-assistant',
          temperature: 0.7,
          messages: [{ role: 'user', content: `fill-rpm-${i}` }],
        }),
      });
      assert.equal(r.status, 200);
    }

    // Restart gateway against same dataDir and verify durable quota counter survives restart
    await gw.close();
    gw = await startGw();

    const afterRestart = await fetch(`http://127.0.0.1:${gw.proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${termStg.createdToken}`,
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        temperature: 0.7,
        messages: [{ role: 'user', content: 'after-restart-6th' }],
      }),
    });
    assert.equal(
      afterRestart.status,
      429,
      'Durable RPM quota counter must survive gateway restart and reject 6th request in 60s window',
    );
  } finally {
    await gw.close();
    await fakeUpstream.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
