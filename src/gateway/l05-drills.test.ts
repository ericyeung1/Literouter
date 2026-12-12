import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGatewayBackup, restoreGatewayBackup } from './backup';
import { createGatewayServer } from './server-runtime';
import { LiterouteClient } from '../../packages/literoute-client/index';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startCountingFakeProvider(label: string): Promise<{
  url: string;
  getHits: () => number;
  close: () => Promise<void>;
}> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let raw = '';
    req.on('data', (c) => {
      raw += c.toString();
    });
    req.on('end', () => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-request-id': `up-${label}-${hits}`,
      });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${label}-${hits}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: `fake-${label}`,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `ok-from-${label}-${hits}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    getHits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('L05 runbook document covers required rollout phases, thresholds, no-shadowing rule, key revocation list, and drills', () => {
  const runbookPath = path.resolve(process.cwd(), 'doc', 'ROLLOUT_RUNBOOK.md');
  assert.ok(fs.existsSync(runbookPath), 'doc/ROLLOUT_RUNBOOK.md must exist');

  const content = fs.readFileSync(runbookPath, 'utf8');
  const requiredPhrases = [
    'Terminal',
    'StratLab',
    'terminal-assistant',
    'research-assistant',
    'shadow',
    'Key Rotation Drill',
    'Gateway Outage Drill',
    'GEMINI_API_KEY',
    'GROQ_API_KEY',
    'MISTRAL_API_KEY',
    'OPENROUTER_API_KEY',
    'TOGETHER_API_KEY',
    'CEREBRAS_API_KEY',
    'SAMBANOVA_API_KEY',
    'CLOUDFLARE_AI_TOKEN',
    'HUGGINGFACE_API_KEY',
    'NVIDIA_NIM_API_KEY',
    '/health/ready',
    'scripts/backup-restore.ts',
    'scripts/issue-app-keys.ts',
  ];

  for (const phrase of requiredPhrases) {
    assert.ok(content.includes(phrase), `doc/ROLLOUT_RUNBOOK.md missing required section/item: ${phrase}`);
  }

  // Ensure no real or sample secrets were committed into the runbook
  assert.ok(!/\blgw_[0-9a-f]{24,}\b/i.test(content), 'Runbook must not contain live virtual key tokens');
  assert.ok(!/\b(sk|gsk|AIza)[A-Za-z0-9_-]{20,}\b/.test(content), 'Runbook must not contain provider API keys');
});

test('L05 executable drills: no-shadowing to second provider, key rotation drill, and gateway outage + backup/restore drill', async () => {
  const tmp = createTempDir('literoute-l05-');
  const dataDir = path.join(tmp, 'data');
  const restoredDataDir = path.join(tmp, 'data-restored');
  const backupFile = path.join(tmp, 'pre-outage-backup.json');
  const adminToken = 'adm_l05_drill_token_987654';

  const primaryUpstream = await startCountingFakeProvider('primary');
  const secondaryUpstream = await startCountingFakeProvider('secondary');

  const startGw = async (dir: string) => {
    const gw = await createGatewayServer({
      port: 0,
      proxyPort: 0,
      proxyPortEnabled: true,
      dataDir: dir,
      adminToken,
      requireAdminAuth: true,
      disableInferenceOnAdminPort: true,
      disableDemoKey: true,
      lockUpstreamCatalog: true,
      disableUiSecretVault: true,
      mountFrontend: false,
      allowFakeLocalhostProviders: true,
      shutdownDrainMs: 200,
      injectedSecrets: {
        FAKE_PRIMARY_KEY: 'fake-primary-secret-001',
        FAKE_SECONDARY_KEY: 'fake-secondary-secret-002',
      },
    });
    // Register secondary first, then primary so primary is target[0] and secondary is target[1]
    gw.registerTestProvider({
      id: 'fake-secondary',
      name: 'Fake Secondary Provider',
      baseUrl: secondaryUpstream.url,
      envVarName: 'FAKE_SECONDARY_KEY',
      defaultModel: 'fake-secondary-model',
      alias: 'terminal-assistant',
      priority: 2,
      supportsTools: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
    });
    gw.registerTestProvider({
      id: 'fake-primary',
      name: 'Fake Primary Provider',
      baseUrl: primaryUpstream.url,
      envVarName: 'FAKE_PRIMARY_KEY',
      defaultModel: 'fake-primary-model',
      alias: 'terminal-assistant',
      priority: 1,
      supportsTools: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
    });
    const st = gw.getState();
    for (const p of st.providers) {
      if (p.id !== 'fake-primary' && p.id !== 'fake-secondary') p.enabled = false;
    }
    const tg = st.modelGroups.find((g) => g.alias === 'terminal-assistant');
    if (tg) {
      tg.targets = [
        {
          providerId: 'fake-primary',
          upstreamModel: 'fake-primary-model',
          supportsTools: true,
          supportsStructuredOutput: true,
          supportsStreaming: true,
        },
        {
          providerId: 'fake-secondary',
          upstreamModel: 'fake-secondary-model',
          supportsTools: true,
          supportsStructuredOutput: true,
          supportsStreaming: true,
        },
      ];
    }
    return gw;
  };

  let gw = await startGw(dataDir);
  const adminHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${adminToken}`,
  };

  try {
    const adminBase = `http://127.0.0.1:${gw.mainPort}`;
    const proxyBase = `http://127.0.0.1:${gw.proxyPort}`;

    // 1. Mint Terminal staging key
    const mintRes = await fetch(`${adminBase}/api/gateway/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Terminal Staging Drill',
        team: 'Terminal',
        appId: 'terminal',
        environment: 'staging',
        allowedAliases: ['terminal-assistant'],
        maxOutputTokens: 2048,
        maxConcurrentRequests: 6,
        rpmLimit: 30,
        tpmLimit: 120_000,
        dailyBudgetUsd: 10,
        monthlyBudgetUsd: 100,
        hardBudgetCap: true,
        allowUserAttribution: true,
      }),
    });
    assert.equal(mintRes.status, 201);
    const { createdToken: oldToken, keyId: oldKeyId } = (await mintRes.json()) as {
      createdToken: string;
      keyId: string;
    };

    // 2. Verify NO shadow-sending private prompt to secondary provider
    const clientOld = new LiterouteClient({ baseUrl: proxyBase, apiKey: oldToken });
    const firstResp = await clientOld.chatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'Private chart context — never shadow-send' }],
      appUserId: 'cohort_user_1',
      requestId: 'drill-no-shadow-1',
    });
    assert.equal(firstResp.choices[0].message.content, 'ok-from-primary-1');
    assert.equal(primaryUpstream.getHits(), 1);
    assert.equal(secondaryUpstream.getHits(), 0, 'Private prompt MUST NOT be shadow-sent to a second provider');

    // 3. Key Rotation Drill: rotate with overlap, verify dual validity, then revoke old key
    const rotRes = await fetch(`${adminBase}/api/gateway/keys/${oldKeyId}/rotate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ overlapSec: 60 }),
    });
    assert.equal(rotRes.status, 201);
    const { createdToken: newToken } = (await rotRes.json()) as { createdToken: string; keyId: string };

    const clientNew = new LiterouteClient({ baseUrl: proxyBase, apiKey: newToken });

    // Both keys work during overlap window
    const overlapOld = await clientOld.chatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'overlap old key check' }],
    });
    const overlapNew = await clientNew.chatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'overlap new key check' }],
    });
    assert.ok(overlapOld.choices[0].message.content?.startsWith('ok-from-primary-'));
    assert.ok(overlapNew.choices[0].message.content?.startsWith('ok-from-primary-'));

    // Revoke old key -> immediate 401 while new key continues serving 200
    const revRes = await fetch(`${adminBase}/api/gateway/keys/${oldKeyId}/revoke`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(revRes.status, 200);

    await assert.rejects(
      () =>
        clientOld.chatCompletion({
          model: 'terminal-assistant',
          messages: [{ role: 'user', content: 'revoked key should fail' }],
        }),
      (err: unknown) => (err as { status?: number }).status === 401,
    );

    const postRevokeNew = await clientNew.chatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'rotated key stays live' }],
    });
    assert.ok(postRevokeNew.choices[0].message.content?.startsWith('ok-from-primary-'));

    // Audit log recorded rotation & revocation with ZERO raw secret leakage
    const auditRes = await fetch(`${adminBase}/api/gateway/audit`, { headers: adminHeaders });
    const auditText = await auditRes.text();
    assert.ok(auditText.includes('key.rotate'));
    assert.ok(auditText.includes('key.revoke'));
    assert.ok(!auditText.includes(oldToken), 'Audit log leaked old token');
    assert.ok(!auditText.includes(newToken), 'Audit log leaked new token');

    // 4. Gateway Outage & Backup/Restore Recovery Drill
    const bakManifest = createGatewayBackup(dataDir, backupFile);
    assert.ok(bakManifest.sha256.length === 64);

    // Begin graceful drain -> /health/ready returns 503, /health/live remains 200
    gw.beginDrain();
    const readyDuringDrain = await fetch(`${proxyBase}/health/ready`);
    const liveDuringDrain = await fetch(`${proxyBase}/health/live`);
    assert.equal(readyDuringDrain.status, 503, 'Draining gateway must report not ready (503)');
    assert.equal(liveDuringDrain.status, 200, 'Draining gateway process is still live (200)');

    // Complete shutdown (outage) -> client fails cleanly without retrying POST
    const hitsBeforeOutage = primaryUpstream.getHits();
    await gw.close();
    await assert.rejects(() =>
      clientNew.chatCompletion({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'request during gateway outage' }],
      }),
    );
    assert.equal(
      primaryUpstream.getHits(),
      hitsBeforeOutage,
      'Outage must not trigger upstream provider calls directly',
    );

    // Restore backup into fresh directory and restart gateway
    const restoreSummary = restoreGatewayBackup(backupFile, restoredDataDir);
    assert.equal(restoreSummary.sha256, bakManifest.sha256);
    assert.ok(fs.existsSync(path.join(restoredDataDir, 'gateway-store.json')));

    gw = await startGw(restoredDataDir);
    const recoveredProxyBase = `http://127.0.0.1:${gw.proxyPort}`;
    const recoveredReady = await fetch(`${recoveredProxyBase}/health/ready`);
    assert.equal(recoveredReady.status, 200);

    const recoveredClient = new LiterouteClient({ baseUrl: recoveredProxyBase, apiKey: newToken });
    const recoveredResp = await recoveredClient.chatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'post-recovery check' }],
    });
    assert.ok(recoveredResp.choices[0].message.content?.startsWith('ok-from-primary-'));

    // Revoked old key MUST remain revoked after backup/restore
    const recoveredOldClient = new LiterouteClient({ baseUrl: recoveredProxyBase, apiKey: oldToken });
    await assert.rejects(
      () =>
        recoveredOldClient.chatCompletion({
          model: 'terminal-assistant',
          messages: [{ role: 'user', content: 'old revoked key must remain blocked after restore' }],
        }),
      (err: unknown) => (err as { status?: number }).status === 401,
    );
  } finally {
    await gw.close().catch(() => {});
    await primaryUpstream.close();
    await secondaryUpstream.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
