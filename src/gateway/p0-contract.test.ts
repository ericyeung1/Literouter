import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyConfiguredModelOverrides,
  DEFAULT_MODEL_GROUPS,
  DEFAULT_PROVIDERS,
  validateCatalogModelIds,
} from './catalog.ts';
import {
  buildSemanticCacheKey,
  getEffectiveRequestsLastMinute,
  isPrivateOrReservedIp,
  recordProviderOutcome,
  validateProviderUrlWithDns,
} from './engine.ts';
import { syncVirtualKeyBudgetRollover } from './quota.ts';
import { createGatewayServer, ECOSYSTEM_CONTRACT_VERSION } from './server-runtime.ts';
import { MAX_SSE_BUFFER_BYTES, SseFrameParser } from './streaming.ts';
import { ProviderSecretVault } from './vault.ts';
import { LiterouteClient } from '../../packages/literoute-client/index.ts';
import type { VirtualKeyRecord } from './types.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startFakeOpenAIUpstream(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
): Promise<{ port: number; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}') as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      handler(req, parsed, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('P0-01: Ecosystem contract fixtures exist and conform to v1.0.0 shapes', () => {
  const fixtureDir = path.resolve(process.cwd(), 'test/fixtures/ecosystem');
  const required = [
    'bars-export.json',
    'signals-overlay.json',
    'fills-request.json',
    'fills-response.json',
    'error-example.json',
  ];
  for (const name of required) {
    const full = path.join(fixtureDir, name);
    assert.equal(fs.existsSync(full), true, `Missing fixture ${name}`);
    const parsed = JSON.parse(fs.readFileSync(full, 'utf-8')) as Record<string, unknown>;
    assert.equal(typeof parsed, 'object');
  }
  const errFixture = JSON.parse(
    fs.readFileSync(path.join(fixtureDir, 'error-example.json'), 'utf-8'),
  ) as { error: { code: string; message: string; request_id: string } };
  assert.equal(typeof errFixture.error.code, 'string');
  assert.equal(typeof errFixture.error.message, 'string');
  assert.equal(typeof errFixture.error.request_id, 'string');
});

