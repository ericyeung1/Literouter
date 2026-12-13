import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSemanticCacheKey,
  calculateRequestCost,
  captureMessagesForLog,
  checkKeyRateLimitAndBudget,
  classifyPromptIntent,
  compressMessages,
  computeGatewayTelemetryMetrics,
  computeTokensPerSecond,
  formatAnthropicMessageResponse,
  generateDockerComposeContent,
  generateDockerfileContent,
  generateLitellmYaml,
  getEffectiveCircuitState,
  matchAllowedCorsOrigin,
  normalizeCorsOrigin,
  parseContextWindowTokens,
  pickRandomUncommonPort,
  recordProviderOutcome,
  selectCandidateChain,
  translateAnthropicToOpenAI,
  validateDockerGuiPort,
  validateProviderUrl,
  validateProxyPort,
} from './engine';
import { createInitialGatewayState } from './catalog';
import { ProviderSecretVault } from './vault';

test('validateProviderUrl accepts public HTTPS provider URLs and blocks SSRF targets', () => {
  assert.equal(validateProviderUrl('https://api.groq.com/openai/v1').valid, true);
  assert.equal(validateProviderUrl('https://text.pollinations.ai/openai').valid, true);
  assert.equal(validateProviderUrl('http://api.groq.com/openai/v1').valid, false);
  assert.equal(validateProviderUrl('https://localhost:8080/v1').valid, false);
  assert.equal(validateProviderUrl('https://127.0.0.1/v1').valid, false);
  assert.equal(validateProviderUrl('https://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(validateProviderUrl('https://10.0.0.5/v1').valid, false);
  assert.equal(validateProviderUrl('https://192.168.1.10/v1').valid, false);
  assert.equal(validateProviderUrl('https://172.16.0.4/v1').valid, false);
});

test('compressMessages reduces redundant whitespace and boilerplate while counting tokens saved', () => {
  const input = [
    {
      role: 'system',
      content: 'You are a helpful coding assistant.   \n\n\n\n================\nPlease note that you should be concise.',
    },
    {
      role: 'user',
      content: 'Explain   circuit   breakers    in   detail.\n\n\n\nThank you!',
    },
  ];
  const off = compressMessages(input, 'off');
  assert.equal(off.tokensSaved, 0);

  const balanced = compressMessages(input, 'balanced');
  assert.ok(balanced.compressedChars < balanced.originalChars);
  assert.ok(balanced.tokensSaved > 0);

  const aggressive = compressMessages(input, 'aggressive');
  assert.ok(aggressive.compressedChars < balanced.compressedChars);
  assert.ok(!aggressive.messages[0].content.includes('================'));
});

test('buildSemanticCacheKey normalizes whitespace and case for deterministic cache hits', () => {
  const k1 = buildSemanticCacheKey(
    'open-70b-fast',
    [{ role: 'user', content: '  Explain   Rate   Limiting ' }],
    0,
  );
  const k2 = buildSemanticCacheKey(
    'OPEN-70B-FAST',
    [{ role: 'user', content: 'explain rate limiting' }],
    0,
  );
  const k3 = buildSemanticCacheKey(
    'open-70b-fast',
    [{ role: 'user', content: 'explain rate limiting' }],
    0.7,
  );
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
});

test('Anthropic /v1/messages translation maps system + content blocks cleanly', () => {
  const translated = translateAnthropicToOpenAI({
    model: 'coding-free',
    system: [{ type: 'text', text: 'Be brief.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Write a hello world.' }] }],
    max_tokens: 256,
  });
  assert.equal(translated.model, 'coding-free');
  assert.equal(translated.messages.length, 2);
  assert.equal(translated.messages[0].role, 'system');
  assert.equal(translated.messages[1].content, 'Write a hello world.');

  const formatted = formatAnthropicMessageResponse({
    requestId: 'abc123',
    model: 'codestral-latest',
    content: 'console.log("hello")',
    promptTokens: 20,
    completionTokens: 8,
    xLitegate: { routed_provider: 'Mistral' },
  });
  assert.equal(formatted.type, 'message');
  assert.equal(formatted.content[0].text, 'console.log("hello")');
  assert.equal(formatted.usage.input_tokens, 20);
});

