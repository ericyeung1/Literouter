# Literoute Consumer Rollout Runbook (Stage L05)

**Scope**: Controlled cutover of **Terminal** (`terminal-assistant`) and **StratLab** (`research-assistant`) backend AI adapters onto the Literoute gateway, followed by rollback-window verification, legacy key revocation, and operational drills.

**Hard Security & Privacy Invariants**
- **No Shadowing of Private Prompts**: Do **not** shadow-send live private prompts (chart context, watchlists, trading strategies, research journals) to a second provider by default. Shadowing doubles third-party data disclosure and potentially doubles billing. Validate contract parity using deterministic test fixtures with fake providers in CI (`l03.test.ts`, `l04.test.ts`, `l05-drills.test.ts`) plus explicitly authorized synthetic smoke prompts only.
- **No Secrets in Docs, Logs, or URLs**: Never paste raw provider API keys, virtual keys, or `GATEWAY_ADMIN_TOKEN` into tickets, runbooks, chat logs, or committed files.
- **Default Privacy Posture**: Keep `logRawPrompts: false` and `enableSemanticCache: false` on staging and production. Do not enable shared prompt caching for `private-no-cache` trading contexts.
- **Transport-Only Boundary**: Literoute owns provider credentials, alias routing, streaming, cancellation, quotas, and usage telemetry. Terminal and StratLab backends retain ownership of user authentication, resource authorization, system prompts, conversation history, and tool execution.

---

## 1. Pre-Release Gate & Agreed Thresholds

Sign off all thresholds **before** enabling cohort traffic (never invent thresholds after an incident). For low-traffic local or staging deployments, validate with **named cohort users and deterministic test cases** rather than misleading percentage rollouts.

### 1.1 Pre-Release Verification Checklist
1. Confirm L01–L04 CI test suites pass against fake providers with zero paid model calls:
   ```bash
   ./node_modules/.bin/tsx --test \
     src/gateway/engine.test.ts \
     src/gateway/l01.test.ts \
     src/gateway/l02.test.ts \
     src/gateway/l03.test.ts \
     src/gateway/l04.test.ts \
     src/gateway/l05-drills.test.ts
   ```
2. Verify admin/inference separation and readiness without paid upstream probes:
   - `GET http://<gateway-host>:18440/health/ready` → `200` (`notDraining: true`, `storeWritable: true`, `configLoaded: true`, `proxyListening: true`).
   - `GET http://<gateway-host>:18440/api/gateway/overview` → `404` (admin API unreachable on inference port).
   - `GET http://127.0.0.1:18430/api/gateway/observability` (with `Authorization: Bearer $GATEWAY_ADMIN_TOKEN`) confirms:
     - `privacy.logRawPrompts === false`
     - `privacy.enableSemanticCache === false`
     - `alerts` array has zero `critical` alerts.
3. Take a verified pre-cutover state backup:
   ```bash
   ./node_modules/.bin/tsx scripts/backup-restore.ts backup /var/backups/literoute/pre-l05.json /data
   ```
4. Mint separate non-admin scoped app keys (staging first, then production):
   ```bash
   GATEWAY_ADMIN_URL="http://127.0.0.1:18430" \
   GATEWAY_ADMIN_TOKEN="<from-secret-manager>" \
   ./node_modules/.bin/tsx scripts/issue-app-keys.ts --out /tmp/literoute-keys.json --env staging
   ```
   Inject each token into its respective backend secret store (`terminal-staging`, `stratlab-staging`), then immediately delete `/tmp/literoute-keys.json`.

### 1.2 Pre-Agreed Release & Rollback Thresholds

