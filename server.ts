import 'dotenv/config';
import path from 'node:path';
import { loadInjectedSecrets } from './src/gateway/security.ts';
import { createGatewayServer } from './src/gateway/server-runtime.ts';

function envBool(val: string | undefined, defaultValue: boolean): boolean {
  if (val === undefined || val === '') return defaultValue;
  return val.toLowerCase() === 'true' || val === '1';
}

function envInt(val: string | undefined, defaultValue: number): number {
  if (val === undefined || val === '') return defaultValue;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? Math.round(parsed) : defaultValue;
}

async function main() {
  const injectedSecrets = loadInjectedSecrets(process.env, process.env.GATEWAY_SECRETS_FILE);
  const adminToken = injectedSecrets.GATEWAY_ADMIN_TOKEN || process.env.GATEWAY_ADMIN_TOKEN || '';
  const port = envInt(process.env.PORT, 18430);
  const proxyPort =
    process.env.PROXY_PORT !== undefined && process.env.PROXY_PORT !== ''
      ? envInt(process.env.PROXY_PORT, 18440)
      : undefined;
  const proxyPortEnabled =
    process.env.PROXY_PORT_ENABLED === undefined
      ? undefined
      : envBool(process.env.PROXY_PORT_ENABLED, true);

  const handle = await createGatewayServer({
    port,
    host: process.env.ADMIN_BIND_HOST || '0.0.0.0',
    proxyPort,
    proxyHost: process.env.PROXY_BIND_HOST || '0.0.0.0',
    proxyPortEnabled,
    dataDir: path.resolve(process.cwd(), process.env.GATEWAY_DATA_DIR || 'data'),
    adminToken,
    requireAdminAuth: envBool(process.env.REQUIRE_ADMIN_AUTH, Boolean(adminToken)),
    disableInferenceOnAdminPort: envBool(process.env.DISABLE_INFERENCE_ON_ADMIN_PORT, false),
    disableDemoKey: envBool(process.env.DISABLE_DEMO_KEY, false),
    disableUiSecretVault: envBool(process.env.DISABLE_UI_SECRET_VAULT, false),
    lockUpstreamCatalog: envBool(process.env.LOCK_UPSTREAM_CATALOG, false),
    trustedProxies: process.env.TRUSTED_PROXIES,
    maxBodyBytes: envInt(process.env.MAX_REQUEST_BODY_BYTES, 2 * 1024 * 1024),
    requestTimeoutMs: envInt(process.env.REQUEST_TIMEOUT_MS, 120_000),
    headersTimeoutMs: envInt(process.env.HEADERS_TIMEOUT_MS, 30_000),
    keepAliveTimeoutMs: envInt(process.env.KEEP_ALIVE_TIMEOUT_MS, 65_000),
    shutdownDrainMs: envInt(process.env.SHUTDOWN_DRAIN_MS, 5000),
    mountFrontend: !envBool(process.env.HEADLESS_MODE, false),
    injectedSecrets,
    vaultKey: injectedSecrets.GATEWAY_VAULT_KEY || process.env.GATEWAY_VAULT_KEY,
    appUrl: process.env.APP_URL,
  });

  console.log(`LiteGate Control Plane listening on http://0.0.0.0:${handle.mainPort}`);
  if (handle.proxyPort !== null) {
    console.log(
      `LiteGate Dedicated External API Proxy listening on http://0.0.0.0:${handle.proxyPort}/v1`,
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; draining readiness and shutting down gracefully...`);
    handle.beginDrain();
    try {
      await handle.close();
      process.exit(0);
    } catch (err) {
      console.error('Error during graceful shutdown:', err);
      process.exit(1);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Failed to start LiteGate server:', err);
  process.exit(1);
});
