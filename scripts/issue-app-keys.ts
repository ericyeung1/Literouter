import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Repeatable, secret-safe CLI procedure for issuing separate non-admin inference keys
 * for Terminal and StratLab (staging + production) via the Literoute Admin API.
 *
 * Raw tokens are NEVER printed to stdout; pass `--out <path>` to write them to a 0600 file
 * for injection into your secret manager, then shred/remove the temporary file.
 */

interface AppKeySpec {
  name: string;
  team: string;
  appId: 'terminal' | 'stratlab';
  environment: 'staging' | 'production';
  allowedAliases: string[];
  maxOutputTokens: number;
  maxConcurrentRequests: number;
  rpmLimit: number;
  tpmLimit: number;
  perUserRpmLimit: number;
  dailyBudgetUsd: number;
  monthlyBudgetUsd: number;
  hardBudgetCap: boolean;
  allowUserAttribution: boolean;
}

export const STANDARD_APP_KEY_SPECS: AppKeySpec[] = [
  {
    name: 'Terminal Staging',
    team: 'Terminal',
    appId: 'terminal',
    environment: 'staging',
    allowedAliases: ['terminal-assistant', 'terminal-fast', 'terminal-deep'],
    maxOutputTokens: 4096,
    maxConcurrentRequests: 6,
    rpmLimit: 30,
    tpmLimit: 120_000,
    perUserRpmLimit: 10,
    dailyBudgetUsd: 10,
    monthlyBudgetUsd: 100,
    hardBudgetCap: true,
    allowUserAttribution: true,
  },
  {
    name: 'Terminal Production',
    team: 'Terminal',
    appId: 'terminal',
    environment: 'production',
    allowedAliases: ['terminal-assistant', 'terminal-fast', 'terminal-deep'],
    maxOutputTokens: 8192,
    maxConcurrentRequests: 20,
    rpmLimit: 120,
    tpmLimit: 600_000,
    perUserRpmLimit: 20,
    dailyBudgetUsd: 50,
    monthlyBudgetUsd: 500,
    hardBudgetCap: true,
    allowUserAttribution: true,
  },
  {
    name: 'StratLab Staging',
    team: 'StratLab',
    appId: 'stratlab',
    environment: 'staging',
    allowedAliases: ['research-assistant', 'strategy-drafter', 'fast-research'],
    maxOutputTokens: 4096,
    maxConcurrentRequests: 6,
    rpmLimit: 30,
    tpmLimit: 200_000,
    perUserRpmLimit: 10,
    dailyBudgetUsd: 15,
    monthlyBudgetUsd: 150,
    hardBudgetCap: true,
    allowUserAttribution: true,
  },
  {
    name: 'StratLab Production',
    team: 'StratLab',
    appId: 'stratlab',
    environment: 'production',
    allowedAliases: ['research-assistant', 'strategy-drafter', 'fast-research'],
    maxOutputTokens: 8192,
    maxConcurrentRequests: 16,
    rpmLimit: 100,
    tpmLimit: 800_000,
    perUserRpmLimit: 15,
    dailyBudgetUsd: 75,
    monthlyBudgetUsd: 750,
    hardBudgetCap: true,
    allowUserAttribution: true,
  },
];

function printUsage(): void {
  console.log(
    [
      'Literouter Scoped App Key Issuer (ECOSYSTEM_CONTRACTS v1.0.0)',
      '',
      'Usage:',
      '  GATEWAY_ADMIN_TOKEN=<token> npx tsx scripts/issue-app-keys.ts --out <file.json> [--env staging|production]',
      '',
      'Options:',
      '  --out <path>          Required output path (written with mode 0600, never printed to stdout)',
      '  --env <environment>   Optional filter: staging | production',
      '  -h, --help            Show this usage message and exit 0',
      '',
      'Environment:',
      '  GATEWAY_ADMIN_URL     Admin base URL (default: http://127.0.0.1:18430)',
      '  GATEWAY_ADMIN_TOKEN   Admin Bearer token',
    ].join('\n'),
  );
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }

  const outIdx = args.indexOf('--out');
  const outFile = outIdx >= 0 ? args[outIdx + 1] : '';
  const envFilterIdx = args.indexOf('--env');
  const envFilter = envFilterIdx >= 0 ? args[envFilterIdx + 1] : '';

  const adminUrl = (process.env.GATEWAY_ADMIN_URL || 'http://127.0.0.1:18430').replace(/\/$/, '');
  const adminToken = process.env.GATEWAY_ADMIN_TOKEN?.trim() || '';

  if (!adminToken) {
    console.error('GATEWAY_ADMIN_TOKEN environment variable is required.');
    process.exit(1);
  }
  if (!outFile) {
    printUsage();
    process.exit(1);
  }

  const specs = STANDARD_APP_KEY_SPECS.filter(
    (s) => !envFilter || s.environment === envFilter,
  );

  const issuedSecrets: Record<string, { keyId: string; token: string; allowedAliases: string[] }> = {};
  const publicSummary: Array<Record<string, unknown>> = [];

  for (const spec of specs) {
    const res = await fetch(`${adminUrl}/api/gateway/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(spec),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Failed to mint key '${spec.name}' (HTTP ${res.status}): ${txt}`);
    }

    const data = (await res.json()) as { createdToken: string; keyId: string };
    const slug = `${spec.appId}-${spec.environment}`;
    issuedSecrets[slug] = {
      keyId: data.keyId,
      token: data.createdToken,
      allowedAliases: spec.allowedAliases,
    };
    publicSummary.push({
      slug,
      keyId: data.keyId,
      appId: spec.appId,
      environment: spec.environment,
      allowedAliases: spec.allowedAliases,
      maxOutputTokens: spec.maxOutputTokens,
      maxConcurrentRequests: spec.maxConcurrentRequests,
      rpmLimit: spec.rpmLimit,
      tpmLimit: spec.tpmLimit,
    });
  }

  const resolvedOut = path.resolve(outFile);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true, mode: 0o700 });
  fs.writeFileSync(resolvedOut, JSON.stringify(issuedSecrets, null, 2), { mode: 0o600 });

  // Print ONLY non-secret metadata to stdout
  console.log(
    JSON.stringify(
      {
        ok: true,
        adminUrl,
        writtenTo: resolvedOut,
        fileMode: '0600',
        issued: publicSummary,
      },
      null,
      2,
    ),
  );
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  run().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