| Metric | Baseline Source | Warning Threshold (Hold Rollout) | Rollback / Halt Threshold | Alert Code |
| --- | --- | --- | --- | --- |
| Live 5xx / timeout error rate (15m rolling window, >= 3 reqs) | `GET /api/gateway/observability` → `metrics.errorRatePct` | `>= 5%` | `>= 15%` sustained for 5 min | `error_rate_high` |
| P95 End-to-End Latency (`terminal-assistant`) | Pre-cutover fixture baseline | `> 1.5x` baseline or `> 15,000 ms` | `> 2.5x` baseline or `> 25,000 ms` | — |
| P95 Time-to-First-Token (`ttftMs` on SSE streams) | Pre-cutover fixture baseline | `> 3,000 ms` | `> 6,000 ms` | — |
| Unexpected partial-stream truncation (`stream_truncated`) | `logs` where `httpStatus === 502` mid-stream | `>= 2%` of streams | `>= 5%` of streams | `error_rate_high` |
| Budget utilization (daily or monthly cap per app key) | `GET /api/gateway/alerts` | `>= 80%` of cap | `>= 100%` hard cap reached | `budget_near_limit` / `budget_exceeded` |
| Key misuse events (`401`, `403`, forged headers, override attempts) | `GET /api/gateway/alerts` | `>= 3` events / 15m | `>= 6` events / 15m or any cross-app alias attempt | `key_misuse` |
| Quota / concurrency rejections (`429`) | `GET /api/gateway/alerts` | `>= 5` events / 15m | Sustained user-visible throttling without quota review | `quota_exhaustion` |
| State persistence error | `GET /api/gateway/alerts` | Any single failure (`>= 1`) | Immediate pause & storage inspection | `storage_failure` |

---

## 2. Phase 1 — Terminal Cohort Rollout (`terminal-assistant`)

**Precondition**: Terminal T03 adapter contract tests pass against `contract/openapi.yaml` and `packages/literoute-client/index.ts`.

1. **Configure Terminal Backend (Staging / Named Local Cohort)**
   - Point Terminal's server-side AI adapter to `http://<gateway-host>:18440/v1` using the `terminal-staging` key.
   - Verify Terminal's backend sends:
     - `Authorization: Bearer <terminal-staging-key>` (never exposed to browser)
     - `model: "terminal-assistant"`
     - `X-Request-Id` (per-request app correlation ID)
     - `X-App-User-Id` (authenticated backend user ID; browser-supplied identity headers stripped)
   - Confirm Terminal client has **zero automatic retries on `POST /v1/chat/completions`**.
2. **Execute Named Cohort Acceptance Cases**
   - **Streaming & UTF-8**: Run multi-turn streaming chart Q&A including non-ASCII/emoji symbols; verify smooth incremental SSE rendering, `X-Literoute-Request-Id` correlation, and real `ttftMs` recorded in `/api/gateway/observability`.
   - **Cancellation**: Click Stop / close stream mid-generation; verify upstream abort propagates within 1s, log entry records `status: "cancelled"` (`499`) and `residualBillingPossible: true`, and no hidden completion replay occurs.
   - **Chart-Context Privacy**: Submit a test marker in chart context; confirm marker does **not** appear in `/api/gateway/overview`, `/api/gateway/observability`, or `/data/gateway-store.json`, and identical repeated prompts do **not** hit a shared cache.
   - **Isolation**: Verify Terminal key cannot call `research-assistant` (`403 alias_not_allowed`) or any `/api/gateway/*` admin route (`404` on proxy port, `401` on admin port).
3. **Observe & Promote Terminal**
   - Hold the Terminal cohort through the agreed staging observation window (minimum 1 full trading/testing session or all named cohort cases green).
   - If all metrics remain below Warning thresholds, mint `terminal-production` via `scripts/issue-app-keys.ts --env production` and cut over Terminal production backend.

---

## 3. Phase 2 — StratLab Rollout (`research-assistant`)

**Precondition**: Phase 1 Terminal cohort is stable inside all thresholds, and StratLab S04 adapter contract tests pass against `contract/openapi.yaml`.