test('ProviderSecretVault encrypts secrets at rest with AES-256-GCM and rotates multi-keys', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'litegate-vault-'));
  try {
    const vault = new ProviderSecretVault(tmpDir, 'test-vault-passphrase');
    const meta1 = vault.addSecret('groq', 'Primary Free', 'gsk_secret_one_1111');
    const meta2 = vault.addSecret('groq', 'Backup Free', 'gsk_secret_two_2222');

    assert.equal(meta1.hint, '••••1111');
    assert.equal(meta2.hint, '••••2222');

    // Verify disk file does NOT contain plaintext secret
    const rawDisk = fs.readFileSync(path.join(tmpDir, 'provider-vault.enc.json'), 'utf8');
    assert.equal(rawDisk.includes('gsk_secret_one_1111'), false);
    assert.equal(rawDisk.includes('gsk_secret_two_2222'), false);

    // Round-robin rotation alternates primary key and deprioritizes rate-limited keys
    const firstOrder = vault.getRotatedSecrets('groq');
    assert.equal(firstOrder[0].secret, 'gsk_secret_one_1111');

    const secondOrder = vault.getRotatedSecrets('groq');
    assert.equal(secondOrder[0].secret, 'gsk_secret_two_2222');

    // Mark key 2 rate-limited -> key 1 is prioritized
    vault.markSecretUsed('groq', meta2.id, true);
    const after429 = vault.getRotatedSecrets('groq');
    assert.equal(after429[0].secret, 'gsk_secret_one_1111');

    // Remove secret
    assert.equal(vault.removeSecret('groq', meta1.id), true);
    assert.equal(vault.listMeta('groq').length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('circuit breaker opens after threshold failures and transitions to half-open after cooldown', () => {
  const state = createInitialGatewayState();
  const groq = state.providers.find((p) => p.id === 'groq')!;
  const router = { ...state.router, circuitFailureThreshold: 2, circuitCooldownSec: 30 };

  const t0 = 1_000_000;
  const after1 = recordProviderOutcome(
    groq,
    { success: false, latencyMs: 500, errorMessage: '429' },
    router,
    t0,
  );
  assert.equal(after1.circuitState, 'closed');

  const after2 = recordProviderOutcome(
    after1,
    { success: false, latencyMs: 500, errorMessage: '429' },
    router,
    t0 + 1000,
  );
  assert.equal(after2.circuitState, 'open');
  assert.equal(getEffectiveCircuitState(after2, router, t0 + 10_000), 'open');
  assert.equal(getEffectiveCircuitState(after2, router, t0 + 32_000), 'half-open');
});

test('selectCandidateChain respects routing strategies and skips open circuits & disabled providers', () => {
  const state = createInitialGatewayState();
  const now = 2_000_000;

  const zeroKey = selectCandidateChain(
    'zero-key-free',
    state.modelGroups,
    state.providers,
    { ...state.router, strategy: 'priority' },
    now,
  );
  assert.equal(zeroKey.eligible[0].provider.id, 'pollinations');

  const lowLat = selectCandidateChain(
    'open-70b-fast',
    state.modelGroups,
    state.providers,
    { ...state.router, strategy: 'lowest-latency' },
    now,
  );
  assert.equal(lowLat.eligible[0].provider.id, 'cerebras');
});

test('checkKeyRateLimitAndBudget enforces sliding RPM, TPM, alias permissions, and hard budget cap', () => {
  const state = createInitialGatewayState();
  const now = 5_000_000;
  const key = {
    ...state.virtualKeys[0],
    rpmLimit: 2,
    tpmLimit: 1000,
    dailyBudgetUsd: 1.0,
    allowedAliases: ['open-70b-fast'],
    recentWindow: [
      { timestamp: now - 10_000, tokens: 400 },
      { timestamp: now - 5_000, tokens: 400 },
    ],
  };

  assert.equal(checkKeyRateLimitAndBudget(key, 'coding-free', 100, state.router, now).httpStatus, 403);
  assert.equal(checkKeyRateLimitAndBudget(key, 'open-70b-fast', 100, state.router, now).httpStatus, 429);
  assert.equal(checkKeyRateLimitAndBudget(key, 'open-70b-fast', 100, state.router, now + 65_000).allowed, true);
  assert.equal(
    checkKeyRateLimitAndBudget({ ...key, recentWindow: [], dailyCostUsd: 1.05 }, 'open-70b-fast', 100, state.router, now).httpStatus,
    402,
  );
});

test('calculateRequestCost and generateLitellmYaml include keyless providers and OmniRoute settings', () => {
  const state = createInitialGatewayState();
  const groq = state.providers.find((p) => p.id === 'groq')!;
  const cost = calculateRequestCost(1000, 1000, groq);
  assert.equal(cost.costUsd, 0);
  assert.equal(cost.savedUsd, 0.005);

  const yaml = generateLitellmYaml(state.providers, state.modelGroups, state.router);
  assert.match(yaml, /model_name: zero-key-free/);
  assert.match(yaml, /api_key: not-required/);
  assert.match(yaml, /semantic_cache: false/);
  assert.match(yaml, /prompt_compression: balanced/);
});

test('captureMessagesForLog, computeTokensPerSecond, and computeGatewayTelemetryMetrics compute prompt/token telemetry accurately', () => {
  const longText = 'x'.repeat(500);
  const captured = captureMessagesForLog(
    [
      { role: 'system', content: 'Be helpful.' },
      { role: 'user', content: longText },
    ],
    10,
    100,
  );
  assert.equal(captured.length, 2);
  assert.equal(captured[0].role, 'system');
  assert.equal(captured[1].content.endsWith('… [truncated]'), true);
  assert.ok(captured[1].content.length < 130);

  assert.equal(computeTokensPerSecond(250, 500), 500);
  assert.equal(computeTokensPerSecond(0, 500), 0);

  const state = createInitialGatewayState();
  assert.equal(state.logs.length, 0, 'Initial gateway state must not seed fake demo logs');
  const sampleLogs = [
    {
      id: 'req_sample_1',
      timestamp: Date.now() - 5000,
      virtualKeyId: 'vk-local-dev',
      virtualKeyName: 'Local',
      requestedAlias: 'terminal-assistant',
      routedProviderId: 'groq',
      routedProviderName: 'Groq',
      upstreamModel: 'llama-3.3-70b-versatile',
      status: 'success' as const,
      httpStatus: 200,
      latencyMs: 250,
      promptTokens: 400,
      completionTokens: 200,
      tokensPerSecond: 800,
      costUsd: 0,
      savedUsd: 0.0015,
      fallbackCount: 0,
      mode: 'live' as const,
      hops: [],
    },
    {
      id: 'req_sample_2',
      timestamp: Date.now() - 2000,
      virtualKeyId: 'vk-local-dev',
      virtualKeyName: 'Local',
      requestedAlias: 'terminal-assistant',
      routedProviderId: 'cache',
      routedProviderName: 'Semantic Cache',
      upstreamModel: 'cached',
      status: 'cache-hit' as const,
      httpStatus: 200,
      latencyMs: 2,
      promptTokens: 100,
      completionTokens: 50,
      tokensPerSecond: 0,
      costUsd: 0,
      savedUsd: 0.0005,
      fallbackCount: 0,
      mode: 'live' as const,
      hops: [],
    },
  ];
  const sampleHistory = [
    { label: '00:00', requests: 2, fallbacks: 0, errors: 0, avgLatencyMs: 126 },
  ];
  const summary = computeGatewayTelemetryMetrics(
    sampleLogs,
    state.providers,
    state.virtualKeys,
    sampleHistory,
    1,
  );
  assert.ok(summary.totalTokensUsed > 0);
  assert.equal(summary.totalPromptTokens + summary.totalCompletionTokens, summary.totalTokensUsed);
  assert.ok(summary.p95LatencyMs >= summary.p50LatencyMs);
  assert.ok(summary.avgTokensPerSecond > 0);
  assert.ok(summary.cacheHitRatePct > 0);
  assert.equal(Number((summary.successRate + summary.errorRatePct).toFixed(1)), 100);
});

test('parseContextWindowTokens and classifyPromptIntent detect coding, reasoning, fast-chat, and long-context intents', () => {
  assert.equal(parseContextWindowTokens('32k'), 32_000);
  assert.equal(parseContextWindowTokens('128k'), 128_000);
  assert.equal(parseContextWindowTokens('256k'), 256_000);
  assert.equal(parseContextWindowTokens('1M'), 1_000_000);

  assert.equal(
    classifyPromptIntent([{ role: 'user', content: 'Refactor this TypeScript function with a unit test' }], 25),
    'coding',
  );
  assert.equal(
    classifyPromptIntent([{ role: 'user', content: 'Analyze the root cause and compare architecture trade-offs step-by-step' }], 40),
    'reasoning',
  );
  assert.equal(
    classifyPromptIntent([{ role: 'user', content: 'Hello, what is the capital of France?' }], 12),
    'fast-chat',
  );
  assert.equal(
    classifyPromptIntent([{ role: 'user', content: 'Summarize this huge log dump' }], 150_000),
    'long-context',
  );
});

test('smart-auto skips providers with too-small context windows and auto-escalates large context prompts to 1M/256k pools', () => {
  const state = createInitialGatewayState();
  assert.ok(state.providers.length >= 29, 'Catalog should include all 29 free/keyless providers');
  assert.ok(
    state.providers.filter((p) => !p.requiresApiKey).length >= 6,
    'Catalog should include at least 6 zero-key providers',
  );

  // Enable Gemini (1M), DashScope Qwen (1M), AI21 (256k), Groq (128k), and Cerebras (64k)
  const providers = state.providers.map((p) =>
    ['gemini', 'dashscope-qwen', 'ai21', 'groq', 'cerebras', 'pollinations'].includes(p.id)
      ? { ...p, enabled: true }
      : p,
  );

  // Send a 150,000-token prompt to open-70b-fast (which contains 64k and 128k pools)
  const result = selectCandidateChain(
    'open-70b-fast',
    state.modelGroups,
    providers,
    { ...state.router, strategy: 'smart-auto', autoEscalateLargeContext: true },
    Date.now(),
    0,
    {
      messages: [{ role: 'user', content: 'Analyze this 150k token codebase.' }],
      estimatedInputTokens: 150_000,
      maxTokens: 1024,
      credentialReadyIds: new Set(['gemini', 'pollinations']),
    },
  );

  assert.equal(result.detectedIntent, 'long-context');
  assert.ok(
    result.skipped.some((s) => s.skippedReason?.includes('Context too large')),
    'Small-context pools (<=128k) must be skipped with Context too large reason',
  );
  assert.ok(result.eligible.length >= 2, 'Auto-escalation should append 200k/256k/1M pools');
  assert.equal(
    result.eligible[0].provider.id,
    'gemini',
    'Smart auto should rank ready 1M-context pool first for 150k token prompt',
  );
  assert.ok(result.routingReason?.includes('long-context'));
});

test('validateProxyPort, validateDockerGuiPort, pickRandomUncommonPort, CORS, and uncommon-port Docker export work safely', () => {
  // Uncommon ports are accepted
  assert.equal(validateProxyPort(18440, 3000, 18430).valid, true);
  assert.equal(validateProxyPort(24810, 3000, 24800).valid, true);
  assert.equal(validateDockerGuiPort(18430, 18440).valid, true);

  // Common ports are blocked to prevent conflicts
  for (const common of [3000, 4000, 5000, 5173, 8000, 8080, 8443, 8888, 9000, 11434]) {
    assert.equal(validateProxyPort(common, 3000, 18430).valid, false, `Proxy port ${common} must be blocked`);
    assert.equal(validateDockerGuiPort(common, 18440).valid, false, `GUI port ${common} must be blocked`);
  }

  // Colliding or out-of-range ports are blocked
  assert.equal(validateProxyPort(18430, 3000, 18430).valid, false);
  assert.equal(validateProxyPort(80, 3000).valid, false);
  assert.equal(validateProxyPort(70000, 3000).valid, false);

  // Random uncommon port generator stays in safe range and avoids exclusions
  for (let i = 0; i < 20; i++) {
    const picked = pickRandomUncommonPort([18430, 18440]);
    assert.ok(picked >= 15000 && picked <= 48999);
    assert.notEqual(picked, 18430);
    assert.notEqual(picked, 18440);
    assert.equal(validateProxyPort(picked, 3000, 18430).valid, true);
  }

  assert.equal(normalizeCorsOrigin('https://app.example.com/path'), 'https://app.example.com');
  assert.equal(normalizeCorsOrigin('*'), null);
  assert.equal(normalizeCorsOrigin('javascript:alert(1)'), null);

  const allowlist = ['http://localhost:18430', 'https://my-platform.example.com'];
  assert.equal(
    matchAllowedCorsOrigin('https://my-platform.example.com', allowlist),
    'https://my-platform.example.com',
  );
  assert.equal(matchAllowedCorsOrigin('https://evil.example.com', allowlist), null);
  assert.equal(matchAllowedCorsOrigin('*', allowlist), null);

  const dockerfile = generateDockerfileContent(19440, 19430);
  assert.match(dockerfile, /EXPOSE 19430 19440/);
  assert.match(dockerfile, /ENV PORT=19430/);
  assert.match(dockerfile, /ENV PROXY_PORT=19440/);
  assert.equal(dockerfile.includes('3000'), false);
  assert.equal(dockerfile.includes('4000'), false);

  const compose = generateDockerComposeContent(19440, 19430);
  assert.match(compose, /"127\.0\.0\.1:19430:19430"/);
  assert.match(compose, /"19440:19440"/);
  assert.match(compose, /PORT=19430/);
  assert.match(compose, /PROXY_PORT=19440/);
  assert.match(compose, /"127\.0\.0\.1:18434:11434"/);
  assert.equal(compose.includes('"3000:3000"'), false);
  assert.equal(compose.includes('"4000:4000"'), false);
});