test('P0-02: All 6 canonical ecosystem aliases, health contractVersion, and model overrides', async () => {
  const dataDir = createTempDir('literouter-p0-aliases-');
  const gw = await createGatewayServer({
    port: 0,
    host: '127.0.0.1',
    proxyPortEnabled: false,
    dataDir,
    adminToken: 'p0-admin-secret-token-xyz',
    requireAdminAuth: true,
    mountFrontend: false,
    injectedSecrets: {
      LITEROUTE_MODEL_GEMINI_FLASH: 'gemini-2.5-flash',
    },
  });

  try {
    // Health endpoints must expose contractVersion: "1.0.0" without requiring admin auth
    for (const ep of ['/api/health', '/health/live', '/health/ready', '/health']) {
      const r = await fetch(`http://127.0.0.1:${gw.mainPort}${ep}`);
      assert.equal(r.status, 200, `${ep} should return 200`);
      const json = (await r.json()) as { contractVersion?: string };
      assert.equal(json.contractVersion, ECOSYSTEM_CONTRACT_VERSION, `${ep} missing contractVersion`);
    }

    // Create a wildcard key to inspect all 6 canonical aliases via /v1/models
    const keyRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer p0-admin-secret-token-xyz',
      },
      body: JSON.stringify({
        name: 'Ecosystem Catalog Reader',
        rpmLimit: 60,
        tpmLimit: 100000,
        dailyBudgetUsd: 5,
        monthlyBudgetUsd: 50,
        allowedAliases: [
          'terminal-assistant',
          'terminal-fast',
          'terminal-deep',
          'research-assistant',
          'strategy-drafter',
          'fast-research',
        ],
      }),
    });
    assert.equal(keyRes.status, 201);
    const { createdToken } = (await keyRes.json()) as { createdToken: string };

    const modelsRes = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/models`, {
      headers: { Authorization: `Bearer ${createdToken}` },
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{
        id: string;
        privacy_class: string;
        max_context_tokens?: number;
        max_output_tokens?: number;
      }>;
    };
    const byId = new Map(modelsJson.data.map((m) => [m.id, m]));
    const expected: Record<string, { ctx: number; out: number }> = {
      'terminal-assistant': { ctx: 128000, out: 4096 },
      'terminal-fast': { ctx: 64000, out: 2048 },
      'terminal-deep': { ctx: 200000, out: 8192 },
      'research-assistant': { ctx: 200000, out: 8192 },
      'strategy-drafter': { ctx: 128000, out: 4096 },
      'fast-research': { ctx: 64000, out: 2048 },
    };
    for (const [alias, limits] of Object.entries(expected)) {
      const m = byId.get(alias);
      assert.ok(m, `Missing canonical alias ${alias}`);
      assert.equal(m.privacy_class, 'private-no-cache');
      assert.equal(m.max_context_tokens, limits.ctx);
      assert.equal(m.max_output_tokens, limits.out);
    }

    // Verify no fictional Gemini models remain and model validator catches fictional IDs
    const geminiProvider = DEFAULT_PROVIDERS.find((p) => p.id === 'gemini');
    assert.ok(geminiProvider);
    assert.ok(!geminiProvider.defaultModel.includes('hydrogen'));
    const clonedProviders = structuredClone(DEFAULT_PROVIDERS);
    const clonedGroups = structuredClone(DEFAULT_MODEL_GROUPS);
    applyConfiguredModelOverrides(clonedProviders, clonedGroups, {
      LITEROUTE_MODEL_GEMINI: 'gemini-4-hydrogen',
    });
    const warnings = validateCatalogModelIds(clonedProviders, clonedGroups);
    assert.ok(warnings.some((w) => w.includes('gemini-4-hydrogen')));
  } finally {
    await gw.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('P0-03: Full §5 error code & request_id matrix, max_completion_tokens, multimodal rejection, idempotency conflict, 504 & 502 preservation', async () => {
  const dataDir = createTempDir('literouter-p0-errors-');
  let upstreamMode: 'ok' | 'timeout' | 'partial-stream-fail' = 'ok';
  let lastUpstreamBody: Record<string, unknown> = {};

  const upstream = await startFakeOpenAIUpstream((_req, body, res) => {
    lastUpstreamBody = body;
    if (upstreamMode === 'timeout') {
      // Delay longer than gateway timeout so 504 triggers
      setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end('{}');
        }
      }, 3500);
      return;
    }
    if (upstreamMode === 'partial-stream-fail') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-partial',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'First chunk ' }, finish_reason: null }],
        })}\n\n`,
      );
      // Truncate abruptly without [DONE] or finish_reason
      setTimeout(() => res.end(), 25);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-p0-ok',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Contract OK' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
      }),
    );
  });

  const gw = await createGatewayServer({
    port: 0,
    host: '127.0.0.1',
    proxyPortEnabled: false,
    dataDir,
    adminToken: 'p0-err-admin-token-999',
    requireAdminAuth: true,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    maxBodyBytes: 4096,
    injectedSecrets: { FAKE_P0_KEY: 'sk-fake-p0-test-secret' },
  });

  try {
    gw.registerTestProvider({
      id: 'fake-p0',
      name: 'Fake P0 Provider',
      baseUrl: upstream.baseUrl,
      envVarName: 'FAKE_P0_KEY',
      defaultModel: 'fake-p0-model',
      alias: 'terminal-assistant',
      supportsTools: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
      inputCostPer1M: 10,
      outputCostPer1M: 10,
    });
    // Ensure terminal-assistant only targets fake-p0 for deterministic failure/timeout tests
    const state = gw.getState();
    const taGroup = state.modelGroups.find((g) => g.alias === 'terminal-assistant');
    assert.ok(taGroup);
    taGroup.targets = [
      {
        providerId: 'fake-p0',
        upstreamModel: 'fake-p0-model',
        supportsTools: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
      },
    ];
    state.router.maxRetriesPerProvider = 0;
    state.router.timeoutMs = 2000;

    // Issue a scoped key with maxOutputTokens=256 and tight RPM/budget controls
    const keyRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer p0-err-admin-token-999',
      },
      body: JSON.stringify({
        name: 'Terminal P0 Test Key',
        appId: 'terminal',
        environment: 'staging',
        rpmLimit: 50,
        tpmLimit: 100000,
        maxOutputTokens: 256,
        allowUserAttribution: true,
        dailyBudgetUsd: 10,
        monthlyBudgetUsd: 50,
        allowedAliases: ['terminal-assistant'],
      }),
    });
    const { createdToken, keyId } = (await keyRes.json()) as { createdToken: string; keyId: string };

    // 1. 401 invalid_api_key with request_id
    const r401 = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer lgw_invalid_token_xyz',
        'X-Request-Id': 'req-401-check',
      },
      body: JSON.stringify({ model: 'terminal-assistant', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r401.status, 401);
    const j401 = (await r401.json()) as { error: { code: string; request_id: string } };
    assert.equal(j401.error.code, 'invalid_api_key');
    assert.equal(j401.error.request_id, 'req-401-check');

    // 2. 400 forbidden_upstream_override
    const rOver = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-override',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        base_url: 'http://evil.local',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(rOver.status, 400);
    const jOver = (await rOver.json()) as { error: { code: string; request_id: string } };
    assert.equal(jOver.error.code, 'forbidden_upstream_override');
    assert.equal(jOver.error.request_id, 'req-override');

    // 3. 400 unsupported_content (multimodal image_url rejected, text parts accepted)
    const rMulti = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-multimodal',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at this chart' },
              { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
            ],
          },
        ],
      }),
    });
    assert.equal(rMulti.status, 400);
    const jMulti = (await rMulti.json()) as { error: { code: string; request_id: string } };
    assert.equal(jMulti.error.code, 'unsupported_content');
    assert.equal(jMulti.error.request_id, 'req-multimodal');

    // 4. Text-only content array + max_completion_tokens + X-App-User-Id + retired headers stripped
    const rTextArr = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-text-arr',
        'X-App-User-Id': 'usr-canonical-42',
        'X-User-Subject': 'forged-subject',
        'X-Terminal-User': 'forged-term',
        'Idempotency-Key': 'idem-key-001',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        max_completion_tokens: 120,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Analyze AAPL' }] }],
      }),
    });
    assert.equal(rTextArr.status, 200);
    assert.equal(rTextArr.headers.get('x-request-id'), 'req-text-arr');
    assert.equal(lastUpstreamBody.max_tokens, 120);
    const jTextArr = (await rTextArr.json()) as { x_litegate: { attributed_user?: string } };
    assert.equal(jTextArr.x_litegate.attributed_user, 'terminal:staging:usr-canonical-42');

    // 5. 400 idempotency_key_conflict when same Idempotency-Key sent with different payload
    const rIdemConflict = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-idem-conflict',
        'Idempotency-Key': 'idem-key-001',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        max_completion_tokens: 120,
        messages: [{ role: 'user', content: 'Different prompt body' }],
      }),
    });
    assert.equal(rIdemConflict.status, 400);
    const jIdemConflict = (await rIdemConflict.json()) as { error: { code: string; request_id: string } };
    assert.equal(jIdemConflict.error.code, 'idempotency_key_conflict');
    assert.equal(jIdemConflict.error.request_id, 'req-idem-conflict');

    // 6. 400 output_limit_exceeded via max_completion_tokens > 256
    const rOutLim = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-outlim',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        max_completion_tokens: 512,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(rOutLim.status, 400);
    const jOutLim = (await rOutLim.json()) as { error: { code: string; request_id: string } };
    assert.equal(jOutLim.error.code, 'output_limit_exceeded');
    assert.equal(jOutLim.error.request_id, 'req-outlim');

    // 7. 403 alias_not_allowed
    const r403 = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-403',
      },
      body: JSON.stringify({ model: 'research-assistant', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r403.status, 403);
    const j403 = (await r403.json()) as { error: { code: string; request_id: string } };
    assert.equal(j403.error.code, 'alias_not_allowed');
    assert.equal(j403.error.request_id, 'req-403');

    // 8. 413 payload_too_large (> 4096 bytes)
    const r413 = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-413',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'x'.repeat(6000) }],
      }),
    });
    assert.equal(r413.status, 413);
    const j413 = (await r413.json()) as { error: { code: string; request_id: string } };
    assert.equal(j413.error.code, 'payload_too_large');
    assert.equal(j413.error.request_id, 'req-413');

    // 9. 502 upstream_stream_error on partial stream failure + logged httpStatus=502
    upstreamMode = 'partial-stream-fail';
    const rPartial = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-partial-502',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        stream: true,
        messages: [{ role: 'user', content: 'stream me' }],
      }),
    });
    const partialText = await rPartial.text();
    assert.ok(partialText.includes('event: error'));
    assert.ok(partialText.includes('upstream_stream_error'));
    assert.ok(partialText.includes('"status":502'));
    const partialLog = state.logs.find((l) => l.appRequestId === 'req-partial-502');
    assert.ok(partialLog);
    assert.equal(partialLog.httpStatus, 502);

    // 10. 504 upstream_timeout preserved (NOT downgraded to 503)
    upstreamMode = 'timeout';
    const r504 = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-504',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'slow request' }],
      }),
    });
    assert.equal(r504.status, 504);
    const j504 = (await r504.json()) as { error: { code: string; request_id: string } };
    assert.equal(j504.error.code, 'upstream_timeout');
    assert.equal(j504.error.request_id, 'req-504');

    // 11. 402 budget_exceeded
    const vk = state.virtualKeys.find((k) => k.id === keyId);
    assert.ok(vk);
    vk.dailyBudgetUsd = 0.00001;
    vk.dailyCostUsd = 1.0;
    const r402 = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-402',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'budget hit' }],
      }),
    });
    assert.equal(r402.status, 402);
    const j402 = (await r402.json()) as { error: { code: string; request_id: string } };
    assert.equal(j402.error.code, 'budget_exceeded');
    assert.equal(j402.error.request_id, 'req-402');

    // 12. 401 key_revoked after revocation
    const revRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys/${keyId}/revoke`, {
      method: 'POST',
      headers: { Authorization: 'Bearer p0-err-admin-token-999' },
    });
    assert.equal(revRes.status, 200);
    const rRevoked = await fetch(`http://127.0.0.1:${gw.mainPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdToken}`,
        'X-Request-Id': 'req-revoked',
      },
      body: JSON.stringify({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'after revoke' }],
      }),
    });
    assert.equal(rRevoked.status, 401);
    const jRevoked = (await rRevoked.json()) as { error: { code: string; request_id: string } };
    assert.equal(jRevoked.error.code, 'key_revoked');
    assert.equal(jRevoked.error.request_id, 'req-revoked');
  } finally {
    await gw.close();
    await upstream.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('P0-04: DNS-rebinding SSRF check, tenant-scoped cache, UTC budget rollover, decaying RPM, SSE 1MB cap + CRLF split, read-only vault scrub', async () => {
  // 1. Private/reserved IP detection & DNS-rebinding validation
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:10.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('100.64.0.1'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  const ssrfBlocked = await validateProviderUrlWithDns('https://rebind.example.com/v1', {
    lookup: async () => [{ address: '169.254.169.254', family: 4 }],
  });
  assert.equal(ssrfBlocked.valid, false);
  assert.ok(ssrfBlocked.reason?.includes('blocked private/loopback'));

  const ssrfAllowed = await validateProviderUrlWithDns('https://api.example.com/v1', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(ssrfAllowed.valid, true);

  // 2. Tenant-scoped semantic cache keys never collide across keys or users
  const kA = buildSemanticCacheKey('auto-smart', [{ role: 'user', content: 'hello' }], 0, {
    virtualKeyId: 'vk-1',
    appId: 'terminal',
    attributedUser: 'user-a',
  });
  const kB = buildSemanticCacheKey('auto-smart', [{ role: 'user', content: 'hello' }], 0, {
    virtualKeyId: 'vk-2',
    appId: 'stratlab',
    attributedUser: 'user-a',
  });
  const kC = buildSemanticCacheKey('auto-smart', [{ role: 'user', content: 'hello' }], 0, {
    virtualKeyId: 'vk-1',
    appId: 'terminal',
    attributedUser: 'user-b',
  });
  assert.notEqual(kA, kB);
  assert.notEqual(kA, kC);

  // 3. UTC day & month budget rollover
  const fakeKey = {
    id: 'vk-roll',
    dailyCostUsd: 4.5,
    monthlyCostUsd: 12.3,
    dailyCostDayKey: '2026-01-31',
    monthlyCostMonthKey: '2026-01',
  } as VirtualKeyRecord;
  const rolled = syncVirtualKeyBudgetRollover(fakeKey, Date.UTC(2026, 1, 1, 0, 5, 0));
  assert.equal(rolled, true);
  assert.equal(fakeKey.dailyCostUsd, 0);
  assert.equal(fakeKey.monthlyCostUsd, 0);
  assert.equal(fakeKey.dailyCostDayKey, '2026-02-01');
  assert.equal(fakeKey.monthlyCostMonthKey, '2026-02');

  // 4. Decaying 60-second requestsLastMinute
  const baseProvider = structuredClone(DEFAULT_PROVIDERS[0]);
  const t0 = 1_700_000_000_000;
  const after1 = recordProviderOutcome(
    baseProvider,
    { success: true, latencyMs: 100 },
    {
      strategy: 'smart-auto',
      timeoutMs: 25000,
      maxRetriesPerProvider: 1,
      retryBackoffMs: 500,
      circuitFailureThreshold: 3,
      circuitCooldownSec: 60,
      fallbackOn429: true,
      fallbackOn5xx: true,
      fallbackOnTimeout: true,
      fallbackOnAuthError: true,
      enableCostTracking: true,
      enableRateLimiting: true,
      enableSemanticCache: false,
      cacheTtlSec: 300,
      maxCacheEntries: 100,
      promptCompression: 'off',
      enableIdempotency: true,
      autoEscalateLargeContext: true,
      maxContextTokens: 128000,
      proxyPortEnabled: false,
      proxyPort: 18440,
      dockerGuiPort: 18430,
      allowedCorsOrigins: [],
      logRawPrompts: false,
    },
    t0,
  );
  assert.equal(getEffectiveRequestsLastMinute(after1, t0 + 1000), 1);
  assert.equal(getEffectiveRequestsLastMinute(after1, t0 + 61_000), 0);

  // 5. SSE 1 MB buffer cap + split CRLF framing
  const parser = new SseFrameParser();
  const f1 = parser.push(Buffer.from('data: {"a":1}\r'));
  assert.equal(f1.length, 0);
  const f2 = parser.push(Buffer.from('\n\r\ndata: [DONE]\r\n\r\n'));
  assert.equal(f2.length, 2);
  assert.equal(f2[0].data, '{"a":1}');
  assert.equal(f2[1].type, 'done');

  const bigParser = new SseFrameParser();
  assert.throws(
    () => bigParser.push(Buffer.alloc(MAX_SSE_BUFFER_BYTES + 128, 'a')),
    (err: unknown) => (err as { code?: string; statusCode?: number }).code === 'upstream_stream_error',
  );

  // Also check LiterouteClient CRLF split-chunk parsing against a local server
  const crlfSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"Hi"}}]}\r');
    setTimeout(() => {
      res.write('\n\r\ndata: [DONE]\r\n\r\n');
      res.end();
    }, 10);
  });
  await new Promise<void>((resolve) => crlfSrv.listen(0, '127.0.0.1', () => resolve()));
  const crlfPort = (crlfSrv.address() as { port: number }).port;
  try {
    const client = new LiterouteClient({
      baseUrl: `http://127.0.0.1:${crlfPort}`,
      apiKey: 'lgw_test',
    });
    const deltas: string[] = [];
    for await (const chunk of client.streamChatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      const c = chunk.choices?.[0]?.delta?.content;
      if (c) deltas.push(c);
    }
    assert.deepEqual(deltas, ['Hi']);
  } finally {
    await new Promise<void>((resolve) => crlfSrv.close(() => resolve()));
  }

  // 6. Read-only getCachedPlaintextSecrets() never shifts vault rotation cursor
  const vaultDir = createTempDir('literouter-p0-vault-');
  try {
    const vault = new ProviderSecretVault(vaultDir, 'vault-passphrase-for-scrypt-test');
    vault.addSecret('groq', 'Key A', 'gsk_secret_aaaa_1111');
    vault.addSecret('groq', 'Key B', 'gsk_secret_bbbb_2222');
    const cached1 = vault.getCachedPlaintextSecrets();
    const cached2 = vault.getCachedPlaintextSecrets();
    assert.equal(cached1.length, 2);
    assert.equal(cached2.length, 2);
    // First real rotation call must still start at Key A (index 0)
    const rotated = vault.getRotatedSecrets('groq');
    assert.equal(rotated[0].label, 'Key A');
    vault.flush();
  } finally {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});
