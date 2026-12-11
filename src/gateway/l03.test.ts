import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { SseFrameParser } from './streaming';
import { createGatewayServer } from './server-runtime';
import { LiterouteClient, LiterouteError } from '../../packages/literoute-client/index';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startFakeServer(
  handler: (req: http.IncomingMessage, bodyRaw: string, res: http.ServerResponse) => void,
): Promise<{
  url: string;
  close: () => Promise<void>;
  getHits: () => number;
  getAbortCount: () => number;
}> {
  let hits = 0;
  let aborts = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = '';
    req.on('close', () => {
      if (!res.writableEnded) {
        aborts += 1;
      }
    });
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    getHits: () => hits,
    getAbortCount: () => aborts,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}

test('L03 SseFrameParser reconstructs multi-byte UTF-8 split across arbitrary bytes and parses tool deltas & usage', () => {
  const parser = new SseFrameParser();
  const payload =
    `data: ${JSON.stringify({
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: '東京🚀テスト' }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a' } },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: 'bc"}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 15, completion_tokens: 9, total_tokens: 24 },
    })}\n\n` +
    `data: [DONE]\n\n`;

  const bytes = Buffer.from(payload, 'utf8');
  const frames: Array<{ type: string; data?: string }> = [];
  // Feed 1 byte at a time to stress-test multi-byte UTF-8 boundary splitting
  for (let i = 0; i < bytes.length; i++) {
    frames.push(...parser.push(bytes.subarray(i, i + 1)));
  }
  frames.push(...parser.flush());

  assert.equal(frames.length, 4);
  const first = JSON.parse(frames[0].data!) as { choices: Array<{ delta: { content: string } }> };
  assert.equal(first.choices[0].delta.content, '東京🚀テスト');
  assert.equal(first.choices[0].delta.content.includes('\uFFFD'), false);
  assert.equal(frames[3].type, 'done');
});