1. **Configure StratLab Backend (Staging / Named Research Cohort)**
   - Point StratLab's server-side AI adapter to `http://<gateway-host>:18440/v1` using the `stratlab-staging` key.
   - Verify StratLab's backend sends `model: "research-assistant"`, `X-Request-Id`, `X-App-User-Id`, and explicit `response_format` / `tools` when generating strategy drafts.
2. **Execute Named Research Acceptance Cases**
   - **Draft Schema & Tool Fidelity**: Generate a structured strategy draft using `response_format: { type: "json_schema" | "json_object" }` and tool definitions; verify valid schema output and verify fallback never routes to a provider lacking tool/schema support (returns `400 unsupported_capability` instead of silent degradation).
   - **No Automatic Execution**: Confirm AI-generated strategy drafts require explicit StratLab validation and user review; Literoute never holds execution credentials or triggers live orders.
   - **Privacy & Attribution**: Confirm `stratlab:staging:<userId>` attribution appears in `/api/gateway/observability` (`byApp.stratlab`), raw research prompts are absent from persisted logs, and `stratlab-staging` cannot invoke `terminal-assistant` (`403`).
   - **Cost Classification**: Inspect `/api/gateway/observability` to verify spend distinguishes `provider-confirmed` vs `estimated` vs `missing-usage` under `pricingVersion`.
3. **Observe & Promote StratLab**
   - Hold StratLab cohort through the agreed observation window with zero `critical` alerts and all metrics inside thresholds.
   - Mint `stratlab-production` via `scripts/issue-app-keys.ts --env production` and cut over StratLab production backend.

---

## 4. Post-Rollback-Window Cleanup & Old Provider Keys to Revoke

Do **not** revoke old provider keys until both Terminal and StratLab have passed their agreed rollback window on Literoute with zero rollbacks.

### 4.1 Verify Direct App Egress Has Stopped
1. Inspect Terminal and StratLab backend logs, egress firewall logs, and provider dashboards to confirm **zero** direct inference requests originate from Terminal or StratLab containers/browsers.
2. Remove any legacy browser-side API key input UIs, `localStorage` key storage, and direct provider SDK key bindings from Terminal and StratLab.
3. Enforce container/VPC egress rules so Terminal and StratLab backends can only reach Literoute's inference listener (`:18440`) for AI calls (no direct outbound TLS to LLM provider APIs).

### 4.2 Old Provider Keys & Legacy Credentials Inventory to Revoke

Revoke all **app-side / legacy / browser-exposed** copies of the following provider credentials (values intentionally omitted — locate by key name/ID in your secret manager and provider consoles). Keep **only** the freshly rotated, gateway-scoped credentials injected into Literoute via `GATEWAY_SECRETS_FILE` or container secret injection:

| Credential / Env Var Name | Scope / Provider | Action After Rollback Window |
| --- | --- | --- |
| `GEMINI_API_KEY` | Google Gemini (app-local or legacy shared keys) | Revoke old app/browser keys; retain gateway-only injected key |
| `GROQ_API_KEY` | Groq Cloud | Revoke old app/developer keys; retain gateway-only injected key |
| `CEREBRAS_API_KEY` | Cerebras Inference | Revoke old app/developer keys; retain gateway-only injected key |
| `SAMBANOVA_API_KEY` | SambaNova Cloud | Revoke old app/developer keys; retain gateway-only injected key |
| `MISTRAL_API_KEY` | Mistral La Plateforme | Revoke old app/developer keys; retain gateway-only injected key |
| `TOGETHER_API_KEY` | Together AI | Revoke old app/developer keys; retain gateway-only injected key |
| `OPENROUTER_API_KEY` | OpenRouter | Revoke old app/developer keys; retain gateway-only injected key |
| `GITHUB_MODELS_TOKEN` | GitHub Models | Revoke old PATs used directly by apps |
| `CLOUDFLARE_AI_TOKEN` (+ `CLOUDFLARE_ACCOUNT_ID`) | Cloudflare Workers AI | Revoke old app-side API tokens |
| `HUGGINGFACE_API_KEY` | Hugging Face Inference | Revoke old app-side tokens |
| `NVIDIA_NIM_API_KEY` | NVIDIA NIM | Revoke old app-side tokens |
| `COHERE_API_KEY` | Cohere | Revoke old app-side tokens |
| `DASHSCOPE_API_KEY` | Alibaba DashScope / Qwen | Revoke old app-side tokens |
| `AI21_API_KEY` | AI21 Labs | Revoke old app-side tokens |
| `ZHIPU_API_KEY` | Zhipu GLM | Revoke old app-side tokens |
| `CHUTES_API_KEY` | Chutes AI | Revoke old app-side tokens |
| `SILICONFLOW_API_KEY` | SiliconFlow | Revoke old app-side tokens |
| `FIREWORKS_API_KEY` | Fireworks AI | Revoke old app-side tokens |
| `DEEPINFRA_API_KEY` | DeepInfra | Revoke old app-side tokens |
| `HYPERBOLIC_API_KEY` | Hyperbolic | Revoke old app-side tokens |
| `NOVITA_API_KEY` | Novita AI | Revoke old app-side tokens |
| `NEBIUS_API_KEY` | Nebius AI Studio | Revoke old app-side tokens |
| `SCALEWAY_API_KEY` | Scaleway Generative APIs | Revoke old app-side tokens |
| `POLLINATIONS_API_KEY` / `LLM7_API_KEY` / `OVH_AI_TOKEN` / `HACKCLUB_AI_KEY` | Optional/anonymous provider tokens | Revoke any app-side tokens; keep disabled for `private-no-cache` aliases |
| `OLLAMA_OPTIONAL_KEY` / `LM_STUDIO_OPTIONAL_KEY` | Local sidecar tokens | Ensure `ALLOW_LOCAL_PROVIDERS=false` in staging/prod unless local sidecar is explicitly approved |
| `vk-local-dev` (`DEMO_LOCAL_KEY`) | Built-in local playground virtual key | Confirm `DISABLE_DEMO_KEY=true` in staging and production so demo key cannot authenticate |
| UI Secret Vault (`provider-vault.enc.json`) | Legacy UI-entered provider secrets | Confirm `DISABLE_UI_SECRET_VAULT=true` and delete any unused vault file after migrating to `GATEWAY_SECRETS_FILE` |

---

## 5. Operational Drills (Required Before Production Cutover)

Both drills are also automated against local fake providers in `src/gateway/l05-drills.test.ts`.

### 5.1 Key Rotation Drill (Zero-Downtime Overlap + Revocation)

**Objective**: Rotate an active app service key (`terminal-staging` or `stratlab-staging`) without dropping in-flight traffic, then prove the old key is immediately invalidated and zero secrets appear in audit logs.

1. **Identify target key ID** (non-secret metadata only):
   ```bash
   curl -s -H "Authorization: Bearer $GATEWAY_ADMIN_TOKEN" \
     http://127.0.0.1:18430/api/gateway/overview | jq '.state.virtualKeys[] | {id, name, appId, environment, active, keyPrefix}'
   ```
2. **Initiate rotation with overlap window** (e.g., `overlapSec: 300` for 5 minutes; capture output securely without echoing to terminal logs):
   ```bash
   curl -s -X POST \
     -H "Authorization: Bearer $GATEWAY_ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"overlapSec": 300}' \
     "http://127.0.0.1:18430/api/gateway/keys/<OLD_KEY_ID>/rotate" > /tmp/rotated-key.json
   chmod 600 /tmp/rotated-key.json
   ```
3. **Verify dual validity during overlap**:
   - Confirm existing app backend requests using the old key still return `200`.
   - Deploy `createdToken` from `/tmp/rotated-key.json` into the app backend secret store, restart/reload the app backend, and confirm requests using the new key return `200`.
   - Immediately remove `/tmp/rotated-key.json`.
4. **Revoke old key (or wait for `oldKeyExpiresAt`)**:
   ```bash
   curl -s -X POST \
     -H "Authorization: Bearer $GATEWAY_ADMIN_TOKEN" \
     "http://127.0.0.1:18430/api/gateway/keys/<OLD_KEY_ID>/revoke"
   ```
5. **Verify revocation & clean audit trail**:
   - Send a probe using the old key to `POST http://<gateway-host>:18440/v1/chat/completions` → MUST return `401 invalid_api_key`.
   - Send a probe using the new key → MUST return `200`.
   - Inspect `GET http://127.0.0.1:18430/api/gateway/audit` → confirm `key.rotate` and `key.revoke` entries exist with **zero raw token strings**.

### 5.2 Gateway Outage Drill (Graceful Drain, Degraded UX, Restore & Recovery)

**Objective**: Prove that a Literoute outage never breaks core non-AI Terminal or StratLab workflows, never causes clients to fall back to direct provider keys, and recovers cleanly from a checksummed backup.

1. **Create pre-drill backup**:
   ```bash
   ./node_modules/.bin/tsx scripts/backup-restore.ts backup /tmp/outage-drill-backup.json /data
   ```
2. **Trigger graceful drain / stop gateway** (`SIGTERM` or `docker compose stop litegate`):
   - During the drain window (`SHUTDOWN_DRAIN_MS`), verify:
     - `GET http://<gateway-host>:18440/health/ready` returns `503` (`notDraining: false`).
     - `GET http://<gateway-host>:18440/health/live` returns `200`.
   - Once stopped, verify the inference port refuses connections cleanly.
3. **Verify Application Resilience & Failure UX During Outage**:
   - **Terminal**: Confirm interactive charts, replay, watchlists, live screening, and Smart Money views continue working normally. Trigger an AI assistant request → confirm Terminal displays a clear "AI temporarily unavailable" error without retrying `POST` in a loop and without attempting direct provider calls.
   - **StratLab**: Confirm existing datasets, backtests, strategy inspection, and research journal continue working normally. Trigger an AI draft request → confirm StratLab displays a clear unavailable message without modifying saved strategies or executing anything.
4. **Simulate state loss & execute verified restore**:
   ```bash
   ./node_modules/.bin/tsx scripts/backup-restore.ts restore /tmp/outage-drill-backup.json /data
   ```
   Confirm SHA-256 digest verification succeeds (and note that corrupted backups are rejected before overwriting `/data`).
5. **Restart gateway & verify recovery**:
   - Start gateway (`docker compose up -d litegate`).
   - Confirm `GET http://<gateway-host>:18440/health/ready` returns `200`.
   - Confirm active rotated app keys return `200`, previously revoked keys remain `401`, and `GET /api/gateway/observability` resumes tracking metrics with zero secret leaks.
   - Remove temporary `/tmp/outage-drill-backup.json` once archived in encrypted backup storage.

---

## 6. Rollback Procedure

If any rollback threshold in Section 1.2 is breached:
1. **Pause Consumer Cutover**: Disable the Literoute feature flag for the affected cohort (or disable AI features gracefully with a clear user-facing notice). **Never** re-inject raw provider API keys into browser code or application repositories as an emergency workaround.
2. **Gateway Rollback**:
   - If the issue is a Literoute deployment regression, pin back to the previous known-good container image digest/git SHA and compatible `/data` backup via `scripts/backup-restore.ts restore`.
   - If `gateway-store.json` schema changed forward, restore the pre-release backup and deliberately reconcile any key rotations/revocations made since backup rather than blindly starting an older image against a newer schema.
3. **Post-Incident Verification**: Capture `/api/gateway/observability`, `/api/gateway/alerts`, and `/api/gateway/audit` (confirming zero canary/secret leakage) before re-attempting the cohort rollout.