test('L03 aliases, capability-preserving fallback, real SSE streaming (UTF-8, tool_calls, usage), no replay after partial stream, bounded retry, and upstream cancellation', async () => {
  const dataDir = createTempDir('literoute-l03-');
  const adminToken = 'adm_l03_test_secret_777';

  let primaryMode: '503' | '400' | 'transient-once' | 'stream-utf8-tools' | 'stream-truncate' | 'stream-slow-cancel' = '503';
  let transientAttempts = 0;
  let slowStreamTimer: ReturnType<typeof setInterval> | null = null;

  const primaryUpstream = await startFakeServer((req, bodyRaw, res) => {
    const body = JSON.parse(bodyRaw || '{}') as { stream?: boolean; model?: string; tools?: unknown[] };

    if (primaryMode === '503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Primary overloaded' } }));
      return;
    }

    if (primaryMode === '400') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Bad upstream schema' } }));
      return;
    }

    if (primaryMode === 'transient-once') {
      transientAttempts += 1;
      if (transientAttempts === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Temporary 503' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-retry-ok',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'primary-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'recovered-after-retry' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 },
        }),
      );
      return;
    }

    if (primaryMode === 'stream-utf8-tools') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      const sseBytes = Buffer.from(
        `data: ${JSON.stringify({
          id: 'chatcmpl-sse-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: body.model || 'primary-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: '日本語🚀' }, finish_reason: null }],
        })}\n\n` +
          `data: ${JSON.stringify({
            id: 'chatcmpl-sse-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: body.model || 'primary-model',
            choices: [
              {
                index: 0,
                delta: {
                  content: '完了',
                  tool_calls: [
                    { index: 0, id: 'call_abc', type: 'function', function: { name: 'get_quote', arguments: '{"ticker":' } },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n` +
          `data: ${JSON.stringify({
            id: 'chatcmpl-sse-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: body.model || 'primary-model',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '"AAPL"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 33, completion_tokens: 19, total_tokens: 52 },
          })}\n\n` +
          `data: [DONE]\n\n`,
        'utf8',
      );
      // Intentionally split right through a multi-byte UTF-8 character
      const splitA = sseBytes.subarray(0, 145);
      const splitB = sseBytes.subarray(145, 148);
      const splitC = sseBytes.subarray(148);
      res.write(splitA);
      setTimeout(() => {
        res.write(splitB);
        setTimeout(() => {
          res.write(splitC);
          res.end();
        }, 15);
      }, 15);
      return;
    }

    if (primaryMode === 'stream-truncate') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-trunc',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'primary-model',
          choices: [{ index: 0, delta: { content: 'PARTIAL_ONLY_' }, finish_reason: null }],
        })}\n\n`,
      );
      // Abruptly end without [DONE] or finish_reason
      setTimeout(() => {
        res.end();
      }, 25);
      return;
    }

    if (primaryMode === 'stream-slow-cancel') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      let tick = 0;
      const sendTick = () => {
        if (res.writableEnded || res.destroyed) return;
        tick += 1;
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-cancel',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'primary-model',
            choices: [{ index: 0, delta: { content: `tick-${tick} ` }, finish_reason: null }],
          })}\n\n`,
        );
      };
      sendTick();
      slowStreamTimer = setInterval(sendTick, 60);
      req.on('close', () => {
        if (slowStreamTimer) {
          clearInterval(slowStreamTimer);
          slowStreamTimer = null;
        }
      });
    }
  });

  const weakFallbackUpstream = await startFakeServer((_req, _body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-weak',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'weak-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'weak-no-tools' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
  });

  const capableFallbackUpstream = await startFakeServer((_req, bodyRaw, res) => {
    const body = JSON.parse(bodyRaw || '{}') as { tools?: unknown[]; response_format?: unknown };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-capable-fb',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'capable-fallback-model',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: body.response_format ? '{"ok":true}' : null,
              ...(Array.isArray(body.tools) && body.tools.length > 0
                ? {
                    tool_calls: [
                      {
                        id: 'call_fb_1',
                        type: 'function',
                        function: { name: 'run_cmd', arguments: '{"cmd":"ls"}' },
                      },
                    ],
                  }
                : {}),
            },
            finish_reason: Array.isArray(body.tools) && body.tools.length > 0 ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40 },
      }),
    );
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
    lockUpstreamCatalog: true,
    disableUiSecretVault: true,
    mountFrontend: false,
    allowFakeLocalhostProviders: true,
    injectedSecrets: {
      FAKE_PRI_KEY: 'sk-pri-test',
      FAKE_WEAK_KEY: 'sk-weak-test',
      FAKE_CAP_KEY: 'sk-cap-test',
    },
  });

  try {
    // Verify built-in policy aliases terminal-assistant and research-assistant exist by default
    const defaultAliases = gw.getState().modelGroups.map((g) => g.alias);
    assert.ok(defaultAliases.includes('terminal-assistant'), 'terminal-assistant must be defined by default');
    assert.ok(defaultAliases.includes('research-assistant'), 'research-assistant must be defined by default');

    // Configure deterministic test targets for terminal-assistant (primary -> weak(no tools/schema) -> capable)
    gw.getState().router.strategy = 'priority';
    gw.getState().router.maxRetriesPerProvider = 1;
    gw.getState().router.retryBackoffMs = 30;
    const termGroup = gw.getState().modelGroups.find((g) => g.alias === 'terminal-assistant')!;
    termGroup.targets = [];

    gw.registerTestProvider({
      id: 'fake-capable-fb',
      name: 'Fake Capable Fallback',
      baseUrl: capableFallbackUpstream.url,
      envVarName: 'FAKE_CAP_KEY',
      defaultModel: 'capable-fallback-model',
      alias: 'terminal-assistant',
      priority: 3,
      supportsTools: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
    });
    gw.registerTestProvider({
      id: 'fake-weak-fb',
      name: 'Fake Weak Fallback (No Tools/Schema)',
      baseUrl: weakFallbackUpstream.url,
      envVarName: 'FAKE_WEAK_KEY',
      defaultModel: 'weak-model',
      alias: 'terminal-assistant',
      priority: 2,
      supportsTools: false,
      supportsStructuredOutput: false,
      supportsStreaming: true,
    });
    gw.registerTestProvider({
      id: 'fake-primary',
      name: 'Fake Primary',
      baseUrl: primaryUpstream.url,
      envVarName: 'FAKE_PRI_KEY',
      defaultModel: 'primary-model',
      alias: 'terminal-assistant',
      priority: 1,
      supportsTools: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
    });

    // Also configure a weak-only alias for unsupported-capability rejection test
    const researchGroup = gw.getState().modelGroups.find((g) => g.alias === 'research-assistant')!;
    researchGroup.targets = [
      {
        providerId: 'fake-weak-fb',
        upstreamModel: 'weak-model',
        supportsTools: false,
        supportsStructuredOutput: false,
        supportsStreaming: true,
      },
    ];

    // Mint scoped keys for Terminal & StratLab
    const mintRes = await fetch(`http://127.0.0.1:${gw.mainPort}/api/gateway/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Terminal L03',
        appId: 'terminal',
        environment: 'staging',
        allowedAliases: ['terminal-assistant', 'research-assistant'],
        maxOutputTokens: 2048,
        rpmLimit: 100,
        tpmLimit: 500000,
        allowUserAttribution: true,
      }),
    });
    assert.equal(mintRes.status, 201);
    const { createdToken } = (await mintRes.json()) as { createdToken: string };

    // Use the published zero-dependency LiterouteClient!
    const client = new LiterouteClient({
      baseUrl: `http://127.0.0.1:${gw.proxyPort}`,
      apiKey: createdToken,
    });

    // 1. listModels returns alias capabilities & limits
    const models = await client.listModels();
    const termMeta = models.find((m) => m.id === 'terminal-assistant');
    assert.ok(termMeta);
    assert.equal(termMeta.capabilities?.tools, true);
    assert.equal(termMeta.capabilities?.structured_output, true);
    assert.equal(termMeta.capabilities?.streaming, true);
    assert.equal(termMeta.privacy_class, 'private-no-cache');

    // 2. Capability-preserving fallback: primary 503 -> weak fallback SKIPPED -> capable fallback succeeds with tool_calls
    primaryMode = '503';
    const toolRes = await client.chatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'List files' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'run_cmd',
            description: 'Run command',
            parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
          },
        },
      ],
      response_format: { type: 'json_object' },
      appUserId: 'dev_1',
    });
    assert.equal(toolRes.choices[0].finish_reason, 'tool_calls');
    assert.equal(toolRes.choices[0].message.tool_calls?.[0]?.function.name, 'run_cmd');
    assert.equal(toolRes.usage?.total_tokens, 40);
    assert.equal(weakFallbackUpstream.getHits(), 0, 'Non-tool/non-schema fallback MUST be skipped');
    assert.equal(capableFallbackUpstream.getHits(), 1);

    // 3. Unsupported capability rejection: requesting tools on weak-only alias returns 400 (never silently drops)
    await assert.rejects(
      () =>
        client.chatCompletion({
          model: 'research-assistant',
          messages: [{ role: 'user', content: 'Use tool' }],
          tools: [
            {
              type: 'function',
              function: { name: 'noop', parameters: { type: 'object', properties: {} } },
            },
          ],
        }),
      (err: unknown) =>
        err instanceof LiterouteError && err.status === 400 && err.code === 'unsupported_capability',
    );
    assert.equal(weakFallbackUpstream.getHits(), 0);

    // 4. Bounded transient retry on 503 (recovers within gateway; zero client retries)
    // Reset primary circuit first
    const priProvider = gw.getState().providers.find((p) => p.id === 'fake-primary')!;
    priProvider.circuitState = 'closed';
    priProvider.consecutiveFailures = 0;

    primaryMode = 'transient-once';
    transientAttempts = 0;
    const retryRes = await client.chatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'Retry me once' }],
    });
    assert.equal(retryRes.choices[0].message.content, 'recovered-after-retry');
    assert.equal(transientAttempts, 2, 'Gateway must retry transient 503 once and succeed');

    // 5. Non-retryable 400 is NOT retried on primary
    const hitsBefore400 = primaryUpstream.getHits();
    primaryMode = '400';
    gw.getState().router.fallbackOn429 = true;
    // Remove fallback temporarily for 400 check
    const savedTargets = [...termGroup.targets];
    termGroup.targets = [savedTargets[0]];
    await assert.rejects(
      () =>
        client.chatCompletion({
          model: 'terminal-assistant',
          messages: [{ role: 'user', content: 'Trigger 400' }],
        }),
      (err: unknown) => err instanceof LiterouteError && err.status === 400,
    );
    assert.equal(primaryUpstream.getHits() - hitsBefore400, 1, 'HTTP 400 must never be retried');
    termGroup.targets = savedTargets;
    priProvider.circuitState = 'closed';
    priProvider.consecutiveFailures = 0;

    // 6. Real SSE streaming preserving multi-byte UTF-8, tool_calls deltas, finish_reason, and usage
    primaryMode = 'stream-utf8-tools';
    let assembledText = '';
    let assembledArgs = '';
    let toolName = '';
    let finishReason: string | null = null;
    let streamUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;

    for await (const chunk of client.streamChatCompletion({
      model: 'terminal-assistant',
      messages: [{ role: 'user', content: 'Stream UTF-8 and tool calls' }],
      tools: [
        {
          type: 'function',
          function: { name: 'get_quote', parameters: { type: 'object', properties: { ticker: { type: 'string' } } } },
        },
      ],
    })) {
      const choice = chunk.choices?.[0];
      if (choice?.delta?.content) assembledText += choice.delta.content;
      const tc = choice?.delta?.tool_calls?.[0];
      if (tc?.function?.name) toolName = tc.function.name;
      if (tc?.function?.arguments) assembledArgs += tc.function.arguments;
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (chunk.usage) streamUsage = chunk.usage;
    }

    assert.equal(assembledText, '日本語🚀完了');
    assert.equal(toolName, 'get_quote');
    assert.deepEqual(JSON.parse(assembledArgs), { ticker: 'AAPL' });
    assert.equal(finishReason, 'tool_calls');
    assert.deepEqual(streamUsage, { prompt_tokens: 33, completion_tokens: 19, total_tokens: 52 });

    // 7. NEVER replay or fallback after partial stream delivery
    const capableHitsBeforeTrunc = capableFallbackUpstream.getHits();
    const primaryHitsBeforeTrunc = primaryUpstream.getHits();
    primaryMode = 'stream-truncate';
    let partialReceived = '';
    let sawStreamError = false;
    try {
      for await (const chunk of client.streamChatCompletion({
        model: 'terminal-assistant',
        messages: [{ role: 'user', content: 'Truncate mid-stream' }],
      })) {
        if (chunk.choices?.[0]?.delta?.content) {
          partialReceived += chunk.choices[0].delta.content;
        }
      }
    } catch (err) {
      sawStreamError = true;
      assert.ok(err instanceof LiterouteError);
    }
    assert.equal(partialReceived, 'PARTIAL_ONLY_', 'Partial chunk must be delivered once without replay');
    assert.equal(sawStreamError, true, 'Truncated stream must surface a stream error');
    assert.equal(primaryUpstream.getHits() - primaryHitsBeforeTrunc, 1, 'Must NOT retry primary after first chunk');
    assert.equal(capableFallbackUpstream.getHits(), capableHitsBeforeTrunc, 'Must NOT fallback after first chunk');

    // 8. Upstream cancellation propagation on client abort
    priProvider.circuitState = 'closed';
    priProvider.consecutiveFailures = 0;
    primaryMode = 'stream-slow-cancel';
    const abortsBefore = primaryUpstream.getAbortCount();
    const ac = new AbortController();
    let ticksSeen = 0;
    try {
      for await (const chunk of client.streamChatCompletion(
        {
          model: 'terminal-assistant',
          messages: [{ role: 'user', content: 'Stream until cancelled' }],
        },
        { signal: ac.signal },
      )) {
        if (chunk.choices?.[0]?.delta?.content) {
          ticksSeen += 1;
          if (ticksSeen >= 1) {
            ac.abort();
          }
        }
      }
    } catch {
      // Expected AbortError
    }
    assert.ok(ticksSeen >= 1);
    // Allow brief propagation window for upstream socket close event
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(
      primaryUpstream.getAbortCount() > abortsBefore,
      'Client stream abort must propagate cancellation upstream',
    );
    const latestLog = gw.getState().logs[0];
    assert.equal(latestLog.cancelled, true, 'Cancelled request must be recorded with cancelled=true');
    assert.equal(
      latestLog.residualBillingPossible,
      true,
      'Cancelled in-flight request must record residualBillingPossible=true',
    );
  } finally {
    if (slowStreamTimer) clearInterval(slowStreamTimer);
    await gw.close();
    await primaryUpstream.close();
    await weakFallbackUpstream.close();
    await capableFallbackUpstream.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
